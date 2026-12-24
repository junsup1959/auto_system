import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import WebSocket from 'ws'
import { startHub } from '../hub.mjs'
import { bridgeEnv, cleanup, ROOT, setupHub, sleep, startClient, until } from './helpers.mjs'

const CHANNEL = 'notifications/claude/channel'
const VERDICT = 'notifications/claude/channel/permission'

test('협상된 개정판이 2026-07-28보다 이르고 Hub에 보고된다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h)
  t.diagnostic(`협상된 개정판: ${c.revision}`)
  assert.match(c.revision, /^\d{4}-\d{2}-\d{2}$/)
  assert.ok(c.revision < '2026-07-28')
  const caps = c.client.getServerCapabilities()
  assert.deepEqual(caps.experimental, { 'claude/channel': {}, 'claude/channel/permission': {} })
  assert.deepEqual(caps.tools, {})
  const { bridge } = (await h.control('GET', 'status')).body
  assert.equal(bridge.protocol_negotiated, c.revision)
  assert.equal(bridge.client.name, 'fake-claude')
  const { tools } = await c.client.listTools()
  assert.deepEqual(tools.map(x => x.name), ['ack', 'reply', 'complete_step'])
  assert.deepEqual(tools[2].inputSchema.required, ['run_id', 'step_id', 'summary'])
})

test('클라이언트가 2026-07-28을 요구해도 이전 개정판으로 답하고 stdout에는 MCP만 나온다', async t => {
  const h = await setupHub(t)
  const child = spawn(process.execPath, [join(ROOT, 'bridge.mjs')], { env: { ...process.env, ...bridgeEnv(h) } })
  cleanup(t, () => child.kill())
  const lines = []
  createInterface({ input: child.stdout }).on('line', l => lines.push(JSON.parse(l)))
  const write = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
  write({ id: 1, method: 'server/discover', params: {} })
  await until(() => lines.length === 1, '모르는 요청의 응답')
  assert.equal(lines[0].error.code, -32601)
  write({ id: 2, method: 'initialize', params: { protocolVersion: '2026-07-28', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } })
  await until(() => lines.length === 2, 'initialize 응답')
  assert.ok(lines[1].result.protocolVersion < '2026-07-28')
  write({ method: 'notifications/initialized' })
  const { bridge } = await until(async () => {
    const s = (await h.control('GET', 'status')).body
    return s.bridge.connected && s
  }, 'Hub 연결')
  assert.equal(bridge.protocol_requested, '2026-07-28')
  assert.equal(bridge.protocol_negotiated, lines[1].result.protocolVersion)
})

test('Hub 메시지가 meta를 유지한 채 채널 알림으로 도착한다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h)
  const text = '안녕하세요 <b>"따옴표"</b>\n둘째 줄'
  const sent = await h.control('POST', 'send', { text, meta: { run_id: 'r1', step_id: 's1' } })
  assert.equal(sent.status, 200)
  const n = await c.next(CHANNEL)
  assert.deepEqual(n.params, { content: text, meta: { run_id: 'r1', step_id: 's1', message_id: sent.body.message_id } })
  assert.equal((await h.control('POST', 'send', { text: 'x', meta: { 'run-id': '1' } })).status, 400)
})

test('도구 호출이 Hub에 도착한다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h)
  const { message_id } = (await h.control('POST', 'send', { text: '시험' })).body
  const call = (name, args) => c.client.callTool({ name, arguments: args })
  assert.ok(!(await call('ack', { message_id })).isError)
  assert.ok(!(await call('reply', { message_id, text: '답변' })).isError)
  assert.ok(!(await call('complete_step', { run_id: 'r', step_id: 's', summary: '끝' })).isError)
  assert.ok((await call('ack', { message_id: 'm_none' })).isError)
  assert.ok((await call('ack', {})).isError)
  assert.ok((await call('constructor', {})).isError)
  const s = (await h.control('GET', 'status')).body
  assert.equal(s.messages[0].state, 'acked')
  assert.deepEqual(s.messages[0].replies, ['답변'])
  assert.equal(s.steps[0].summary, '끝')
})

test('승인 요청의 허용과 거절이 왕복하고 같은 id의 두 번째 판정은 거부된다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h)
  for (const [request_id, behavior, other] of [['abcde', 'allow', 'deny'], ['fghij', 'deny', 'allow']]) {
    const params = { request_id, tool_name: 'Bash', description: 'Run shell command', input_preview: '{"command":"echo ⋯ 5 code points elided ⋯"}' }
    await c.askPermission(params)
    const [p] = await until(async () => {
      const list = (await h.control('GET', 'permissions')).body
      return list.length && list
    }, '승인 요청')
    assert.equal(p.input_preview, params.input_preview)
    assert.equal((await h.control('POST', 'verdict', { request_id, behavior })).status, 200)
    assert.deepEqual((await c.next(VERDICT)).params, { request_id, behavior })
    assert.equal((await h.control('POST', 'verdict', { request_id, behavior: other })).status, 409)
    assert.equal((await h.control('GET', 'permissions')).body.length, 0)
  }
  assert.equal((await h.control('POST', 'verdict', { request_id: 'zzzzz', behavior: 'allow' })).status, 404)
  await sleep(200)
  assert.equal(c.notifications.length, 0, '거부된 판정은 전달되지 않는다')
})

test('연결이 끊겨도 bridge는 그대로이고 붙잡은 호출은 한 번만 전달된다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h)
  const pid = c.transport.pid
  const before = (await h.control('GET', 'status')).body.bridge
  await h.control('POST', 'drop', { seconds: 1.5 })
  await until(async () => !(await h.control('GET', 'status')).body.bridge.connected, '연결 끊김')
  assert.equal((await h.control('POST', 'send', { text: 'x' })).status, 409)

  let done = false
  const call = c.client.callTool({ name: 'complete_step', arguments: { run_id: 'r', step_id: 's', summary: '보류' } })
    .finally(() => (done = true))
  await c.askPermission({ request_id: 'abcde', tool_name: 'Bash', description: 'd', input_preview: '{}' })
  await sleep(500)
  assert.equal(done, false, '끊긴 동안에는 붙잡아 둔다')
  assert.ok(!(await call).isError)

  const after = (await h.control('GET', 'status')).body
  assert.equal(c.transport.pid, pid)
  assert.equal(after.bridge.pid, pid)
  assert.equal(after.bridge.instance_id, before.instance_id)
  assert.equal(after.steps.length, 1)
  assert.equal(after.pending_permissions, 1)
  assert.equal(h.events().filter(e => e.type === 'tool_call').length, 1)
  await h.control('POST', 'send', { text: '다시 연결됨' })
  assert.equal((await c.next(CHANNEL)).params.content, '다시 연결됨')
})

test('Hub를 다시 시작해도 bridge가 스스로 재연결한다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h)
  await h.hub.close()
  const call = c.client.callTool({ name: 'complete_step', arguments: { run_id: 'r', step_id: 's', summary: '재시작' } })
  await sleep(300)
  const again = await startHub({ port: h.port, runDir: h.runDir })
  cleanup(t, () => again.close())
  assert.ok(!(await call).isError)
  const s = (await h.control('GET', 'status')).body
  assert.equal(s.bridge.pid, c.transport.pid)
  assert.equal(s.steps.length, 1)
})

test('같은 요청 id가 두 번 와도 한 번만 처리한다', async t => {
  const h = await setupHub(t)
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/session`, { headers: { Authorization: `Bearer ${h.token('session')}` } })
  const results = []
  ws.on('message', m => results.push(JSON.parse(m)))
  await new Promise((ok, no) => ws.on('open', ok).on('error', no))
  ws.send(JSON.stringify({ type: 'hello', instance_id: 'raw' }))
  const frame = JSON.stringify({ type: 'call', id: 'same', tool: 'complete_step', args: { run_id: 'r', step_id: 's', summary: '' } })
  ws.send(frame)
  ws.send(frame)
  await until(() => results.length === 2, '두 응답')
  assert.deepEqual(results[0], results[1])
  assert.equal((await h.control('GET', 'status')).body.steps.length, 1)
})

test('제한 시간 안에 다시 연결되지 않으면 도구 호출이 실패하고 나중에 보내지지 않는다', async t => {
  const h = await setupHub(t)
  const c = await startClient(t, h, { BRIDGE_HOLD_MS: '300' })
  await h.control('POST', 'drop', { seconds: 1 })
  const r = await c.client.callTool({ name: 'complete_step', arguments: { run_id: 'r', step_id: 's', summary: '' } })
  assert.ok(r.isError)
  await until(async () => (await h.control('GET', 'status')).body.bridge.connected, '재연결')
  await sleep(200)
  assert.equal((await h.control('GET', 'status')).body.steps.length, 0)
})

test('새 세션의 bridge가 이전 bridge를 대신하고 이전 것은 다시 연결하지 않는다', async t => {
  const h = await setupHub(t)
  const first = await startClient(t, h)
  const second = await startClient(t, h)
  await until(async () => (await h.control('GET', 'status')).body.bridge.pid === second.transport.pid, '교체')
  await sleep(700)
  assert.equal((await h.control('GET', 'status')).body.bridge.pid, second.transport.pid)
  assert.ok((await first.client.callTool({ name: 'complete_step', arguments: { run_id: 'r', step_id: 's', summary: '' } })).isError)
})

for (const connected of [true, false]) {
  test(`stdin이 닫히면 bridge가 300ms 안에 끝난다 (Hub 연결 ${connected ? '있음' : '없음'})`, async t => {
    const h = await setupHub(t)
    const env = bridgeEnv(h, connected ? {} : { HUB_URL: 'ws://127.0.0.1:1/session' })
    const child = spawn(process.execPath, [join(ROOT, 'bridge.mjs')], { env: { ...process.env, ...env } })
    cleanup(t, () => child.kill())
    const write = m => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
    const exit = new Promise(r => child.on('exit', code => r({ code, at: Date.now() })))
    write({ id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'raw', version: '0' } } })
    await new Promise(r => child.stdout.once('data', r))
    write({ method: 'notifications/initialized' })
    if (connected) await until(async () => (await h.control('GET', 'status')).body.bridge.connected, '연결')
    else await sleep(300)
    const started = Date.now()
    child.stdin.end()
    const { code, at } = await exit
    assert.equal(code, 0)
    assert.ok(at - started < 300, `${at - started}ms`)
  })
}
