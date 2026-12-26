import { SESSION_CLOSE, snapshotSchema, runDetailSchema } from '@hub/protocol'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Engine } from '../src/engine/engine.ts'
import { type Hub, setupHub } from './fakes.ts'
import { until } from './processes.ts'
import { asUser, bootSessions, Bridge, bridges, postHook, type Sessions, tokenOf } from './session-client.ts'

const WORK = `id: w
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: draft, kind: agent, goal: 보고서를 쓴다 }
`
let h: Hub
let app: FastifyInstance
let engine: Engine
let port: number
let errors: string[]
let s: Sessions

async function boot(): Promise<void> {
  s = await bootSessions(h, { errors })
  ;({ app, engine, port } = s)
}
async function shut(): Promise<void> {
  await app.close()
  await engine.stop()
}
beforeEach(async () => {
  errors = []
  h = setupHub()
  h.clock.advance(1_800_000_000_000)
  h.register(WORK)
  await boot()
})
afterEach(async () => {
  for (const { ws } of bridges) ws.terminate()
  bridges.length = 0
  await shut()
  h.close()
  vi.restoreAllMocks()
})

const hook = (event: string, input: object = {}) => postHook(h, port, event, input)
const api = (method: string, path: string, body?: unknown) => asUser(h, port)(method, path, body)
const decide = (id: string, behavior: unknown) => api('POST', `/api/approvals/${id}/decision`, { behavior })
const approvals = () =>
  (h.db.prepare("SELECT * FROM approvals WHERE kind = 'tool' ORDER BY rowid").all() as Record<string, any>[]).map((a) => ({ ...a, payload: JSON.parse(a.payload) }) as Record<string, any>)
const last = () => approvals().at(-1)!
const SUB = { agent_id: 'a3c82c71', agent_type: 'work-writer' }
const bash = (command = 'echo hi') => ({ tool_name: 'Bash', tool_input: { command }, permission_mode: 'default' })
/** Claude Code가 만드는 미리보기의 모양(0단계 기록) */
const preview = (command = 'echo hi') => `{ "command": ${JSON.stringify(command)} }`

async function join(instanceId = 'i1', sessionId = 's1'): Promise<Bridge> {
  const bridge = new Bridge(port, tokenOf(h), tokenOf(h, 'w', 'hook'))
  await bridge.opened()
  bridge.hello(instanceId, sessionId)
  await until('hello 처리', () => s.channel.sessionKey('w') === `${instanceId}:${sessionId}`)
  return bridge
}
async function ready(instanceId?: string, sessionId?: string): Promise<Bridge> {
  const bridge = await join(instanceId, sessionId)
  expect(await bridge.ack(await bridge.message('probe'))).toMatchObject({ ok: true })
  return bridge
}
let asked = 0
/** 채널로 온 승인 요청. Hub가 저장하고 답할 때까지 기다린다. */
async function ask(bridge: Bridge, more: Partial<{ id: string; requestId: string; toolName: string; description: string; inputPreview: string }> = {}): Promise<string> {
  const id = more.id ?? `c${++asked}`
  const before = bridge.results(id).length
  bridge.send({ type: 'permission_request', id, requestId: `r${asked}`, toolName: 'Bash', description: 'Run shell command', inputPreview: preview(), ...more })
  await until('저장', () => bridge.results(id).length > before)
  return id
}
const verdicts = (bridge: Bridge) => bridge.got.filter((m) => m.type === 'verdict')
const CLOSED = 'PC에서 처리됨'
const states = () => approvals().map((a) => a.state)
const reason = () => h.events('approval.status').at(-1).reason

describe('요청', () => {
  test('요청마다 승인이 하나 생기고, 다시 와도, 닫힌 뒤에 와도 하나다', async () => {
    const bridge = await ready()
    const id = await ask(bridge, { requestId: 'fdgoi' })
    expect(bridge.results(id)).toEqual([{ type: 'result', id, ok: true, text: '' }])
    expect(approvals()).toMatchObject([{
      work_id: 'w', run_id: null, step_id: null, request_id: 'fdgoi', state: 'pending', created_at: h.clock.now(), decided_at: null, sent_at: null,
      payload: { toolName: 'Bash', description: 'Run shell command', input: '{"command":"echo hi"}', truncated: false, source: 'unknown' },
    }])
    expect(h.events('approvals.created')).toEqual([{ id: last().id, kind: 'tool' }])
    await ask(bridge, { id, requestId: 'fdgoi' })
    await hook('Stop', { background_tasks: [] })
    await ask(bridge, { id, requestId: 'fdgoi' })
    expect(states()).toEqual(['invalidated'])
    // Claude가 같은 글자를 다시 뽑은 다른 요청이다.
    await ask(bridge, { requestId: 'fdgoi' })
    expect(states()).toEqual(['invalidated', 'pending'])
  })

  test('실행 중인 단계에 붙고, 상세와 첫 화면에서 내용을 볼 수 있다', async () => {
    const bridge = await ready()
    h.follow(engine.startRun('w', { requestId: 'r' }))
    await engine.tick()
    await bridge.ack(await bridge.message('instruction'))
    await ask(bridge)
    const { id: stepId, run_id: runId } = h.stepRow('draft')
    expect(last()).toMatchObject({ run_id: runId, step_id: stepId })
    const tool = { name: 'Bash', description: 'Run shell command', input: '{"command":"echo hi"}', truncated: false, source: 'unknown', agent: null, sent: false }
    const { body: snapshot } = await api('GET', '/api/snapshot')
    expect(snapshotSchema.parse(snapshot)).toEqual(snapshot)
    expect(snapshot.approvals).toMatchObject([{ kind: 'tool', tool }])
    const { body: detail } = await api('GET', `/api/runs/${runId}`)
    expect(runDetailSchema.parse(detail)).toEqual(detail)
    expect(detail.approvals).toMatchObject([{ kind: 'tool', tool, question: null, shown: [] }])
    expect(detail.messages.map((m: { kind: string }) => m.kind)).toEqual(['instruction'])
  })

  test('질문은 실행 상세에서 내용과 선택지를 보여 주고 answer로 답한다', async () => {
    const bridge = await ready()
    h.follow(engine.startRun('w', { requestId: 'r' }))
    await engine.tick()
    await bridge.ack(await bridge.message('instruction'))
    const { id: stepId, run_id: runId } = h.stepRow('draft')
    await bridge.call('request_decision', { run_id: runId, step_id: stepId, question: '무엇을?', options: ['가', '나'] })
    const [question] = (await api('GET', `/api/runs/${runId}`)).body.approvals
    expect(question).toMatchObject({ kind: 'decision', state: 'pending', question: { question: '무엇을?', options: ['가', '나'] }, tool: null })
    const path = `/api/approvals/${question.id}/decision`
    expect((await api('POST', path, { behavior: 'allow' })).status).toBe(400)
    expect((await api('POST', path, { answer: '다' })).status).toBe(409)
    expect(await api('POST', path, { answer: '가' })).toMatchObject({ status: 200, body: { applied: true, state: 'approved' } })
    expect((await bridge.message('answer')).content).toContain('답: 가')
    expect(await api('POST', path, { answer: '나' })).toMatchObject({ status: 200, body: { applied: false, state: 'approved' } })
  })

  test.each([
    ['가운데를 생략한 것', '{ "command": "echo a ⋯ 120 code points elided ⋯ b" }', '생략'],
    ['Claude가 가린 것', '{ "command": "curl [REDACTED]" }', 'REDACTED'],
    ['옛 버전이 자른 것', `{ "command": "${'x'.repeat(180)}…`, 'xxx'],
    ['Hub가 가린 것', '{ "command": "mysql password=hunter2 -e x" }', 'password=[가림] -e x'],
  ])('전체 내용이 아니면 표시한다: %s', async (_, inputPreview, part) => {
    await ask(await ready(), { inputPreview })
    expect(last().payload.truncated).toBe(true)
    expect(last().payload.input).toContain(part === '생략' ? '⋯ 120 code points elided ⋯' : part)
    expect(JSON.stringify(last())).not.toContain('hunter2')
  })

  test('세션의 토큰은 설명과 미리보기에서 가린다', async () => {
    const secret = tokenOf(h, 'w', 'hook')
    await ask(await ready(), { inputPreview: preview(`echo ${secret}`), description: `print ${secret}` })
    expect(JSON.stringify(approvals())).not.toContain(secret)
  })

  test('저장하지 못하면 답하지 않아 bridge가 다시 보내고, 연결은 그대로다', async () => {
    const bridge = await ready()
    const failing = vi.spyOn(s.permissions, 'requested').mockImplementation(() => { throw new Error('디스크') })
    bridge.send({ type: 'permission_request', id: 'x', requestId: 'x', toolName: 'Bash', description: '', inputPreview: '' })
    await until('기록', () => errors.join().includes('디스크'))
    failing.mockRestore()
    expect(bridge.results('x')).toEqual([])
    await ask(bridge, { id: 'x', requestId: 'x', inputPreview: '' })
    expect(states()).toEqual(['pending'])
  })
})

describe('출처', () => {
  const source = () => approvals().map((a) => [a.payload.source, a.payload.agentType])

  test('10초 안에 같은 도구의 PermissionRequest가 하나면 순서와 관계없이 이름을 붙인다', async () => {
    const bridge = await ready()
    expect(await hook('PermissionRequest', { ...bash(), ...SUB })).toMatchObject({ status: 200, body: undefined })
    h.clock.advance(10_000)
    await ask(bridge)
    expect(source()).toEqual([['subagent', 'work-writer']])
    h.clock.advance(10_001)
    await ask(bridge)
    expect(last().payload.source).toBe('unknown')
    h.clock.advance(10_000)
    await hook('PermissionRequest', { ...bash(), tool_name: 'Write' })
    expect(last().payload.source).toBe('unknown')
    await hook('PermissionRequest', bash())
    expect(source().at(-1)).toEqual(['main', undefined])
    expect(h.events('approvals.updated')).toEqual([{ id: last().id }])
  })

  test('둘 이상이거나 요청이 둘이면 출처를 모른다', async () => {
    const bridge = await ready()
    await hook('PermissionRequest', { ...bash(), ...SUB })
    await ask(bridge)
    expect(source()).toEqual([['subagent', 'work-writer']])
    await hook('PermissionRequest', bash())
    expect(source()).toEqual([['unknown', undefined]])
    h.clock.advance(60_000)
    // hook 하나를 놓쳤다. 어느 요청의 것인지 알 수 없다.
    await hook('PermissionRequest', { ...bash(), ...SUB })
    await ask(bridge)
    await ask(bridge, { inputPreview: preview('다른 것') })
    expect(source().slice(1)).toEqual([['unknown', undefined], ['unknown', undefined]])
  })
})

test('다른 세션의 hook은 이름을 붙이지도 닫지도 않는다', async () => {
  const bridge = await ready()
  await ask(bridge)
  // 같은 창의 앞 세션에서 돌던 서브에이전트
  const old = { ...bash(), ...SUB, session_id: '앞 세션' }
  await hook('PermissionRequest', old)
  await hook('PostToolUse', { ...old, tool_use_id: 'a', tool_response: '' })
  expect(last()).toMatchObject({ state: 'pending', payload: { source: 'unknown' } })
  s.permissions.callEnded('w', { sessionId: '앞 세션', toolName: 'Bash', input: { command: 'echo hi' }, agentId: undefined, startedAt: undefined })
  expect(last().state).toBe('pending')
  await hook('PermissionRequest', bash())
  expect(last().payload.source).toBe('main')
  // /clear 앞의 hook은 새 세션의 요청에 붙지 않는다.
  await hook('PermissionRequest', { ...bash(), tool_name: 'Write' })
  await hook('SessionStart', { session_id: 's2', source: 'clear' })
  await ask(bridge, { toolName: 'Write' })
  expect(last().payload.source).toBe('unknown')
})

test('아주 깊은 미리보기도 저장한다', async () => {
  await ask(await ready(), { inputPreview: `${'['.repeat(100_000)}${']'.repeat(100_000)}` })
  expect(last().payload).toMatchObject({ truncated: true, input: expect.stringContaining('너무 깊어') })
})

describe('판정', () => {
  test.each([['allow', 'approved'], ['deny', 'rejected']])('%s는 저장한 뒤 한 번만 보낸다', async (behavior, state) => {
    const bridge = await ready()
    await ask(bridge, { requestId: 'fdgoi' })
    const { id } = last()
    const [first, second] = await Promise.all([decide(id, behavior), decide(id, behavior)])
    expect([first.body, second.body]).toEqual(expect.arrayContaining([{ applied: true, state, sent: true }, { applied: false, state }]))
    expect((await decide(id, 'allow')).body).toEqual({ applied: false, state })
    await until('판정', () => verdicts(bridge).length > 0)
    expect(last()).toMatchObject({ state, decided_by: 'someone', decided_via: 'web', decided_at: h.clock.now(), sent_at: h.clock.now() })
    await bridge.call('없는 도구', {})
    expect(verdicts(bridge)).toEqual([{ type: 'verdict', requestId: 'fdgoi', behavior }])
    // 다시 연결해도 되풀이하지 않는다.
    const again = await join()
    await again.call('없는 도구', {})
    expect(verdicts(again)).toEqual([])
  })

  test('확인 메시지에 답하기 전이라도 물은 세션에는 답할 수 있다', async () => {
    const bridge = await join()
    await ask(bridge)
    expect((await decide(last().id, 'allow')).body).toMatchObject({ applied: true, sent: true })
    await until('판정', () => verdicts(bridge).length === 1)
  })

  test('승인의 종류에 맞지 않는 본문은 400이고, 없는 승인은 404다', async () => {
    const bridge = await ready()
    await ask(bridge)
    const { id } = last()
    for (const body of [{ behavior: 'always' }, { verdict: 'approve', artifactHash: 'x' }, { answer: '가' }, {}, { behavior: 'allow', reason: 'x' }]) {
      expect((await api('POST', `/api/approvals/${id}/decision`, body)).status).toBe(400)
    }
    h.db.prepare("INSERT INTO approvals (id, work_id, kind, state, created_at) VALUES ('step', 'w', 'step', 'pending', 1), ('new', 'w', 'merge', 'pending', 1)").run()
    expect((await decide('step', 'allow')).status).toBe(400)
    expect((await decide('new', 'allow')).status).toBe(409)
    expect((await decide('none', 'allow')).status).toBe(404)
    expect([states(), verdicts(bridge)]).toEqual([['pending'], []])
  })

  test('세션이 끊겨 있으면 저장하지 않고 알리고, 같은 세션이 돌아오면 답할 수 있다', async () => {
    const bridge = await ready()
    await ask(bridge)
    bridge.ws.close()
    await until('끊김', () => s.channel.detail('w') === 'offline')
    const { id } = last()
    const refused = await decide(id, 'allow')
    expect([refused.status, refused.body.error]).toEqual([409, expect.stringContaining('연결되어 있지 않')])
    expect(states()).toEqual(['pending'])
    const again = await join()
    expect((await decide(id, 'allow')).body).toEqual({ applied: true, state: 'approved', sent: true })
    await until('판정', () => verdicts(again).length === 1)
  })

  test('보내지 못한 판정은 그렇다고 알리고, 같은 세션이 돌아오면 보낸다. Hub를 다시 켜도 같다', async () => {
    await ask(await ready(), { requestId: 'fdgoi' })
    vi.spyOn(s.channel, 'answerPermission').mockRejectedValue(new Error('끊김'))
    expect((await decide(last().id, 'deny')).body).toEqual({ applied: true, state: 'rejected', sent: false })
    expect([last().sent_at, h.events('approvals.send_failed')]).toEqual([null, [{ id: last().id }]])
    await shut()
    h.restart()
    await boot()
    const again = await join()
    await until('판정', () => verdicts(again).length === 1)
    expect(verdicts(again)).toEqual([{ type: 'verdict', requestId: 'fdgoi', behavior: 'deny' }])
    await until('기록', () => last().sent_at !== null)
  })

  test('보내지 못한 판정은 다른 세션에 보내지 않는다', async () => {
    await ask(await ready())
    vi.spyOn(s.channel, 'answerPermission').mockRejectedValueOnce(new Error('끊김'))
    await decide(last().id, 'allow')
    bridges[0]!.ws.close()
    await until('끊김', () => s.channel.openCount() === 0)
    const other = await ready('i2', 's2')
    expect([verdicts(other), last().sent_at]).toEqual([[], null])
  })

  test('취소한 실행의 명령은 허용할 수 없고 거절할 수는 있다', async () => {
    const bridge = await ready()
    h.follow(engine.startRun('w', { requestId: 'r' }))
    await engine.tick()
    await bridge.ack(await bridge.message('instruction'))
    await ask(bridge)
    await engine.cancelRun(h.stepRow('draft').run_id, '사용자가 취소')
    // 터미널의 확인 창은 아직 떠 있다.
    expect(states()).toEqual(['pending'])
    expect((await decide(last().id, 'allow')).status).toBe(409)
    expect((await decide(last().id, 'deny')).body).toEqual({ applied: true, state: 'rejected', sent: true })
  })
})

describe('PC에서 처리됨', () => {
  const pre = (id: string, command?: string, more = {}) => hook('PreToolUse', { ...bash(command), tool_use_id: id, ...more })
  const post = (id: string, command?: string, more = {}) => hook('PostToolUse', { ...bash(command), tool_use_id: id, tool_response: '', duration_ms: 1, ...more })
  const expired = async () => {
    expect(reason()).toBe(CLOSED)
    expect((await decide(last().id, 'allow')).body).toEqual({ applied: false, state: 'invalidated' })
    expect(bridges.flatMap(verdicts)).toEqual([])
  }

  test('같은 호출의 결과가 오면 닫고, 뒤늦은 판정은 받지 않는다', async () => {
    const bridge = await ready()
    await pre('a')
    await ask(bridge)
    await post('a')
    expect(states()).toEqual(['invalidated'])
    await expired()
  })

  test('실패로 끝난 것도, 시작을 놓친 것도, 공백이 합쳐진 미리보기도 같은 호출이다', async () => {
    const bridge = await ready()
    await ask(bridge)
    await hook('PostToolUseFailure', { ...bash(), tool_use_id: 'a', error: 'Exit code 2' })
    expect(states()).toEqual(['invalidated'])
    await pre('b', 'a\n\n  b')
    await ask(bridge, { inputPreview: preview('a b') })
    await post('b', 'a\n\n  b')
    expect(states()).toEqual(['invalidated', 'invalidated'])
  })

  test('다른 호출의 결과로는 닫지 않는다', async () => {
    const bridge = await ready()
    await pre('기다리는 것')
    await hook('PermissionRequest', { ...bash(), ...SUB })
    await ask(bridge)
    await post('명령이 다름', 'ls')
    await hook('PostToolUse', { tool_name: 'Read', tool_input: { command: 'echo hi' }, tool_use_id: '도구가 다름', tool_response: '' })
    await post('메인의 것')
    h.clock.advance(1)
    // 요청보다 늦게 시작한 호출
    await pre('나중 것', undefined, SUB)
    await post('나중 것', undefined, SUB)
    expect(states()).toEqual(['pending'])
    await post('기다리는 것', undefined, SUB)
    expect(states()).toEqual(['invalidated'])
  })

  test('똑같은 요청이 둘이면 결과 하나에 하나만 닫는다', async () => {
    const bridge = await ready()
    await pre('a')
    await pre('b')
    await ask(bridge)
    await ask(bridge)
    await post('a')
    expect(states()).toEqual(['invalidated', 'pending'])
  })

  test('미리보기가 잘려 비교할 수 없으면, 후보가 모두 끝났을 때 닫는다', async () => {
    const bridge = await ready()
    await pre('a', 'x'.repeat(5000))
    await pre('b', 'ls')
    await ask(bridge, { inputPreview: '{ "command": "xx ⋯ 1500 code points elided ⋯ xx" }' })
    await post('b', 'ls')
    expect(states()).toEqual(['pending'])
    await post('a', 'x'.repeat(5000))
    expect(states()).toEqual(['invalidated'])
  })

  test('메인의 턴이 끝나면 모두 닫는다. 서브에이전트가 돌고 있으면 두고, 그것이 끝나면 닫는다', async () => {
    const bridge = await ready()
    await hook('SubagentStart', SUB)
    await hook('PermissionRequest', { ...bash(), ...SUB })
    await ask(bridge)
    await hook('Stop', { background_tasks: [{ id: 't', type: 'subagent' }] })
    await hook('StopFailure', { error: 'server_error' })
    expect(states()).toEqual(['pending'])
    await hook('SubagentStop', { ...SUB, background_tasks: [] })
    await expired()
    await ask(bridge)
    await hook('Stop', { background_tasks: [] })
    await expired()
    await ask(bridge)
    await hook('StopFailure', { error: 'server_error' })
    await expired()
  })

  test('세션이 끝나거나 바뀌면 닫는다', async () => {
    const bridge = await ready()
    await ask(bridge)
    await hook('SessionEnd', { reason: 'prompt_input_exit' })
    await expired()
    await hook('SessionStart', { source: 'resume' })
    await ask(bridge)
    // SessionEnd를 놓쳤다.
    await hook('SessionStart', { session_id: 's2', source: 'clear' })
    expect(states()).toEqual(['invalidated', 'invalidated'])
    await ask(bridge)
    bridge.ws.terminate()
    await until('끊김', () => s.channel.openCount() === 0)
    expect(last().state).toBe('pending')
    await ready('i2', 's3')
    expect(last().state).toBe('invalidated')
  })

  test('업무를 보관하면 답할 수 없으므로 닫는다', async () => {
    const bridge = await ready()
    await ask(bridge)
    h.works.setStatus('w', 'archived')
    expect(states()).toEqual(['invalidated'])
    expect(await bridge.closed()).toBe(SESSION_CLOSE.revoked)
  })
})
