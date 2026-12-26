import { types } from 'node:util'
import type { Clock } from '@hub/protocol'
import type { Db } from './open.ts'

export interface Lease {
  holder: string
  epoch: number
}

export interface Ctx {
  db: Db
  lease: Lease
  clock: Clock
  /** writeTx가 커밋한 뒤 부른다. 동기 함수여야 한다. promise는 기다리지 않아 거부가 잡히지 않는다. */
  onCommit?: () => void
  /** 던질 수도, 이벤트로 남길 수도 없는 오류를 받는다. 없으면 stderr에 쓴다. */
  log?: (what: string, error: unknown) => void
}

export class LeaseLostError extends Error {
  constructor(lease: Lease) {
    super(`lease를 잃었습니다: ${lease.holder} (번호 ${lease.epoch})`)
    this.name = 'LeaseLostError'
  }
}

const NAME = 'hub'
const writing = new WeakSet<Db>()

/** IMMEDIATE로 시작해야 하므로 이미 열린 트랜잭션 안에서는 부를 수 없다. */
function immediate<T>(db: Db, fn: () => T): T {
  if (db.inTransaction) throw new Error('트랜잭션 안에서는 부를 수 없습니다')
  return db.transaction(fn).immediate()
}

/** 만료 전인 lease가 있는지. 마이그레이션 전의 DB에서도 읽기만 한다. */
export function leaseHeld(db: Db, now: number): boolean {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'leases'").get()
  return !!table && !!db.prepare('SELECT 1 FROM leases WHERE name = ? AND expires_at > ?').get(NAME, now)
}

/** 다른 holder의 lease가 만료 전이면 null. 얻을 때마다 번호가 오른다. */
export function acquireLease(db: Db, holder: string, ttlMs: number, now: number): Lease | null {
  return immediate(db, () => {
    const row = db.prepare('SELECT holder, epoch, expires_at FROM leases WHERE name = ?').get(NAME) as
      | { holder: string; epoch: number; expires_at: number }
      | undefined
    if (row && row.holder !== holder && now < row.expires_at) return null
    const epoch = (row?.epoch ?? 0) + 1
    db.prepare(
      `INSERT INTO leases (name, holder, epoch, expires_at) VALUES (?, ?, ?, ?)
       ON CONFLICT (name) DO UPDATE SET holder = excluded.holder, epoch = excluded.epoch, expires_at = excluded.expires_at`,
    ).run(NAME, holder, epoch, now + ttlMs)
    return { holder, epoch }
  })
}

/** 만료됐어도 다른 Hub가 가져가지 않았으면 갱신한다. */
export function renewLease(db: Db, lease: Lease, ttlMs: number, now: number): void {
  immediate(db, () => {
    const { changes } = db
      .prepare('UPDATE leases SET expires_at = ? WHERE name = ? AND holder = ? AND epoch = ?')
      .run(now + ttlMs, NAME, lease.holder, lease.epoch)
    if (changes === 0) throw new LeaseLostError(lease)
  })
}

/** 일을 마치면 만료시켜 다음 Hub가 기다리지 않게 한다. 다른 holder가 가져갔으면 아무것도 하지 않는다. */
export function releaseLease(db: Db, lease: Lease, now: number): void {
  immediate(db, () => {
    db.prepare('UPDATE leases SET expires_at = ? WHERE name = ? AND holder = ? AND epoch = ?')
      .run(now, NAME, lease.holder, lease.epoch)
  })
}

/** 쓸 것이 없는 곳에서 lease를 확인한다. 쓰기는 writeTx가 확인한다. */
export function assertLease({ db, lease }: Ctx): void {
  const held = db
    .prepare('SELECT 1 FROM leases WHERE name = ? AND holder = ? AND epoch = ?')
    .get(NAME, lease.holder, lease.epoch)
  if (!held) throw new LeaseLostError(lease)
}

/** promise를 돌려주는 함수는 타입에서 거부한다. */
// 항상 던지는 함수(never)는 받는다.
type Sync<F extends () => unknown> = F &
  ([ReturnType<F>] extends [never] ? unknown : ReturnType<F> extends PromiseLike<unknown> ? never : unknown)

/** 모든 쓰기의 통로. 만료 시각은 보지 않고 holder와 번호만 확인한다. fn은 동기 함수여야 한다. */
export function writeTx<F extends () => unknown>(ctx: Ctx, fn: Sync<F>): ReturnType<F> {
  // await 뒤의 쓰기는 lease 확인 없이 커밋되므로 부르기 전에 거부한다.
  if (types.isAsyncFunction(fn)) throw new TypeError('writeTx에는 async 함수를 넘길 수 없습니다')
  const { db } = ctx
  const result = immediate(db, () => {
    assertLease(ctx)
    writing.add(db)
    try {
      // promise를 돌려주면 better-sqlite3가 TypeError를 던지고 되돌린다.
      return fn() as ReturnType<F>
    } finally {
      writing.delete(db)
    }
  })
  try {
    ctx.onCommit?.()
  } catch (error) {
    // 이미 커밋했으므로 던지면 부른 쪽이 실패로 안다. 이벤트로 남기면 그 쓰기가 다시 onCommit을 부른다.
    ;(ctx.log ?? console.error)('커밋 뒤의 알림에 실패했습니다', error)
  }
  return result
}

export function inWriteTx(db: Db): boolean {
  // SQLite가 오류 때문에 스스로 되돌렸을 수 있어 inTransaction도 확인한다.
  return writing.has(db) && db.inTransaction
}
