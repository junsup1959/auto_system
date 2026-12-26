import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, test } from 'vitest'
import { startReceiver, type Totals } from '../../../scripts/measure-cli.ts'
import { Proc } from './processes.ts'

// 하루 넘게 앞선 시각은 받지 않으므로 지난 시각을 쓴다.
const AT = 1_750_000_000_000
const SCRIPT = join(import.meta.dirname, '../../../scripts/measure-cli.ts')
let tmp: string
let file: string
let server: Server
let url: string

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 측정 '))
  file = join(tmp, '합계.json')
  ;({ server, url } = await startReceiver(file))
})
afterEach(async () => {
  server.closeAllConnections()
  await new Promise((resolve) => server.close(resolve))
  rmSync(tmp, { recursive: true, force: true })
})

/** 실제 세션이 보낸 모양이다. 숫자는 수나 글자로 온다. */
const record = (name: string, seq: number, attributes: Record<string, unknown> = {}, at = AT + seq) => ({
  timeUnixNano: `${at}000000`, observedTimeUnixNano: `${at}000000`, body: { stringValue: `claude_code.${name}` },
  attributes: Object.entries({
    'user.id': 'secret-user', 'session.id': 'secret-session', 'user.email': 'secret@example.com', 'event.name': name,
    'event.timestamp': new Date(at).toISOString(), 'event.sequence': seq, ...attributes,
  }).filter(([, v]) => v !== undefined).map(([key, v]) => ({ key, value: typeof v === 'number' ? { intValue: v } : { stringValue: v } })),
})
const request = (seq: number, query_source: string, more: Record<string, unknown> = {}, at?: number) => record('api_request', seq, {
  model: 'claude-opus-5-6', input_tokens: 2, output_tokens: '76', cache_read_tokens: 100, cache_creation_tokens: 28622,
  request_id: `req_${seq}`, query_source, ...more,
}, at)
const post = (body: string, headers: Record<string, string> = { 'content-type': 'application/json' }) => fetch(url, { method: 'POST', headers, body })
async function send(...logRecords: unknown[]): Promise<void> {
  const res = await post(JSON.stringify({ resourceLogs: [{ resource: { attributes: [] }, scopeLogs: [{ scope: { name: 'x' }, logRecords }] }] }))
  expect(res.status).toBe(200)
}
const totals = () => JSON.parse(readFileSync(file, 'utf8')) as Totals
const times = (n: number) => ({ requests: n, input: 2 * n, cacheWrite: 28622 * n, cacheRead: 100 * n, output: 76 * n })

test('메인, 서브에이전트, 그 밖으로 나눠 더한다. 다시 온 묶음은 한 번만 세고 계정과 지시문은 남기지 않는다', async () => {
  const batch = [
    record('user_prompt', 0, { prompt: 'secret-prompt' }), request(1, 'quota_check'), request(2, 'repl_main_thread'),
    request(3, 'agent:builtin:Explore', { 'agent.name': 'Explore' }), request(4, 'repl_main_thread'),
  ]
  await send(...batch)
  await send(...batch)
  expect(totals()).toEqual({ main: times(2), subagents: times(1), other: times(1), missingEvents: 0, warnings: [] })
  expect(readFileSync(file, 'utf8')).not.toContain('secret')
})

test('빠진 번호를 알리고, 늦게 오면 지운다', async () => {
  await send(request(0, 'main'), request(3, 'main'))
  expect(totals()).toMatchObject({ main: times(2), missingEvents: 2, warnings: [expect.stringContaining('이벤트 2개')] })
  await send(record('tool_result', 1), request(2, 'main'))
  expect(totals()).toMatchObject({ main: times(3), missingEvents: 0, warnings: [] })
})

test('앞부분이 오지 않은 것도 빠진 것이다', async () => {
  await send(request(2, 'main'))
  expect(totals()).toMatchObject({ missingEvents: 2 })
})

test('합계를 믿을 수 없는 까닭을 모두 적는다', async () => {
  expect(totals().warnings).toEqual([expect.stringContaining('받은 요청이 없습니다')])
  await send(request(0, 'main'), request(0, 'main', { request_id: 'other' }, AT + 999), request(1, 'main', { output_tokens: -1 }))
  await send(request(2, 'main', { 'event.sequence': undefined }))
  expect((await post('{')).status).toBe(400)
  expect((await post('{"resourceLogs":1}')).status).toBe(400)
  expect(totals()).toMatchObject({ main: times(3) })
  const { warnings } = totals()
  expect(warnings).toHaveLength(4)
  for (const text of ['처음부터', '번호가 없는', '기록이 1개', '묶음이 2개']) expect(warnings.join('\n')).toContain(text)
})

test('다른 경로와 형식은 받지 않고, 있는 결과 파일을 덮어쓰지 않는다', async () => {
  expect((await fetch(url.replace('/v1/logs', '/'))).status).toBe(404)
  expect((await post('{}', { 'content-type': 'text/plain' })).status).toBe(415)
  await expect(startReceiver(file)).rejects.toThrow('이미 있는 파일')
})

test('명령은 창에 넣을 환경 변수를 보여 준다', async () => {
  const proc = new Proc([SCRIPT, join(tmp, 'b.json')])
  try {
    await proc.wait('안내', () => proc.stdout.includes('Ctrl+C'))
    const vars = Object.fromEntries([...proc.stdout.matchAll(/^\$env:(\w+) = '(.*)'$/gm)].map(([, name, value]) => [name, value]))
    expect(vars).toEqual({
      CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none', OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
      OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: expect.stringMatching(/^http:\/\/127\.0\.0\.1:\d+\/v1\/logs$/),
    })
    expect(proc.stderr).toBe('')
  } finally {
    await proc.crash()
  }
})
