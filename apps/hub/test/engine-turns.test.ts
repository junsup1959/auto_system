import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { writeTx } from '../src/db/lease.ts'
import { queueMessage } from '../src/engine/queue.ts'
import { NotFound, Refused } from '../src/errors.ts'
import { type Hub, setupHub } from './fakes.ts'

let h: Hub
beforeEach(() => { h = setupHub() })
afterEach(() => h.close())

const OK = { ok: true }
const QUIET = 30 * 60_000
const work = (id = 'w') => `id: ${id}
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: draft, kind: agent, goal: 주간 보고서를 쓴다, output: report.md }
`
interface Message {
  id: string; run_id: string; step_id: string; kind: string; body: string; state: string; session_key: string | null; nudged_at: number | null
}
const messages = (kind?: string) =>
  (h.db.prepare('SELECT * FROM messages ORDER BY rowid').all() as Message[]).filter((m) => kind === undefined || m.kind === kind)
const last = (kind?: string) => messages(kind).at(-1)!
const shape = () => messages().map((m) => [m.kind, m.state])
const both = () => [h.run(), h.step('draft')]
const sentKinds = () => h.transport.sent.map((s) => s.msg.kind)
const at = () => ({ runId: h.stepRow('draft').run_id, stepId: h.stepRow('draft').id })
const complete = () => h.engine.completeStep('w', { ...at(), outputs: ['report.md'], summary: '다 썼다' })
const fail = () => h.engine.failStep('w', { ...at(), reason: '자료가 없다' })
const refused = (part: string) => ({ ok: false, error: expect.stringContaining(part) })
const ackLast = (kind?: string) => h.engine.ack('w', last(kind).id)
const reopen = (key = 'i2:s2') => h.transport.keys.set('w', key)
const eventCount = () => h.db.prepare('SELECT COUNT(*) FROM events').pluck().get() as number
const seen = (time: number) =>
  h.db.prepare(`INSERT INTO sessions (work_id, status, last_seen_at) VALUES ('w', 'open', ?)
    ON CONFLICT (work_id) DO UPDATE SET last_seen_at = excluded.last_seen_at`).run(time)
function write(content = '보고서') {
  const file = join(h.runDir('w'), 'out', 'report.md')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, content)
}
/** 지시를 보낸 실행 */
async function started(): Promise<string> {
  const run = h.start(work())
  await h.tick()
  return run
}
/** 세션이 지시를 받은 실행 */
async function working(): Promise<string> {
  const run = await started()
  expect(ackLast()).toEqual(OK)
  return run
}
async function finished(): Promise<void> {
  write()
  expect(complete()).toEqual(OK)
  await h.tick()
  expect(both()).toEqual(['succeeded', 'succeeded'])
}

const QUESTION = { question: '어느 분기를 쓸까요?', options: ['3분기', '4분기'] }
const ask = (more: Partial<{ callId: string; runId: string; stepId: string; question: string; options: string[] }> = {}, workId = 'w') =>
  h.engine.askDecision(workId, { callId: 'c1', ...at(), ...QUESTION, ...more })
const questions = () =>
  h.db.prepare("SELECT * FROM approvals WHERE kind = 'decision' ORDER BY rowid").all() as
    { id: string; work_id: string; run_id: string; step_id: string; request_id: string; payload: string; state: string; reason: string | null; decided_by: string | null; decided_via: string | null; decided_at: number | null }[]
const reply = (answer = '3분기', id = questions().at(-1)!.id) => h.engine.answerDecision(id, answer, { user: 'me' })

// 이어서 진행

test('지시를 받은 뒤 세션이 새로 열리면 이전 지시를 취소하고 이어서 진행을 한 번만 보낸다', async () => {
  await working()
  const original = messages()[0]!
  reopen()
  for (let i = 0; i < 3; i++) await h.tick()
  expect(shape()).toEqual([['instruction', 'cancelled'], ['continue', 'sent']])
  expect(sentKinds()).toEqual(['instruction', 'continue'])
  const next = last()
  expect(next).toMatchObject({ run_id: original.run_id, step_id: original.step_id })
  expect(next.body).toContain(original.body)
  expect(next.body).toContain('이미 일부를 했을 수 있으니 실행 폴더를 먼저 확인한다')
  expect(ackLast()).toEqual(OK)
  await h.tick()
  expect(sentKinds()).toHaveLength(2)

  // 또 새로 열려도 원래 지시는 한 번만 들어간다.
  reopen('i2:s3')
  await h.tick()
  expect(shape().slice(1)).toEqual([['continue', 'cancelled'], ['continue', 'sent']])
  expect(last().body).toBe(next.body)
  await finished()
  expect(last().state).toBe('done')
})

test('이어서 진행에 이 단계의 질문과 답이 들어간다', async () => {
  await working()
  ask()
  reply('4분기')
  reopen()
  await h.tick()
  // 답이 본문에 있으므로 따로 보내지 않는다. 지시보다 답이 먼저 가면 새 세션은 무슨 답인지 모른다.
  expect(sentKinds()).toEqual(['instruction', 'continue'])
  expect(shape()).toEqual([['instruction', 'cancelled'], ['answer', 'cancelled'], ['continue', 'sent']])
  const { body } = h.transport.sent.at(-1)!.msg
  expect(body).toContain('어느 분기를 쓸까요?')
  expect(body).toContain('답: 4분기')
  expect(body).toBe(last('continue').body)
})

test('같은 세션이 다시 연결되면 이어서 진행을 보내지 않는다', async () => {
  await working()
  h.transport.offline('w')
  await h.tick()
  expect(h.run()).toBe('waiting_session')
  h.transport.online('w')
  h.engine.sessionChanged('w')
  await h.tick()
  expect([h.run(), shape()]).toEqual(['running', [['instruction', 'acked']]])
  await h.restart().tick()
  expect(sentKinds()).toEqual(['instruction'])
})

test('닫혔다가 새 세션으로 열려도 이어서 진행을 보낸다', async () => {
  await working()
  h.transport.offline('w')
  await h.tick()
  reopen()
  await h.tick()
  expect(sentKinds()).toEqual(['instruction'])
  h.transport.online('w')
  await h.tick()
  expect([h.run(), sentKinds()]).toEqual(['running', ['instruction', 'continue']])
})

test('받았는지 모르는 지시는 세션이 새로 열려도 재전송을 기다린다', async () => {
  await started()
  reopen()
  await h.tick()
  expect(shape()).toEqual([['instruction', 'sent']])
  h.clock.advance(120_000)
  await h.tick()
  await h.tick()
  expect(shape()).toEqual([['instruction', 'unconfirmed']])
  h.engine.resend(last().id)
  expect(sentKinds()).toEqual(['instruction', 'instruction'])
})

test('지금 지시가 아닌 것은 다시 보내지 않는다', async () => {
  await started()
  h.clock.advance(120_000)
  await h.tick()
  const { id, run_id: runId, step_id: stepId } = last()
  writeTx(h.ctx, () => queueMessage(h.ctx, { workId: 'w', runId, stepId, kind: 'continue', body: 'b' }))
  expect(() => h.engine.resend(id)).toThrow('새 지시')
})

test('한도나 확인으로 멈춘 실행을 이어 가면 이어서 진행이 나간다', async () => {
  for (const [error, status, step] of [['rate_limit', 'waiting_limit', 'running'], ['server_error', 'needs_check', 'needs_check']] as const) {
    const run = h.db.prepare("SELECT 1 FROM works WHERE id = 'w'").get() ? h.startRun('w') : h.start(work())
    await h.tick()
    ackLast()
    h.engine.turnFailed('w', error)
    await h.tick()
    expect(both()).toEqual([status, step])
    h.engine.resumeRun(run)
    expect([both(), last().kind, last().state]).toEqual([['running', 'running'], 'continue', 'queued'])
    await h.tick()
    await h.tick()
    expect(sentKinds().slice(-2)).toEqual(['instruction', 'continue'])
    await finished()
  }
})

test('지시가 이미 끝났어도 이어 가면 이어서 진행이 나간다', async () => {
  const run = await working()
  h.engine.turnFailed('w', 'server_error')
  h.db.prepare("UPDATE messages SET state = 'done'").run()
  h.engine.resumeRun(run)
  await h.tick()
  expect(shape()).toEqual([['instruction', 'done'], ['continue', 'sent']])
})

test('보내지 않은 지시는 이어 가도 그대로 보낸다', async () => {
  const run = h.start(work())
  await h.tick()
  h.db.prepare("UPDATE messages SET state = 'queued', sent_at = NULL").run()
  writeTx(h.ctx, () => {
    h.db.prepare("UPDATE steps SET status = 'needs_check'").run()
    h.db.prepare("UPDATE runs SET status = 'needs_check'").run()
  })
  h.engine.resumeRun(run)
  await h.tick()
  expect(shape()).toEqual([['instruction', 'sent']])
})

test('진행 중이거나 질문의 답을 기다리는 실행은 이어 갈 수 없다', async () => {
  const run = await working()
  expect(() => h.engine.resumeRun(run)).toThrow(Refused)
  ask()
  expect(() => h.engine.resumeRun(run)).toThrow(Refused)
  expect(shape()).toEqual([['instruction', 'acked']])
})

// 취소

test('세션이 받은 지시가 있던 실행을 취소하면 멈추라고 보내고 ack 전까지 도구를 막는다', async () => {
  const run = await working()
  expect(h.engine.toolsBlocked('w')).toBeUndefined()
  await h.engine.cancelRun(run, '그만')
  expect(shape()).toEqual([['instruction', 'cancelled'], ['cancel', 'queued']])
  expect(last().body).toContain(run)
  expect(h.engine.toolsBlocked('w')).toContain('취소')
  expect(h.engine.toolsBlocked('w2')).toBeUndefined()

  // 꺼졌다 떠도, 지시를 받은 세션이 아니어도 나간다.
  h.restart()
  reopen()
  await h.tick()
  expect(sentKinds()).toEqual(['instruction', 'cancel'])
  expect(h.engine.toolsBlocked('w')).toContain(last().id)
  h.clock.advance(120_000)
  await h.tick()
  expect(last().state).toBe('unconfirmed')
  expect(h.engine.toolsBlocked('w')).toBeDefined()
  expect(ackLast()).toEqual(OK)
  expect([last().state, h.engine.toolsBlocked('w')]).toEqual(['done', undefined])
})

test.each(['sent', 'unconfirmed'])('%s인 지시도 받았을 수 있으므로 취소를 보낸다', async (state) => {
  const run = await started()
  h.db.prepare('UPDATE messages SET state = ?').run(state)
  await h.engine.cancelRun(run, '그만')
  expect(shape()).toEqual([['instruction', 'cancelled'], ['cancel', 'queued']])
})

test('보내지 않은 지시만 있던 실행은 취소를 보내지 않는다', async () => {
  h.transport.offline('w')
  await h.engine.cancelRun(await started(), '그만')
  expect(messages()).toEqual([])
  h.transport.online('w')
  // 저장한 뒤 보내기 전에 끊긴 지시
  const run = h.startRun('w')
  h.transport.beforeStatus = () => { if (last()?.state === 'queued') h.transport.offline('w') }
  await h.tick()
  h.transport.beforeStatus = undefined
  expect(shape()).toEqual([['instruction', 'queued']])
  await h.engine.cancelRun(run, '그만')
  expect(shape()).toEqual([['instruction', 'cancelled']])
  expect(h.engine.toolsBlocked('w')).toBeUndefined()
})

test('이어서 진행을 보내기 전에 취소해도, 앞의 지시를 받은 세션에 취소를 보낸다', async () => {
  const run = await working()
  h.engine.turnFailed('w', 'rate_limit')
  h.engine.resumeRun(run)
  await h.engine.cancelRun(run, '그만')
  expect(shape()).toEqual([['instruction', 'cancelled'], ['continue', 'cancelled'], ['cancel', 'queued']])
})

test('보고를 마친 실행을 취소하면 세션에 알릴 것이 없다', async () => {
  const run = await working()
  write()
  complete()
  await h.engine.cancelRun(run, '그만')
  expect(shape()).toEqual([['instruction', 'done']])
})

test('끝난 실행에 남은 메모, 답, 묻기는 취소한다', async () => {
  const queue = (runId: string) => {
    for (const kind of ['note', 'answer', 'nudge'] as const) writeTx(h.ctx, () => queueMessage(h.ctx, { workId: 'w', runId, kind, body: kind }))
  }
  const run = await working()
  queue(run)
  write()
  complete()
  h.transport.offline('w')
  await h.tick()
  expect(h.run()).toBe('succeeded')
  expect(shape().slice(1)).toEqual([['note', 'cancelled'], ['answer', 'cancelled'], ['nudge', 'cancelled']])
})

// 늦은 보고

test.each([['rate_limit', 'waiting_limit'], ['server_error', 'needs_check']])('%s로 멈춘 뒤에 온 완료 보고를 받는다', async (error, status) => {
  await working()
  h.engine.turnFailed('w', error)
  const before = both()
  expect(before[0]).toBe(status)
  expect(complete()).toEqual(refused('산출물이 없습니다'))
  expect([both(), last().state]).toEqual([before, 'acked'])
  write()
  expect(complete()).toEqual(OK)
  expect([both(), last().state]).toEqual([['running', 'succeeded'], 'done'])
  expect(complete()).toEqual(OK)
  await h.tick()
  expect(h.run()).toBe('succeeded')
})

test('멈춘 뒤에 온 실패 보고도 받는다', async () => {
  await working()
  h.engine.turnFailed('w', 'server_error')
  expect(fail()).toEqual(OK)
  expect(both()).toEqual(['failed', 'failed'])
})

test('이어서 진행을 보내기 전에 온 보고를 받고, 이어서 진행은 보내지 않는다', async () => {
  const run = await working()
  h.engine.turnFailed('w', 'rate_limit')
  h.engine.resumeRun(run)
  await finished()
  expect(shape()).toEqual([['instruction', 'cancelled'], ['continue', 'cancelled']])
})

test('질문의 답을 기다리는 동안의 보고는 거절한다', async () => {
  await working()
  ask()
  write()
  expect(complete()).toEqual(refused('답을 기다리'))
  expect(fail()).toEqual(refused('답을 기다리'))
  expect(both()).toEqual(['waiting_input', 'running'])
  reply()
  expect(complete()).toEqual(OK)
})

test.each(['succeeded', 'failed'] as const)('사용자가 먼저 %s로 확정했으면 늦은 보고를 거절한다', async (outcome) => {
  await working()
  h.engine.turnFailed('w', 'server_error')
  write()
  await h.engine.resolveStep(h.stepRow('draft').id, outcome)
  const { result } = h.stepRow('draft')
  const why = outcome === 'failed' ? '끝난 실행' : '확정'
  expect(complete()).toEqual(refused(why))
  expect(fail()).toEqual(refused(why))
  expect(h.stepRow('draft').result).toBe(result)
})

// 턴 종료

test('보고 없이 턴이 끝나면 한 번 묻고, 또 끝나면 확인으로 넘긴다', async () => {
  const run = await working()
  const { ask: text } = h.engine.turnEnded('w')
  for (const part of [run, h.stepRow('draft').id, 'complete_step', 'fail_step']) expect(text).toContain(part)
  expect(both()).toEqual(['running', 'running'])
  // 물었다는 것은 꺼져도 남는다.
  h.restart()
  expect(h.engine.turnEnded('w')).toEqual({})
  expect(both()).toEqual(['needs_check', 'needs_check'])
  expect(h.engine.turnEnded('w')).toEqual({})

  // 이어서 진행은 새 지시이므로 다시 한 번 묻는다.
  h.engine.resumeRun(run)
  await h.tick()
  ackLast()
  expect(h.engine.turnEnded('w').ask).toBeDefined()
  await finished()
})

test('시킨 일이 없거나 받지 않았으면 턴이 끝나도 아무것도 하지 않는다', async () => {
  const nothing = () => {
    const before = [eventCount(), both()]
    expect(h.engine.turnEnded('w')).toEqual({})
    expect([eventCount(), both()]).toEqual(before)
  }
  expect(h.engine.turnEnded('w')).toEqual({})
  await started()
  nothing()
  ackLast()
  ask()
  nothing()
  nothing()
  reply()
  // 새로 열린 세션은 아직 이어서 진행을 받지 않았다.
  reopen()
  nothing()
  reopen('i1:s1')
  await finished()
  nothing()
})

test('답이 세션에 닿기 전에 끝난 턴은 세지 않고, 답을 받은 뒤에 보고 없이 끝나면 묻는다', async () => {
  await working()
  // 앞에서 이미 물었어도 확인으로 넘기지 않는다.
  expect(h.engine.turnEnded('w').ask).toBeDefined()
  ask()
  reply()
  const waiting = (state: string) => {
    const before = eventCount()
    expect(last('answer').state).toBe(state)
    expect(h.engine.turnEnded('w')).toEqual({})
    expect([eventCount(), both()]).toEqual([before, ['running', 'running']])
  }
  waiting('queued')
  await h.tick()
  waiting('sent')
  ackLast('answer')
  expect(h.engine.turnEnded('w')).toEqual({})
  expect(both()).toEqual(['needs_check', 'needs_check'])
})

test('답을 받고 보고 없이 턴이 끝나면 한 번 묻는다', async () => {
  await working()
  ask()
  reply()
  await h.tick()
  ackLast('answer')
  expect(h.engine.turnEnded('w').ask).toBeDefined()
})

test('세션이 멈춘 오류는 종류만 이벤트에 남긴다', async () => {
  await working()
  h.engine.turnFailed('w', '요청에 든 글: 비밀')
  expect(both()).toEqual(['needs_check', 'needs_check'])
  expect(JSON.stringify(h.db.prepare('SELECT * FROM events').all())).not.toContain('비밀')
})

test('물은 뒤에 보고하면 정상으로 끝난다', async () => {
  await working()
  expect(h.engine.turnEnded('w').ask).toBeDefined()
  await finished()
})

test('ack하기 전에 한도에 걸려도 한도를 기다린다', async () => {
  await started()
  h.engine.turnFailed('w', 'rate_limit')
  expect(both()).toEqual(['waiting_limit', 'running'])
  const before = eventCount()
  h.engine.turnFailed('w', 'rate_limit')
  expect(eventCount()).toBe(before)
})

test('다른 오류로 끝난 턴은 이유를 남기고 확인으로 넘긴다', async () => {
  await working()
  h.engine.turnFailed('w', 'authentication_failed')
  expect(both()).toEqual(['needs_check', 'needs_check'])
  expect(h.events('run.status').at(-1).reason).toContain('authentication_failed')
})

// 오래 조용한 세션

test('30분 동안 소식이 없으면 한 번만 묻는다', async () => {
  await working()
  h.clock.advance(QUIET - 1)
  await h.tick()
  expect(messages('nudge')).toEqual([])
  h.clock.advance(1)
  for (let i = 0; i < 3; i++) await h.tick()
  expect(sentKinds()).toEqual(['instruction', 'nudge'])
  expect(messages('instruction')[0]!.nudged_at).toBe(h.clock.now())
  expect(last().body).toContain('complete_step')
  h.clock.advance(QUIET * 2)
  await h.tick()
  await h.tick()
  expect(messages('nudge')).toHaveLength(1)
})

test('hook이 온 뒤로 30분을 센다', async () => {
  await working()
  h.clock.advance(QUIET - 1)
  seen(h.clock.now())
  h.clock.advance(QUIET - 1)
  await h.tick()
  expect(messages('nudge')).toEqual([])
  h.clock.advance(1)
  await h.tick()
  expect(messages('nudge')).toHaveLength(1)
})

test('이미 물었어도 답을 보낸 뒤에 다시 조용하면 한 번 더 묻는다', async () => {
  await working()
  h.clock.advance(QUIET)
  await h.tick()
  ackLast('nudge')
  ask()
  reply()
  await h.tick()
  // 답을 확인하지 않고 끝난 턴은 세지 않으므로 이 물음이 없으면 실행이 멈춘 채 남는다.
  expect(h.engine.turnEnded('w')).toEqual({})
  h.clock.advance(120_000)
  await h.tick()
  expect(last('answer').state).toBe('unconfirmed')
  h.clock.advance(QUIET)
  for (let i = 0; i < 3; i++) await h.tick()
  expect(messages('nudge')).toHaveLength(2)
})

test('답을 기다린 시간은 조용한 시간으로 세지 않는다', async () => {
  await working()
  ask()
  h.clock.advance(QUIET * 3)
  await h.tick()
  reply()
  await h.tick()
  expect(sentKinds()).toEqual(['instruction', 'answer'])
  h.clock.advance(QUIET)
  await h.tick()
  expect(messages('nudge')).toHaveLength(1)
})

// 질문

test('질문하면 답을 기다리고, 답하면 세션에 보내고 이어 간다', async () => {
  const run = await working()
  expect(ask()).toEqual(OK)
  expect(both()).toEqual(['waiting_input', 'running'])
  expect(questions()).toMatchObject([{ work_id: 'w', run_id: run, step_id: h.stepRow('draft').id, request_id: 'c1', state: 'pending' }])
  expect(JSON.parse(questions()[0]!.payload)).toEqual(QUESTION)
  expect(h.events('approvals.created')).toEqual([{ id: questions()[0]!.id, stepId: h.stepRow('draft').id, kind: 'decision' }])
  // 답을 받지 못한 호출이 다시 왔다.
  expect(ask()).toEqual(OK)
  expect(ask({ question: '다른 질문' })).toEqual(refused('이미 쓴'))
  expect(ask({ callId: 'c2' })).toEqual(refused('답을 기다리'))
  expect(ask({ callId: 'c2' })).toEqual(refused('이미 등록'))
  expect(questions()).toHaveLength(1)

  expect(reply()).toEqual({ applied: true, state: 'approved' })
  expect(questions()).toMatchObject([{ state: 'approved', reason: '3분기', decided_by: 'me', decided_via: 'web', decided_at: h.clock.now() }])
  expect(both()).toEqual(['running', 'running'])
  expect(reply('4분기')).toEqual({ applied: false, state: 'approved' })
  await h.tick()
  expect(sentKinds()).toEqual(['instruction', 'answer'])
  expect(last()).toMatchObject({ kind: 'answer', run_id: run, step_id: h.stepRow('draft').id })
  expect(last().body).toContain('어느 분기를 쓸까요?')
  expect(last().body).toContain('답: 3분기')
  expect(ask()).toEqual(OK)
  expect(h.run()).toBe('running')
  expect(ask({ callId: 'c3', question: '또?' })).toEqual(OK)
  expect(h.run()).toBe('waiting_input')
})

test('선택지가 있으면 그중에서만 답하고, 없으면 글로 답한다', async () => {
  await working()
  ask()
  for (const answer of ['5분기', '', ' ']) expect(() => reply(answer)).toThrow(Refused)
  expect(h.run()).toBe('waiting_input')
  reply()
  ask({ callId: 'c2', options: [] })
  expect(() => reply('  ')).toThrow(Refused)
  expect(() => reply('가'.repeat(10_001))).toThrow(Refused)
  expect(reply('아무 말').applied).toBe(true)
})

test('질문을 받을 수 없으면 이유를 돌려주고 아무것도 바꾸지 않는다', async () => {
  h.register(work('w2'))
  await started()
  const before = eventCount()
  expect(ask({}, 'w2')).toEqual(refused('이 업무에 없는'))
  expect(ask({ stepId: '없음' })).toEqual(refused('이 업무에 없는'))
  for (const bad of [{ question: ' ' }, { options: ['가', ''] }, { question: '가'.repeat(10_001) }, { callId: '' }, { options: '가' as never }, { question: 1 as never }]) {
    expect(ask(bad)).toMatchObject({ ok: false })
  }
  expect([eventCount(), questions()]).toEqual([before, []])
  h.engine.turnFailed('w', 'server_error')
  expect(ask()).toEqual(refused('needs_check'))
  await h.engine.cancelRun(at().runId, '그만')
  expect(ask()).toEqual(refused('끝난 실행'))
})

test('ack 없이 온 질문도 지시를 받은 것이다', async () => {
  await started()
  expect(ask()).toEqual(OK)
  expect(last()).toMatchObject({ state: 'acked', session_key: 'i1:s1' })
  reply()
  await h.tick()
  expect(messages('continue')).toEqual([])
})

test('없는 질문, 산출물 승인, 취소한 실행의 질문에는 답할 수 없다', async () => {
  const run = await working()
  expect(() => reply('3분기', '없음')).toThrow(NotFound)
  h.db.prepare(`INSERT INTO approvals (id, work_id, run_id, kind, state, created_at) VALUES ('a', 'w', ?, 'step', 'pending', 1)`).run(run)
  expect(() => reply('3분기', 'a')).toThrow(Refused)
  ask()
  const { id } = questions()[0]!
  expect(() => h.engine.decide(id, { verdict: 'approve', artifactHash: 'x', by: 'me', via: 'web' })).toThrow(Refused)
  await h.engine.cancelRun(run, '그만')
  expect(reply('3분기', id)).toEqual({ applied: false, state: 'invalidated' })
  expect(messages('answer')).toEqual([])
})

test('답하지 못한 질문은 이어서 진행에 답이 없다고 적는다', async () => {
  const run = await working()
  ask()
  const definition = h.db.prepare('SELECT definition FROM work_versions').pluck().get()
  h.db.prepare("UPDATE work_versions SET definition = 'x'").run()
  await h.tick()
  expect([h.run(), questions()[0]!.state]).toEqual(['needs_check', 'invalidated'])
  h.db.prepare('UPDATE work_versions SET definition = ?').run(definition)
  h.engine.resumeRun(run)
  await h.tick()
  expect(last('continue').body).toMatch(/어느 분기를 쓸까요\?[\s\S]*답을 받지 못했다/)
})

test('세션 메시지를 보내다 난 오류와 멈춘 일은 실행의 것으로 적지 않는다', async () => {
  h.close()
  const reported: [string | undefined, string][] = []
  h = setupHub({ stopMs: 1, onRunError: (id, error) => void reported.push([id, String(error)]) })
  h.register(work())
  writeTx(h.ctx, () => queueMessage(h.ctx, { workId: 'w', kind: 'note', body: 'b' }))
  h.transport.beforeStatus = () => { throw new Error('고장') }
  await h.tick()
  expect(reported).toEqual([[undefined, 'Error: 고장']])
  h.transport.beforeStatus = undefined
  const sending = Promise.withResolvers<void>()
  h.transport.send = () => sending.promise
  void h.tick()
  await vi.waitUntil(() => last().state === 'sent')
  expect(await h.engine.stop()).toEqual([{ runId: undefined, doing: '세션 메시지 보내기' }])
  sending.resolve()
})

test.each(['sent', 'acked'])('사용자가 실패로 확정하면 지시(%s)를 받은 세션에 멈추라고 보내고 ack 전까지 도구를 막는다', async (state) => {
  await started()
  if (state === 'acked') ackLast()
  h.engine.turnFailed('w', 'server_error')
  await h.engine.resolveStep(at().stepId, 'failed')
  expect(both()).toEqual(['failed', 'failed'])
  expect(shape()).toEqual([['instruction', 'cancelled'], ['cancel', 'queued']])
  expect(h.engine.toolsBlocked('w')).toContain(at().runId)
  await h.restart().tick()
  expect(sentKinds()).toEqual(['instruction', 'cancel'])
  expect(ackLast()).toEqual(OK)
  expect(h.engine.toolsBlocked('w')).toBeUndefined()
})

test('세션이 스스로 실패를 보고했거나, 지시를 보낸 적이 없거나, 성공으로 확정했으면 멈추라고 보내지 않는다', async () => {
  await working()
  // 이어서 진행으로 바뀐 앞의 지시가 있어도 같다.
  reopen()
  await h.tick()
  expect(fail()).toEqual(OK)
  expect([h.run(), messages('cancel')]).toEqual(['failed', []])

  h.startRun('w')
  await h.tick()
  h.db.prepare("UPDATE messages SET state = 'queued', sent_at = NULL WHERE id = ?").run(last().id)
  h.db.prepare("UPDATE steps SET status = 'needs_check' WHERE id = ?").run(at().stepId)
  h.db.prepare("UPDATE runs SET status = 'needs_check' WHERE id = ?").run(at().runId)
  await h.engine.resolveStep(at().stepId, 'failed')
  expect([h.run(), messages('cancel')]).toEqual(['failed', []])

  h.startRun('w')
  await h.tick()
  ackLast()
  h.engine.turnFailed('w', 'server_error')
  write()
  await h.engine.resolveStep(at().stepId, 'succeeded')
  await h.tick()
  expect([h.run(), messages('cancel'), h.engine.toolsBlocked('w')]).toEqual(['succeeded', [], undefined])
})

test('영구 삭제하면 질문과 답의 내용만 지우고 누가 언제 답했는지는 남긴다', async () => {
  const run = await working()
  ask()
  reply()
  h.db.prepare(`INSERT INTO approvals (id, work_id, run_id, kind, payload, state, reason, created_at)
    VALUES ('a', 'w', ?, 'step', '{"shown":[]}', 'rejected', '사유', 1)`).run(run)
  await h.engine.cancelRun(run, '그만')
  h.works.setStatus('w', 'archived')
  h.works.setStatus('w', 'trashed')
  await h.works.purge('w')
  expect(questions()).toMatchObject([
    { request_id: 'c1', payload: null, reason: null, state: 'approved', decided_by: 'me', decided_via: 'web', decided_at: h.clock.now() },
  ])
  expect(h.db.prepare("SELECT payload, reason FROM approvals WHERE id = 'a'").get()).toEqual({ payload: '{"shown":[]}', reason: '사유' })
})

test('답을 기다리는 실행은 세션 자리를 차지하지 않고, 답하면 자리가 없어도 이어 간다', async () => {
  h.close()
  h = setupHub({ limits: { maxActiveSessions: 1, ackTimeoutSec: 120 } })
  const run = await working()
  const other = h.start(work('w2'))
  await h.tick()
  const sentTo = () => h.transport.sent.map((s) => [s.workId, s.msg.kind])
  expect(sentTo()).toEqual([['w', 'instruction']])
  h.follow(run)
  ask()
  await h.tick()
  expect(sentTo().slice(1)).toEqual([['w2', 'instruction']])
  reply()
  await h.tick()
  expect(sentTo().slice(2)).toEqual([['w', 'answer']])
  expect([h.run(run), h.run(other)]).toEqual(['running', 'running'])
})

test('한도를 기다리는 실행은 세션 자리를 차지한다', async () => {
  h.close()
  h = setupHub({ limits: { maxActiveSessions: 1, ackTimeoutSec: 120 } })
  await working()
  h.engine.turnFailed('w', 'rate_limit')
  h.start(work('w2'))
  await h.tick()
  expect(sentKinds()).toEqual(['instruction'])
})

/** 자리가 하나뿐이고 w2가 그 자리를 쓰고 있다. */
async function crowded(prepare: () => void | Promise<void>): Promise<string> {
  h.close()
  h = setupHub({ limits: { maxActiveSessions: 1, ackTimeoutSec: 120 } })
  const run = await working()
  await prepare()
  h.start(work('w2'))
  await h.tick()
  expect(h.transport.sent.at(-1)!.workId).toBe('w2')
  h.follow(run)
  return run
}
/** w2의 일이 끝나 자리가 난다. */
async function freeSlot(): Promise<void> {
  const { runId, stepId } = h.transport.sent.find((s) => s.workId === 'w2')!.msg
  expect(h.engine.failStep('w2', { runId: runId!, stepId: stepId!, reason: '그만' })).toEqual(OK)
  await h.tick()
}
const sentToW = () => h.transport.sent.filter((s) => s.workId === 'w').map((s) => s.msg)

test('새로 열린 세션에는 자리가 없어도 답만 먼저 보내지 않고, 지시를 받기 전의 보고와 질문은 거절한다', async () => {
  await crowded(() => { ask() })
  reopen()
  reply()
  await h.tick()
  await h.tick()
  expect(sentToW().map((m) => m.kind)).toEqual(['instruction'])
  expect(shape().filter(([kind]) => kind !== 'instruction')).toEqual([['answer', 'cancelled'], ['continue', 'queued']])
  write('쓰다 만 것')
  const before = [eventCount(), both(), shape()]
  expect(complete()).toEqual(refused('지시를 기다리'))
  expect(fail()).toEqual(refused('지시를 기다리'))
  expect(ask({ callId: 'c2' })).toEqual(refused('지시를 기다리'))
  expect([eventCount(), both(), shape()]).toEqual(before)

  await freeSlot()
  expect(sentToW().map((m) => m.kind)).toEqual(['instruction', 'continue'])
  expect(sentToW()[1]!.body).toContain('답: 3분기')
  // 이어서 진행을 받은 세션은 ack하기 전이라도 받는다.
  expect(complete()).toEqual(OK)
})

test.each(['rate_limit', 'server_error'])('멈춘 실행에는 새 세션의 보고를 거절하며 사용자가 먼저 이어 가야 한다고 알린다: %s', async (error) => {
  await working()
  h.engine.turnFailed('w', error)
  reopen()
  write()
  for (const report of [complete, fail]) expect(report()).toEqual(refused('사용자가 먼저 이어서 진행을 골라야'))
})

test('이어서 진행을 넣기 전이라도 지시를 받은 세션이 아니면 보고를 거절한다', async () => {
  await working()
  reopen()
  write()
  expect(complete()).toEqual(refused('지시를 기다리'))
  h.engine.sessionChanged('w')
  await h.tick()
  expect(complete()).toEqual(OK)
})

test.each(['같은', '새로 열린'])('이어서 진행이 자리를 기다리는 동안의 질문과 답도 %s 세션이 받는 본문에 들어간다', async (who) => {
  const run = await crowded(() => h.engine.turnFailed('w', 'server_error'))
  h.engine.resumeRun(run)
  await h.tick()
  expect(last('continue').state).toBe('queued')
  expect(ask()).toEqual(OK)
  reply('4분기')
  await h.tick()
  expect(sentToW().map((m) => m.kind)).toEqual(['instruction'])
  if (who === '새로 열린') reopen()
  await freeSlot()
  await h.tick()
  expect(sentToW().map((m) => m.kind)).toEqual(['instruction', 'continue'])
  const [first, next] = sentToW()
  for (const part of [first!.body, '어느 분기를 쓸까요?', '답: 4분기']) expect(next!.body).toContain(part)
  expect(last('answer').state).toBe('cancelled')

  // 다시 보낼 때는 처음 보낸 글 그대로다.
  h.clock.advance(120_000)
  await h.tick()
  h.engine.resend(next!.messageId)
  expect(sentToW()[2]).toEqual(next)
})

test('메모와 확인되지 않은 답은 새로 열린 세션이 지시를 받은 뒤에 보낸다', async () => {
  await crowded(async () => {
    ask()
    reply()
    await h.tick()
    h.clock.advance(120_000)
    await h.tick()
    ask({ callId: 'c2' })
  })
  expect(last('answer').state).toBe('unconfirmed')
  const { runId, stepId } = at()
  reopen()
  writeTx(h.ctx, () => queueMessage(h.ctx, { workId: 'w', runId, stepId, kind: 'note', body: '메모' }))
  reply()
  await h.tick()
  expect(sentToW().map((m) => m.kind)).toEqual(['instruction', 'answer'])
  expect(() => h.engine.resend(messages('answer')[0]!.id)).toThrow('지시를 받은 뒤')
  await freeSlot()
  await h.tick()
  expect(sentToW().slice(2).map((m) => m.kind)).toEqual(['continue', 'note'])
})
