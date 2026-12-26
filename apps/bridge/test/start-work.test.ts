import { spawn } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { type AddressInfo, createServer as createPipe } from 'node:net'
import { tmpdir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout } from 'node:timers/promises'
import type { Launch, LaunchRefusal } from '@hub/protocol'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { findClaude, readSubagents, startAll, startWork, type StartOptions, windowCommand } from '../src/start-work.ts'

// 프로세스를 여러 번 띄운다. PC가 바쁘면 기본값(5초)을 넘을 수 있다.
vi.setConfig({ testTimeout: 20_000 })

const FAKE = join(import.meta.dirname, 'fake-cli.ts')
const REPO = join(import.meta.dirname, '../../..')
const SAVED = '22222222-2222-4222-8222-222222222222'
const BLOCKED = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_CONFIG_DIR',
  'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD', 'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK', 'DISABLE_TELEMETRY', 'DO_NOT_TRACK',
]

let tmp: string
let root: string
let log: string
let server: Server
let port: number
let printed: string[]
/** 업무 id -> Hub의 답 */
let answers: Record<string, Partial<Launch> | LaunchRefusal>
/** 이 업무에는 JSON이 아닌 답을 한다. */
let garbled: string | undefined
/** Hub가 아는, 토큰이 없는 업무의 수 */
let missing: number
let env: NodeJS.ProcessEnv

beforeEach(async () => {
  tmp = mkdtempSync(join(tmpdir(), 'hub 시작 '))
  root = join(tmp, "운영 (1) & 100%'s")
  log = join(tmp, 'log')
  printed = []
  answers = {}
  garbled = undefined
  missing = 0
  server = createServer((req, res) => {
    if (req.url === '/internal/sessions') return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ missing }))
    const id = /^Bearer hook-(.+)$/.exec(req.headers.authorization ?? '')?.[1] ?? ''
    if (id !== '' && id === garbled) return void res.writeHead(200).end('<html>')
    const answer = answers[id]
    const status = req.url !== '/hooks/launch' || req.method !== 'GET' ? 404 : !answer ? 401 : 'error' in answer ? 409 : 200
    const ok = { workspace: join(tmp, '작업 공간', id), sessionId: null, model: 'opus', maxSubagents: 2, state: 'active', agent: true, free: 6 }
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(status === 200 ? { ...ok, ...answer } : status === 409 ? answer : { error: '업무 토큰이 필요합니다' }))
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  port = (server.address() as AddressInfo).port
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config', 'settings.yaml'), `hub: { port: ${port} }\nworkspaceRoot: C:/x\n`)
  env = { ...process.env, FAKE_LOG: log }
  for (const name of BLOCKED) delete env[name]
})
afterEach(async () => {
  server.closeAllConnections()
  if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()))
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
})

function addWork(id: string, answer: Partial<Launch> | LaunchRefusal = {}): void {
  mkdirSync(join(root, '.run', id), { recursive: true })
  writeFileSync(join(root, '.run', id, 'hook.token'), `hook-${id}`)
  answers[id] = answer
}
/** 플러그인을 이미 설치한 폴더로 만든다. */
function installed(id: string): void {
  mkdirSync(join(tmp, '작업 공간', id, '.claude'), { recursive: true })
  writeFileSync(join(tmp, '작업 공간', id, '.claude', 'settings.local.json'), '{}')
}
const options = (more: Partial<StartOptions> = {}): StartOptions =>
  ({ root, env, claude: { file: process.execPath, args: [FAKE] }, print: (line) => void printed.push(line), ...more })
interface Call { args: string[]; cwd: string; env: Record<string, string> }
const calls = (): Call[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as Call) : [])
/** 세션으로 띄운 것 */
const sessions = () => calls().filter(({ args }) => args[0] === '--name')
const valueOf = (args: string[], name: string) => args[args.indexOf(name) + 1]!

test('새 세션을 연다: 인자가 그대로 도착하고 설정 파일에는 토큰이 없다', async () => {
  addWork('w')
  env.FAKE_EXIT = '7'
  Object.assign(env, {
    OTEL_LOG_USER_PROMPTS: '1', otel_resource_attributes: 'x', HUB_WINDOW_ID: 'old',
    // 다른 Claude Code 세션 안에서 띄우면 물려받는다. SIMPLE은 hook과 플러그인을 끈다.
    CLAUDECODE: '1', claude_code_simple: '1', CLAUDE_CODE_SESSION_ID: 'x', CLAUDE_EFFORT: 'low', AI_AGENT: 'x', CLAUDE_CODE_GIT_BASH_PATH: 'C:\\g\\bash.exe',
    // 모델을 바꾸거나 요청에 헤더를 더한다.
    ANTHROPIC_DEFAULT_OPUS_MODEL: 'x', anthropic_custom_headers: 'x', ANTHROPIC_MODEL: 'x',
  })
  expect(await startWork('w', options())).toBe(7)

  const [{ args, cwd, env: got }] = sessions() as [Call]
  const run = join(root, '.run', 'w')
  expect(cwd).toBe(join(tmp, '작업 공간', 'w'))
  expect(valueOf(args, '--session-id')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4/)
  expect(JSON.parse(valueOf(args, '--agents'))).toEqual(readSubagents(join(REPO, 'config', 'subagents')))
  expect(valueOf(args, '--settings')).toBe(join(run, 'settings.json'))
  expect(readFileSync(valueOf(args, '--append-system-prompt-file'), 'utf8')).toBe(readFileSync(join(REPO, 'config', 'common-prompt.md'), 'utf8'))
  expect(args.at(-1)).toBe('plugin:hub-bridge@hub-local')

  const settings = readFileSync(join(run, 'settings.json'), 'utf8')
  expect(JSON.parse(settings).hooks.Stop[0].hooks[0].url).toBe(`http://127.0.0.1:${port}/hooks/Stop`)
  expect(got).toMatchObject({ HUB_HOOK_TOKEN: 'hook-w', HUB_SESSION_ID: valueOf(args, '--session-id'), WORK_ID: 'w', WORK_TOKEN_FILE: join(run, 'bridge.token') })
  expect(got.HUB_WINDOW_ID).toMatch(/^[0-9a-f-]{36}$/)
  expect(Object.keys(got).filter((name) => /^otel_/i.test(name)).sort()).toEqual([
    'OTEL_EXPORTER_OTLP_HEADERS', 'OTEL_EXPORTER_OTLP_LOGS_ENDPOINT', 'OTEL_EXPORTER_OTLP_LOGS_PROTOCOL', 'OTEL_LOGS_EXPORTER', 'OTEL_METRICS_EXPORTER',
  ])
  for (const call of calls()) {
    expect(Object.keys(call.env).filter((name) => /^(claude|anthropic|ai_agent)/i.test(name) && name !== 'CLAUDE_CODE_ENABLE_TELEMETRY')).toEqual(['CLAUDE_CODE_GIT_BASH_PATH'])
  }
  for (const text of [settings, printed.join('\n'), JSON.stringify(calls().map((call) => call.args))]) expect(text).not.toContain('hook-w')
})

test('저장된 세션은 이어서 열고, -New면 새로 연다. 창의 id는 열 때마다 다르고 플러그인은 한 번만 설치한다', async () => {
  addWork('w', { sessionId: SAVED })
  expect(await startWork('w', options())).toBe(0)
  expect(await startWork('w', options({ fresh: true }))).toBe(0)
  const [first, second] = sessions() as [Call, Call]
  expect([valueOf(first.args, '--resume'), first.args.includes('--session-id'), first.env.HUB_SESSION_ID]).toEqual([SAVED, false, SAVED])
  expect(second.args).not.toContain('--resume')
  expect(valueOf(second.args, '--session-id')).not.toBe(SAVED)
  expect(second.env.HUB_WINDOW_ID).not.toBe(first.env.HUB_WINDOW_ID)

  const plugin = calls().filter(({ args }) => args[0] === 'plugin' && args.at(-1) !== '--json')
  expect(plugin.map(({ args, cwd }) => [args.slice(1), cwd])).toEqual([
    [['marketplace', 'add', join(REPO, 'apps', 'bridge', 'marketplace')], first.cwd],
    [['install', 'hub-bridge@hub-local', '--scope', 'local'], first.cwd],
  ])
})

test('이어서 열지 못하면 -New를 알려 준다', async () => {
  addWork('w', { sessionId: SAVED })
  installed('w')
  env.FAKE_EXIT = '1'
  expect(await startWork('w', options())).toBe(1)
  expect(printed.join('\n')).toContain('-New')
})

test('구독이나 채널을 쓰지 못하게 하는 환경 변수가 있으면 값과 관계없이 멈춘다', async () => {
  addWork('w')
  for (const name of BLOCKED) {
    const error: Error = await startWork('w', options({ env: { ...env, [name.toLowerCase()]: 'secret-0' } })).then(() => new Error('열었다'), (e) => e)
    expect(error.message).toContain(name)
    expect(error.message).not.toContain('secret-0')
  }
  expect(calls()).toEqual([])
})

test('열 수 없는 이유를 그대로 보여 주고 claude를 띄우지 않는다', async () => {
  addWork('w', { error: '이미 열려 있습니다', reason: 'open' })
  await expect(startWork('w', options())).rejects.toThrow('이미 열려 있습니다')
  await expect(startWork('../w', options())).rejects.toThrow('업무 id')
  await expect(startWork('none', options())).rejects.toThrow('hook.token')
  delete answers.w
  await expect(startWork('w', options())).rejects.toThrow('업무 토큰이 필요합니다')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await expect(startWork('w', options())).rejects.toThrow(`127.0.0.1:${port}`)
  writeFileSync(join(root, 'config', 'settings.yaml'), 'hub: { port: 0 }')
  await expect(startWork('w', options())).rejects.toThrow('hub.port')
  expect(sessions()).toEqual([])
})

/** 세션이 열린 채로 있게 한다. 돌려준 함수를 부르면 끝난다. */
function holdSessions(): () => void {
  const file = join(tmp, 'release')
  env.FAKE_WAIT = file
  return () => writeFileSync(file, '')
}
const until = async (done: () => boolean) => {
  for (const end = Date.now() + 10_000; !done(); await setTimeout(20)) if (Date.now() > end) throw new Error('기다리던 일이 일어나지 않았습니다')
}

/** 다른 프로세스에서 업무 w를 연다. */
function startElsewhere() {
  const script = `const { startWork } = await import(${JSON.stringify(pathToFileURL(join(REPO, 'apps/bridge/src/start-work.ts')).href)})
    await startWork('w', { root: ${JSON.stringify(root)}, claude: ${JSON.stringify({ file: process.execPath, args: [FAKE] })} })`
  return spawn(process.execPath, ['--input-type=module', '-e', script], { env, stdio: 'ignore', windowsHide: true })
}
/** start-work.ts의 잠금과 같은 이름 */
const pipeOf = (workId: string) =>
  `\\\\.\\pipe\\hub-work-${createHash('sha256').update(JSON.stringify([realpathSync.native(root).toLowerCase(), workId])).digest('hex').slice(0, 32)}`

test('한 업무의 창은 하나만 연다. Hub에 붙기 전이어도, 운영 폴더를 다르게 적어도 같다', async () => {
  addWork('w')
  addWork('other')
  installed('w')
  installed('other')
  const release = holdSessions()
  const both = [startWork('w', options()), startWork('w', options())]
  try {
    // 진 쪽이 먼저 끝난다. 이긴 쪽은 아직 열려 있다.
    await expect(Promise.any(both.map((p) => p.then(() => { throw new Error('열었다') }, (e: Error) => e.message)))).resolves.toContain('이미')
    await until(() => sessions().length === 1)
    symlinkSync(root, join(tmp, 'link'), 'junction')
    for (const other of [root.toUpperCase(), join(tmp, 'link')]) await expect(startWork('w', options({ root: other }))).rejects.toThrow('이미')
    const opened: string[] = []
    expect(await startAll({ ...options(), open: async (id) => void opened.push(id) })).toBe(0)
    expect(opened).toEqual(['other'])
    expect(printed.join('\n')).toMatch(/w: 건너뜁니다. .*이미/)
  } finally {
    release()
  }
  expect((await Promise.allSettled(both)).map(({ status }) => status).sort()).toEqual(['fulfilled', 'rejected'])
  expect(sessions()).toHaveLength(1)
  expect(await startWork('w', options())).toBe(0)
})

test('시작 스크립트가 강제로 끝나면 다시 열 수 있다', async () => {
  addWork('w')
  installed('w')
  const release = holdSessions()
  const child = startElsewhere()
  try {
    await until(() => sessions().length === 1)
    await expect(startWork('w', options())).rejects.toThrow('이미')
    const ended = new Promise((resolve) => child.on('exit', resolve))
    child.kill('SIGKILL')
    await ended
    // 가짜 세션은 아직 떠 있다. 잠금이 풀린 것은 시작 스크립트가 끝났기 때문이다.
    const again = startWork('w', options())
    await until(() => sessions().length === 2)
    release()
    expect(await again).toBe(0)
  } finally {
    child.kill('SIGKILL')
    release()
  }
})

test('잠금에 붙어서 읽지 않는 프로그램이 있어도 시작 스크립트가 끝난다', async () => {
  addWork('w')
  installed('w')
  const release = holdSessions()
  const child = startElsewhere()
  let client: number | undefined
  try {
    await until(() => sessions().length === 1)
    client = openSync(pipeOf('w'), 'r+')
    release()
    await until(() => child.exitCode !== null)
    expect(child.exitCode).toBe(0)
  } finally {
    child.kill('SIGKILL')
    if (client !== undefined) closeSync(client)
    release()
  }
})

test('다른 프로그램이 잠금의 이름을 쓰고 있으면 열린 창으로 보지 않는다', async () => {
  addWork('a')
  addWork('b')
  const greet = ['', 'hello\n']
  const pipe = createPipe((socket) => void socket.on('error', () => {}).end(greet.shift() ?? ''))
  await new Promise<void>((resolve) => pipe.listen(pipeOf('a'), resolve))
  try {
    await expect(startWork('a', options())).rejects.toThrow('다른 프로그램')
    const opened: string[] = []
    expect(await startAll({ ...options(), open: async (id) => void opened.push(id) })).toBe(1)
    expect(opened).toEqual(['b'])
    expect(printed.join('\n')).toMatch(/a: 열지 못했습니다. .*다른 프로그램/)
  } finally {
    await new Promise((resolve) => pipe.close(resolve))
  }
})

test('Hub의 답 하나가 이상한 것은 Hub가 꺼진 것이 아니다', async () => {
  addWork('a')
  addWork('b')
  garbled = 'a'
  await expect(startWork('a', options())).rejects.toThrow('답을 읽을 수 없습니다')
  const opened: string[] = []
  expect(await startAll({ ...options(), open: async (id) => void opened.push(id) })).toBe(1)
  expect(opened).toEqual(['b'])
  expect(printed.join('\n')).toMatch(/a: 열지 못했습니다. .*답을 읽을 수 없습니다/)
})

test('-All은 열 업무가 없어도 Hub를 확인하고, 토큰이 없는 업무가 있으면 실패다', async () => {
  const all = { ...options(), open: async () => {} }
  expect(await startAll(all)).toBe(0)
  missing = 2
  expect(await startAll(all)).toBe(1)
  expect(printed.join('\n')).toMatch(/토큰.* 2개/)
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await expect(startAll(all)).rejects.toThrow(`127.0.0.1:${port}`)
})

test('명령줄 한도를 넘으면 열지 않는다', async () => {
  addWork('w', { model: 'm'.repeat(32_767) })
  installed('w')
  await expect(startWork('w', options())).rejects.toThrow('32767')
  expect(sessions()).toEqual([])
})

test('플러그인을 설치하지 못했거나 Claude Code가 오래됐으면 열지 않는다', async () => {
  addWork('w')
  await expect(startWork('w', options({ env: { ...env, FAKE_FAIL: 'plugin install' } }))).rejects.toThrow('가짜 실패')
  await expect(startWork('w', options({ env: { ...env, FAKE_VERSION: '2.1.99 (Claude Code)' } }))).rejects.toThrow('2.1.99')
  expect(sessions()).toEqual([])
})

test('-All은 agent 단계가 있는 활성 업무만 하나씩 열고, 하나가 실패해도 나머지를 연다', async () => {
  addWork('a')
  addWork('b', { error: '이미 열려 있습니다', reason: 'open' })
  addWork('c', { state: 'paused' })
  addWork('d', { agent: false })
  addWork('e')
  addWork('f')
  delete answers.e
  addWork('g')
  mkdirSync(join(root, '.run', 'no-token'))
  const opened: string[] = []
  const open = async (workId: string) => {
    opened.push(workId)
    if (workId === 'a') throw new Error('창을 못 열었습니다')
  }
  expect(await startAll({ ...options(), open })).toBe(1)
  expect(opened).toEqual(['a', 'f', 'g'])
  for (const text of ['창을 못 열었습니다', 'e: 열지 못했습니다. 업무 토큰이 필요합니다']) expect(printed.join('\n')).toContain(text)

  // 이미 열린 것과 대상이 아닌 것만 있으면 실패가 아니다.
  for (const id of ['a', 'e', 'f', 'g']) rmSync(join(root, '.run', id), { recursive: true })
  expect(await startAll({ ...options(), open })).toBe(0)
  expect(opened).toHaveLength(3)
})

test('-All은 자리가 남은 만큼만 열고 나머지를 알린다', async () => {
  for (const id of ['a', 'b', 'c']) addWork(id, { free: 2 })
  const opened: string[] = []
  expect(await startAll({ ...options(), open: async (workId) => void opened.push(workId) })).toBe(1)
  expect(opened).toEqual(['a', 'b'])
  expect(printed.join('\n')).toMatch(/c: .*maxOpenSessions/)
})

test('-All은 Hub가 꺼져 있으면 한 번만 알리고 멈춘다', async () => {
  addWork('a')
  addWork('b')
  await new Promise<void>((resolve) => server.close(() => resolve()))
  await expect(startAll({ ...options(), open: async () => {} })).rejects.toThrow('Hub')
})

test('새 창의 명령은 공백, 한글, %, &가 있는 경로를 그대로 넘긴다', async () => {
  const { file, args, env: more } = windowCommand('w', root, FAKE)
  // 시험 중에 창이 뜨지 않게 같은 콘솔에서 띄운다.
  const quiet = args.map((arg) => arg.replace('start "w"', 'start "w" /b'))
  expect(quiet).not.toEqual(args)
  const child = spawn(file, quiet, { env: { ...env, ...more }, windowsVerbatimArguments: true, windowsHide: true, stdio: 'ignore' })
  expect(await new Promise((resolve) => child.on('close', resolve))).toBe(0)
  for (const end = Date.now() + 5000; calls().length === 0 && Date.now() < end;) await setTimeout(20)
  expect(calls()[0]?.args).toEqual(['w', root, '--hold'])
})

test('claude.exe는 PATH에서 찾고, npm으로 설치했으면 .cmd 대신 그 안의 exe를 쓴다', () => {
  const npm = join(tmp, 'npm')
  const exe = join(npm, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')
  mkdirSync(dirname(exe), { recursive: true })
  writeFileSync(exe, '')
  writeFileSync(join(npm, 'claude.cmd'), '')
  const direct = join(tmp, 'bin')
  mkdirSync(direct)
  expect(findClaude({ Path: `${direct}${delimiter}"${npm}"` })).toBe(exe)
  writeFileSync(join(direct, 'claude.exe'), '')
  expect(findClaude({ Path: `${npm}${delimiter}${direct}` })).toBe(join(direct, 'claude.exe'))
  expect(() => findClaude({ PATH: tmp })).toThrow('claude.exe')
})

test('서브에이전트는 4장의 도구와 모델이다', () => {
  const agents = readSubagents(join(REPO, 'config', 'subagents'))
  expect(Object.fromEntries(Object.entries(agents).map(([name, { tools, model }]) => [name, [tools.join(', '), model]]))).toEqual({
    'work-researcher': ['Read, Grep, Glob, WebSearch, WebFetch', 'sonnet'],
    'work-writer': ['Read, Write, Edit', 'sonnet'],
    'work-analyst': ['Read, Write, Grep, Glob, Bash', 'sonnet'],
    'work-implementer': ['Read, Edit, Write, Grep, Glob, Bash', 'sonnet'],
    'work-tester': ['Read, Grep, Glob, Bash', 'sonnet'],
    'work-reviewer': ['Read, Grep, Glob, Bash', 'opus'],
  })
  for (const { description, prompt } of Object.values(agents)) expect([description.length > 10, prompt.length > 50]).toEqual([true, true])
  // 도구를 빠뜨리면 bridge를 포함한 모든 도구를 물려받는다.
  const bad = join(tmp, 'agents')
  mkdirSync(bad)
  writeFileSync(join(bad, 'work-x.md'), '---\nname: work-x\ndescription: d\nmodel: opus\n---\n내용\n')
  expect(() => readSubagents(bad)).toThrow('tools')
  expect(readdirSync(bad)).toHaveLength(1)
})

test('start-work.ps1은 받은 것을 그대로 넘기고 종료 코드를 돌려준다', async () => {
  const system = join(process.env.SystemRoot!, 'System32')
  const shell = join(system, 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  // claude를 찾지 못하는 PATH라 잘못돼도 실제 세션을 열지 않는다.
  const PATH = [dirname(process.execPath), system].join(delimiter)
  const base = Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== 'PATH'))
  const run = (...args: string[]) => new Promise<{ code: number | null; text: string }>((resolve) => {
    const child = spawn(shell, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', join(REPO, 'scripts', 'start-work.ps1'), ...args], { env: { ...base, PATH }, windowsHide: true })
    let text = ''
    for (const out of [child.stdout, child.stderr]) out.on('data', (chunk: Buffer) => (text += chunk.toString('utf8')))
    child.on('close', (code) => resolve({ code, text }))
  })
  // 끝의 역슬래시는 5.1이 만드는 따옴표를 깨뜨린다.
  const [missing, none] = await Promise.all([run('w', '-Root', `${root}\\`), run('-Root', root)])
  expect(missing.code).toBe(1)
  expect(missing.text).toContain('hook.token')
  expect(none.code).toBe(1)
})
