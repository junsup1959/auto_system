import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { LeaseLostError } from '../src/db/lease.ts'
import { type Hub, setupHub } from './fakes.ts'

/** 새 버전의 Hub가 남긴 것을 이 버전이 읽지 못하는 경우(ARCHITECTURE.md 16.4) */
let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => h.close())

const work = (steps: string[], more = '') => `id: w
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
${more}
steps:
${steps.map((s) => `  - { ${s} }`).join('\n')}
`
const SCRIPT = 'id: a, kind: script, run: a.py'
const AGENT = 'id: a, kind: agent, goal: g'
const FUTURE = work(['id: a, kind: future_kind'])

const definition = () => h.db.prepare('SELECT definition FROM work_versions').pluck().get() as string
const define = (text: string) => h.db.prepare('UPDATE work_versions SET definition = ?').run(text)
const reason = () => h.events('run.status').at(-1).reason as string
const both = () => [h.run(), h.step('a')]
const setMessage = (state: string) => h.db.prepare('UPDATE messages SET state = ?').run(state)
const report = () => ({ runId: h.stepRow('a').run_id, stepId: h.stepRow('a').id })
const complete = () => h.engine.completeStep('w', { ...report(), outputs: [], summary: '' })
const resume = () => h.engine.resumeRun(h.stepRow('a').run_id)
const OK = { ok: true }

/** 새 버전으로 바뀌었다가 이 버전으로 돌아온 뒤의 tick. 돌려준 함수는 아는 버전으로 되돌린다. */
async function unreadable(text = FUTURE): Promise<() => void> {
  const before = definition()
  define(text)
  await h.tick()
  expect(h.run()).toBe('needs_check')
  // 확인을 기다리는 동안에는 오류도 새 기록도 없다.
  const events = () => h.db.prepare('SELECT COUNT(*) FROM events').pluck().get()
  const count = events()
  await h.tick()
  expect(events()).toBe(count)
  return () => { define(before) }
}

test('스크립트가 도는 중에 정의를 읽을 수 없으면 확인으로 넘기고, 이어 가면 그 결과를 받는다', async () => {
  h.start(work([SCRIPT]))
  await h.tick()
  const restore = await unreadable()
  expect(both()).toEqual(['needs_check', 'needs_check'])
  expect(reason()).toMatch(/이 버전이 처리할 수 없습니다.*업무 정의/)
  h.runner.finish(3)
  restore()
  resume()
  expect(both()).toEqual(['running', 'running'])
  await h.tick()
  expect([...both(), h.runner.started.length]).toEqual(['failed', 'failed', 1])
})

test('이 버전이 아직 읽을 수 없으면 이어 가도 다시 확인으로 넘긴다', async () => {
  h.start(work([SCRIPT]))
  await h.tick()
  await unreadable()
  resume()
  await h.tick()
  expect(both()).toEqual(['needs_check', 'needs_check'])
})

test('시작하지 않은 단계는 pending으로 두고, 이어 가면 처음부터 한다', async () => {
  h.start(work([SCRIPT, 'id: b, kind: script, needs: [a], run: b.py']))
  await h.tick()
  h.works.setStatus('w', 'paused')
  h.runner.finish(0)
  await h.tick()
  h.works.setStatus('w', 'active')
  const restore = await unreadable()
  expect([h.step('a'), h.step('b')]).toEqual(['succeeded', 'pending'])
  restore()
  resume()
  await h.tick()
  expect([h.run(), h.step('b')]).toEqual(['running', 'running'])
})

test('준비하지 않은 실행도 확인으로 넘기고, 이어 가면 입력을 준비한다', async () => {
  const source = join(h.tmp, '일지')
  mkdirSync(source)
  writeFileSync(join(source, '월요일.txt'), '1')
  h.start(work([SCRIPT], `inputs: [{ id: logs, kind: folder, path: '${source}', mode: read }]`))
  const restore = await unreadable()
  expect(both()).toEqual(['needs_check', 'pending'])
  restore()
  resume()
  // 일시정지한 동안에는 준비하지 않는다.
  h.works.setStatus('w', 'paused')
  await h.tick()
  expect(h.events('runs.prepared')).toEqual([])
  h.works.setStatus('w', 'active')
  await h.tick()
  expect(both()).toEqual(['running', 'running'])
  expect(h.events('runs.prepared')).toMatchObject([{ inputs: [{ files: [{ path: '월요일.txt' }] }] }])
})

test('준비하지 않고 이어 간 실행도 입력에 문제가 있으면 실패한다', async () => {
  h.start(work([SCRIPT], `inputs: [{ id: logs, kind: folder, path: '${join(h.tmp, '없음')}', mode: read }]`))
  const restore = await unreadable()
  restore()
  resume()
  await h.tick()
  expect(both()).toEqual(['failed', 'cancelled'])
})

test('세션을 기다리던 실행도 확인으로 넘기고, 이어 가면 이어서 진행을 보낸다', async () => {
  h.start(work([AGENT]))
  await h.tick()
  h.transport.offline('w')
  await h.tick()
  expect(h.run()).toBe('waiting_session')
  const restore = await unreadable()
  expect(h.step('a')).toBe('needs_check')
  restore()
  resume()
  h.transport.online('w')
  await h.tick()
  expect(complete()).toEqual(OK)
  await h.tick()
  expect([h.run(), h.transport.sent.map((s) => s.msg.kind)]).toEqual(['succeeded', ['instruction', 'continue']])
})

test('승인을 기다리던 실행도 확인으로 넘기고, 이어 가면 새로 승인받는다', async () => {
  const pending = () => h.db.prepare("SELECT id, artifact_hash FROM approvals WHERE state = 'pending'").all() as { id: string; artifact_hash: string }[]
  h.start(work(['id: v, kind: check, run: v.py', 'id: a, kind: approval, needs: [v], show: [v]']))
  await h.tick()
  h.runner.finish(0)
  await h.tick()
  expect(pending()).toHaveLength(1)
  const restore = await unreadable()
  expect([...both(), pending()]).toEqual(['needs_check', 'needs_check', []])
  restore()
  resume()
  await h.tick()
  expect(both()).toEqual(['waiting_approval', 'waiting'])
  const [{ id, artifact_hash: artifactHash }] = pending() as [{ id: string; artifact_hash: string }]
  expect(h.engine.decide(id, { verdict: 'approve', artifactHash, by: 'me', via: 'web' }).applied).toBe(true)
  await h.tick()
  expect(h.run()).toBe('succeeded')
})

test.each([
  ['단계 종류', work(['id: a, kind: collab, goal: g']), 'collab'],
  ['프로젝트 명령', work(['id: a, kind: check, command: test']), 'command'],
  ['동작', work(['id: a, kind: action, action: email.send']), 'email.send'],
])('이 버전이 처리하지 못하는 %s은 시작하지 않고 확인으로 넘기며, 아는 버전에서 이어 간다', async (_, text, what) => {
  h.start(work([SCRIPT]))
  const restore = await unreadable(text)
  expect([h.step('a'), reason()]).toEqual(['pending', expect.stringContaining(what)])
  restore()
  resume()
  await h.tick()
  h.runner.finish(0)
  await h.tick()
  expect(both()).toEqual(['succeeded', 'succeeded'])
})

test('모르는 메시지 상태면 확인으로 넘기고 보고를 거부하며, 아는 버전에서 이어 간다', async () => {
  h.start(work([AGENT]))
  await h.tick()
  setMessage('future')
  const refused = { ok: false, error: expect.stringContaining('future') }
  expect([complete(), h.engine.failStep('w', { ...report(), reason: '이유' }), h.engine.ack('w', h.transport.sent[0]!.msg.messageId)]).toEqual([refused, refused, refused])
  expect(both()).toEqual(['running', 'running'])
  await h.tick()
  expect([...both(), reason()]).toEqual(['needs_check', 'needs_check', expect.stringContaining('future')])

  setMessage('acked')
  resume()
  await h.tick()
  expect(complete()).toEqual(OK)
  await h.tick()
  expect([h.run(), h.transport.sent.map((s) => s.msg.kind)]).toEqual(['succeeded', ['instruction', 'continue']])
})

test('정의를 읽을 수 없으면 보고를 거부하고 아무것도 바꾸지 않는다', async () => {
  h.start(work([AGENT]))
  await h.tick()
  define(FUTURE)
  const refused = { ok: false, error: expect.stringContaining('업무 정의') }
  expect([complete(), h.engine.failStep('w', { ...report(), reason: '이유' })]).toEqual([refused, refused])
  expect([...both(), h.db.prepare('SELECT state FROM messages').pluck().get()]).toEqual(['running', 'running', 'sent'])
})

test('정의를 읽을 수 없어도 실패로는 확정하고, 성공은 이유를 알리고 거부한다', async () => {
  h.start(work([SCRIPT]))
  await h.tick()
  const restore = await unreadable()
  const { id } = h.stepRow('a')
  await expect(h.engine.resolveStep(id, 'succeeded')).rejects.toThrow(/성공으로 확정하려면 .*업무 정의를 읽을 수 있어야/)
  expect(both()).toEqual(['needs_check', 'needs_check'])
  await h.engine.resolveStep(id, 'failed')
  expect(both()).toEqual(['failed', 'failed'])

  restore()
  h.startRun('w')
  await h.tick()
  const again = await unreadable()
  again()
  const { id: confirmed } = h.stepRow('a')
  h.runner.forget(confirmed)
  await h.engine.resolveStep(confirmed, 'succeeded')
  // Runner도 모른다고 했으므로 도는 중인 작업으로 남지 않는다.
  expect(h.db.prepare('SELECT state, ended_at IS NOT NULL AS ended FROM jobs WHERE id = ?').get(confirmed)).toEqual({ state: 'unknown', ended: 1 })
  expect(h.events('jobs.status').filter((e: { id: string }) => e.id === confirmed)).toEqual([
    { id: confirmed, state: 'running' }, { id: confirmed, state: 'unknown', exitCode: null },
  ])
  await h.tick()
  expect(both()).toEqual(['succeeded', 'succeeded'])
})

test.each<[string, () => unknown]>([
  ['정의', () => define(FUTURE)],
  ['메시지 상태', () => setMessage('future')],
])('%s를 읽을 수 없어도 확인으로 넘기기 전과 뒤에 모두 취소할 수 있다', async (_, spoil) => {
  const text = work([AGENT])
  for (const ticks of [0, 1]) {
    const run = ticks === 0 ? h.start(text) : h.startRun('w')
    await h.tick()
    spoil()
    if (ticks > 0) await h.tick()
    expect(h.run()).toBe(ticks > 0 ? 'needs_check' : 'running')
    await h.engine.cancelRun(run, '그만')
    expect(both()).toEqual(['cancelled', 'cancelled'])
    define(text)
  }
})

test('버전 차이가 아닌 오류는 확인으로 감추지 않고 던진다', async () => {
  h.start(work([AGENT]))
  await h.tick()
  h.db.prepare('DELETE FROM messages').run()
  for (let i = 0; i < 2; i++) await expect(h.tick()).rejects.toThrow('지시가 없는 agent 단계입니다')
  expect(both()).toEqual(['running', 'running'])
  expect(() => complete()).not.toThrow()
})

test('확인을 기다리지 않는 실행과, 지시를 보낸 적 없는 agent 단계는 이어 갈 수 없다', async () => {
  h.start(work([AGENT]))
  expect(resume).toThrow('기다리는 실행이 아닙니다')
  expect(() => h.engine.resumeRun('없음')).toThrow('실행이 없습니다')
  h.transport.offline('w')
  await h.tick()
  h.db.prepare("UPDATE steps SET status = 'future'").run()
  await h.tick()
  expect(both()).toEqual(['needs_check', 'needs_check'])
  expect(resume).toThrow('지시를 만든 기록이 없')
  expect(both()).toEqual(['needs_check', 'needs_check'])
})

test('Runner가 결과를 모르는 작업은 이어 가도 다시 실행하지 않는다', async () => {
  h.start(work([SCRIPT]))
  await h.tick()
  h.runner.forget(h.stepRow('a').id)
  await h.tick()
  expect(both()).toEqual(['needs_check', 'needs_check'])
  resume()
  await h.tick()
  expect([...both(), h.runner.started.length]).toEqual(['needs_check', 'needs_check', 1])
})

const job = () => h.db.prepare('SELECT state, ended_at FROM jobs').get() as { state: string; ended_at: number | null }
const jobStates = () => h.events('jobs.status').map((e: { state: string }) => e.state)
/** Runner가 모른다고 해 확인으로 넘어간 실행 */
async function lost() {
  const run = h.start(work([SCRIPT]))
  await h.tick()
  const { id } = h.stepRow('a')
  h.runner.forget(id)
  await h.tick()
  expect([...both(), job().state]).toEqual(['needs_check', 'needs_check', 'unknown'])
  return { run, id }
}
const ENDINGS: [string, (at: { run: string; id: string }) => Promise<void>][] = [
  ['취소', ({ run }) => h.engine.cancelRun(run, '그만')],
  ['실패 확정', ({ id }) => h.engine.resolveStep(id, 'failed')],
]

test('모른다고 해 닫은 작업을 이어 간 뒤 Runner가 도는 중이라고 하면 다시 지켜보고, 취소하면 죽인다', async () => {
  const { run, id } = await lost()
  h.runner.recall(id)
  resume()
  await h.tick()
  await h.tick()
  expect(job()).toEqual({ state: 'running', ended_at: null })
  expect(jobStates()).toEqual(['running', 'unknown', 'running'])
  await h.engine.cancelRun(run, '그만')
  expect(h.runner.killed).toEqual([id])
  await h.tick()
  expect(job().state).toBe('exited')
})

test.each(ENDINGS)('%s한 실행의 스크립트가 실제로는 돌고 있으면 다음 tick이 끝낸다', async (_, end) => {
  const at = await lost()
  h.runner.recall(at.id)
  await end(at)
  expect(jobStates()).toEqual(['running', 'unknown', 'running'])
  await h.tick()
  await h.tick()
  expect([h.runner.running(), job().state]).toEqual([[], 'exited'])
  expect(h.runner.killed).toContain(at.id)
})

test.each(ENDINGS)('%s할 때 Runner가 꺼져 있었어도 다시 연결되면 스크립트를 끝낸다', async (_, end) => {
  const at = await lost()
  h.runner.recall(at.id)
  h.runner.down = true
  await end(at)
  for (let i = 0; i < 5; i++) await h.tick()
  expect([job().state, h.events('runner.unreachable').length]).toEqual(['running', 1])
  h.runner.down = false
  await h.restart().tick()
  await h.tick()
  expect([h.runner.running(), job().state]).toEqual([[], 'exited'])
})

test.each(ENDINGS)('%s한 뒤 Runner도 모르면 닫고 되풀이해 묻지 않는다', async (_, end) => {
  await end(await lost())
  await h.tick()
  expect([job().state, jobStates()]).toEqual(['unknown', ['running', 'unknown', 'running', 'unknown']])
  let asked = 0
  h.runner.beforeReply = () => { asked++ }
  await h.tick()
  expect(asked).toBe(0)
})

test.each<[string, (id: string) => void, RegExp]>([
  ['도는 중이면', (id) => h.runner.recall(id), /아직 실행 중/],
  ['연결되지 않으면', () => { h.runner.down = true }, /확인할 수 없습니다.*연결할 수 없습니다/],
  ['끝난 것을 알면', (id) => { h.runner.recall(id); h.runner.finish(0) }, /결과가 확인됐습니다.*이어서 진행/],
])('Runner가 %s 성공으로 확정할 수 없고 아무것도 바뀌지 않는다', async (_, arrange, message) => {
  const { id } = await lost()
  arrange(id)
  const events = () => h.db.prepare('SELECT COUNT(*) FROM events').pluck().get()
  const before = events()
  await expect(h.engine.resolveStep(id, 'succeeded')).rejects.toThrow(message)
  expect([...both(), job().state, events()]).toEqual(['needs_check', 'needs_check', 'unknown', before])
})

test('결과가 확인돼 확정을 거절한 단계는, 이어 가면 다시 실행하지 않고 그 결과로 끝난다', async () => {
  const { id } = await lost()
  h.runner.recall(id)
  h.runner.finish(0)
  await expect(h.engine.resolveStep(id, 'succeeded')).rejects.toThrow('결과가 확인됐습니다')
  resume()
  await h.tick()
  expect([...both(), job().state, h.runner.started.length]).toEqual(['succeeded', 'succeeded', 'exited', 1])
})

test('성공으로 확정하려고 묻는 사이에 취소되면 확정하지 않는다', async () => {
  const { run, id } = await lost()
  let cancelled: Promise<void> | undefined
  h.runner.beforeReply = () => {
    h.runner.beforeReply = undefined
    cancelled = h.engine.cancelRun(run, '그만')
  }
  await expect(h.engine.resolveStep(id, 'succeeded')).rejects.toThrow('확인을 기다리는 단계가 아닙니다')
  await cancelled
  expect(both()).toEqual(['cancelled', 'cancelled'])
  expect(h.stepRow('a').result).toBeNull()
})

test('성공으로 확정하려고 묻는 사이에 lease를 잃으면 확정하지 않는다', async () => {
  const { id } = await lost()
  h.runner.beforeReply = () => { h.db.prepare('UPDATE leases SET epoch = epoch + 1').run() }
  await expect(h.engine.resolveStep(id, 'succeeded')).rejects.toThrow(LeaseLostError)
  expect(both()).toEqual(['needs_check', 'needs_check'])
})

test('작업이 없는 단계의 확정은 Runner에 묻지 않는다', async () => {
  h.start(work([AGENT]))
  await h.tick()
  setMessage('future')
  await h.tick()
  expect(h.run()).toBe('needs_check')
  h.runner.beforeReply = () => { throw new Error('물었다') }
  await h.engine.resolveStep(h.stepRow('a').id, 'succeeded')
  expect(h.step('a')).toBe('succeeded')
})
