import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { Auth } from '../src/auth/auth.ts'
import { hashPassword, verifyPassword } from '../src/auth/password.ts'
import { base32Decode, matchTotp, newEnrolment, stepAt, totpCode } from '../src/auth/totp.ts'
import { eventsAfter } from '../src/db/events.ts'
import { acquireLease, type Ctx } from '../src/db/lease.ts'
import { migrate } from '../src/db/migrate.ts'
import { type Db, openDb } from '../src/db/open.ts'
import { NotFound, Refused } from '../src/errors.ts'
import { FakeClock } from './fakes.ts'

/** Argon2 계산의 수와 동시에 돈 수. fake면 시험이 빠르게 가짜 계산을 한다. */
const argon = vi.hoisted(() => ({ fake: true, calls: 0, running: 0, peak: 0 }))
vi.mock('node:crypto', async (original) => {
  const real = await original<typeof import('node:crypto')>()
  const argon2: typeof real.argon2 = (algorithm, params, done) => {
    argon.calls++
    argon.peak = Math.max(argon.peak, ++argon.running)
    const finish = (error: Error | null, key: NonSharedBuffer) => {
      argon.running--
      done(error, key)
    }
    if (!argon.fake) return real.argon2(algorithm, params, finish)
    const key = real.createHash('sha256').update(params.message as string).update(params.nonce as Buffer).digest()
    setImmediate(() => finish(null, key.subarray(0, params.tagLength)))
  }
  return { ...real, argon2 }
})

const PASSWORD = 'correct horse battery'
const WINDOW = 15 * 60_000

let tmp: string
let db: Db
let clock: FakeClock
let ctx: Ctx
let auth: Auth
let secret: string

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'hub-auth-'))
  db = openDb(join(tmp, 'hub.db'))
  // 디스크 동기화를 기다리지 않는다. 정전은 시험하지 않는다.
  db.pragma('synchronous = OFF')
  migrate(db)
  clock = new FakeClock(1_800_000_000_000)
  ctx = { db, clock, lease: acquireLease(db, 'hub', 60_000, clock.now())! }
  auth = new Auth(ctx)
  Object.assign(argon, { fake: true, calls: 0, running: 0, peak: 0 })
  secret = newEnrolment('me').secret
  await auth.createUser('me', PASSWORD, secret, code())
  // 만들 때 쓴 코드의 칸은 지난다.
  clock.advance(60_000)
  argon.calls = 0
})

afterEach(() => {
  db.close()
  rmSync(tmp, { recursive: true, force: true })
})

const code = (offset = 0, of = secret) => totpCode(base32Decode(of), stepAt(clock.now()) + offset)
/** 앞뒤 1칸 어느 것과도 맞지 않는 코드 */
const wrongCode = () => ['000000', '111111', '222222', '333333'].find((c) => ![-1, 0, 1].some((o) => code(o) === c))!
const login = (over: Partial<Parameters<Auth['login']>[0]> = {}) =>
  auth.login({ name: 'me', password: PASSWORD, code: code(), ip: '10.0.0.1', ...over })
const failed = (over: Partial<Parameters<Auth['login']>[0]> = {}) => login({ password: 'not the password', ...over })
const events = (type: string) =>
  eventsAfter(db, 0).filter((e) => e.type === type).map((e) => JSON.parse(e.payload!) as Record<string, unknown>)
const count = (table: 'users' | 'auth_sessions') => db.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()

describe('비밀번호', () => {
  test('Argon2id로 해시하고 맞는 비밀번호만 받는다', async () => {
    argon.fake = false
    const hash = await hashPassword(PASSWORD)
    expect(hash).toMatch(/^\$argon2id\$v=19\$m=65536,t=3,p=4\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/)
    expect(await verifyPassword(PASSWORD, hash)).toBe(true)
    expect(await verifyPassword(`${PASSWORD} `, hash)).toBe(false)
    expect(await hashPassword(PASSWORD)).not.toBe(hash)
  })

  test('읽을 수 없는 해시는 틀린 비밀번호가 아니라 오류다', async () => {
    await expect(verifyPassword(PASSWORD, 'plain')).rejects.toThrow(/해시/)
  })
})

describe('TOTP', () => {
  const seed = Buffer.from('12345678901234567890')
  // RFC 6238 부록 B의 SHA-1 값의 마지막 6자리
  test.each([
    [59, '287082'], [1111111109, '081804'], [1111111111, '050471'],
    [1234567890, '005924'], [2000000000, '279037'], [20000000000, '353130'],
  ])('%i초의 코드', (seconds, expected) => {
    expect(totpCode(seed, stepAt(seconds * 1000))).toBe(expected)
  })

  test('앞뒤 1칸은 받고 2칸은 거부하며, 쓴 칸과 그 앞은 거부한다', () => {
    const now = 1_111_111_111_000
    const step = stepAt(now)
    for (const offset of [-1, 0, 1]) expect(matchTotp(seed, totpCode(seed, step + offset), now, 0)).toBe(step + offset)
    for (const offset of [-2, 2]) expect(matchTotp(seed, totpCode(seed, step + offset), now, 0)).toBeUndefined()
    expect(matchTotp(seed, totpCode(seed, step), now, step)).toBeUndefined()
    expect(matchTotp(seed, totpCode(seed, step - 1), now, step)).toBeUndefined()
    expect(matchTotp(seed, totpCode(seed, step + 1), now, step)).toBe(step + 1)
    for (const bad of ['', '05047', '0504710', 'abcdef', '05047１']) expect(matchTotp(seed, bad, now, 0)).toBeUndefined()
  })

  test('새 비밀값은 20바이트의 base32이고 주소에 프로젝트 이름이 들어간다', () => {
    const made = newEnrolment('준서 김')
    expect(made.secret).toMatch(/^[A-Z2-7]{32}$/)
    expect(base32Decode(made.secret)).toHaveLength(20)
    expect(newEnrolment('준서 김').secret).not.toBe(made.secret)
    const url = new URL(made.otpauthUrl)
    expect(made.otpauthUrl).not.toContain(' ')
    expect(decodeURIComponent(url.pathname)).toBe('/나의 업무 자동화 구축:준서 김')
    expect(url.searchParams.get('issuer')).toBe('나의 업무 자동화 구축')
    expect(url.searchParams.get('secret')).toBe(made.secret)
    expect(base32Decode('GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ')).toEqual(seed)
  })
})

describe('사용자 저장', () => {
  test('코드, 비밀번호, 이름이 맞지 않으면 아무것도 저장하지 않는다', async () => {
    const other = newEnrolment('you').secret
    const good = () => code(0, other)
    const wrong = ['000000', '111111', '222222', '333333'].find((c) => ![-1, 0, 1].some((o) => code(o, other) === c))!
    await expect(auth.createUser('you', PASSWORD, other, wrong)).rejects.toThrow(Refused)
    await expect(auth.createUser('you', 'short pass!', other, good())).rejects.toThrow(/12자/)
    for (const name of ['', ' you', 'a\nb', 'x'.repeat(101)]) {
      await expect(auth.createUser(name, PASSWORD, other, good())).rejects.toThrow(Refused)
    }
    await expect(auth.createUser('me', PASSWORD, other, good())).rejects.toThrow(/이미 있는/)
    await expect(auth.resetUser('nobody', PASSWORD, other, good())).rejects.toThrow(NotFound)
    expect(count('users')).toBe(1)
    expect((await login()).ok).toBe(true)
  })

  test('확인에 쓴 코드로는 로그인하지 못한다', async () => {
    const other = newEnrolment('you').secret
    const used = code(0, other)
    await auth.createUser('you', PASSWORD, other, used)
    expect(await login({ name: 'you', code: used })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('다시 정하면 모든 로그인이 끊기고 새 값만 받는다', async () => {
    const first = await login()
    clock.advance(60_000)
    const next = newEnrolment('me').secret
    await auth.resetUser('me', 'another long password', next, code(0, next))
    expect(auth.check(first.ok ? first.cookie : '')).toBeUndefined()
    clock.advance(60_000)
    expect((await login({ code: code(0, next) })).ok).toBe(false)
    expect((await login({ password: 'another long password', code: code(0, next) })).ok).toBe(true)
  })
})

describe('로그인과 세션', () => {
  test('로그인하면 14일짜리 세션이 생기고 쿠키 원문은 저장하지 않는다', async () => {
    const result = await login()
    if (!result.ok) throw new Error(result.reason)
    expect(result.expiresAt).toBe(clock.now() + 14 * 24 * 3600_000)
    expect(Buffer.from(result.cookie, 'base64url')).toHaveLength(32)
    const session = auth.check(result.cookie)!
    expect(session).toMatchObject({ name: 'me', expiresAt: result.expiresAt })
    const stored = ['users', 'auth_sessions', 'events'].map((t) => JSON.stringify(db.prepare(`SELECT * FROM ${t}`).all())).join()
    expect(stored).not.toContain(result.cookie)
    expect(stored).not.toContain(PASSWORD)
    expect(db.prepare('SELECT secret_hash FROM auth_sessions').pluck().get())
      .toBe(createHash('sha256').update(result.cookie).digest('hex'))
    for (const bad of [undefined, '', 'nope', session.sessionId]) expect(auth.check(bad)).toBeUndefined()
    clock.advance(14 * 24 * 3600_000 - 1)
    expect(auth.check(result.cookie)).toBeDefined()
    clock.advance(1)
    expect(auth.check(result.cookie)).toBeUndefined()
  })

  test('로그아웃하면 그 세션만 끊긴다', async () => {
    const a = await login()
    clock.advance(30_000)
    const b = await login()
    if (!a.ok || !b.ok) throw new Error('로그인 실패')
    auth.logout(auth.check(a.cookie)!.sessionId)
    expect(auth.check(a.cookie)).toBeUndefined()
    expect(auth.check(b.cookie)).toBeDefined()
    expect(events('auth.logged_out')).toHaveLength(1)
  })

  test('기한이 지났거나 끊은 로그인만 지운다', async () => {
    const [old, out, kept] = [await login(), (clock.advance(30_000), await login()), (clock.advance(30_000), await login())]
    if (!old.ok || !out.ok || !kept.ok) throw new Error('로그인 실패')
    auth.logout(auth.check(out.cookie)!.sessionId)
    db.prepare('UPDATE auth_sessions SET expires_at = ? WHERE id = ?').run(clock.now(), auth.check(old.cookie)!.sessionId)
    auth.deleteEnded()
    expect(count('auth_sessions')).toBe(1)
    expect(auth.check(kept.cookie)).toBeDefined()
  })

  test('같은 코드로 동시에 두 번 보내면 세션은 하나다', async () => {
    const results = await Promise.all([login(), login({ ip: '10.0.0.2' })])
    expect(results.map((r) => r.ok).sort()).toEqual([false, true])
    expect(count('auth_sessions')).toBe(1)
  })

  test('무엇이 틀렸든 답이 같고 Argon2를 한 번 계산하며, 이벤트에는 IP와 이름만 남는다', async () => {
    const cases = [{ name: 'nobody' }, { password: 'not the password' }, { code: wrongCode() }]
    for (const over of cases) {
      argon.calls = 0
      expect(await login(over)).toEqual({ ok: false, reason: 'invalid' })
      expect(argon.calls).toBe(1)
    }
    expect(events('auth.login_failed')).toEqual([
      { ip: '10.0.0.1' },
      { ip: '10.0.0.1', name: 'me' },
      { ip: '10.0.0.1', name: 'me' },
    ])
    expect(count('auth_sessions')).toBe(0)
  })

  test('이름 칸에 잘못 넣은 비밀번호는 이벤트에 남지 않는다', async () => {
    for (let i = 0; i < 6; i++) await login({ name: PASSWORD, password: 'me' })
    expect(events('auth.login_failed')).toHaveLength(5)
    expect(events('auth.login_limited')).toEqual([{ ip: '10.0.0.1' }])
    expect(JSON.stringify(db.prepare('SELECT * FROM events').all())).not.toContain(PASSWORD)
  })
})

describe('시도 제한', () => {
  test('같은 IP의 6번째는 계산 없이 막고, 15분이 지나면 푼다', async () => {
    for (let i = 0; i < 4; i++) await failed()
    await login({ code: wrongCode() })
    argon.calls = 0
    expect(await login()).toEqual({ ok: false, reason: 'limited', retryAfterSec: 900 })
    expect(argon.calls).toBe(0)
    expect((await failed({ ip: '10.0.0.2' })).ok).toBe(false)
    expect(argon.calls).toBe(1)
    clock.advance(WINDOW - 1)
    expect(await login()).toEqual({ ok: false, reason: 'limited', retryAfterSec: 1 })
    clock.advance(1)
    expect((await login()).ok).toBe(true)
  })

  test('성공하면 그 IP의 횟수를 지운다', async () => {
    for (let i = 0; i < 4; i++) await failed()
    expect((await login()).ok).toBe(true)
    for (let i = 0; i < 5; i++) expect(await failed()).toEqual({ ok: false, reason: 'invalid' })
    expect(await failed()).toMatchObject({ reason: 'limited' })
  })

  test('같은 계정의 21번째는 어느 IP든 막고, 성공은 세지 않으며, 로그인한 기기는 그대로다', async () => {
    const mine = await login()
    clock.advance(30_000)
    for (let i = 0; i < 20; i++) expect(await failed({ ip: `10.1.0.${i}` })).toEqual({ ok: false, reason: 'invalid' })
    argon.calls = 0
    expect(await login({ ip: '10.2.0.1' })).toMatchObject({ reason: 'limited' })
    expect(argon.calls).toBe(0)
    expect(auth.check(mine.ok ? mine.cookie : '')).toBeDefined()
    clock.advance(WINDOW)
    expect((await login({ ip: '10.2.0.1' })).ok).toBe(true)
  })

  test('없는 이름도 똑같이 막아 이름이 있는지 알 수 없다', async () => {
    for (let i = 0; i < 20; i++) await failed({ name: 'nobody', ip: `10.1.0.${i}` })
    expect(await failed({ name: 'nobody', ip: '10.2.0.1' })).toMatchObject({ reason: 'limited' })
  })

  test('막힌 시도는 실패와 다른 이벤트로 15분에 한 번만 남긴다', async () => {
    for (let i = 0; i < 5; i++) await failed()
    for (let i = 0; i < 10; i++) await failed()
    expect(events('auth.login_failed')).toHaveLength(5)
    expect(events('auth.login_limited')).toEqual([{ ip: '10.0.0.1', name: 'me' }])
    clock.advance(WINDOW - 1)
    for (let i = 0; i < 6; i++) await failed({ ip: '10.0.0.3' })
    expect(events('auth.login_limited')).toHaveLength(1)
    clock.advance(1)
    await failed({ ip: '10.0.0.3' })
    expect(events('auth.login_limited')).toHaveLength(2)
    expect(events('auth.login_failed')).toHaveLength(10)
  })

  test('이름과 /64를 바꿔 가며 틀려도 15분에 100건만 남기고, 그 뒤는 한 번만 알린다', async () => {
    let n = 0
    const wrong = async (times: number) => {
      for (let i = 0; i < times; i++, n++) {
        expect(await failed({ ip: `2001:db8:${n.toString(16)}::1`, name: `n${n}` })).toEqual({ ok: false, reason: 'invalid' })
      }
    }
    const rows = () => [events('auth.login_failed').length, events('auth.login_failed_many').length]
    await wrong(60)
    clock.advance(WINDOW / 2)
    await wrong(90)
    expect(rows()).toEqual([100, 1])
    expect(events('auth.login_failed_many')).toEqual([{ limit: 100 }])
    // 앞의 60건만 15분이 지났다. 어느 15분을 잡아도 100건이다.
    clock.advance(WINDOW / 2)
    await wrong(70)
    expect(rows()).toEqual([160, 1])
    clock.advance(WINDOW)
    await wrong(101)
    expect(rows()).toEqual([260, 2])
  })

  /** 5번 틀린 뒤의 다음 시도 */
  const sixth = async (ips: string[]) => {
    for (const ip of ips.slice(0, 5)) expect(await failed({ ip })).toEqual({ ok: false, reason: 'invalid' })
    return failed({ ip: ips[5]! })
  }

  test('IPv6는 /64 안에서 주소를 바꿔도 같은 곳으로 세고, 이벤트에는 전체 주소를 남긴다', async () => {
    const ips = [
      '2001:db8:1:2::1', '2001:DB8:1:2::2', '2001:0db8:0001:0002:0000:0000:0000:0003',
      '2001:db8:1:2:ffff:ffff:ffff:ffff', '2001:db8:1:2::5%eth0', '2001:db8:1:2:a:0:1.2.3.4',
    ]
    expect(await sixth(ips)).toMatchObject({ reason: 'limited' })
    expect(events('auth.login_failed').map((e) => e.ip)).toEqual(ips.slice(0, 5))
    expect(events('auth.login_limited').map((e) => e.ip)).toEqual([ips[5]])
    // 다른 /64
    expect(await failed({ ip: '2001:db8:1:3::1' })).toEqual({ ok: false, reason: 'invalid' })
    expect(await failed({ ip: '2001:db8::1' })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('::는 어디에 있어도 같은 /64다', async () => {
    expect(await sixth(['2001:db8::1', '2001:db8:0:0::2', '2001:db8::0:0:3', '2001:0DB8:0:0:1::', '2001:db8::', '2001:db8:0:0:9:9:9:9']))
      .toMatchObject({ reason: 'limited' })
  })

  test('IPv4를 담은 IPv6 주소는 그 IPv4로 센다', async () => {
    expect(await sixth(['192.0.2.7', '::ffff:192.0.2.7', '::FFFF:c000:207', '0:0:0:0:0:ffff:192.0.2.7', '::ffff:c000:0207', '192.0.2.7']))
      .toMatchObject({ reason: 'limited' })
    // 다른 IPv4가 한 /64로 묶이지 않는다.
    expect(await failed({ ip: '::ffff:192.0.2.8' })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('주소로 읽을 수 없는 글자는 그대로 센다', async () => {
    expect(await sixth(Array(6).fill('unix:socket'))).toMatchObject({ reason: 'limited' })
    for (const ip of ['unix:other', '2001:db8:::1', '']) expect(await failed({ ip })).toEqual({ ok: false, reason: 'invalid' })
  })

  test('이름은 글자 수로 잘라 센다. 긴 이모지 이름끼리 횟수를 나누지 않는다', async () => {
    const name = '\u{1F600}'.repeat(60)
    for (let i = 0; i < 20; i++) await failed({ name: `${name}a`, ip: `10.1.0.${i}` })
    expect(await failed({ name: `${name}a`, ip: '10.2.0.1' })).toMatchObject({ reason: 'limited' })
    expect(await failed({ name: `${name}b`, ip: '10.2.0.2' })).toEqual({ ok: false, reason: 'invalid' })
  })

  // 계정은 앞선 실패 15번을 두고 시작한다. 남은 5번이 대기열 상한(20)과 달라야 늦게 센 것이 드러난다.
  test.each([
    ['한 IP', 0, 5, (i: number) => ({ ip: '10.0.0.1', name: `n${i}` })],
    ['한 계정', 15, 5, (i: number) => ({ ip: `10.3.0.${i}`, name: 'me' })],
    ['모두 다른 IP와 이름(대기열 상한)', 0, 20, (i: number) => ({ ip: `10.3.0.${i}`, name: `n${i}` })],
  ])('동시에 100개를 보내도 하나씩만 계산하고 제한을 넘지 않는다: %s', async (_label, before, limit, who) => {
    for (let i = 0; i < before; i++) await failed({ ip: `10.4.0.${i}` })
    Object.assign(argon, { calls: 0, peak: 0 })
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => failed(who(i))))
    expect(argon.calls).toBe(limit)
    expect(argon.peak).toBe(1)
    expect(results.filter((r) => !r.ok && r.reason === 'invalid')).toHaveLength(limit)
    expect(results.every((r) => r.ok || r.reason === 'invalid' || r.retryAfterSec! > 0)).toBe(true)
    expect(events('auth.login_failed')).toHaveLength(before + limit)
    expect(events('auth.login_limited')).toHaveLength(1)
    // 대기열이 비면 다시 받는다.
    expect(await failed({ ip: '10.9.0.1', name: 'later' })).toEqual({ ok: false, reason: 'invalid' })
  })
})
