import { type RunDetail, runDetailSchema } from '@hub/protocol'
import type { FastifyInstance } from 'fastify'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { type Hub, setupHub } from './fakes.ts'
import { call, type Reply } from './server-client.ts'
import { asUser, bootSessions, type Sessions, tokenOf } from './session-client.ts'

const WORK = `id: w
name: 시험
project: p
type: document
lifetime: recurring
dataPolicy: external_ok
steps:
  - { id: draft, kind: agent, goal: 보고서를 쓴다 }
`
const START = 1_800_000_000_000
let h: Hub
let app: FastifyInstance
let port: number
let errors: string[]
let s: Sessions

async function boot(): Promise<void> {
  s = await bootSessions(h, { errors })
  ;({ app, port } = s)
}
beforeEach(async () => {
  errors = []
  h = setupHub()
  h.clock.advance(START - h.clock.now())
  h.register(WORK)
  await boot()
})
afterEach(async () => {
  await app.close()
  await s.engine.stop()
  h.close()
  vi.restoreAllMocks()
})

/** 창 w-i1의 세션이 하고 있는 실행. 실행 id를 돌려준다. */
function working(): string {
  h.db.prepare("INSERT INTO sessions (work_id, status, window_id) VALUES ('w', 'offline', 'w-i1')").run()
  const runId = h.startRun('w')
  begin(runId)
  return runId
}
function begin(runId: string): void {
  h.db.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(runId)
  h.db.prepare("UPDATE steps SET status = 'running', started_at = ? WHERE run_id = ?").run(h.clock.now(), runId)
}

type Attributes = Record<string, unknown>
let requests = 0
/** 실제로 보내는 이름과 모양이다. 숫자는 글자나 수로 온다. */
const value = (v: unknown) => (typeof v === 'number' ? { intValue: v } : { stringValue: v })
const record = (name: string, seq: number | undefined, attributes: Attributes = {}, at = h.clock.now()) => ({
  timeUnixNano: `${at}000000`, observedTimeUnixNano: `${at}000000`, body: { stringValue: `claude_code.${name}` },
  attributes: Object.entries({
    'user.id': 'secret-user', 'session.id': 's1', 'organization.id': 'secret-org', 'user.email': 'secret@example.com', 'user.account_uuid': 'secret-account',
    'event.name': name, 'event.timestamp': new Date(at).toISOString(), ...(seq !== undefined && { 'event.sequence': seq }), ...attributes,
  }).filter(([, v]) => v !== undefined).map(([key, v]) => ({ key, value: value(v) })),
})
const request = (seq: number | undefined, more: Attributes = {}, at?: number) => record('api_request', seq, {
  model: 'claude-opus-5-6', input_tokens: 2, output_tokens: 76, cache_read_tokens: 100, cache_creation_tokens: 28622, cost_usd: '0.1',
  request_id: `req_${++requests}`, query_source: 'repl_main_thread', ...more,
}, at)
const batch = (...logRecords: unknown[]) => ({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ scope: { name: 'claude_code' }, logRecords }] }] })
const post = (body: unknown, windowId = 'w-i1', extra: Record<string, string> = {}): Promise<Reply> =>
  call(port, 'POST', '/hooks/usage', {
    host: `127.0.0.1:${port}`, authorization: `Bearer ${tokenOf(h, 'w', 'hook')}`, ...(windowId && { 'x-hub-window': windowId }), ...extra,
  }, body)
const send = async (...records: unknown[]) => expect(await post(batch(...records))).toMatchObject({ status: 200, body: {} })
async function usage(runId = h.stepRow('draft').run_id): Promise<RunDetail['usage']> {
  const res = await asUser(h, port)('GET', `/api/runs/${runId}`)
  return runDetailSchema.parse(res.body).usage
}
const rows = () => h.db.prepare('SELECT * FROM usage ORDER BY rowid').all() as Record<string, any>[]
const end = (status = 'succeeded') => h.db.prepare("UPDATE steps SET status = ?, ended_at = ?").run(status, h.clock.now())
const unmark = () => h.db.prepare('UPDATE runs SET usage_partial = 0').run()
const zero = { input: 0, output: 0, cacheRead: 0, cacheCreation: 0 }
const one = { input: 2, output: 76, cacheRead: 100, cacheCreation: 28622 }

describe('나누어 더하기', () => {
  test('query_source의 앞부분으로 메인, 서브에이전트, 그 밖을 나눈다', async () => {
    working()
    const sources = ['repl_main_thread', 'main', 'agent:builtin:Explore', 'agent:custom:x', 'subagent', 'quota_check', 'compact', 'agents', undefined]
    await send(...sources.map((query_source, i) => request(i, { query_source })))
    const times = (n: number) => ({ input: 2 * n, output: 76 * n, cacheRead: 100 * n, cacheCreation: 28622 * n })
    expect(await usage()).toEqual({ main: times(2), subagents: times(3), other: times(4), partial: false })
  })

  test('기록이 없으면 0이 아니라 null이고, 0개를 쓴 기록은 0이다', async () => {
    working()
    await send(record('user_prompt', 0))
    expect(await usage()).toBeNull()
    await send(request(1, { input_tokens: 0, output_tokens: 0, cache_read_tokens: 0, cache_creation_tokens: 0 }))
    expect(await usage()).toEqual({ main: zero, subagents: zero, other: zero, partial: false })
  })

  test('숫자는 글자로 와도 읽는다', async () => {
    working()
    const text = request(0, { input_tokens: '2', output_tokens: '76', cache_read_tokens: '100', cache_creation_tokens: '28622', 'event.sequence': '0' })
    text.attributes.find((a) => a.key === 'output_tokens')!.value = { intValue: '76' } as never
    text.attributes.find((a) => a.key === 'cache_read_tokens')!.value = { doubleValue: 100 } as never
    await send(text)
    expect(await usage()).toMatchObject({ main: one, partial: false })
  })

  test('토큰 수로 읽을 수 없으면 저장하지 않고 빠진 것이 있다고 알린다', async () => {
    working()
    await send(request(0))
    let seq = 0
    for (const output_tokens of [-1, 1.5, 1e12, '-1', '1e3', '', 'x', undefined]) {
      unmark()
      const res = await post(batch(request(++seq, { output_tokens })))
      expect(res).toMatchObject({ status: 200, body: { partialSuccess: { rejectedLogRecords: '1' } } })
      expect(await usage()).toMatchObject({ main: one, partial: true })
    }
    expect(h.events('sessions.usage_unchecked')).toEqual([{ reason: 'unreadable' }])
    expect(errors.join()).toContain('사용량')
  })
})

describe('어느 실행의 것인가', () => {
  test('요청 시각에 하던 단계에 붙인다. 60초 안에 끝난 단계까지이고, 없으면 업무에만 남긴다', async () => {
    await send(request(0))
    h.clock.advance(1000)
    const run = working()
    const began = h.clock.now()
    h.clock.advance(10_000)
    end()
    const ended = h.clock.now()
    h.clock.advance(300_000)
    await send(request(1, {}, began - 1), request(2, {}, began + 5000), request(3, {}, ended + 60_000), request(4, {}, ended + 60_001))
    expect(rows().map((r) => r.run_id)).toEqual([null, null, run, run, null])
    expect(rows()[2]).toMatchObject({ work_id: 'w', step_id: h.stepRow('draft').id, at: began + 5000 })
  })

  test('끝난 단계보다 하고 있는 단계가 먼저다', async () => {
    const run = working()
    h.clock.advance(1000)
    h.db.prepare("INSERT INTO steps (id, run_id, step_key, kind, status, attempt, started_at, ended_at) VALUES ('old', ?, 'draft', 'agent', 'failed', 9, ?, ?)")
      .run(run, h.clock.now() - 500, h.clock.now() - 100)
    await send(request(0))
    expect(rows()[0]!.step_id).not.toBe('old')
  })

  test('업무를 맡지 않은 창의 것은 실행에 붙이지 않고, 맡았던 창의 늦은 것은 붙인다', async () => {
    const run = working()
    await post(batch(request(0), request(5)), 'w-other')
    await send(request(0))
    expect(await usage()).toMatchObject({ main: one, partial: false })
    h.db.prepare("UPDATE sessions SET window_id = 'w-new'").run()
    await send(request(1))
    expect(rows().map((r) => r.run_id)).toEqual([null, null, run, run])
  })
})

describe('되풀이와 빠진 번호', () => {
  test('같은 request_id는 한 번만 센다. 같은 묶음이 다시 와도 그대로다', async () => {
    working()
    const records = [request(0, { request_id: 'a' }), record('tool_result', 1), request(2, { request_id: 'a' }), request(3, { request_id: 'b' })]
    for (let i = 0; i < 3; i++) await send(...records)
    expect([rows().length, await usage()]).toMatchObject([2, { main: { input: 4 }, partial: false }])
  })

  test('request_id가 없으면 내용이 모두 같은 것만 같은 기록이다', async () => {
    working()
    const records = [request(0, { request_id: undefined }), request(1, { request_id: undefined })]
    for (let i = 0; i < 2; i++) await send(...records)
    expect(rows().length).toBe(2)
    // 시각도 없으면 다시 온 것인지 알 수 없다.
    const blind = { ...request(2, { request_id: undefined, 'event.timestamp': undefined }), timeUnixNano: undefined }
    expect((await post(batch(blind))).body).toMatchObject({ partialSuccess: { rejectedLogRecords: '1' } })
    expect([rows().length, (await usage())!.partial]).toEqual([2, true])
  })

  test('번호는 모든 이벤트로 센다. 순서가 섞여도 되지만 건너뛰면 partial이다', async () => {
    working()
    await send(record('tool_result', 1), request(0), record('hook_execution_start', 2))
    await send(request(3))
    expect((await usage())!.partial).toBe(false)
    await send(request(5))
    expect(await usage()).toMatchObject({ main: { input: 6 }, partial: true })
  })

  test('빠졌던 묶음이 늦게 오면 숫자는 더하고 표시는 남긴다', async () => {
    working()
    await send(request(0))
    await send(request(2))
    await send(request(1))
    await send(request(1, { request_id: `req_${requests}` }))
    expect(await usage()).toMatchObject({ main: { input: 6 }, partial: true })
    // 늦게 온 묶음이 번호를 되돌리지 않는다.
    expect(h.db.prepare('SELECT last_seq FROM usage_windows').pluck().all()).toEqual([2])
  })

  test('처음 것이 0이 아니면 앞이 빠진 것이다. 새 창은 0부터 다시 세고 앞 실행은 건드리지 않는다', async () => {
    const run = working()
    h.clock.advance(1000)
    await send(request(0))
    h.clock.advance(1000)
    end()
    h.db.prepare("UPDATE runs SET status = 'succeeded'").run()
    h.clock.advance(1_000_000)
    await send(record('user_prompt', 1))
    h.clock.advance(1_000_000)
    h.db.prepare("UPDATE sessions SET window_id = 'w-2'").run()
    const next = h.startRun('w')
    begin(next)
    h.clock.advance(1000)
    expect((await post(batch(request(0)), 'w-2')).status).toBe(200)
    expect([(await usage(run))!.partial, (await usage(next))!.partial]).toEqual([false, false])
    h.db.prepare("UPDATE sessions SET window_id = 'w-3'").run()
    expect((await post(batch(request(7)), 'w-3')).status).toBe(200)
    expect([(await usage(run))!.partial, (await usage(next))!.partial]).toEqual([false, true])
  })

  test('빠진 동안 하던 실행만 partial이다', async () => {
    const run = working()
    await send(request(0))
    h.clock.advance(1000)
    end()
    h.db.prepare("UPDATE runs SET status = 'succeeded'").run()
    h.clock.advance(200_000)
    await send(record('user_prompt', 1))
    h.clock.advance(1000)
    await send(record('user_prompt', 9))
    expect((await usage(run))!.partial).toBe(false)
  })

  test('마지막 번호는 Hub를 다시 켜도 남고, 묶음마다 한 번만 쓴다', async () => {
    working()
    await send(request(0), request(1))
    const before = h.writes
    await send(request(2), record('a', 3), request(4))
    expect(h.writes - before).toBe(1)
    const run = h.stepRow('draft').run_id
    await app.close()
    await s.engine.stop()
    h.restart()
    await boot()
    await send(request(5))
    expect((await usage(run))!.partial).toBe(false)
    await send(request(7))
    expect((await usage(run))!.partial).toBe(true)
  })
})

describe('받기', () => {
  test('계정 정보와 다른 이벤트의 내용은 DB와 기록에 남지 않는다', async () => {
    working()
    await post(batch(record('user_prompt', 0, { prompt: 'secret-prompt' }), request(1), request(2, { input_tokens: 'secret-number' }), 'secret-record'))
    const tables = h.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[]
    const all = tables.map((name) => JSON.stringify(h.db.prepare(`SELECT * FROM "${name}"`).all())).join()
    expect(all).toContain('claude-opus-5-6')
    expect(all + errors.join()).not.toMatch(/secret-|secret@/)
  })

  test.each(['', '${HUB_WINDOW_ID}'])('창을 알리지 않으면 숫자는 저장하되 partial로 두고 한 번 알린다: "%s"', async (windowId) => {
    working()
    for (let i = 0; i < 2; i++) expect(await post(batch(request(i)), windowId)).toMatchObject({ status: 200, body: {} })
    expect(await usage()).toMatchObject({ main: { input: 4 }, partial: true })
    expect(h.events('sessions.usage_unchecked')).toEqual([{ reason: 'window' }])
    expect(errors.join()).toContain('X-Hub-Window')
  })

  test('번호가 없는 요청은 숫자를 세되 partial로 두고 이벤트는 한 번만 남긴다', async () => {
    working()
    await send(request(0))
    expect(await usage()).toMatchObject({ main: one, partial: false })
    for (const seq of [undefined, 'x' as never]) {
      unmark()
      await send(request(seq))
      expect((await usage())!.partial).toBe(true)
    }
    expect((await usage())!.main.input).toBe(6)
    expect(h.events('sessions.usage_unchecked')).toEqual([{ reason: 'sequence' }])
    expect(errors.join()).toContain('event.sequence')
  })

  test('읽을 수 없는 본문은 다시 보내지 않을 답을 주고 빠진 것이 있다고 남긴다', async () => {
    working()
    await send(request(0))
    const bodies = [['{', 400], ['{"resourceLogs":1}', 400], ['[]', 400], [`"${'x'.repeat(4 * 1024 * 1024)}"`, 413]] as const
    for (const [payload, status] of bodies) {
      unmark()
      const res = await app.inject({
        method: 'POST', url: '/hooks/usage', payload,
        headers: { host: '127.0.0.1:0', authorization: `Bearer ${tokenOf(h, 'w', 'hook')}`, 'x-hub-window': 'w-i1', 'content-type': 'application/json' },
      })
      expect(res.statusCode).toBe(status)
      expect((await usage())!.partial).toBe(true)
    }
    expect(h.events('sessions.usage_unchecked')).toEqual([{ reason: 'unreadable' }])
  })

  test('기록이 없는 요청은 받기만 한다', async () => {
    const before = h.writes
    for (const body of [{}, { resourceLogs: [] }, batch()]) expect(await post(body)).toMatchObject({ status: 200, body: {} })
    expect(h.writes).toBe(before)
  })

  test('모양이 틀린 기록이 섞여도 나머지는 센다', async () => {
    working()
    const broken = [null, 1, {}, { attributes: 'x' }, { attributes: [null, { key: 1 }, { key: 'event.name' }] }]
    const body = { resourceLogs: [null, { scopeLogs: 1 }, ...batch(...broken, request(0)).resourceLogs] }
    expect((await post(body)).status).toBe(200)
    expect(await usage()).toMatchObject({ main: one, partial: true })
  })

  test('저장하지 못하면 다시 보내게 503으로 답하고, 다시 오면 센다', async () => {
    working()
    const body = batch(request(0))
    h.db.exec('ALTER TABLE usage RENAME TO hidden')
    expect((await post(body)).status).toBe(503)
    h.db.exec('ALTER TABLE hidden RENAME TO usage')
    expect((await post(body)).status).toBe(200)
    expect(await usage()).toMatchObject({ main: one, partial: false })
  })

  test('bridge 토큰과 틀린 토큰으로는 받지 않는다', async () => {
    for (const token of [tokenOf(h), 'x']) expect((await post(batch(request(0)), 'w-i1', { authorization: `Bearer ${token}` })).status).toBe(401)
    expect(rows()).toEqual([])
  })
})
