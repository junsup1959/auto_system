// 업무 세션을 연다: node start-work.ts <업무 id> <운영 폴더> [--new], node start-work.ts --all <운영 폴더>
// scripts/start-work.ps1이 부른다. 폴더 신뢰와 권한의 확인 창에는 사용자가 답한다.
import { execFile, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { connect, createServer } from 'node:net'
import { basename, delimiter, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { DEFAULT_HUB_PORT, type HubSessions, hubSessionsSchema, type Launch, launchRefusalSchema, launchSchema, parseYaml } from '@hub/protocol'
import { z } from 'zod'
import { buildLaunch, commandLength, MAX_COMMAND_LINE, PLUGIN, runDir, type Subagent } from './launch.ts'

const REPO = resolve(import.meta.dirname, '../../..')
const MARKETPLACE = join(REPO, 'apps', 'bridge', 'marketplace')
/** 옵션과 hook의 동작을 확인한 버전 */
const MIN_VERSION = [2, 1, 358]
const HUB_TIMEOUT_MS = 5000
const CLAUDE_TIMEOUT_MS = 60_000
/** 잠금을 쥔 창이 답할 때까지. 창을 여는 동안 잠깐 바쁠 수 있다. */
const GREETING_TIMEOUT_MS = 3000
/** 잠금을 쥔 쪽이 보내는 글. 이름만 같은 다른 프로그램을 열린 창으로 보지 않게 한다. */
const GREETING = 'hub-work-lock 1\n'
/** 물어보는 사이에 앞의 창이 끝났을 때 다시 잠그는 횟수 */
const LOCK_TRIES = 5
/** 업무 정의의 id와 같은 규칙. 폴더 이름과 새 창의 명령에 들어간다. */
const WORK_ID = /^[a-z0-9][a-z0-9-]*$/

const FLAGS_OFF = '이 변수가 있으면 Channels가 꺼져 지시를 받지 못할 수 있습니다'
const NOT_SUBSCRIPTION = '이 PC에서 로그인한 구독 대신 다른 계정이나 서버를 쓸 수 있습니다'
const BLOCKED = new Map([
  ['ANTHROPIC_API_KEY', '구독 대신 API로 과금될 수 있습니다'],
  ...[
    'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_PROFILE', 'ANTHROPIC_FEDERATION_RULE_ID', 'ANTHROPIC_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
    'CLAUDE_CODE_USE_MANTLE', 'CLAUDE_CODE_USE_ANTHROPIC_AWS', 'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  ].map((name) => [name, NOT_SUBSCRIPTION] as const),
  ['CLAUDE_CONFIG_DIR', '설정 폴더가 ~/.claude가 아니면 그 폴더를 고치지 못하게 막는 규칙이 듣지 않습니다'],
  ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', FLAGS_OFF],
  ['CLAUDE_CODE_DISABLE_FEATURE_FLAGS', FLAGS_OFF],
  ['DISABLE_GROWTHBOOK', FLAGS_OFF],
  ['DISABLE_TELEMETRY', FLAGS_OFF],
  ['DO_NOT_TRACK', FLAGS_OFF],
])

/** 사용자가 고칠 수 있는 이유. 위치(stack) 없이 보여 준다. */
export class CannotStart extends Error {}
/** Hub에 닿지 못했다. 다른 업무도 마찬가지다. */
class HubDown extends CannotStart {}
/** 이미 열려 있다. */
class AlreadyOpen extends CannotStart {}

export interface StartOptions {
  root: string
  /** 저장된 세션이 있어도 새로 연다. */
  fresh?: boolean
  env?: NodeJS.ProcessEnv
  print?(line: string): void
  /** 시험만 바꾼다. args는 받을 인자의 앞에 넣는다. */
  claude?: { file: string; args: string[] }
}

const run = promisify(execFile)
const reasonOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** 끝날 때까지 기다리고 claude의 종료 코드를 돌려준다. 열 수 없으면 CannotStart를 던진다. */
export async function startWork(workId: string, options: StartOptions): Promise<number> {
  const root = resolve(options.root)
  checkEnv(options.env ?? process.env)
  if (!WORK_ID.test(workId)) throw new CannotStart(`업무 id는 영문 소문자, 숫자, -만 쓸 수 있습니다: ${workId}`)
  const port = hubPort(root)
  // Hub가 창을 아는 것은 bridge가 붙은 뒤다. 설치하고 폴더 신뢰를 묻는 동안에는 이 잠금이 둘째 창을 막는다.
  const unlock = await lockWork(root, workId)
  try {
    return await openSession(workId, root, port, options)
  } finally {
    unlock()
  }
}

async function openSession(workId: string, root: string, port: number, options: StartOptions): Promise<number> {
  const { fresh = false, print = console.log } = options
  const env = cleanEnv(options.env ?? process.env)
  const { launch, hookToken } = await askHub(root, port, workId)
  if (launch.state === 'paused') print('일시정지한 업무입니다. 다시 켤 때까지 지시가 오지 않습니다')
  if (!launch.agent) print('지금 정의에는 agent 단계가 없어 새 지시가 오지 않습니다')

  const claude = options.claude ?? { file: findClaude(env), args: [] }
  await checkVersion(claude, env)
  const { workspace } = launch
  mkdirSync(workspace, { recursive: true })
  await ensurePlugin(claude, workspace, env, print)

  const claudeDir = join(workspace, '.claude')
  mkdirSync(claudeDir, { recursive: true })

  const saved = fresh ? null : launch.sessionId
  const built = buildLaunch({
    workId, root, realRoot: realpathSync.native(root), workspace, realClaudeDir: realpathSync.native(claudeDir), port, hookToken,
    sessionId: saved ?? randomUUID(), resume: saved !== null, windowId: randomUUID(),
    model: launch.model, maxSubagents: launch.maxSubagents, subagents: readSubagents(join(REPO, 'config', 'subagents')),
  })
  const args = [...claude.args, ...built.args]
  const length = commandLength(claude.file, args) + 1
  if (length > MAX_COMMAND_LINE) {
    throw new CannotStart(`명령이 ${length}자라 Windows의 한도 ${MAX_COMMAND_LINE}자를 넘습니다. config/subagents의 지침을 줄이세요`)
  }
  const dir = runDir(root, workId)
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(built.settings, null, 2))
  copyFileSync(join(REPO, 'config', 'common-prompt.md'), join(dir, 'prompt.md'))

  print(`업무 ${workId}의 세션을 ${saved === null ? '새로' : '이어서'} 엽니다. 작업 폴더: ${workspace}`)
  const code = await runSession(claude.file, args, workspace, { ...env, ...built.env })
  if (code !== 0 && saved !== null) print(`세션이 ${code}로 끝났습니다. 이어서 열 대화가 없다고 나왔으면 -New를 붙여 새로 여세요`)
  return code
}

export interface StartAllOptions extends StartOptions {
  /** 업무 하나의 창을 연다. */
  open?(workId: string): Promise<void>
}

/** 업무마다 창을 하나씩 연다. 모두 열었거나 열 것이 없으면 0이다. */
export async function startAll(options: StartAllOptions): Promise<number> {
  const { env = process.env, print = console.log } = options
  const root = resolve(options.root)
  const open = options.open ?? ((workId) => openWindow(workId, root, env))
  checkEnv(env)
  const port = hubPort(root)
  // 열 업무가 하나도 없어도 Hub가 꺼진 것은 알려야 한다.
  const { missing } = await askSessions(port)
  let failed = false
  let opened = 0
  /** 방금 연 창은 아직 Hub에 붙지 않았으므로 처음에 들은 수에서 직접 뺀다. */
  let free: number | undefined
  for (const workId of worksWithToken(root)) {
    try {
      // 열려 있는지만 본다. 새 창이 다시 잠근다.
      const unlock = await lockWork(root, workId)
      const { launch } = await askHub(root, port, workId).finally(unlock)
      if (launch.state !== 'active' || !launch.agent) {
        print(`${workId}: 건너뜁니다. ${launch.agent ? '활성 업무가 아닙니다' : 'agent 단계가 없습니다'}`)
        continue
      }
      free ??= launch.free
      if (opened >= free) throw new CannotStart('더 열 수 없습니다. 설정의 limits.maxOpenSessions를 채웠습니다')
      await open(workId)
      opened++
      print(`${workId}: 창을 열었습니다`)
    } catch (error) {
      if (error instanceof HubDown) throw error
      if (error instanceof AlreadyOpen) {
        print(`${workId}: 건너뜁니다. ${error.message}`)
        continue
      }
      failed = true
      print(`${workId}: 열지 못했습니다. ${reasonOf(error)}`)
    }
  }
  if (missing > 0) {
    failed = true
    print(`토큰이 없거나 맞지 않는 업무가 ${missing}개 있습니다. 어느 업무인지는 Hub의 기록에 있습니다. Hub를 다시 켜면 토큰을 다시 만듭니다`)
  }
  print(`창 ${opened}개를 열었습니다.${opened > 0 ? ' 처음 여는 폴더는 창에서 폴더 신뢰를 확인해야 연결됩니다' : ''}`)
  return failed ? 1 : 0
}

/** Windows의 환경 변수 이름은 대소문자를 구분하지 않는다. */
function checkEnv(env: NodeJS.ProcessEnv): void {
  for (const name of Object.keys(env)) {
    const why = BLOCKED.get(name.toUpperCase())
    if (why) throw new CannotStart(`${name.toUpperCase()} 환경 변수가 있습니다. ${why}. 값이 0이어도 지우고 새 창에서 다시 실행하세요`)
  }
}

/**
 * 세션을 바꾸는 변수를 물려주지 않아 어느 창에서 열어도 같다.
 * OTEL_*는 지시문까지 기록하거나 다른 곳으로 보낼 수 있다. 다른 Claude Code 세션이 물려준 CLAUDE_*에는 hook을 끄는 것(CLAUDE_CODE_SIMPLE)과
 * 그 세션의 id와 통신 토큰이 있다. ANTHROPIC_*는 모델을 바꾸거나 요청에 헤더를 더한다. Git Bash의 위치는 사용자가 정하는 것이라 남긴다.
 */
function cleanEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const inherited = /^(?:(?:OTEL|HUB|CLAUDE|ANTHROPIC)_|CLAUDECODE$|AI_AGENT$|WORK_ID$|WORK_TOKEN_FILE$)/i
  return Object.fromEntries(Object.entries(base).filter(([name]) => !inherited.test(name) || name.toUpperCase() === 'CLAUDE_CODE_GIT_BASH_PATH'))
}

/**
 * 업무 하나의 창을 하나로 한다. 돌려준 함수를 부르거나 이 프로세스가 어떻게 끝나든 풀린다(named pipe는 Windows가 치운다).
 * 같은 운영 폴더를 링크나 다른 대소문자로 적어도 같은 이름이 된다.
 */
async function lockWork(root: string, workId: string): Promise<() => void> {
  const key = JSON.stringify([realpathSync.native(root).toLowerCase(), workId])
  const pipe = `\\\\.\\pipe\\hub-work-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`
  for (let tries = 1; ; tries++) {
    // 붙은 쪽의 오류는 잠금과 관계없다. 받는 곳이 없으면 세션을 기다리던 이 프로세스가 끝난다.
    // end()를 부르면 Windows는 상대가 다 읽을 때까지 닫지 못한다. 읽지 않는 쪽이 있으면 세션이 끝난 뒤에도 이 프로세스가 끝나지 않는다.
    // 그래서 쓰기만 하고, 닫는 것은 읽은 쪽에 맡기거나 기한에 끊는다.
    const server = createServer((socket) => {
      socket.on('error', () => {}).setTimeout(GREETING_TIMEOUT_MS, () => socket.destroy())
      socket.resume().write(GREETING)
    })
    try {
      server.listen(pipe)
      await once(server, 'listening')
      server.on('error', () => {})
      return () => void server.close()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw new CannotStart(`업무를 잠그지 못했습니다: ${reasonOf(error)}`)
    }
    const holder = await askHolder(pipe)
    if (holder === 'window') throw new AlreadyOpen(`이 업무를 연 창이 이미 있습니다: ${workId}. 폴더 신뢰를 묻고 있는 창이 있는지 보세요`)
    if (holder === 'other' || tries === LOCK_TRIES) {
      throw new CannotStart(`업무를 잠그지 못했습니다. 이 잠금의 이름을 쓰는 다른 프로그램이 있거나, 먼저 연 창이 답하지 않습니다: ${pipe}`)
    }
  }
}

/** 잠금을 쥔 것이 업무를 연 창인지 묻는다. gone은 그사이 끝난 것이다. */
function askHolder(pipe: string): Promise<'window' | 'other' | 'gone'> {
  return new Promise((resolve) => {
    let text = ''
    const socket = connect(pipe)
    const done = (holder: 'window' | 'other' | 'gone') => {
      clearTimeout(limit)
      socket.destroy()
      resolve(holder)
    }
    const limit = setTimeout(() => done('other'), GREETING_TIMEOUT_MS)
    socket.setEncoding('utf8').on('data', (chunk) => {
      text += chunk
      if (text.length >= GREETING.length) done(text === GREETING ? 'window' : 'other')
    })
    // 아무 글 없이 닫혔으면 끝나는 중인 창일 수 있어 다시 잠가 본다.
    socket.on('close', () => done(text === '' ? 'gone' : 'other'))
    socket.on('error', (error: NodeJS.ErrnoException) => done(error.code === 'ENOENT' ? 'gone' : 'other'))
  })
}

const portSchema = z.object({ hub: z.object({ port: z.int().min(0).max(65535).default(DEFAULT_HUB_PORT) }).prefault({}) })

function hubPort(root: string): number {
  const file = join(root, 'config', 'settings.yaml')
  let text: string
  try {
    text = readFileSync(file, 'utf8')
  } catch (error) {
    throw new CannotStart(`설정 파일을 읽을 수 없습니다. 운영 폴더가 맞는지 확인하세요: ${file} (${reasonOf(error)})`)
  }
  const parsed = parseYaml(text, portSchema)
  if (!parsed.ok) throw new CannotStart(`설정이 틀렸습니다: ${file}\n  ${parsed.problems.map((p) => `${p.path}: ${p.message}`).join('\n  ')}`)
  const { port } = parsed.value.hub
  if (port === 0) throw new CannotStart(`hub.port가 0이면 Hub가 어느 포트를 골랐는지 알 수 없습니다. 정해진 포트를 적으세요: ${file}`)
  return port
}

function worksWithToken(root: string): string[] {
  const dir = join(root, '.run')
  if (!existsSync(dir)) return []
  return readdirSync(dir).filter((name) => WORK_ID.test(name) && existsSync(join(dir, name, 'hook.token'))).sort()
}

async function askHub(root: string, port: number, workId: string): Promise<{ launch: Launch; hookToken: string }> {
  const file = join(runDir(root, workId), 'hook.token')
  let hookToken: string
  try {
    hookToken = readFileSync(file, 'utf8')
  } catch (error) {
    throw new CannotStart(`업무 토큰을 읽을 수 없습니다. 업무 id가 맞는지, agent 단계가 있는 업무를 켰는지 확인하세요: ${file} (${reasonOf(error)})`)
  }
  const { ok, status, body } = await get(port, '/hooks/launch', { authorization: `Bearer ${hookToken}` })
  const refusal = launchRefusalSchema.safeParse(body)
  if (refusal.success) throw new (refusal.data.reason === 'open' ? AlreadyOpen : CannotStart)(refusal.data.error)
  const launch = launchSchema.safeParse(body)
  if (ok && launch.success) return { launch: launch.data, hookToken }
  throw unreadable(status, body)
}

async function askSessions(port: number): Promise<HubSessions> {
  const { ok, status, body } = await get(port, '/internal/sessions')
  const sessions = hubSessionsSchema.safeParse(body)
  if (ok && sessions.success) return sessions.data
  throw unreadable(status, body)
}

function unreadable(status: number, body: unknown): CannotStart {
  const { error } = (body ?? {}) as { error?: unknown }
  // 404는 이 주소를 모르는 이전 버전의 Hub다.
  return new CannotStart(typeof error === 'string' && status !== 404 ? error : `Hub의 답을 읽을 수 없습니다(${status}). Hub와 이 스크립트의 버전이 같은지 확인하세요`)
}

/** JSON이 아닌 본문은 undefined다. */
async function get(port: number, path: string, headers: Record<string, string> = {}): Promise<{ ok: boolean; status: number; body: unknown }> {
  try {
    // 연결을 남겨 두면 Hub가 꺼진 뒤의 요청이 거절(ECONNREFUSED)이 아니라 끊김으로 보인다.
    const options = { headers: { ...headers, connection: 'close' }, signal: AbortSignal.timeout(HUB_TIMEOUT_MS) }
    const response = await fetch(`http://127.0.0.1:${port}${path}`, options)
    const text = await response.text()
    let body: unknown
    try {
      body = JSON.parse(text)
    } catch {
      // 아래에서 읽을 수 없는 답으로 다룬다.
    }
    return { ok: response.ok, status: response.status, body }
  } catch (error) {
    const { code } = ((error as Error).cause ?? {}) as { code?: unknown }
    if (code === 'ECONNREFUSED') throw new HubDown(`Hub가 127.0.0.1:${port}에서 답하지 않습니다. Hub를 먼저 띄우세요`)
    throw new CannotStart(`Hub에 물어보지 못했습니다: ${typeof code === 'string' ? code : reasonOf(error)}`)
  }
}

/** .cmd를 거치면 cmd.exe가 인자를 다시 해석해 JSON이 깨지므로 실제 exe를 찾는다. */
export function findClaude(env: NodeJS.ProcessEnv): string {
  const path = Object.entries(env).find(([name]) => name.toUpperCase() === 'PATH')?.[1] ?? ''
  const dirs = path.split(delimiter).map((dir) => dir.replaceAll('"', '')).filter(Boolean)
  const files = [
    ...dirs.map((dir) => join(dir, 'claude.exe')),
    ...dirs.map((dir) => join(dir, 'node_modules', '@anthropic-ai', 'claude-code', 'bin', 'claude.exe')),
  ]
  const found = files.find((file) => existsSync(file))
  if (!found) throw new CannotStart('claude.exe를 찾을 수 없습니다. Claude Code를 설치하고 로그인한 뒤 새 창에서 다시 실행하세요')
  return found
}

type Claude = NonNullable<StartOptions['claude']>

async function output(claude: Claude, args: string[], env: NodeJS.ProcessEnv, cwd?: string): Promise<string> {
  try {
    const options = { env, cwd, windowsHide: true, timeout: CLAUDE_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 }
    return (await run(claude.file, [...claude.args, ...args], options)).stdout
  } catch (error) {
    const { stderr = '', stdout = '' } = error as { stderr?: string; stdout?: string }
    throw new CannotStart(`claude ${args.join(' ')} 명령이 실패했습니다: ${`${stderr}${stdout}`.trim() || reasonOf(error)}`)
  }
}

async function checkVersion(claude: Claude, env: NodeJS.ProcessEnv): Promise<void> {
  const text = (await output(claude, ['--version'], env)).trim()
  const version = /^(\d+)\.(\d+)\.(\d+)/.exec(text)?.slice(1).map(Number)
  const at = version?.findIndex((part, i) => part !== MIN_VERSION[i]) ?? -1
  if (!version || (at >= 0 && version[at]! < MIN_VERSION[at]!)) {
    throw new CannotStart(`Claude Code ${MIN_VERSION.join('.')} 이상이 필요합니다. 지금은 ${text || '알 수 없음'}입니다`)
  }
}

const pluginsSchema = z.array(z.object({ id: z.string(), enabled: z.boolean().optional(), projectPath: z.string().optional() }))

/** 작업 폴더에만(--scope local) 설치한다. 사용자의 다른 세션에는 bridge가 뜨지 않는다. */
async function ensurePlugin(claude: Claude, workspace: string, env: NodeJS.ProcessEnv, print: (line: string) => void): Promise<void> {
  const same = (path: string) => resolve(path).toLowerCase() === resolve(workspace).toLowerCase()
  const installed = async (): Promise<boolean> => {
    const text = await output(claude, ['plugin', 'list', '--json'], env, workspace)
    try {
      return pluginsSchema.parse(JSON.parse(text))
        .some(({ id, enabled, projectPath }) => id === PLUGIN && enabled && projectPath !== undefined && same(projectPath))
    } catch {
      throw new CannotStart('claude plugin list의 답을 읽을 수 없어 플러그인이 있는지 알 수 없습니다')
    }
  }
  if (await installed()) return
  print(`이 폴더에 플러그인을 설치합니다: ${PLUGIN}`)
  await output(claude, ['plugin', 'marketplace', 'add', MARKETPLACE], env, workspace)
  await output(claude, ['plugin', 'install', PLUGIN, '--scope', 'local'], env, workspace)
  if (!(await installed())) throw new CannotStart(`플러그인을 설치했지만 켜져 있지 않습니다: ${PLUGIN}`)
}

const subagentSchema = z.strictObject({
  name: z.string().regex(/^work-[a-z-]+$/),
  description: z.string().min(1),
  tools: z.string().min(1),
  model: z.string().min(1),
})

/** config/subagents의 *.md를 --agents의 모양으로 읽는다. 도구를 빠뜨리면 모든 도구를 물려받으므로 빠진 항목은 오류다. */
export function readSubagents(dir: string): Record<string, Subagent> {
  const agents: Record<string, Subagent> = {}
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.md')).sort()) {
    const [, head = '', prompt = ''] = /^---\r?\n(.*?)\r?\n---\r?\n(.*)$/s.exec(readFileSync(join(dir, file), 'utf8')) ?? []
    const parsed = parseYaml(head, subagentSchema)
    if (!parsed.ok) {
      throw new CannotStart(`서브에이전트 정의가 틀렸습니다: ${join(dir, file)}\n  ${parsed.problems.map((p) => `${p.path}: ${p.message}`).join('\n  ')}`)
    }
    const { name, description, tools, model } = parsed.value
    if (name !== basename(file, '.md')) throw new CannotStart(`서브에이전트의 name과 파일 이름이 다릅니다: ${join(dir, file)}`)
    agents[name] = { description, prompt: prompt.trim(), tools: tools.split(',').map((tool) => tool.trim()), model }
  }
  return agents
}

/** Ctrl+C는 claude가 처리한다. 이 프로세스가 먼저 끝나면 셸과 claude가 한 창의 입력을 나눠 갖는다. */
async function runSession(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<number> {
  const signals = ['SIGINT', 'SIGBREAK'] as const
  const ignore = () => {}
  for (const signal of signals) process.on(signal, ignore)
  try {
    const [code] = (await once(spawn(file, args, { cwd, env, stdio: 'inherit' }), 'exit')) as [number | null]
    return code ?? 1
  } catch (error) {
    throw new CannotStart(`claude를 실행하지 못했습니다: ${reasonOf(error)}`)
  } finally {
    for (const signal of signals) process.off(signal, ignore)
  }
}

/**
 * 새 콘솔 창에서 업무 하나를 여는 명령. 세션에는 터미널 화면이 필요해 창을 따로 연다.
 * 경로는 환경 변수로 넘긴다. cmd는 변수를 한 번만 바꾸므로 경로에 든 %와 &가 다시 해석되지 않는다.
 */
export function windowCommand(workId: string, root: string, script = import.meta.filename): { file: string; args: string[]; env: Record<string, string> } {
  const command = `start "${workId}" "%HUB_OPEN_NODE%" "%HUB_OPEN_SCRIPT%" ${workId} "%HUB_OPEN_ROOT%" --hold`
  return {
    file: join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'cmd.exe'),
    args: ['/d', '/v:off', '/s', '/c', `"${command}"`],
    env: { HUB_OPEN_NODE: process.execPath, HUB_OPEN_SCRIPT: script, HUB_OPEN_ROOT: root },
  }
}

async function openWindow(workId: string, root: string, env: NodeJS.ProcessEnv): Promise<void> {
  const command = windowCommand(workId, root)
  const child = spawn(command.file, command.args, { env: { ...env, ...command.env }, windowsVerbatimArguments: true, stdio: 'ignore', windowsHide: true })
  const [code] = (await once(child, 'exit')) as [number | null]
  if (code !== 0) throw new CannotStart(`새 창을 열지 못했습니다(${code})`)
}

const USAGE = '사용법: scripts/start-work.ps1 <업무 id> -Root <운영 폴더> [-New]\n        scripts/start-work.ps1 -All -Root <운영 폴더>'

function readArgs() {
  try {
    return parseArgs({
      allowPositionals: true,
      // hold는 -All이 연 창에만 붙는다.
      options: { all: { type: 'boolean', default: false }, new: { type: 'boolean', default: false }, hold: { type: 'boolean', default: false } },
    })
  } catch {
    throw new CannotStart(USAGE)
  }
}

async function main(): Promise<number> {
  let hold = false
  let code = 1
  try {
    const { values, positionals } = readArgs()
    hold = values.hold
    if (values.all ? positionals.length !== 1 || values.new : positionals.length !== 2) throw new CannotStart(USAGE)
    code = values.all
      ? await startAll({ root: positionals[0]! })
      : await startWork(positionals[0]!, { root: positionals[1]!, fresh: values.new })
  } catch (error) {
    console.error(error instanceof CannotStart ? error.message : error)
  }
  if (code !== 0 && hold) {
    // 바로 닫히면 이유를 볼 수 없다.
    console.error('Enter를 누르면 창을 닫습니다')
    await once(process.stdin, 'data')
    process.stdin.destroy()
  }
  return code
}

if (import.meta.main) process.exitCode = await main()
