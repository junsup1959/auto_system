// 업무 토큰(9.2, 9.4). 원문은 .run/<업무 id>/의 파일에만, DB에는 해시만 둔다.
// 파일과 DB를 한 번에 바꿀 수 없으므로, 어긋나면 통하지 않는 쪽이 되고 다음 ensure가 맞춘다.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { hasAgentStep } from '@hub/protocol'
import { assertNotLink, resolveInside } from '../artifacts/store.ts'
import { appendEvent } from '../db/events.ts'
import { assertLease, type Ctx, LeaseLostError, writeTx } from '../db/lease.ts'
import { Refused } from '../errors.ts'
import { renameWaiting } from '../locked.ts'

/** bridge는 /session, hook은 /hooks만 연다. */
export type TokenKind = 'bridge' | 'hook'
const KINDS: readonly TokenKind[] = ['bridge', 'hook']

/** 토큰과 그 해시의 모양 */
const TOKEN = /^[0-9a-f]{64}$/
/** 읽을 것이 없다는 뜻의 오류. 나머지(잠김, 권한)는 잠깐일 수 있어 있던 토큰을 버리지 않는다. */
const MISSING = new Set(['ENOENT', 'ENOTDIR', 'EISDIR'])

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex')

export class WorkTokens {
  private readonly ctx: Ctx
  private readonly dir: string

  /** dir은 운영 폴더의 .run이다. */
  constructor(ctx: Ctx, dir: string) {
    this.ctx = ctx
    this.dir = resolve(dir)
  }

  folder(workId: string): string {
    return join(this.dir, workId)
  }

  /** 업무의 지금 상태에 맞춘다. 파일이 없거나 DB와 다른 토큰은 새로 만들고, 활성이나 일시정지가 아니면 폐기한다. */
  ensure(workId: string): void {
    this.during(workId, () => {})
  }

  /** Hub가 뜰 때 부른다. 하나가 실패해도 다른 업무는 한다. */
  ensureAll(): void {
    const { db, clock, log } = this.ctx
    const ids = db.prepare('SELECT id FROM works WHERE purged_at IS NULL ORDER BY id').pluck().all() as string[]
    for (const id of ids) {
      try {
        this.ensure(id)
      } catch (error) {
        if (error instanceof LeaseLostError) throw error
        ;(log ?? console.error)(`업무 토큰을 준비하지 못했습니다: ${id}`, error)
        const message = error instanceof Refused ? error.message : '업무 토큰을 준비하지 못했습니다'
        try {
          writeTx(this.ctx, () => appendEvent(db, { type: 'works.token_failed', workId: id, payload: { message } }, clock.now()))
        } catch (failure) {
          if (failure instanceof LeaseLostError) throw failure
          ;(log ?? console.error)(`업무 토큰의 실패를 이벤트로 남기지 못했습니다: ${id}`, failure)
        }
      }
    }
  }

  /**
   * 업무의 상태나 정의를 바꾸는 write와 토큰을 한 트랜잭션에서 맞춘다.
   * 토큰 파일을 저장하지 못하면 write도 되돌리고 Refused를 던진다. 토큰 없이 켜진 업무가 남지 않는다.
   */
  during(workId: string, write: () => void): void {
    let matching = false
    try {
      writeTx(this.ctx, () => {
        write()
        matching = true
        this.match(workId)
      })
    } catch (error) {
      // 파일만 바뀌고 DB는 되돌아갔을 수 있다.
      if (matching && !(error instanceof LeaseLostError)) this.afterFailure(workId)
      throw error
    }
    this.removeUnused(workId)
  }

  /** 토큰의 업무 id. 모르거나 폐기했거나 종류가 다르면 undefined */
  check(token: string, kind: TokenKind): string | undefined {
    return TOKEN.test(token) ? this.find(sha256(token), kind) : undefined
  }

  /** 이 업무에서 지금 통하는 토큰의 해시인가. 창을 열 때 받은 토큰을 값 없이 확인한다. */
  isLive(workId: string, kind: TokenKind, hash: string): boolean {
    return TOKEN.test(hash) && this.find(hash, kind) === workId
  }

  /** 해시(16진수 64자)의 업무 id. 켜졌거나 멈춘 업무의 폐기하지 않은 토큰만 본다. */
  private find(hash: string, kind: TokenKind): string | undefined {
    const given = Buffer.from(hash, 'hex')
    const rows = this.ctx.db
      .prepare(
        `SELECT t.token_hash AS hash, t.work_id AS workId FROM work_tokens t JOIN works w ON w.id = t.work_id
         WHERE t.kind = ? AND t.revoked_at IS NULL AND w.status IN ('active', 'paused') AND w.purged_at IS NULL`,
      )
      .all(kind) as { hash: string; workId: string }[]
    let found: string | undefined
    for (const { hash, workId } of rows) {
      const saved = Buffer.from(hash, 'hex')
      if (saved.length === given.length && timingSafeEqual(saved, given)) found = workId
    }
    return found
  }

  /** 켜져 있고 agent 단계가 있는데 토큰이 없거나 통하지 않는 업무. 세션을 열 수 없다. */
  missing(): string[] {
    const works = this.ctx.db
      .prepare(
        `SELECT w.id, v.definition FROM works w JOIN work_versions v ON v.work_id = w.id AND v.version = w.current_version
         WHERE w.status = 'active' AND w.purged_at IS NULL ORDER BY w.id`,
      )
      .all() as { id: string; definition: string }[]
    const usable = (workId: string, kind: TokenKind): boolean => {
      try {
        const hash = this.savedHash(workId, kind)
        return hash !== undefined && this.accepts(workId, kind, hash)
      } catch {
        return false
      }
    }
    return works.filter(({ id, definition }) => hasAgentStep(definition) && !KINDS.every((kind) => usable(id, kind))).map(({ id }) => id)
  }

  /**
   * issue는 있어야 하는 것, idle은 아직 필요 없는 것, none은 없어야 하는 것이다.
   * 한 번 만든 토큰은 정의에서 agent 단계가 없어져도 둔다. 앞 버전으로 도는 실행의 세션이 쓴다.
   */
  private wanted(workId: string): 'issue' | 'idle' | 'none' {
    const work = this.ctx.db
      .prepare(
        `SELECT w.status, w.purged_at, v.definition FROM works w
         JOIN work_versions v ON v.work_id = w.id AND v.version = w.current_version WHERE w.id = ?`,
      )
      .get(workId) as { status: string; purged_at: number | null; definition: string } | undefined
    if (!work || work.purged_at !== null || (work.status !== 'active' && work.status !== 'paused')) return 'none'
    // 폐기한 것도 센다. 저장하지 못해 폐기한 토큰은 다음에 다시 만들어야 한다.
    const issued = this.ctx.db.prepare('SELECT 1 FROM work_tokens WHERE work_id = ?').get(workId)
    return issued || (work.status === 'active' && hasAgentStep(work.definition)) ? 'issue' : 'idle'
  }

  private match(workId: string): void {
    const wanted = this.wanted(workId)
    if (wanted === 'idle') return
    if (wanted === 'none') {
      // 행이 없어야 다시 켤 때 토큰이 있던 업무로 보지 않는다. 파일은 읽지 않으므로 파일 때문에 실패하지 않는다.
      this.ctx.db.prepare('DELETE FROM work_tokens WHERE work_id = ?').run(workId)
      return
    }
    for (const kind of KINDS) {
      let hash = this.savedHash(workId, kind)
      if (hash === undefined || !this.accepts(workId, kind, hash)) {
        hash = sha256(this.writeNew(workId, kind))
        this.ctx.db
          .prepare('INSERT INTO work_tokens (token_hash, work_id, kind, issued_at) VALUES (?, ?, ?, ?)')
          .run(hash, workId, kind, this.ctx.clock.now())
      }
      this.revokeOthers(workId, kind, hash)
    }
  }

  private accepts(workId: string, kind: TokenKind, hash: string): boolean {
    return this.ctx.db
      .prepare('SELECT 1 FROM work_tokens WHERE token_hash = ? AND work_id = ? AND kind = ? AND revoked_at IS NULL')
      .get(hash, workId, kind) !== undefined
  }

  /** keep만 통하게 둔다. */
  private revokeOthers(workId: string, kind: TokenKind, keep = ''): void {
    this.ctx.db
      .prepare('UPDATE work_tokens SET revoked_at = ? WHERE work_id = ? AND kind = ? AND revoked_at IS NULL AND token_hash <> ?')
      .run(this.ctx.clock.now(), workId, kind, keep)
  }

  /** 아무도 읽을 수 없게 된 토큰이 통하지 않게 한다. 여기서 또 실패해도 먼저 난 오류를 알리는 것이 중요하다. */
  private afterFailure(workId: string): void {
    // 하나를 읽지 못해도 다른 것은 폐기한다.
    for (const kind of KINDS) {
      this.attempt(`업무 토큰을 확인하지 못해 그대로 둡니다: ${workId} ${kind}`, () => {
        const hash = this.savedHash(workId, kind)
        writeTx(this.ctx, () => this.revokeOthers(workId, kind, hash))
      })
    }
    this.removeUnused(workId)
  }

  /** 실패하면 남기기만 한다. DB를 닫았으면 Hub가 꺼진 것과 같아 남기지 않는다. 다음 Hub가 맞춘다. */
  private attempt(what: string, act: () => void): void {
    try {
      act()
    } catch (error) {
      if (this.ctx.db.open) (this.ctx.log ?? console.error)(what, error)
    }
  }

  /** 폐기한 토큰의 파일을 지운다. 이미 통하지 않으므로 실패해도 남기기만 한다. Hub가 뜰 때 다시 지운다. */
  private removeUnused(workId: string): void {
    for (const kind of KINDS) {
      this.attempt(`폐기한 업무 토큰의 파일을 지우지 못했습니다: ${workId} ${kind}`, () => {
        if (this.wanted(workId) !== 'none') return
        // 커밋한 뒤 다른 Hub가 이어받아 새로 만들었을 수 있다.
        assertLease(this.ctx)
        const file = this.file(workId, kind)
        for (const path of [file, `${file}.tmp`]) rmSync(path, { force: true })
      })
    }
  }

  private file(workId: string, kind: TokenKind): string {
    // 링크면 다른 업무나 다른 곳의 파일을 쓰거나 지우게 된다.
    assertNotLink(this.dir)
    assertNotLink(this.folder(workId))
    return resolveInside(this.dir, `${workId}/${kind}.token`)
  }

  /** 파일이 없으면 undefined, 읽지 못하면 Refused */
  private savedHash(workId: string, kind: TokenKind): string | undefined {
    try {
      return sha256(readFileSync(this.file(workId, kind), 'utf8'))
    } catch (error) {
      if (MISSING.has((error as NodeJS.ErrnoException).code ?? '')) return undefined
      throw this.failure(workId, '읽을', error)
    }
  }

  /** 트랜잭션 안에서만 부른다. 쓰는 Hub가 하나라서 임시 이름이 겹치지 않는다. */
  private writeNew(workId: string, kind: TokenKind): string {
    const token = randomBytes(32).toString('hex')
    try {
      const file = this.file(workId, kind)
      const temp = `${file}.tmp`
      mkdirSync(this.folder(workId), { recursive: true })
      try {
        // 남아 있던 것이 링크여도 따라가서 쓰지 않는다.
        rmSync(temp, { force: true })
        writeFileSync(temp, token, { flag: 'wx', mode: 0o600 })
        renameWaiting(temp, file)
      } catch (error) {
        try {
          rmSync(temp, { force: true })
        } catch {
          // 저장하지 못한 이유가 더 중요하다. DB에 없는 토큰이라 남아도 통하지 않는다.
        }
        throw error
      }
    } catch (error) {
      throw this.failure(workId, '저장할', error)
    }
    return token
  }

  private failure(workId: string, what: string, error: unknown): Refused {
    if (error instanceof Refused) return error
    const { code } = error as NodeJS.ErrnoException
    return new Refused(`업무 토큰 파일을 ${what} 수 없습니다${code ? ` [${code}]` : ''}: ${this.folder(workId)}`, { cause: error })
  }
}
