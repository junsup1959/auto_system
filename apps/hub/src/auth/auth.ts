// 사용자, 로그인, 세션, 시도 제한. 비밀번호, 코드, 쿠키 원문은 저장하지 않고 이벤트에도 남기지 않는다.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { isIPv6 } from 'node:net'
import { setImmediate } from 'node:timers/promises'
import { MAX_NAME, MAX_PASSWORD } from '@hub/protocol'
import { appendEvent } from '../db/events.ts'
import { type Ctx, writeTx } from '../db/lease.ts'
import { NotFound, Refused } from '../errors.ts'
import { DUMMY_HASH, hashPassword, verifyPassword } from './password.ts'
import { base32Decode, matchTotp } from './totp.ts'

export const MIN_PASSWORD = 12
// 로그인 요청의 규격이 받는 길이와 같다. 더 긴 것을 저장하면 로그인할 수 없다.
export { MAX_NAME, MAX_PASSWORD }
const SESSION_MS = 14 * 24 * 3600_000
/** 실패를 세는 시간 */
const WINDOW_MS = 15 * 60_000
const IP_LIMIT = 5
const ACCOUNT_LIMIT = 20
/** 실패를 하나씩 남기는 수. 로그인하지 않은 쪽이 지울 수 없는 이벤트를 끝없이 늘리지 못한다. */
const FAILED_ROWS = 100
/** 계산 중이거나 차례를 기다리는 로그인의 수. 넘으면 바로 막아 대기열이 끝없이 늘지 않게 한다. */
const QUEUE_LIMIT = 20

export type LoginResult =
  | { ok: true; cookie: string; expiresAt: number }
  | { ok: false; reason: 'invalid' | 'limited'; retryAfterSec?: number }

export interface Session {
  userId: string
  name: string
  sessionId: string
  expiresAt: number
}

interface UserRow {
  id: string
  password_hash: string
  totp_secret: string
  totp_last_step: number
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

/**
 * 시도를 세는 단위. IPv6는 한 기기가 /64 안의 주소를 마음대로 바꿀 수 있어 앞 64비트로 센다.
 * IPv4를 담은 주소(::ffff:a.b.c.d)는 그 IPv4다. 읽을 수 없는 글자는 그대로 쓴다.
 */
function network(ip: string): string {
  const [address] = ip.split('%') as [string]
  if (!isIPv6(address)) return ip
  // 끝의 점 표기를 두 묶음으로 바꾼다.
  const hex = address.replace(/(\d+)\.(\d+)\.(\d+)\.(\d+)$/, (_, a, b, c, d) =>
    `${((+a << 8) | +b).toString(16)}:${((+c << 8) | +d).toString(16)}`)
  const [head, tail] = hex.split('::').map((part) => (part ? part.split(':').map((group) => parseInt(group, 16)) : []))
  const groups = tail ? [...head!, ...Array<number>(8 - head!.length - tail.length).fill(0), ...tail] : head!
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
    const [high, low] = groups.slice(6) as [number, number]
    return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.')
  }
  return `${groups.slice(0, 4).map((g) => g.toString(16)).join(':')}::/64`
}

export function assertPassword(password: string): void {
  const { length } = [...password]
  if (length < MIN_PASSWORD) throw new Refused(`비밀번호는 ${MIN_PASSWORD}자 이상이어야 합니다`)
  if (length > MAX_PASSWORD) throw new Refused(`비밀번호는 ${MAX_PASSWORD}자 이하여야 합니다`)
}

export class Auth {
  private readonly ctx: Ctx
  /**
   * 열쇠(IP나 이름) -> 센 시각. 메모리에만 둔다. 계산을 받아 준 시도만 세고 계산은 한 번에 하나라,
   * 15분에 쌓이는 열쇠 수가 계산할 수 있는 횟수를 넘지 못한다.
   */
  private readonly attempts = new Map<string, number[]>()
  private pending = 0
  private turn: Promise<unknown> = Promise.resolve()
  private blockedLoggedAt = -Infinity
  /** 하나씩 남긴 실패의 시각. FAILED_ROWS개까지 */
  private failedRows: number[] = []
  private manyLoggedAt = -Infinity

  constructor(ctx: Ctx) {
    this.ctx = ctx
  }

  /** 저장할 수 없는 이름이면 던진다. 비밀번호를 묻기 전에 확인하는 데 쓴다. */
  checkName(name: string, mode: 'create' | 'reset'): void {
    if (!name || name !== name.trim() || [...name].length > MAX_NAME || /\p{Cc}/u.test(name)) {
      throw new Refused(`사용자 이름은 앞뒤 공백 없이 1~${MAX_NAME}자여야 합니다`)
    }
    const exists = this.findUser(name) !== undefined
    if (mode === 'create' && exists) throw new Refused(`이미 있는 사용자입니다: ${name}. 비밀번호를 다시 정하려면 --reset을 붙입니다`)
    if (mode === 'reset' && !exists) throw new NotFound(`없는 사용자입니다: ${name}`)
  }

  /** secret은 newEnrolment가 만든 값이다. 인증 앱의 코드 하나가 맞아야 저장한다. signal이 취소되면 저장하지 않는다. */
  createUser(name: string, password: string, secret: string, code: string, signal?: AbortSignal): Promise<void> {
    return this.save('create', name, password, secret, code, signal)
  }

  /** 모든 로그인을 끊는다. */
  resetUser(name: string, password: string, secret: string, code: string, signal?: AbortSignal): Promise<void> {
    return this.save('reset', name, password, secret, code, signal)
  }

  async login(a: { name: string; password: string; code: string; ip: string }): Promise<LoginResult> {
    const now = this.ctx.clock.now()
    const ipKey = `ip ${network(a.ip)}`
    // 더 긴 이름은 사용자일 수 없으므로 잘라 세도 된다. checkName처럼 코드 포인트로 센다.
    const nameKey = `name ${[...a.name].slice(0, MAX_NAME + 1).join('')}`
    const waits = [this.retryAfter(ipKey, IP_LIMIT, now), this.retryAfter(nameKey, ACCOUNT_LIMIT, now)]
    const wait = Math.max(...waits.map((w) => w ?? 0))
    if (wait > 0 || this.pending >= QUEUE_LIMIT) {
      this.noteBlocked(a, now)
      return { ok: false, reason: 'limited', retryAfterSec: wait || 1 }
    }
    // 기다리기 전에 센다. 동시에 온 요청이 제한을 함께 지나가지 못한다.
    this.count(ipKey, now)
    this.count(nameKey, now)
    this.pending++
    const attempt = this.turn.then(() => this.attempt(a, now))
    this.turn = attempt.catch(() => {})
    try {
      const result = await attempt
      if (result.ok) {
        this.attempts.delete(ipKey)
        // 계정의 횟수는 실패만 남긴다. 이번에 센 것 하나를 뺀다.
        const times = this.attempts.get(nameKey)
        const mine = times?.indexOf(now) ?? -1
        if (mine >= 0) times!.splice(mine, 1)
        if (times?.length === 0) this.attempts.delete(nameKey)
      }
      return result
    } finally {
      this.pending--
    }
  }

  check(cookie: string | undefined): Session | undefined {
    if (!cookie) return undefined
    const row = this.ctx.db
      .prepare(
        `SELECT s.id AS sessionId, u.id AS userId, u.name, s.expires_at AS expiresAt
         FROM auth_sessions s JOIN users u ON u.id = s.user_id
         WHERE s.secret_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
      )
      .get(sha256(cookie), this.ctx.clock.now())
    return row as Session | undefined
  }

  logout(sessionId: string): void {
    const { ctx } = this
    writeTx(ctx, () => {
      const now = ctx.clock.now()
      const { changes } = ctx.db
        .prepare('UPDATE auth_sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL')
        .run(now, sessionId)
      if (changes > 0) appendEvent(ctx.db, { type: 'auth.logged_out', payload: { sessionId } }, now)
    })
  }

  /** 기한이 지났거나 끊은 로그인을 지운다. 언제 로그인하고 나갔는지는 이벤트에 남아 있다. */
  deleteEnded(): void {
    writeTx(this.ctx, () => {
      this.ctx.db.prepare('DELETE FROM auth_sessions WHERE expires_at <= ? OR revoked_at IS NOT NULL').run(this.ctx.clock.now())
    })
  }

  private findUser(name: string): UserRow | undefined {
    return this.ctx.db
      .prepare('SELECT id, password_hash, totp_secret, totp_last_step FROM users WHERE name = ?')
      .get(name) as UserRow | undefined
  }

  private async save(
    mode: 'create' | 'reset', name: string, password: string, secret: string, code: string, signal?: AbortSignal,
  ): Promise<void> {
    const { ctx } = this
    this.checkName(name, mode)
    assertPassword(password)
    const step = matchTotp(base32Decode(secret), code, ctx.clock.now(), 0)
    if (step === undefined) throw new Refused('인증 앱의 코드가 맞지 않아 저장하지 않았습니다. 휴대폰과 PC의 시각을 확인하고 다시 하세요')
    const hash = await hashPassword(password)
    // 해시를 만드는 동안 누른 Ctrl+C가 아직 읽히지 않았을 수 있다. 입력을 한 번 처리하고 확인한다.
    await setImmediate()
    signal?.throwIfAborted()
    writeTx(ctx, () => {
      const now = ctx.clock.now()
      // 해시를 만드는 동안 달라졌을 수 있다.
      this.checkName(name, mode)
      if (mode === 'create') {
        ctx.db
          .prepare('INSERT INTO users (id, name, password_hash, created_at, totp_secret, totp_last_step) VALUES (?, ?, ?, ?, ?, ?)')
          .run(randomUUID(), name, hash, now, secret, step)
      } else {
        const { id } = this.findUser(name)!
        ctx.db
          .prepare('UPDATE users SET password_hash = ?, totp_secret = ?, totp_last_step = ? WHERE id = ?')
          .run(hash, secret, step, id)
        ctx.db.prepare('UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL').run(now, id)
      }
      appendEvent(ctx.db, { type: mode === 'create' ? 'auth.user_created' : 'auth.user_reset', payload: { name } }, now)
    })
  }

  /** 이름이 있든 없든 Argon2 계산을 한 번 한다. 답과 이벤트는 무엇이 틀렸는지 알리지 않는다. */
  private async attempt(a: { name: string; password: string; code: string; ip: string }, now: number): Promise<LoginResult> {
    const { ctx } = this
    const user = this.findUser(a.name)
    const matches = await verifyPassword(a.password, user?.password_hash ?? DUMMY_HASH)
    return writeTx(ctx, (): LoginResult => {
      // 다시 읽는다. 코드를 쓴 것과 로그인을 만드는 것이 한 트랜잭션이어야 같은 코드로 두 번 들어오지 못한다.
      const current = this.findUser(a.name)
      const step = matches && current && current.password_hash === user?.password_hash
        ? matchTotp(base32Decode(current.totp_secret), a.code, now, current.totp_last_step)
        : undefined
      if (step === undefined) {
        this.noteFailed(a, ctx.clock.now())
        return { ok: false, reason: 'invalid' }
      }
      const createdAt = ctx.clock.now()
      const expiresAt = createdAt + SESSION_MS
      const cookie = randomBytes(32).toString('base64url')
      const sessionId = randomUUID()
      ctx.db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, current!.id)
      ctx.db
        .prepare('INSERT INTO auth_sessions (id, user_id, secret_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)')
        .run(sessionId, current!.id, sha256(cookie), createdAt, expiresAt)
      appendEvent(ctx.db, { type: 'auth.logged_in', payload: { ip: a.ip, name: a.name, sessionId } }, createdAt)
      return { ok: true, cookie, expiresAt }
    })
  }

  /** 이름은 있는 사용자일 때만 남긴다. 이름 칸에 잘못 넣은 비밀번호가 지울 수 없는 기록에 들어가면 안 된다. */
  private note(type: 'auth.login_failed' | 'auth.login_limited', a: { name: string; ip: string }, now: number): void {
    const name = this.findUser(a.name) ? a.name : undefined
    appendEvent(this.ctx.db, { type, payload: { ip: a.ip, name } }, now)
  }

  /** 어디서 오든 15분에 FAILED_ROWS건까지 하나씩 남기고, 넘으면 넘었다는 것만 15분에 한 번 남긴다. */
  private noteFailed(a: { name: string; ip: string }, now: number): void {
    this.failedRows = this.failedRows.filter((at) => now - at < WINDOW_MS)
    if (this.failedRows.length < FAILED_ROWS) {
      this.note('auth.login_failed', a, now)
      this.failedRows.push(now)
    } else if (now - this.manyLoggedAt >= WINDOW_MS) {
      appendEvent(this.ctx.db, { type: 'auth.login_failed_many', payload: { limit: FAILED_ROWS } }, now)
      this.manyLoggedAt = now
    }
  }

  /** 막힌 시도는 누가 얼마나 보내든 15분에 한 번만 남긴다. 이벤트는 지울 수 없다. */
  private noteBlocked(a: { name: string; ip: string }, now: number): void {
    if (now - this.blockedLoggedAt < WINDOW_MS) return
    writeTx(this.ctx, () => this.note('auth.login_limited', a, now))
    this.blockedLoggedAt = now
  }

  private recent(key: string, now: number): number[] {
    return (this.attempts.get(key) ?? []).filter((at) => now - at < WINDOW_MS)
  }

  /** 막혔으면 풀릴 때까지의 초 */
  private retryAfter(key: string, limit: number, now: number): number | undefined {
    const times = this.recent(key, now)
    if (times.length < limit) return undefined
    return Math.ceil((times[times.length - limit]! + WINDOW_MS - now) / 1000)
  }

  private count(key: string, now: number): void {
    // 다시 넣어 오래된 열쇠가 앞에 오게 하고, 앞에서부터 지난 것을 지운다.
    const times = [...this.recent(key, now), now]
    this.attempts.delete(key)
    this.attempts.set(key, times)
    for (const [old, at] of this.attempts) {
      if (now - at.at(-1)! < WINDOW_MS) break
      this.attempts.delete(old)
    }
  }
}
