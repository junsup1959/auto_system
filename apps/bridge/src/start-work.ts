// 업무 세션을 연다: node start-work.ts <업무 id> <운영 폴더> [--new], node start-work.ts --all <운영 폴더>
// scripts/start-work.ps1이 부른다. 폴더 신뢰와 권한의 확인 창에는 사용자가 답한다.
import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { basename, delimiter, join, resolve } from 'node:path'
import { parseArgs, promisify } from 'node:util'
import { DEFAULT_HUB_PORT, type Launch, launchRefusalSchema, launchSchema, parseYaml } from '@hub/protocol'
import { z } from 'zod'
import { buildLaunch, commandLength, MAX_COMMAND_LINE, PLUGIN, runDir, type Subagent } from './launch.ts'

const REPO = resolve(import.meta.dirname, '../../..')
const MARKETPLACE = join(REPO, 'apps', 'bridge', 'marketplace')
/** 옵션과 hook의 동작을 확인한 버전 */
const MIN_VERSION = [2, 1, 358]
const HUB_TIMEOUT_MS = 5000
const CLAUDE_TIMEOUT_MS = 60_000
/** 업무 정의의 id와 같은 규칙. 폴더 이름과 새 창의 명령에 들어간다. */
const WORK_ID = /^[a-z0-9][a-z0-9-]*$/

const FLAGS_OFF = '이 변수가 있으면 Channels가 꺼져 지시를 받지 못할 수 있습니다'
const BLOCKED = new Map([
  ['ANTHROPIC_API_KEY', '구독 대신 API로 과금될 수 있습니다'],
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
  const { fresh = false, env = process.env, print = console.log } = options
  const root = resolve(options.root)
  checkEnv(env)
  if (Object.keys(env).some((name) => name.toUpperCase() === 'CLAUDECODE')) {
    print('주의: 다른 Claude Code 세션 안에서 실행했습니다. 환경 변수가 섞이므로 새 PowerShell 창에서 여는 것이 좋습니다')
  }
  if (!WORK_ID.test(workId)) throw new CannotStart(`업무 id는 영문 소문자, 숫자, -만 쓸 수 있습니다: ${workId}`)
  const port = hubPort(root)
  const { launch, hookToken } = await askHub(root, port, workId)
  if (launch.state === 'paused') print('일시정지한 업무입니다. 다시 켤 때까지 지시가 오지 않습니다')
  if (!launch.agent) print('지금 정의에는 agent 단계가 없어 새 지시가 오지 않습니다')

  const claude = options.claude ?? { file: findClaude(env), args: [] }
  await checkVersion(claude, env)
  const { workspace } = launch
  mkdirSync(workspace, { recursive: true })
  await ensurePlugin(claude, workspace, env, print)

  const saved = fresh ? null : launch.sessionId
  const built = buildLaunch({
    workId, root, realRoot: realpathSync.native(root), workspace, port, hookToken,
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
  const code = await runSession(claude.file, args, workspace, sessionEnv(env, built.env))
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
  let failed = false
  let opened = 0
  /** 방금 연 창은 아직 Hub에 붙지 않았으므로 처음에 들은 수에서 직접 뺀다. */
  let free: number | undefined
  for (const workId of worksWithToken(root)) {
    try {
      const { launch } = await askHub(root, port, workId)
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

/** 이 세션의 것만 남긴다. 물려받은 OTEL_*는 지시문까지 기록하거나 다른 곳으로 보낼 수 있다. */
function sessionEnv(base: NodeJS.ProcessEnv, added: Record<string, string>): NodeJS.ProcessEnv {
  const names = new Set(Object.keys(added).map((name) => name.toUpperCase()))
  const kept = Object.entries(base).filter(([name]) => !/^(OTEL|HUB)_/i.test(name) && !names.has(name.toUpperCase()))
  return { ...Object.fromEntries(kept), ...added }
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
  let response: Response
  let body: unknown
  try {
    response = await fetch(`http://127.0.0.1:${port}/hooks/launch`, {
      headers: { authorization: `Bearer ${hookToken}` }, signal: AbortSignal.timeout(HUB_TIMEOUT_MS),
    })
    body = await response.json()
  } catch {
    throw new HubDown(`Hub가 127.0.0.1:${port}에서 답하지 않습니다. Hub를 먼저 띄우세요`)
  }
  const refusal = launchRefusalSchema.safeParse(body)
  if (refusal.success) throw new (refusal.data.reason === 'open' ? AlreadyOpen : CannotStart)(refusal.data.error)
  const launch = launchSchema.safeParse(body)
  if (response.ok && launch.success) return { launch: launch.data, hookToken }
  const { error } = (body ?? {}) as { error?: unknown }
  throw new CannotStart(typeof error === 'string' ? error : `Hub의 답을 읽을 수 없습니다(${response.status}). Hub와 이 스크립트의 버전이 같은지 확인하세요`)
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
