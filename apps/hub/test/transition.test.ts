import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { eventsAfter } from '../src/db/events.ts'
import { acquireLease, type Ctx, LeaseLostError, writeTx } from '../src/db/lease.ts'
import { migrate } from '../src/db/migrate.ts'
import { type Db, openDb } from '../src/db/open.ts'
import { ForbiddenTransition, transition } from '../src/engine/transition.ts'
import { FakeClock } from './fakes.ts'

type Kind = Parameters<typeof transition>[1]

let tmp: string
let db: Db
let clock: FakeClock
let ctx: Ctx

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'hub-transition-'))
  db = openDb(join(tmp, 'hub.db'))
  migrate(db)
  db.exec(`
    INSERT INTO works (id, project_id, type, lifetime, name, status, data_policy, current_version)
      VALUES ('w', 'p', 'document', 'once', '업무', 'draft', 'external_ok', 1);
    INSERT INTO runs (id, work_id, version, trigger_kind, status, created_at) VALUES ('r', 'w', 1, 'manual', 'queued', 1);
    INSERT INTO steps (id, run_id, step_key, kind, status) VALUES ('s', 'r', 'draft', 'agent', 'pending');
    INSERT INTO messages (id, work_id, run_id, step_id, kind, direction, body, state, created_at) VALUES ('m', 'w', 'r', 's', 'instruction', 'out', '본문', 'queued', 1);
    INSERT INTO approvals (id, work_id, run_id, step_id, kind, state, created_at) VALUES ('a', 'w', 'r', 's', 'step', 'pending', 1);
    INSERT INTO effects (key, run_id, action, target, state) VALUES ('e', 'r', 'file.publish', 't', 'planned');
    INSERT INTO sessions (work_id, status) VALUES ('w', 'offline');
  `)
  clock = new FakeClock(1000)
  ctx = { db, lease: acquireLease(db, 'a', 10_000, clock.now())!, clock }
})

afterEach(() => {
  db.close()
  rmSync(tmp, { recursive: true, force: true })
})

const target = {
  run: { table: 'runs', column: 'status', id: 'r', key: 'id' },
  step: { table: 'steps', column: 'status', id: 's', key: 'id' },
  work: { table: 'works', column: 'status', id: 'w', key: 'id' },
  message: { table: 'messages', column: 'state', id: 'm', key: 'id' },
  approval: { table: 'approvals', column: 'state', id: 'a', key: 'id' },
  effect: { table: 'effects', column: 'state', id: 'e', key: 'key' },
  session: { table: 'sessions', column: 'status', id: 'w', key: 'work_id' },
} as const

const setRaw = (kind: Kind, status: string) => {
  const t = target[kind]
  db.prepare(`UPDATE ${t.table} SET ${t.column} = ? WHERE ${t.key} = ?`).run(status, t.id)
}
const statusOf = (kind: Kind) => {
  const t = target[kind]
  return db.prepare(`SELECT ${t.column} FROM ${t.table} WHERE ${t.key} = ?`).pluck().get(t.id)
}
const columns = (kind: Kind, names: string) => {
  const t = target[kind]
  return db.prepare(`SELECT ${names} FROM ${t.table} WHERE id = ?`).get(t.id)
}
const tx = (fn: () => void) => writeTx(ctx, fn)
const move = (kind: Kind, to: string, why?: { reason?: string; data?: unknown }) =>
  tx(() => transition(ctx, kind, target[kind].id, to, why))
const events = () =>
  eventsAfter(db, 0).map((e) => ({ ...e, payload: JSON.parse(e.payload!) as unknown }))

// ARCHITECTURE.md 5장, 7장의 그림과 계획의 step, message 표를 따로 옮겨 적었다.
const expected: Record<Kind, Record<string, string>> = {
  run: {
    queued: 'running cancelled',
    running: 'waiting_approval waiting_input waiting_session waiting_work waiting_limit needs_check succeeded failed cancelled',
    waiting_approval: 'running needs_check cancelled',
    waiting_input: 'running cancelled',
    waiting_session: 'running cancelled',
    waiting_work: 'running cancelled',
    waiting_limit: 'running cancelled',
    needs_check: 'running failed cancelled',
    succeeded: '',
    failed: '',
    cancelled: '',
  },
  step: {
    pending: 'running cancelled',
    running: 'waiting succeeded failed needs_check cancelled',
    waiting: 'running succeeded failed needs_check cancelled',
    needs_check: 'running succeeded failed cancelled',
    succeeded: '',
    failed: '',
    cancelled: '',
  },
  work: {
    draft: 'active trashed',
    active: 'paused archived',
    paused: 'active archived',
    archived: 'active trashed',
    trashed: 'draft archived',
  },
  message: {
    queued: 'sent cancelled',
    sent: 'acked unconfirmed cancelled',
    unconfirmed: 'sent acked cancelled',
    acked: 'done cancelled',
    done: '',
    cancelled: '',
  },
  approval: {
    pending: 'approved changes_requested rejected invalidated',
    approved: '',
    changes_requested: '',
    rejected: '',
    invalidated: '',
  },
  effect: {
    planned: 'done failed needs_check',
    failed: 'planned',
    needs_check: 'done failed',
    done: '',
  },
  session: {
    offline: 'checking no_channel connected',
    checking: 'no_channel connected offline',
    no_channel: 'checking connected offline',
    connected: 'checking offline',
  },
}

const kinds = Object.keys(expected) as Kind[]

test.each(kinds)('%s: 전이 표에 있는 것만 허용한다', (kind) => {
  const states = [...Object.keys(expected[kind]), 'future_state']
  // 실행이 끝날 때 함께 닫히는 것은 아래에서 따로 본다.
  setRaw('step', 'succeeded')
  setRaw('message', 'done')
  setRaw('approval', 'approved')
  for (const from of states) {
    // 휴지통에서 복원하는 전이는 지우기 전 상태에 따라 다르다.
    const origins = kind === 'work' && from === 'trashed' ? ['draft', 'archived'] : [null]
    for (const origin of origins) {
      for (const to of states) {
        setRaw(kind, from)
        if (origin) db.prepare('UPDATE works SET trashed_from = ?').run(origin)
        let allowed = (expected[kind][from]?.split(' ') ?? []).includes(to)
        if (from === 'future_state') allowed = (kind === 'run' || kind === 'step' || kind === 'effect') && to === 'needs_check'
        // 세션의 상태는 지금 연결로 덮어쓴다.
        if (from === 'future_state' && kind === 'session') allowed = to !== 'future_state'
        if (origin) allowed = to === origin
        const label = `${kind}: ${from}(${origin}) -> ${to}`
        const before = events().length
        if (allowed) {
          expect(() => move(kind, to), label).not.toThrow()
          expect(statusOf(kind), label).toBe(to)
          expect(events(), label).toHaveLength(before + 1)
        } else {
          expect(() => move(kind, to), label).toThrow(ForbiddenTransition)
          expect(statusOf(kind), label).toBe(from)
          expect(events(), label).toHaveLength(before)
        }
      }
    }
  }
})

test.each([['failed', 'cancelled'], ['cancelled', 'cancelled'], ['succeeded', 'queued']])(
  '실행이 %s로 끝나면 끝나지 않은 메시지는 %s가 된다',
  (to, state) => {
    setRaw('run', 'running')
    move('run', to)
    expect(statusOf('message')).toBe(state)
  },
)

test.each([['failed', 'invalidated'], ['cancelled', 'invalidated'], ['needs_check', 'invalidated'], ['succeeded', 'pending']])(
  '실행이 %s가 되면 기다리던 승인은 %s가 된다',
  (to, state) => {
    setRaw('run', 'running')
    move('run', to)
    expect(statusOf('approval')).toBe(state)
  },
)

test.each(['pending', 'running', 'waiting', 'needs_check', 'future_state'])(
  '실행이 실패나 취소로 끝나면 %s 단계도 취소한다',
  (from) => {
    for (const to of ['failed', 'cancelled']) {
      setRaw('step', from)
      setRaw('run', 'running')
      move('run', to, { reason: '이유' })
      expect(statusOf('step')).toBe('cancelled')
      expect(events().filter((e) => e.type === 'step.status').at(-1)!.payload).toMatchObject({ to: 'cancelled', reason: '이유' })
    }
  },
)

test.each([['succeeded', 'pending'], ['needs_check', 'pending']])('실행이 %s가 되면 단계는 그대로다', (to, state) => {
  setRaw('run', 'running')
  move('run', to)
  expect(statusOf('step')).toBe(state)
})

test('이미 끝난 단계는 실행이 끝나도 그대로다', () => {
  setRaw('run', 'running')
  setRaw('step', 'failed')
  move('run', 'failed')
  expect(statusOf('step')).toBe('failed')
})

test('승인을 기다리던 실행이 needs_check가 되면 승인은 invalidated가 된다', () => {
  setRaw('run', 'waiting_approval')
  move('run', 'needs_check')
  expect(statusOf('approval')).toBe('invalidated')
})

test('상태와 이벤트가 함께 저장되거나 함께 취소된다', () => {
  expect(() =>
    writeTx(ctx, () => {
      transition(ctx, 'run', 'r', 'running')
      throw new Error('x')
    }),
  ).toThrow('x')
  expect(statusOf('run')).toBe('queued')
  expect(columns('run', 'started_at')).toEqual({ started_at: null })
  expect(events()).toHaveLength(0)
})

test('이벤트 기록에 실패하면 오류를 잡아도 상태만 바뀌지 않는다', () => {
  tx(() => {
    expect(() => transition(ctx, 'run', 'r', 'running', { data: 1n })).toThrow(TypeError)
  })
  expect(statusOf('run')).toBe('queued')
  expect(events()).toHaveLength(0)
})

test('이벤트에 종류, 업무, 실행, 전후 상태와 이유를 남긴다', () => {
  move('run', 'running', { reason: '시작', data: { n: 1 } })
  move('step', 'running')
  move('message', 'sent')
  move('work', 'active')
  expect(events()).toMatchObject([
    { type: 'run.status', work_id: 'w', run_id: 'r', created_at: 1000 },
    { type: 'step.status', work_id: 'w', run_id: 'r' },
    { type: 'message.status', work_id: 'w', run_id: 'r' },
    { type: 'work.status', work_id: 'w', run_id: null },
  ])
  expect(events()[0]!.payload).toEqual({ id: 'r', from: 'queued', to: 'running', reason: '시작', data: { n: 1 } })
  expect(events()[1]!.payload).toEqual({ id: 's', from: 'pending', to: 'running' })
})

test('실행에 속하지 않은 메시지의 이벤트에는 실행이 없다', () => {
  db.exec('UPDATE messages SET run_id = NULL, step_id = NULL')
  move('message', 'sent')
  expect(events()).toMatchObject([{ work_id: 'w', run_id: null }])
})

test('트랜잭션 밖의 전이를 거부한다', () => {
  expect(() => transition(ctx, 'run', 'r', 'running')).toThrow(/writeTx/)
  expect(() => db.transaction(() => transition(ctx, 'run', 'r', 'running'))()).toThrow(/writeTx/)
  expect(statusOf('run')).toBe('queued')
})

test('다른 DB의 writeTx 안에서는 전이할 수 없다', () => {
  const second = openDb(join(tmp, 'second.db'))
  migrate(second)
  const secondCtx: Ctx = { db: second, lease: acquireLease(second, 'a', 10_000, 0)!, clock }
  expect(() => writeTx(secondCtx, () => db.transaction(() => transition(ctx, 'run', 'r', 'running'))())).toThrow(/writeTx/)
  second.close()
  expect(statusOf('run')).toBe('queued')
})

test('writeTx가 끝나거나 실패한 뒤에는 전이할 수 없다', () => {
  expect(() => tx(() => { throw new Error('x') })).toThrow('x')
  db.exec('BEGIN')
  expect(() => transition(ctx, 'run', 'r', 'running')).toThrow(/writeTx/)
  db.exec('ROLLBACK')
})

test('없는 행은 오류다', () => {
  for (const kind of kinds) {
    expect(() => tx(() => transition(ctx, kind, 'none', 'running'))).toThrow(/없습니다/)
  }
})

test('lease를 잃으면 전이도 거부한다', () => {
  acquireLease(db, 'b', 10_000, 100_000)
  expect(() => move('run', 'running')).toThrow(LeaseLostError)
  expect(statusOf('run')).toBe('queued')
})

test.each(['run', 'step'] as const)('%s: 처음 시작한 시각과 끝난 시각을 남긴다', (kind) => {
  move(kind, 'running')
  clock.advance(5)
  move(kind, kind === 'run' ? 'waiting_input' : 'waiting')
  move(kind, 'running')
  expect(columns(kind, 'started_at, ended_at')).toEqual({ started_at: 1000, ended_at: null })
  clock.advance(5)
  move(kind, 'succeeded')
  expect(columns(kind, 'started_at, ended_at')).toEqual({ started_at: 1000, ended_at: 1010 })
})

test.each(['failed', 'cancelled'])('%s로 끝나도 끝난 시각을 남긴다', (to) => {
  setRaw('run', 'running')
  move('run', to)
  expect(columns('run', 'ended_at')).toEqual({ ended_at: 1000 })
})

test('휴지통에 넣으면 시각과 이전 상태를 남기고, 복원하면 지운다', () => {
  move('work', 'trashed')
  expect(columns('work', 'trashed_at, trashed_from')).toEqual({ trashed_at: 1000, trashed_from: 'draft' })
  move('work', 'draft')
  expect(columns('work', 'trashed_at, trashed_from')).toEqual({ trashed_at: null, trashed_from: null })
})

test('초안에서 지운 업무는 보관 상태로 복원되지 않는다', () => {
  move('work', 'trashed')
  expect(() => move('work', 'archived')).toThrow(ForbiddenTransition)
  expect(statusOf('work')).toBe('trashed')
})

test('보낼 때마다 보낸 시각을 남긴다', () => {
  move('message', 'sent')
  expect(columns('message', 'sent_at')).toEqual({ sent_at: 1000 })
  move('message', 'unconfirmed')
  clock.advance(7)
  move('message', 'sent')
  expect(columns('message', 'sent_at')).toEqual({ sent_at: 1007 })
})

test('모르는 상태의 실행은 needs_check로만 갈 수 있다', () => {
  setRaw('run', 'future_state')
  expect(() => move('run', 'running')).toThrow(ForbiddenTransition)
  move('run', 'needs_check')
  expect(events()[0]!.payload).toEqual({ id: 'r', from: 'future_state', to: 'needs_check' })
})
