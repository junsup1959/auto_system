import { type ChildProcess, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { hubPaths, openDb, startHub } from '@hub/hub'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { bridgeLog } from '../src/log.ts'
import { BOOT, type FakeClaude, MAIN, startFakeClaude } from './fake-claude.ts'
import { FakeHub, until } from './fake-hub.ts'

const TOKEN = 'c'.repeat(64)
const HOOK_TOKEN = 'd'.repeat(64)
let tmp: string
let runDir: string
let workspace: string
let tokenFile: string
let hub: FakeHub
let sessions: FakeClaude[]
let children: ChildProcess[]

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 세션 '))
  runDir = join(tmp, '운영 폴더', '.run', 'w')
  workspace = join(tmp, '작업 공간')
  mkdirSync(runDir, { recursive: true })
  mkdirSync(workspace)
  tokenFile = join(runDir, 'bridge.token')
  writeFileSync(tokenFile, TOKEN)
  hub = await new FakeHub(TOKEN).start()
  sessions = []
  children = []
})
afterEach(async () => {
  for (const session of sessions) await session.close()
  for (const child of children) if (child.exitCode === null) child.kill()
  await until('프로세스 종료', () => children.every((c) => c.exitCode !== null || c.signalCode !== null))
  await hub.stop()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

const env = (more: Record<string, string> = {}) => ({
  HUB_URL: hub.url, HUB_SESSION_ID: 's1', HUB_WINDOW_ID: 'v1', WORK_ID: 'w', WORK_TOKEN_FILE: tokenFile, HUB_HOOK_TOKEN: HOOK_TOKEN, ...more,
})
async function open(more?: Record<string, string>): Promise<FakeClaude> {
  const session = await startFakeClaude(env(more), workspace)
  sessions.push(session)
  return session
}
const log = () => readFileSync(join(runDir, 'bridge.log'), 'utf8')

test('도구 5개와 채널을 알리고 Hub에 인사한다', async () => {
  const session = await open()
  expect(session.client.getServerCapabilities()).toEqual({ experimental: { 'claude/channel': {}, 'claude/channel/permission': {} }, tools: {} })
  const { tools } = await session.client.listTools()
  expect(tools.map((t) => [t.name, t.inputSchema.required])).toEqual([
    ['ack', ['message_id']],
    ['reply', ['message_id', 'text']],
    ['request_decision', ['run_id', 'step_id', 'question', 'options']],
    ['complete_step', ['run_id', 'step_id', 'outputs', 'summary']],
    ['fail_step', ['run_id', 'step_id', 'reason']],
  ])
  expect(tools.every((t) => t.description && !('$schema' in t.inputSchema))).toBe(true)
  expect(await hub.joined()).toMatchObject({ sessionId: 's1', windowId: 'v1', pid: session.pid, negotiated: '2025-11-25', hookTokenHash: createHash('sha256').update(HOOK_TOKEN).digest('hex') })
  expect(JSON.stringify(hub.got)).not.toContain(HOOK_TOKEN)
  // Claude Code가 bridge에 넘기는 환경 변수는 여기에 적은 것이다.
  const { mcpServers } = JSON.parse(readFileSync(join(BOOT, '../.mcp.json'), 'utf8'))
  expect(Object.keys(mcpServers.bridge.env).sort()).toEqual(['HUB_BRIDGE_ENTRY', ...Object.keys(env())].sort())
})

test('채널 메시지와 승인 요청이 오간다. 없는 id는 빈 값으로 보내지 않는다', async () => {
  const session = await open()
  await hub.joined()
  const content = '안녕하세요 <b>"따옴표"</b>\n둘째 줄'
  hub.send({ type: 'message', content, meta: { message_id: 'm1', kind: 'instruction', run_id: 'r1', step_id: 's1' } })
  hub.send({ type: 'message', content: '확인', meta: { message_id: 'm2', kind: 'probe' } })
  await until('메시지', () => session.messages.length === 2)
  expect(session.messages).toEqual([
    { content, meta: { message_id: 'm1', kind: 'instruction', run_id: 'r1', step_id: 's1' } },
    { content: '확인', meta: { message_id: 'm2', kind: 'probe' } },
  ])

  const input_preview = '{"command":"echo ⋯ 5 code points elided ⋯"}'
  await session.requestPermission({ request_id: 'abcde', tool_name: 'Bash', description: 'Run shell command', input_preview })
  expect(await until('승인 요청', () => hub.asks[0]))
    .toMatchObject({ requestId: 'abcde', toolName: 'Bash', description: 'Run shell command', inputPreview: input_preview })
  hub.send({ type: 'verdict', requestId: 'abcde', behavior: 'allow' })
  await until('판정', () => session.verdicts.length === 1)
  expect(session.verdicts).toEqual([{ request_id: 'abcde', behavior: 'allow' }])
  expect(session.errors).toEqual([])
})

test('도구의 답을 돌려주고, 틀린 입력은 고칠 점을 알려 주며 Hub에 보내지 않는다', async () => {
  const session = await open()
  hub.onCall = ({ tool }) => (tool === 'ack' ? { ok: true, text: '확인' } : { ok: false, text: '산출물이 없습니다' })
  expect(await session.call('ack', { message_id: 'm1' })).toEqual({ ok: true, text: '확인' })
  const report = { run_id: 'r', step_id: 's', outputs: ['a.md'], summary: '끝' }
  expect(await session.call('complete_step', report)).toEqual({ ok: false, text: '산출물이 없습니다' })
  expect(hub.calls.map((c) => [c.tool, c.args])).toEqual([['ack', { message_id: 'm1' }], ['complete_step', report]])

  const wrong = await session.call('complete_step', { run_id: 'r', step_id: 's', outputs: 'a.md' })
  expect(wrong.ok).toBe(false)
  expect(wrong.text).toMatch(/outputs[^]*summary|summary[^]*outputs/)
  expect(wrong.text).not.toContain('run_id')
  expect(await session.call('constructor', {})).toEqual({ ok: false, text: '없는 도구입니다: constructor' })
  expect(hub.calls).toHaveLength(2)
})

test('Hub가 다시 뜨면 같은 bridge가 붙잡아 둔 호출을 보낸다', async () => {
  const session = await open()
  const { instanceId } = await hub.joined()
  await hub.stop()
  const held = session.call('complete_step', { run_id: 'r', step_id: 's', outputs: [], summary: '끝' })
  await until('붙잡음', () => log().includes('"held":true'))
  await hub.start()
  expect((await held).ok).toBe(true)
  expect(hub.hellos.at(-1)).toMatchObject({ instanceId, pid: session.pid })
  expect(hub.calls).toHaveLength(1)
})

test('토큰 파일이 없으면 이유를 남기고 생길 때까지 시도한다. 로그에는 토큰과 내용이 없고 작업 폴더에는 아무것도 쓰지 않는다', async () => {
  rmSync(tokenFile)
  const session = await open()
  await until('기록', () => existsSync(join(runDir, 'bridge.log')) && log().includes('ENOENT'))
  expect(hub.conns).toHaveLength(0)
  writeFileSync(tokenFile, TOKEN)
  await hub.joined()
  hub.send({ type: 'message', content: '비밀 지시', meta: { message_id: 'm1', kind: 'note' } })
  await until('메시지', () => session.messages.length === 1)
  await session.call('reply', { message_id: 'm1', text: '비밀 답변' })
  await session.requestPermission({ request_id: 'abcde', tool_name: 'Bash', description: '비밀 설명', input_preview: '비밀 입력' })
  await until('승인 요청', () => hub.asks.length === 1)
  await session.close()
  expect(log()).toContain('"message_id":"m1"')
  expect(log()).not.toMatch(/비밀/)
  expect(log()).not.toContain(TOKEN)
  expect(log()).not.toContain(HOOK_TOKEN)
  expect(readdirSync(workspace)).toEqual([])
})

test('로그 파일은 정한 크기를 넘지 않고, 쓰지 못해도 멈추지 않는다', () => {
  const file = join(tmp, 'small.log')
  const write = bridgeLog(file, 1000)
  for (let i = 0; i < 200; i++) write('event', { i })
  expect(readdirSync(tmp).filter((f) => f.startsWith('small')).sort()).toEqual(['small.log', 'small.log.1'])
  expect(statSync(file).size + statSync(`${file}.1`).size).toBeLessThanOrEqual(2000)
  expect(readFileSync(file, 'utf8')).toContain('"i":199')
  const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
  try {
    bridgeLog(join(tmp, '없는 폴더', 'a.log'))('event')
    expect(stderr).toHaveBeenCalledOnce()
  } finally {
    stderr.mockRestore()
  }
})

/** SDK를 거치지 않고 stdin과 stdout을 그대로 쓴다. */
function raw(vars: Record<string, string>) {
  const child = spawn(process.execPath, [BOOT], { env: { ...process.env, HUB_BRIDGE_ENTRY: MAIN, ...vars }, cwd: workspace, windowsHide: true })
  children.push(child)
  const seen = { child, stdout: '', stderr: '', lines: () => seen.stdout.split('\n').slice(0, -1).map((l) => JSON.parse(l) as any) }
  child.stdout.setEncoding('utf8').on('data', (text) => (seen.stdout += text))
  child.stderr.setEncoding('utf8').on('data', (text) => (seen.stderr += text))
  return { ...seen, seen, write: (m: object) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`) }
}
const initialize = (protocolVersion: string) => ({ id: 1, method: 'initialize', params: { protocolVersion, capabilities: {}, clientInfo: { name: 'raw', version: '0' } } })

test('2026-07-28을 요구해도 이전 개정판으로 답하고, 초기화가 끝난 뒤에 연결하며, stdout에는 MCP만 나온다', async () => {
  const { seen, write } = raw(env())
  write({ id: 0, method: 'server/discover', params: {} })
  write(initialize('2026-07-28'))
  await until('응답', () => seen.lines().length === 2)
  expect(seen.lines()[0].error.code).toBe(-32601)
  expect(seen.lines()[1].result.protocolVersion).toBe('2025-11-25')
  write({ id: 2, method: 'ping' })
  await until('응답', () => seen.lines().length === 3)
  expect(hub.conns).toHaveLength(0)
  write({ method: 'notifications/initialized' })
  expect((await hub.joined()).negotiated).toBe('2025-11-25')
  hub.send({ type: 'message', content: 'x', meta: { message_id: 'm', kind: 'probe' } })
  await until('알림', () => seen.lines().length === 4)
  expect(seen.lines().every((l) => l.jsonrpc === '2.0')).toBe(true)
})

test.each(['있음', '없음'])('stdin이 닫히면 바로 끝난다 (Hub %s)', async (connected) => {
  if (connected === '없음') await hub.stop()
  const { child, write, seen } = raw(env())
  write(initialize('2025-11-25'))
  await until('응답', () => seen.lines().length === 1)
  write({ method: 'notifications/initialized' })
  if (connected === '있음') await hub.joined()
  else await until('재시도', () => log().includes('hub_unreachable'))
  // 붙잡은 호출이 있어도 기다리지 않는다.
  hub.onCall = () => undefined
  write({ id: 2, method: 'tools/call', params: { name: 'ack', arguments: { message_id: 'm' } } })
  await until('호출', () => log().includes('"tool":"ack"'))
  const began = performance.now()
  child.stdin.end()
  await until('종료', () => child.exitCode !== null)
  // Claude Code는 300ms 뒤에 강제로 끝낸다(0단계). 시험 PC가 바쁠 때를 더한다.
  expect(performance.now() - began).toBeLessThan(1000)
  expect(child.exitCode).toBe(0)
  if (connected === '있음') await until('끊김', () => hub.conns[0]!.code !== undefined)
})

test('처리하지 못한 오류는 내용을 빼고 남긴 뒤 1로 끝나고 stdout에는 아무것도 쓰지 않는다', async () => {
  const entry = join(tmp, 'entry.mjs')
  writeFileSync(entry, `await import(${JSON.stringify(pathToFileURL(MAIN).href)})\nsetImmediate(() => { throw new TypeError('비밀 하나\\n    at 비밀 둘') })\n`)
  const { child, seen } = raw(env({ HUB_BRIDGE_ENTRY: entry }))
  await until('종료', () => child.exitCode !== null)
  expect(child.exitCode).toBe(1)
  const lines = log().trim().split('\n').map((l) => JSON.parse(l) as { event: string; error?: string; stack?: string[]; reason?: string })
  expect(lines.slice(-2)).toMatchObject([{ event: 'uncaught', error: 'TypeError' }, { event: 'exit', reason: 'uncaught' }])
  expect(lines.at(-2)!.stack!.join()).toContain('entry.mjs')
  expect(log() + seen.stderr).not.toContain('비밀')
  expect(seen.stdout).toBe('')
})

test.each([
  ['HUB_BRIDGE_ENTRY', '', '업무 세션이 아닙니다'],
  ['HUB_URL', '${HUB_URL}', 'HUB_URL'],
  ['HUB_SESSION_ID', '', 'HUB_SESSION_ID'],
  ['WORK_ID', '${WORK_ID}', 'WORK_ID'],
  ['WORK_TOKEN_FILE', 'bridge.token', 'WORK_TOKEN_FILE'],
  ['HUB_HOOK_TOKEN', '${HUB_HOOK_TOKEN}', 'HUB_HOOK_TOKEN'],
])('%s가 틀리면 이유를 stderr에 쓰고 끝난다', async (name, value, reason) => {
  const { child, seen } = raw(env({ [name]: value }))
  await until('종료', () => child.exitCode !== null && seen.stderr !== '')
  expect(child.exitCode).toBe(1)
  expect(seen.stderr).toContain(reason)
  expect(seen.stdout).toBe('')
})

test('실제 Hub에 연결해 확인 메시지에 답하면 connected가 된다', async () => {
  const root = join(tmp, '운영 폴더')
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config', 'settings.yaml'), `hub: { port: 0 }\nworkspaceRoot: ${JSON.stringify(join(tmp, 'ws'))}\n`)
  const real = await startHub({ root })
  const db = openDb(hubPaths(root).db)
  try {
    db.prepare("INSERT INTO projects (id, name) VALUES ('p', 'p')").run()
    real.works.create(
      'id: w\nname: 시험\nproject: p\ntype: document\nlifetime: recurring\ndataPolicy: external_ok\nsteps:\n  - { id: draft, kind: agent, goal: 쓴다 }\n', {})
    real.works.setStatus('w', 'active')
    const status = () => db.prepare("SELECT status FROM sessions WHERE work_id = 'w'").pluck().get()
    const session = await open({ HUB_URL: `ws://127.0.0.1:${real.port}/session`, HUB_HOOK_TOKEN: readFileSync(join(runDir, 'hook.token'), 'utf8') })
    const probe = await until('확인 메시지', () => session.messages[0])
    expect(probe.meta.kind).toBe('probe')
    expect(status()).toBe('checking')
    expect(await session.call('ack', { message_id: probe.meta.message_id })).toMatchObject({ ok: true })
    expect(status()).toBe('connected')
    await session.close()
    await until('끊김', () => status() === 'offline')
  } finally {
    db.close()
    await real.close()
  }
})
