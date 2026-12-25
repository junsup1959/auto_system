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

/** 모든 쓰기의 통로. 만료 시각은 보지 않고 holder와 번호만 확인한다. fn은 동기 함수여야 한다. */
export function writeTx<T>(ctx: Ctx, fn: () => T): T {
  const { db, lease } = ctx
  return immediate(db, () => {
    const held = db
      .prepare('SELECT 1 FROM leases WHERE name = ? AND holder = ? AND epoch = ?')
      .get(NAME, lease.holder, lease.epoch)
    if (!held) throw new LeaseLostError(lease)
    writing.add(db)
    try {
      // promise를 돌려주면 better-sqlite3가 TypeError를 던지고 되돌린다.
      return fn()
    } finally {
      writing.delete(db)
    }
  })
}

export function inWriteTx(db: Db): boolean {
  // SQLite가 오류 때문에 스스로 되돌렸을 수 있어 inTransaction도 확인한다.
  return writing.has(db) && db.inTransaction
}
