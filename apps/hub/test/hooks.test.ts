import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import type { Engine } from '../src/engine/engine.ts'
import type { ChannelTransport } from '../src/session/channel.ts'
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
let channel: ChannelTransport
let engine: Engine
let port: number
let errors: string[]
let s: Sessions

async function boot(): Promise<void> {
  s = await bootSessions(h, { errors })
  ;({ app, channel, engine, port } = s)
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
  await app.close()
  await engine.stop()
  h.close()
  vi.restoreAllMocks()
})

const hook = (event: string, input: object = {}, windowId?: string) => postHook(h, port, event, input, windowId === undefined ? {} : { windowId })
const calls = () => h.db.prepare('SELECT * FROM tool_calls ORDER BY rowid').all() as Record<string, any>[]
const agents = () => h.db.prepare('SELECT * FROM subagent_runs ORDER BY rowid').all() as Record<string, any>[]
const row = () => h.db.prepare("SELECT * FROM sessions WHERE work_id = 'w'").get() as Record<string, any>
const bash = (id = 'toolu_1', command = 'ls') => ({
  tool_name: 'Bash', tool_input: { command }, tool_use_id: id, permission_mode: 'default', model: 'm', effort: 'e', context_window: {},
})
const SUB = { agent_id: 'a3c82c71', agent_type: 'general-purpose' }
const task = (type: string) => ({ id: 't', type, status: 'running', description: 'd' })
const stop = (more: object = {}) => hook('Stop', { background_tasks: [], session_crons: [], stop_hook_active: false, last_assistant_message: '끝', ...more })

async function ready(instanceId = 'i1', sessionId = 's1'): Promise<Bridge> {
  const bridge = new Bridge(port, tokenOf(h), tokenOf(h, 'w', 'hook'))
  await bridge.opened()
  bridge.hello(instanceId, sessionId)
  expect(await bridge.ack(await bridge.message('probe'))).toMatchObject({ ok: true })
  return bridge
}
/** 세션이 지시를 받은 실행 */
async function working(): Promise<Bridge> {
  const bridge = await ready()
  h.follow(engine.startRun('w', { requestId: `r${Math.random()}` }))
  await engine.tick()
  expect(await bridge.ack(await bridge.message('instruction'))).toMatchObject({ ok: true })
  return bridge
}
const empty = { status: 200, body: undefined }

describe('PreToolUse', () => {
  test('취소에 ack하기 전에는 메인과 서브에이전트의 도구를 막고, bridge 도구와 그것을 찾는 도구는 막지 않는다', async () => {
    const bridge = await working()
    expect(await hook('PreToolUse', bash('a'))).toMatchObject(empty)
    await engine.cancelRun(h.stepRow('draft').run_id, '사용자가 취소')
    const deny = {
      status: 200,
      body: { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: expect.stringContaining('ack') } },
    }
    expect(await hook('PreToolUse', bash('b'))).toMatchObject(deny)
    expect(await hook('PreToolUse', { ...bash('c'), ...SUB })).toMatchObject(deny)
    // 다른 세션의 것도 막는다.
    expect(await hook('PreToolUse', { ...bash('d'), ...SUB, session_id: '다른 세션' })).toMatchObject(deny)
    expect(await hook('PreToolUse', { ...bash('e'), tool_name: 'mcp__other_bridge__ack' })).toMatchObject(deny)
    expect(await hook('PreToolUse', { ...bash('f'), tool_name: 'mcp__plugin_hub-bridge_bridge__ack' })).toMatchObject(empty)
    expect(await hook('PreToolUse', { ...bash('g'), tool_name: 'ToolSearch' })).toMatchObject(empty)
    expect(calls().map((c) => c.status)).toEqual(['running', 'denied', 'denied', 'denied', 'denied', 'running', 'running'])
    await engine.tick()
    expect(await bridge.ack(await bridge.message('cancel'))).toMatchObject({ ok: true })
    expect(await hook('PreToolUse', bash('h'))).toMatchObject(empty)
  })

  test('기록하지 못해도 막을 것은 막는다', async () => {
    await working()
    await engine.cancelRun(h.stepRow('draft').run_id, '사용자가 취소')
    vi.spyOn(s.records, 'started').mockImplementation(() => { throw new Error('디스크') })
    expect((await hook('PreToolUse', bash())).body.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(errors.join()).toContain('디스크')
  })
})

describe('턴의 끝', () => {
  test('보고 없이 끝나면 한 번 되묻고, 또 끝나면 확인으로 넘긴다', async () => {
    await working()
    const first = await stop()
    expect(first).toMatchObject({ status: 200, body: { decision: 'block', reason: expect.stringContaining('complete_step') } })
    expect(Object.keys(first.body)).toEqual(['decision', 'reason'])
    expect(await stop({ stop_hook_active: true })).toMatchObject(empty)
    expect(h.run()).toBe('needs_check')
  })

  test.each([
    ['서브에이전트가 돈다', { background_tasks: [task('monitor'), task('subagent')] }],
    ['명령이 돈다', { background_tasks: [task('shell')] }],
    ['서브에이전트의 이벤트다', SUB],
  ])('턴이 끝난 것이 아니다: %s', async (_, more) => {
    await working()
    await hook('PreToolUse', bash())
    for (let i = 0; i < 3; i++) expect(await stop(more)).toMatchObject(empty)
    expect([h.run(), h.events('messages.report_asked').length, calls()[0]!.status]).toEqual(['running', 0, 'running'])
  })

  test('끝난 상태의 것은 돌고 있는 것이 아니고, 모르는 상태는 돌고 있는 것으로 본다', async () => {
    await working()
    for (const status of ['pending', '새 상태', undefined]) expect(await stop({ background_tasks: [{ ...task('shell'), status }] })).toMatchObject(empty)
    expect(h.events('messages.report_asked')).toEqual([])
    const ended = ['completed', 'failed', 'killed', 'stopped', 'cancelled'].map((status) => ({ ...task('subagent'), status }))
    expect((await stop({ background_tasks: ended })).body.decision).toBe('block')
  })

  test('지켜보는 것만 남았으면 끝난 것이다', async () => {
    await working()
    expect((await stop({ background_tasks: [task('monitor'), task('workflow')] })).body.decision).toBe('block')
  })

  test('한도에 걸린 것과 다른 오류를 구분한다', async () => {
    await working()
    expect(await hook('StopFailure', { ...SUB, error: 'server_error' })).toMatchObject(empty)
    expect(h.run()).toBe('running')
    expect(await hook('StopFailure', { error: 'rate_limit', error_details: '429' })).toMatchObject(empty)
    expect(h.run()).toBe('waiting_limit')
    engine.resumeRun(h.stepRow('draft').run_id)
    await engine.tick()
    await hook('StopFailure', { error: 'server_error' })
    expect(h.run()).toBe('needs_check')
    expect(h.events('run.status').at(-1).reason).toContain('server_error')
  })

  test('결과가 오지 않은 도구와 서브에이전트는 턴이 끝나면 진행 중으로 남지 않는다', async () => {
    await ready()
    await hook('SubagentStart', SUB)
    await hook('PreToolUse', bash('거부한 것'))
    await stop()
    expect([calls()[0]!.status, agents()[0]!.status]).toEqual(['unfinished', 'unfinished'])
    // 늦게 온 결과는 적는다.
    await hook('PostToolUse', { ...bash('거부한 것'), tool_response: 'x', duration_ms: 1 })
    expect(calls()[0]).toMatchObject({ status: 'done', output: 'x' })
  })
})

describe('세션이 바뀜', () => {
  test('SessionStart와 SessionEnd를 channel에 알린다', async () => {
    await ready()
    expect(await hook('SessionEnd', { reason: 'clear' })).toMatchObject(empty)
    expect(channel.detail('w')).toBe('offline')
    expect(await hook('SessionStart', { session_id: 's2', source: 'clear', model: 'm' })).toMatchObject(empty)
    expect([channel.detail('w'), channel.sessionKey('w')]).toEqual(['connected', 'i1:s2'])
  })

  test.each(['PreToolUse', 'Stop', 'StopFailure'])('SessionStart를 놓쳤어도 같은 창의 메인이 보낸 %s로 알아내 이어서 진행을 보낸다', async (event) => {
    const bridge = await working()
    // 서브에이전트의 것과 끝난 도구의 늦은 결과는 근거가 아니다.
    await hook('PreToolUse', { ...bash('a'), ...SUB, session_id: 's2' })
    await hook('PostToolUse', { ...bash('b'), tool_response: 'x', session_id: 's2' })
    expect(channel.sessionKey('w')).toBe('i1:s1')
    expect(await hook(event, { ...bash('c'), session_id: 's2', background_tasks: [], error: 'rate_limit' })).toMatchObject(empty)
    expect(channel.sessionKey('w')).toBe('i1:s2')
    await bridge.message('continue')
    expect(h.run()).toBe('running')
  })

  test.each(['Stop', 'PreToolUse', 'StopFailure'])('/clear 앞 세션의 늦은 %s는 지금 세션을 바꾸지 않고, /resume으로 돌아오면 다시 받는다', async (event) => {
    const bridge = await working()
    const late = () => hook(event, { ...bash(`late${Math.random()}`), background_tasks: [], error: 'rate_limit' })
    await hook('SessionEnd', { reason: 'clear' })
    // 새 세션이 시작하기 전에 와도 턴의 끝이 아니다.
    await late()
    expect([h.run(), h.events('messages.report_asked')]).toEqual(['waiting_session', []])
    await hook('SessionStart', { session_id: 's2', source: 'clear' })
    await bridge.ack(await bridge.message('continue'))
    bridge.send({ type: 'permission_request', id: 'c1', requestId: 'r1', toolName: 'Bash', description: '', inputPreview: '{}' })
    await until('저장', () => bridge.results('c1').length === 1)
    expect(await late()).toMatchObject(empty)
    await engine.tick()
    await bridge.call('없는 도구', {})
    expect([channel.sessionKey('w'), h.run(), bridge.kinds()]).toEqual(['i1:s2', 'running', ['probe', 'instruction', 'continue']])
    expect(h.db.prepare('SELECT state FROM approvals').pluck().all()).toEqual(['pending'])

    await hook('SessionEnd', { session_id: 's2', reason: 'resume' })
    await hook('SessionStart', { source: 'resume' })
    expect(channel.sessionKey('w')).toBe('i1:s1')
    await hook('Stop', { session_id: 's2', background_tasks: [] })
    expect(channel.sessionKey('w')).toBe('i1:s1')
  })

  test('SessionEnd와 SessionStart를 모두 놓쳤어도 앞 세션의 늦은 Stop은 무시하고, 다시 열면 받는다', async () => {
    await working()
    await hook('PreToolUse', { ...bash('a'), session_id: 's2' })
    await stop({ session_id: 's1' })
    expect(channel.sessionKey('w')).toBe('i1:s2')
    await hook('SessionStart', { source: 'resume' })
    await hook('PreToolUse', { ...bash('b'), session_id: 's3' })
    await hook('SessionStart', { source: 'resume' })
    expect(channel.sessionKey('w')).toBe('i1:s1')
  })

  test('hook도 last_seen_at을 10초에 한 번 고친다', async () => {
    await ready()
    const start = row().last_seen_at
    h.clock.advance(9_999)
    await hook('PreToolUse', bash('a'))
    expect(row().last_seen_at).toBe(start)
    h.clock.advance(1)
    await hook('PostToolUse', { ...bash('a'), ...SUB, tool_response: '' })
    expect(row().last_seen_at).toBe(start + 10_000)
  })
})

describe('다른 창', () => {
  const OTHER = 'w-i2'
  const state = () => JSON.stringify([
    row(), channel.sessionKey('w'), channel.detail('w'), h.run(),
    h.db.prepare('SELECT kind, state FROM messages ORDER BY rowid').all(), h.db.prepare('SELECT state FROM approvals').all(),
  ])
  /** 첫 창이 일하고 승인을 기다리는 동안 두 번째 창이 거절됐다. */
  async function refused(): Promise<Bridge> {
    const bridge = await working()
    bridge.send({ type: 'permission_request', id: 'c1', requestId: 'r1', toolName: 'Bash', description: '', inputPreview: '{ "command": "ls" }' })
    await until('저장', () => bridge.results('c1').length === 1)
    const second = new Bridge(port, tokenOf(h), tokenOf(h, 'w', 'hook'))
    await second.opened()
    second.hello('i2', 's2')
    expect(await second.closed()).toBe(4409)
    h.clock.advance(20_000)
    return bridge
  }

  test.each([[OTHER], ['']])('거절된 창(%s)의 무엇도 첫 세션의 상태를 바꾸지 않는다', async (windowId) => {
    const bridge = await refused()
    const before = state()
    for (const [event, input] of [
      ['SessionStart', { session_id: 's2', source: 'startup' }], ['SessionEnd', { session_id: 's2' }],
      ['SessionStart', { session_id: 's3', source: 'clear' }], ['SessionStart', { session_id: 's1', source: 'resume' }],
      ['PreToolUse', { ...bash('a'), session_id: 's3' }], ['PermissionRequest', { ...bash(), session_id: 's3', ...SUB }],
      ['PostToolUse', { ...bash('a'), session_id: 's3', tool_response: '' }],
      // 첫 창과 같은 세션을 /resume으로 열었다.
      ['PreToolUse', bash('b')], ['PostToolUse', { ...bash('b'), tool_response: '' }], ['PostToolUseFailure', { ...bash('c'), error: 'e' }],
      ['SubagentStart', SUB], ['SubagentStop', SUB],
      ['Stop', { background_tasks: [] }], ['Stop', { session_id: 's3', background_tasks: [] }],
      ['StopFailure', { error: 'rate_limit' }], ['SessionEnd', {}],
    ] as const) {
      expect([event, await hook(event, input, windowId)]).toMatchObject([event, empty])
      expect([event, state()]).toEqual([event, before])
    }
    expect(bridge.kinds()).toEqual(['probe', 'instruction'])
    expect(calls().map((c) => [c.run_id, c.step_id, c.status])).toEqual([[null, null, 'done'], [null, null, 'done'], [null, null, 'failed']])
    expect(agents()).toMatchObject([{ run_id: null, status: 'done' }])
  })

  test('Hub를 다시 켠 뒤 두 창이 번갈아 도구를 써도 이어서 진행을 보내지 않는다', async () => {
    await working()
    await app.close()
    await engine.stop()
    h.restart()
    await boot()
    // 첫 창이 다시 연결하기 전에도 저장한 창으로 가린다.
    await hook('PreToolUse', { ...bash('x'), session_id: 's2' }, OTHER)
    const again = new Bridge(port, tokenOf(h), tokenOf(h, 'w', 'hook'))
    await again.opened()
    again.hello()
    await until('다시 연결', () => channel.detail('w') === 'connected')
    for (let i = 0; i < 3; i++) {
      await hook('PreToolUse', { ...bash(`a${i}`), session_id: 's2' }, OTHER)
      await hook('PreToolUse', bash(`b${i}`))
    }
    await engine.tick()
    await again.call('없는 도구', {})
    expect([again.kinds(), channel.sessionKey('w'), h.run()]).toEqual([[], 'i1:s1', 'running'])
  })

  test('새 창의 SessionStart는 hello보다 먼저 와도 앞 창의 세션을 바꾸지 않는다', async () => {
    const first = await ready()
    first.ws.close()
    await until('끊김', () => channel.detail('w') === 'offline')
    await hook('SessionStart', { session_id: 's9', source: 'startup' }, OTHER)
    expect(row()).toMatchObject({ session_id: 's1', window_id: 'w-i1' })
    await ready('i2', 's9')
    expect([row().window_id, channel.sessionKey('w')]).toEqual([OTHER, 'i2:s9'])
  })

  test('거절된 동안 /clear를 한 창은 받아들여진 뒤 다음 hook에서 진짜 세션이 된다', async () => {
    const first = await refused()
    await hook('SessionStart', { session_id: 's3', source: 'clear' }, OTHER)
    first.ws.close()
    await until('끊김', () => channel.detail('w') === 'offline')
    await ready('i2', 's2')
    expect(channel.sessionKey('w')).toBe('i2:s2')
    await hook('PreToolUse', { ...bash('z'), session_id: 's3' }, OTHER)
    expect([channel.sessionKey('w'), channel.detail('w')]).toEqual(['i2:s3', 'connected'])
  })

  test('앞 창에서 끝난 세션을 /resume으로 연 창도 받아들여진 뒤에는 그 세션으로 본다', async () => {
    const first = await ready()
    await hook('SessionEnd', { reason: 'clear' })
    await hook('SessionStart', { session_id: 's2', source: 'clear' })
    await hook('SessionStart', { session_id: 's1', source: 'resume' }, OTHER)
    first.ws.close()
    await until('끊김', () => channel.detail('w') === 'offline')
    await ready('i2', 's9')
    await hook('Stop', { background_tasks: [] }, OTHER)
    expect(channel.sessionKey('w')).toBe('i2:s1')
  })

  test.each([[''], ['$HUB_WINDOW_ID']])('창을 알리지 않는 hook(%s)은 기록과 이벤트로 드러낸다. 이벤트는 Hub를 켤 때마다 업무에 하나다', async (windowId) => {
    const missing = () => h.events('sessions.window_missing')
    await working()
    await hook('PreToolUse', bash('a'), OTHER)
    expect([missing(), errors]).toEqual([[], []])
    for (const id of ['b', 'c']) expect(await hook('PreToolUse', bash(id), windowId)).toMatchObject(empty)
    expect(await hook('Stop', { background_tasks: [] }, windowId)).toMatchObject(empty)
    expect([missing(), h.run()]).toEqual([[{}], 'running'])
    expect(h.db.prepare("SELECT work_id FROM events WHERE type = 'sessions.window_missing'").pluck().all()).toEqual(['w'])
    expect(new Set(errors)).toEqual(new Set([expect.stringMatching(/X-Hub-Window.*: w\b/)]))
    await engine.cancelRun(h.stepRow('draft').run_id, '사용자가 취소')
    expect((await hook('PreToolUse', bash('d'), windowId)).body.hookSpecificOutput.permissionDecision).toBe('deny')
    await app.close()
    await engine.stop()
    h.restart()
    await boot()
    await hook('PreToolUse', bash('e'), windowId)
    expect(missing()).toHaveLength(2)
  })
})

describe('기록', () => {
  test('도구의 입력, 결과, 시간을 실행과 단계에 붙여 남기고 이벤트에는 id만 넣는다', async () => {
    await working()
    const { id: stepId, run_id: runId } = h.stepRow('draft')
    const now = h.clock.now()
    await hook('PreToolUse', bash('a', 'ls 비밀명령'))
    h.clock.advance(500)
    await hook('PostToolUse', { ...bash('a', 'rtk ls 비밀명령'), tool_response: { stdout: '비밀출력' }, duration_ms: 480 })
    expect(calls()).toEqual([{
      id: expect.any(String), work_id: 'w', run_id: runId, step_id: stepId, agent_id: null, tool_use_id: 'a', name: 'Bash',
      // hook이 바꾼 명령이면 실제로 실행한 것을 남긴다.
      input: '{"command":"rtk ls 비밀명령"}', output: '{"stdout":"비밀출력"}', status: 'done', started_at: now, ended_at: now + 500,
    }])
    const { id } = calls()[0]!
    expect([h.events('tools.started'), h.events('tools.ended')]).toEqual([[{ id }], [{ id }]])
    expect(JSON.stringify(h.db.prepare('SELECT payload FROM events').pluck().all())).not.toContain('비밀')
  })

  test('실패는 오류를 남기고, 시작을 놓친 것은 걸린 시간으로 시작을 적는다', async () => {
    await ready()
    await hook('PostToolUseFailure', { ...bash('a'), ...SUB, error: 'Exit code 2', is_interrupt: false, duration_ms: 40 })
    expect(calls()).toMatchObject([{
      status: 'failed', output: 'Exit code 2', agent_id: SUB.agent_id, run_id: null, step_id: null,
      started_at: h.clock.now() - 40, ended_at: h.clock.now(),
    }])
    // 같은 이벤트가 다시 와도 한 건이다.
    await hook('PreToolUse', bash('a'))
    expect(calls()).toMatchObject([{ status: 'failed' }])
  })

  test('시작을 기록한 서브에이전트만 끝을 적는다', async () => {
    await working()
    await hook('SubagentStop', { agent_id: 'a44d9bed', agent_type: '', background_tasks: [task('subagent')] })
    expect(agents()).toEqual([])
    await hook('SubagentStart', SUB)
    expect(agents()).toMatchObject([{ ...SUB, work_id: 'w', run_id: h.stepRow('draft').run_id, status: 'running' }])
    h.clock.advance(5)
    await hook('SubagentStop', SUB)
    expect(agents()).toMatchObject([{ status: 'done', ended_at: h.clock.now() }])
    // 같은 서브에이전트를 이어서 쓰면 새 기록이다.
    await hook('SubagentStart', SUB)
    await hook('SubagentStop', SUB)
    expect(agents().map((a) => a.status)).toEqual(['done', 'done'])
  })

  test('5MB의 출력도 받고, 비밀값을 가려 64KB까지 저장한다', async () => {
    await ready()
    const secret = tokenOf(h, 'w', 'hook')
    const output = `password=hunter2 ${secret}\n${'줄 '.repeat(1_250_000)}ghp_abcdefghijklmnop`
    expect(Buffer.byteLength(output)).toBeGreaterThan(5_000_000)
    const input = { ...bash('a', `echo ${secret}`), tool_response: { stdout: output }, duration_ms: 1 }
    expect(await hook('PostToolUse', input)).toMatchObject(empty)
    const [call] = calls()
    expect(Buffer.byteLength(call!.output)).toBeLessThanOrEqual(64 * 1024)
    expect(call!.input).toBe('{"command":"echo [가림]"}')
    expect(call!.output).not.toMatch(new RegExp(`hunter2|ghp_abc|${secret}`))
  })
})

describe('늦게 온 이벤트', () => {
  const runIds = (type: string) => h.db.prepare('SELECT run_id FROM events WHERE type = ? ORDER BY seq').pluck().all(type)

  test('끝난 실행의 도구와 서브에이전트의 결과는 새 실행이 아니라 그 실행에 적는다', async () => {
    const bridge = await working()
    const first = h.stepRow('draft')
    await hook('PreToolUse', bash('a'))
    await hook('SubagentStart', SUB)
    expect(await bridge.call('complete_step', { run_id: first.run_id, step_id: first.id, outputs: [], summary: '끝' })).toMatchObject({ ok: true })
    await until('실행의 끝', () => h.run() === 'succeeded')
    h.follow(engine.startRun('w', { requestId: '다음' }))
    await engine.tick()
    const second = await until('다음 지시', () => bridge.messages.filter((m) => m.meta.kind === 'instruction')[1])
    await bridge.ack(second)
    expect(h.stepRow('draft').run_id).not.toBe(first.run_id)
    await hook('PostToolUse', { ...bash('a'), tool_response: '' })
    await hook('SubagentStop', SUB)
    expect([runIds('tools.ended'), runIds('subagents.ended')]).toEqual([[first.run_id], [first.run_id]])
  })

  test('단계를 끝낸 complete_step의 결과도 그 실행에 적는다', async () => {
    const bridge = await working()
    const { id, run_id: runId } = h.stepRow('draft')
    const tool = { ...bash('done'), tool_name: 'mcp__plugin_hub-bridge_bridge__complete_step' }
    await hook('PreToolUse', tool)
    await bridge.call('complete_step', { run_id: runId, step_id: id, outputs: [], summary: '끝' })
    await until('실행의 끝', () => h.run() === 'succeeded')
    await hook('PostToolUse', { ...tool, tool_response: '' })
    expect(runIds('tools.ended')).toEqual([runId])
  })
})

describe('받지 않는 것', () => {
  test('모르는 이벤트와 틀린 모양은 2xx가 아니고, 기록에 내용을 남기지 않는다', async () => {
    expect((await hook('Notification')).status).toBe(404)
    expect((await hook('constructor')).status).toBe(404)
    expect((await hook('PreToolUse', { tool_input: { command: '비밀' } })).status).toBe(400)
    expect((await hook('SubagentStart')).status).toBe(400)
    expect((await hook('PostToolUse', { ...bash(), session_id: 1 })).status).toBe(400)
    expect((await postHook(h, port, 'PreToolUse', bash(), { token: tokenOf(h) })).status).toBe(401)
    expect(calls()).toEqual([])
    expect(errors.join()).toContain('PreToolUse')
    expect(errors.join()).not.toMatch(/비밀|Notification/)
  })

  test('도구 입력의 키가 무엇이든 막을 것은 막는다', async () => {
    await working()
    await engine.cancelRun(h.stepRow('draft').run_id, '사용자가 취소')
    const res = await hook('PreToolUse', { ...bash(), tool_input: JSON.parse('{"__proto__":{"a":1},"constructor":{"prototype":1}}') })
    expect(res.body.hookSpecificOutput.permissionDecision).toBe('deny')
    expect(calls().at(-1)!.input).toBe('{"__proto__":{"a":1},"constructor":{"prototype":1}}')
  })

  test('hook 토큰으로는 승인할 수 없다', async () => {
    const res = await postHook(h, port, 'PermissionRequest', { ...bash(), behavior: 'allow', decision: 'approve' })
    expect(res).toMatchObject(empty)
    expect(h.db.prepare('SELECT COUNT(*) FROM approvals').pluck().get()).toBe(0)
    expect((await asUser(h, port)('GET', '/api/snapshot')).status).toBe(200)
  })
})

test('세션이 연결된 적 없는 업무의 hook도 기록한다', async () => {
  expect(await hook('PreToolUse', bash())).toMatchObject(empty)
  await until('기록', () => calls().length === 1)
  expect(row()).toBeUndefined()
})
