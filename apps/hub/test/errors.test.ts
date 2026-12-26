import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { writeTx } from '../src/db/lease.ts'
import { ForbiddenTransition } from '../src/engine/transition.ts'
import { NotFound, Refused } from '../src/errors.ts'
import { type Hub, setupHub } from './fakes.ts'

let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => {
  h.close()
  vi.restoreAllMocks()
})

const yaml = (id = 'w') => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: a, kind: script, run: a.py }
`
const files = { 'scripts/a.py': '1' }

const count = (sql: string) => h.db.prepare(sql).pluck().get() as number
const thrown = (fn: () => unknown): unknown => {
  try {
    fn()
  } catch (error) {
    return error
  }
  throw new Error('던지지 않았다')
}

test('같은 요청 id로 다시 시작하면 같은 실행이고 하나만 만든다', () => {
  h.register(yaml())
  const first = h.engine.startRun('w', { request: '요청', requestId: 'r1' })
  h.works.setStatus('w', 'paused')
  expect(h.engine.startRun('w', { request: '요청', requestId: 'r1' })).toBe(first)
  expect(count('SELECT COUNT(*) FROM runs')).toBe(1)
  expect(h.events('runs.created')).toHaveLength(1)
})

test('같은 요청 id를 다른 업무나 다른 요청에 쓰면 거절한다', () => {
  h.register(yaml())
  h.register(yaml('w2'))
  h.engine.startRun('w', { requestId: 'r1' })
  expect(() => h.engine.startRun('w2', { requestId: 'r1' })).toThrow(Refused)
  expect(() => h.engine.startRun('w', { request: '다른 것', requestId: 'r1' })).toThrow(Refused)
  expect(count('SELECT COUNT(*) FROM runs')).toBe(1)
})

test('없는 업무는 NotFound, 활성이 아닌 업무는 Refused다', () => {
  h.works.create(yaml(), files)
  expect(() => h.engine.startRun('없음', { requestId: 'r1' })).toThrow(NotFound)
  expect(() => h.engine.startRun('w', { requestId: 'r1' })).toThrow(Refused)
})

test('영구 삭제한 업무의 요청을 다시 보내면 NotFound이고, 요청 id는 남는다', async () => {
  h.register(yaml())
  const run = h.engine.startRun('w', { request: '요청', requestId: 'r1' })
  await h.engine.cancelRun(run, '그만')
  h.works.setStatus('w', 'archived')
  h.works.setStatus('w', 'trashed')
  await h.works.purge('w')
  expect(() => h.engine.startRun('w', { request: '요청', requestId: 'r1' })).toThrow(NotFound)
  expect(h.db.prepare('SELECT request, request_id FROM runs').get()).toEqual({ request: null, request_id: 'r1' })
  h.register(yaml('w2'))
  expect(() => h.engine.startRun('w2', { request: '요청', requestId: 'r1' })).toThrow(Refused)
})

test('지금 상태에서 할 수 없는 요청은 Refused다', async () => {
  const run = h.start(yaml(), files)
  expect(() => h.works.setStatus('w', 'archived')).toThrow(Refused)
  expect(() => h.works.create(yaml(), files)).toThrow(Refused)
  expect(() => h.works.restore('w')).toThrow(Refused)
  await expect(h.works.purge('w')).rejects.toThrow(Refused)
  expect(() => h.engine.resumeRun(run)).toThrow(Refused)
  await expect(h.engine.resolveStep(h.stepRow('a').id, 'succeeded')).rejects.toThrow(Refused)
  await h.engine.cancelRun(run, '그만')
  const again = await h.engine.cancelRun(run, '또').catch((error: unknown) => error)
  expect(again).toBeInstanceOf(ForbiddenTransition)
  expect(again).toBeInstanceOf(Refused)
})

test('없는 업무, 실행, 단계, 승인, 메시지, 버전은 NotFound다', async () => {
  h.register(yaml())
  const decision = { verdict: 'approve', artifactHash: 'x', by: 'me', via: 'web' } as const
  await expect(h.works.purge('없음')).rejects.toThrow(NotFound)
  expect(() => h.works.setStatus('없음', 'paused')).toThrow(NotFound)
  expect(() => h.works.revert('w', 9, 1)).toThrow(NotFound)
  await expect(h.engine.cancelRun('없음', '그만')).rejects.toThrow(NotFound)
  expect(() => h.engine.resumeRun('없음')).toThrow(NotFound)
  await expect(h.engine.resolveStep('없음', 'failed')).rejects.toThrow(NotFound)
  expect(() => h.engine.decide('없음', decision)).toThrow(NotFound)
  expect(() => h.engine.resend('없음')).toThrow(NotFound)
})

test('영구 삭제한 업무는 없는 업무다', async () => {
  h.works.create(yaml(), files)
  h.works.setStatus('w', 'trashed')
  await h.works.purge('w')
  expect(thrown(() => h.works.setStatus('w', 'active'))).toBeInstanceOf(NotFound)
})

test('onCommit은 커밋한 뒤에만 부른다', () => {
  const seen: unknown[] = []
  h.ctx.onCommit = () => void seen.push([h.db.inTransaction, count('SELECT COUNT(*) FROM projects')])
  const insert = () => h.db.prepare("INSERT INTO projects (id, name) VALUES (?, 'n')").run(randomUUID())
  writeTx(h.ctx, () => void insert())
  expect(seen).toEqual([[false, 2]])
  expect(() =>
    writeTx(h.ctx, () => {
      insert()
      throw new Error('되돌린다')
    }),
  ).toThrow('되돌린다')
  expect(seen).toHaveLength(1)
})

test('onCommit이 던져도 커밋한 쓰기의 결과를 돌려주고, 오류는 남긴다', () => {
  const logged = vi.spyOn(console, 'error').mockImplementation(() => {})
  const failure = new Error('알림 실패')
  h.ctx.onCommit = () => {
    throw failure
  }
  expect(writeTx(h.ctx, () => 7)).toBe(7)
  expect(logged).toHaveBeenCalledWith(expect.any(String), failure)
})

test('ctx.log가 있으면 커밋 뒤의 오류를 거기에만 남긴다', () => {
  const printed = vi.spyOn(console, 'error').mockImplementation(() => {})
  const failure = new Error('알림 실패')
  h.ctx.log = vi.fn()
  h.ctx.onCommit = () => {
    throw failure
  }
  writeTx(h.ctx, () => {})
  expect(h.ctx.log).toHaveBeenCalledExactlyOnceWith('커밋 뒤의 알림에 실패했습니다', failure)
  expect(printed).not.toHaveBeenCalled()
})
