import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { appendEvent, eventsAfter } from '../src/db/events.ts'
import { acquireLease, type Ctx, LeaseLostError, renewLease, writeTx } from '../src/db/lease.ts'
import { migrate } from '../src/db/migrate.ts'
import { type Db, openDb } from '../src/db/open.ts'
import { FakeClock } from './fakes.ts'

let tmp: string
let db: Db
let other: Db
let clock: FakeClock

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub-lease-'))
  db = openDb(join(tmp, 'hub.db'))
  migrate(db)
  // 같은 DB를 쓰는 다른 Hub
  other = openDb(join(tmp, 'hub.db'))
  clock = new FakeClock()
})

afterEach(() => {
  db.close()
  other.close()
  rmSync(tmp, { recursive: true, force: true })
})

const ctxFor = (holder: string, conn: Db = db): Ctx => ({
  db: conn,
  lease: acquireLease(conn, holder, 10_000, clock.now())!,
  clock,
})
const eventCount = () => eventsAfter(db, 0).length
const write = (ctx: Ctx) => writeTx(ctx, () => appendEvent(ctx.db, { type: 'x' }, ctx.clock.now()))
const row = () => db.prepare('SELECT * FROM leases').all()

test('유효한 lease는 다른 Hub가 가져갈 수 없고, 만료되면 번호가 오른다', () => {
  expect(acquireLease(db, 'a', 10_000, 0)).toEqual({ holder: 'a', epoch: 1 })
  expect(acquireLease(other, 'b', 10_000, 9_999)).toBeNull()
  expect(row()).toEqual([{ name: 'hub', holder: 'a', epoch: 1, expires_at: 10_000 }])
  expect(acquireLease(other, 'b', 10_000, 10_000)).toEqual({ holder: 'b', epoch: 2 })
  expect(row()).toEqual([{ name: 'hub', holder: 'b', epoch: 2, expires_at: 20_000 }])
})

test('가진 Hub가 다시 얻으면 번호가 올라 이전 lease의 쓰기를 거부한다', () => {
  const before = ctxFor('a')
  const after = ctxFor('a')
  expect(after.lease).toEqual({ holder: 'a', epoch: 2 })
  expect(() => write(before)).toThrow(LeaseLostError)
  expect(() => renewLease(db, before.lease, 10_000, 0)).toThrow(LeaseLostError)
  write(after)
  expect(eventCount()).toBe(1)
})

test('갱신하면 만료가 늦춰지고, 만료된 뒤에도 가져간 Hub가 없으면 갱신된다', () => {
  const { lease } = ctxFor('a')
  renewLease(db, lease, 10_000, 5_000)
  expect(acquireLease(other, 'b', 10_000, 14_999)).toBeNull()
  renewLease(db, lease, 10_000, 8 * 3600_000)
  expect(row()).toEqual([{ name: 'hub', holder: 'a', epoch: 1, expires_at: 8 * 3600_000 + 10_000 }])
})

test('lease를 잃은 Hub의 쓰기를 거부하고 아무것도 남기지 않는다', () => {
  const a = ctxFor('a')
  write(a)
  clock.advance(10_000)
  ctxFor('b', other)
  const before = eventCount()
  const fn = vi.fn(() => appendEvent(a.db, { type: 'late' }, clock.now()))
  expect(() => writeTx(a, fn)).toThrow(LeaseLostError)
  expect(fn).not.toHaveBeenCalled()
  expect(eventCount()).toBe(before)
  expect(() => renewLease(db, a.lease, 10_000, clock.now())).toThrow(LeaseLostError)
  expect(row()).toEqual([{ name: 'hub', holder: 'b', epoch: 2, expires_at: 20_000 }])
})

test('lease 행이 없으면 쓰지 않는다', () => {
  const ctx: Ctx = { db, lease: { holder: 'a', epoch: 1 }, clock }
  expect(() => write(ctx)).toThrow(LeaseLostError)
  expect(eventCount()).toBe(0)
})

test('만료됐지만 아무도 가져가지 않았으면 계속 쓴다', () => {
  const ctx = ctxFor('a')
  clock.advance(8 * 3600_000)
  expect(() => write(ctx)).not.toThrow()
  expect(eventCount()).toBe(1)
})

test('writeTx는 값을 돌려주고, 시작부터 다른 연결의 쓰기를 막는다', () => {
  const ctx = ctxFor('a')
  other.pragma('busy_timeout = 0')
  const result = writeTx(ctx, () => {
    expect(() => other.exec('BEGIN IMMEDIATE')).toThrow(/locked/)
    return 42
  })
  expect(result).toBe(42)
})

test('writeTx는 async 함수를 부르기 전에 거부한다', () => {
  const ctx = ctxFor('a')
  const called = vi.fn()
  expect(() =>
    // @ts-expect-error async 함수는 타입에서도 거부한다
    writeTx(ctx, async () => {
      called()
      appendEvent(db, { type: 'x' }, 0)
    }),
  ).toThrow(/async/)
  expect(called).not.toHaveBeenCalled()
  expect(eventCount()).toBe(0)
  write(ctx)
  expect(eventCount()).toBe(1)
})

test('writeTx는 promise를 돌려주는 함수를 거부하고 되돌린다', () => {
  const ctx = ctxFor('a')
  expect(() =>
    // @ts-expect-error promise를 돌려주는 함수는 타입에서 거부한다
    writeTx(ctx, () => {
      appendEvent(db, { type: 'x' }, 0)
      return Promise.resolve()
    }),
  ).toThrow(/promise/i)
  expect(eventCount()).toBe(0)
})

test('writeTx는 겹쳐 쓸 수 없고 바깥 쓰기도 취소된다', () => {
  const ctx = ctxFor('a')
  expect(() =>
    writeTx(ctx, () => {
      appendEvent(db, { type: 'outer' }, 0)
      write(ctx)
    }),
  ).toThrow(/트랜잭션 안에서/)
  expect(eventCount()).toBe(0)
})

test('이미 열린 트랜잭션 안에서는 lease를 얻거나 갱신하거나 쓸 수 없다', () => {
  const ctx = ctxFor('a')
  db.transaction(() => {
    expect(() => acquireLease(db, 'a', 10_000, 0)).toThrow(/트랜잭션 안에서/)
    expect(() => renewLease(db, ctx.lease, 10_000, 0)).toThrow(/트랜잭션 안에서/)
    expect(() => write(ctx)).toThrow(/트랜잭션 안에서/)
  })()
})
