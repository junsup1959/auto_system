import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { request } from 'node:http'
import { join } from 'node:path'
import { test } from 'node:test'
import WebSocket from 'ws'
import { ROOT, run, setupHub, tempDir } from './helpers.mjs'

// fetch는 Host와 Origin을 바꿀 수 없으므로 http.request를 쓴다.
const raw = (h, { method = 'POST', path, headers = {}, body = '' }) =>
  new Promise((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port: h.port, method, path, headers }, res => {
      const chunks = []
      res.on('data', c => chunks.push(c)).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }))
    })
    req.on('error', reject).end(body)
  })

const wsStatus = (h, headers) =>
  new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${h.port}/session`, { headers })
    ws.on('open', () => (ws.terminate(), resolve(101)))
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
    ws.on('error', () => {})
  })

const bearer = t => ({ Authorization: `Bearer ${t}` })

test('토큰이 없거나 틀리거나 용도가 다르면 거부한다', async t => {
  const h = await setupHub(t)
  const [session, hook, control] = ['session', 'hook', 'control'].map(h.token)
  assert.equal(new Set([session, hook, control]).size, 3)
  for (const headers of [{}, bearer(''), bearer('wrong'), bearer(control), bearer(session)]) {
    assert.equal((await raw(h, { path: '/hooks/Stop', headers, body: '{}' })).status, 401)
  }
  for (const headers of [{}, bearer(hook), bearer(session)]) {
    assert.equal((await raw(h, { method: 'GET', path: '/control/status', headers })).status, 401)
  }
  for (const headers of [{}, bearer('wrong'), bearer(hook), bearer(control)]) assert.equal(await wsStatus(h, headers), 401)
  assert.equal(await wsStatus(h, bearer(session)), 101)
})

test('hook 토큰이 온 상태를 구분해 기록하고 토큰 값은 남기지 않는다', async t => {
  const h = await setupHub(t)
  const hook = h.token('hook')
  await raw(h, { path: '/hooks/Stop', body: '{}' })
  await raw(h, { path: '/hooks/Stop', headers: bearer(''), body: '{}' })
  await raw(h, { path: '/hooks/Stop', headers: bearer('$HUB_HOOK_TOKEN'), body: '{}' })
  await raw(h, { path: '/hooks/Stop', headers: bearer('wrong'), body: '{}' })
  await raw(h, { path: '/hooks/Stop', headers: bearer(hook), body: JSON.stringify({ error: `x ${hook} y` }) })
  assert.deepEqual(h.events().filter(e => 'token' in e).map(e => e.token), ['missing', 'empty', 'unexpanded', 'wrong', 'expected'])
  const file = readFileSync(join(h.runDir, 'log', 'events.jsonl'), 'utf8')
  for (const k of ['session', 'hook', 'control']) assert.ok(!file.includes(h.token(k)))
})

test('다른 Host와 Origin 헤더를 거부한다', async t => {
  const h = await setupHub(t)
  const auth = bearer(h.token('control'))
  const get = headers => raw(h, { method: 'GET', path: '/control/status', headers: { ...auth, ...headers } })
  assert.equal((await get({})).status, 200)
  assert.equal((await get({ Host: `localhost:${h.port}` })).status, 200)
  for (const Host of ['evil.example', `evil.example:${h.port}`, `127.0.0.1.evil.example:${h.port}`, '127.0.0.1:1']) {
    assert.equal((await get({ Host })).status, 403)
  }
  for (const Origin of ['https://evil.example', `http://127.0.0.1:${h.port}`, 'null']) assert.equal((await get({ Origin })).status, 403)
  const ws = bearer(h.token('session'))
  assert.equal(await wsStatus(h, { ...ws, Origin: 'https://evil.example' }), 403)
  assert.equal(await wsStatus(h, { ...ws, Host: 'evil.example' }), 403)
})

test('PreToolUse는 차단 중에만 deny를 돌려주고 나머지는 빈 200이다', async t => {
  const h = await setupHub(t)
  const headers = bearer(h.token('hook'))
  const post = (event, body = '{"tool_name":"Bash"}') => raw(h, { path: `/hooks/${event}`, headers, body })
  const assertEmpty = r => assert.deepEqual([r.status, r.body], [200, ''])
  assertEmpty(await post('PreToolUse'))
  await h.control('POST', 'block', { on: true })
  for (const body of ['{"tool_name":"Bash"}', '깨진 JSON']) {
    const r = await post('PreToolUse', body)
    assert.equal(r.status, 200)
    assert.match(r.headers['content-type'], /application\/json/)
    const { hookSpecificOutput: out, ...rest } = JSON.parse(r.body)
    assert.deepEqual(rest, {})
    assert.equal(out.hookEventName, 'PreToolUse')
    assert.equal(out.permissionDecision, 'deny')
    assert.ok(out.permissionDecisionReason)
  }
  assertEmpty(await post('PermissionRequest'))
  assertEmpty(await post('Stop'))
  await h.control('POST', 'block', { on: false })
  assertEmpty(await post('PreToolUse'))
})

test('hook의 필드 이름 전체와 정해진 값만 기록한다', async t => {
  const h = await setupHub(t)
  await raw(h, {
    path: '/hooks/SubagentStop', headers: bearer(h.token('hook')),
    body: JSON.stringify({ session_id: 's1', agent_id: 'a1', agent_type: 'phase0-tester', background_tasks: [], error: 'e'.repeat(1000), tool_use_id: 'u1', tool_input: { command: 'echo after' }, tool_response: { secret: '비밀' } }),
  })
  const e = h.events().find(x => x.type === 'hook')
  assert.deepEqual(e.fields, ['agent_id', 'agent_type', 'background_tasks', 'error', 'session_id', 'tool_input', 'tool_response', 'tool_use_id'])
  assert.deepEqual([e.tool_use_id, e.tool_input], ['u1', '{"command":"echo after"}'])
  assert.deepEqual([e.session_id, e.agent_id, e.agent_type, e.has_background_tasks], ['s1', 'a1', 'phase0-tester', true])
  assert.ok(e.error.length < 400)
  assert.ok(!JSON.stringify(e).includes('비밀'))
})

test('command hook이 Hub에 전달하고, Hub가 없어도 조용히 끝난다', async t => {
  const h = await setupHub(t)
  const script = join(ROOT, 'session-start-hook.mjs')
  const input = JSON.stringify({ session_id: 's1', source: 'startup' })
  const go = url => run(process.execPath, [script, 'SessionStart', url, join(h.runDir, 'log', 'hook.log')], {
    input, env: { ...process.env, HUB_HOOK_TOKEN: h.token('hook') },
  })
  assert.deepEqual(await go(h.base), { code: 0, stdout: '', stderr: '' })
  const e = h.events().find(x => x.type === 'hook')
  assert.deepEqual([e.event, e.via, e.source, e.token], ['SessionStart', 'command', 'startup', 'expected'])
  const started = Date.now()
  assert.deepEqual(await go('http://127.0.0.1:1'), { code: 0, stdout: '', stderr: '' })
  assert.ok(Date.now() - started < 4000)
})

test('ctl.mjs로 Hub를 조작한다', async t => {
  const h = await setupHub(t)
  const ctl = (...args) => run(process.execPath, [join(ROOT, 'ctl.mjs'), ...args], {
    env: { ...process.env, PHASE0_PORT: String(h.port), PHASE0_RUN_DIR: h.runDir },
  })
  assert.equal(JSON.parse((await ctl('status')).stdout).bridge.connected, false)
  assert.equal(JSON.parse((await ctl('block', 'on')).stdout).block, true)
  assert.match((await ctl('tail', '1')).stdout, /"type":"block","on":true/)
  const send = await ctl('send', '--meta', 'run_id=r1', '한글 메시지')
  assert.equal(send.code, 1)
  assert.match(send.stderr, /409/)
  assert.equal((await ctl('allow', 'abcde')).code, 1)
  assert.equal((await ctl('nope')).code, 1)
  const noHub = await run(process.execPath, [join(ROOT, 'ctl.mjs'), 'status'], { env: { ...process.env, PHASE0_RUN_DIR: tempDir(t) } })
  assert.equal(noHub.code, 1)
  assert.match(noHub.stderr, /hub\.mjs/)
})
