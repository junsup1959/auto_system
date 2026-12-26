// 업무 세션을 여는 claude의 인자, settings.json, 환경 변수를 계산한다(9.1). 파일과 프로세스는 다루지 않는다.
// 토큰은 환경 변수에만 넣는다. 인자는 같은 PC의 다른 프로그램이 볼 수 있고 설정 파일은 세션이 끝나도 남는다.
import { join } from 'node:path'
import { BRIDGE_TOOL_PREFIX } from '@hub/protocol'

/** marketplace.json과 plugin.json의 이름이다. 채널 허용 목록(scripts/channel-policy.ps1)과도 같아야 한다. */
export const PLUGIN = 'hub-bridge@hub-local'

/** CreateProcess가 받는 명령줄의 한도. 끝의 NUL까지 센다. */
export const MAX_COMMAND_LINE = 32_767

/** hook은 Hub가 멈춰도 도구를 오래 붙잡지 않아야 한다(9.4). */
const HOOK_TIMEOUT_SEC = 5
/** 바쁜 PC에서는 Node가 뜨는 데만 5초를 넘긴다. 그때 끊긴 hook은 아무 기록 없이 사라진다. */
const COMMAND_HOOK_TIMEOUT_SEC = 15
const HTTP_EVENTS = [
  'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure',
]
const COMMAND_EVENTS = ['SessionStart', 'SessionEnd']

/**
 * 내장 도구는 이것만 준다. 서브에이전트는 메인에 없는 도구를 받지 못하므로 work-*가 쓰는 것도 모두 있어야 한다.
 * TaskStop은 취소할 때 백그라운드 명령을 멈추는 데, ToolSearch는 미뤄 둔 bridge 도구를 찾는 데 쓴다.
 */
const TOOLS = ['Agent', 'Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'WebSearch', 'WebFetch', 'TaskStop', 'ToolSearch']

/** 외부에 반영하거나 Hub를 거치지 않는 도구. TOOLS에 없지만, --tools는 MCP 도구를 막지 못하고 내장 도구도 두 겹으로 막는다. */
const DENIED_TOOLS = [
  'AskUserQuestion', 'Artifact', 'ArtifactComments', 'ArtifactData', 'RemoteTrigger', 'SendToProject', 'SendToProjectContext', 'SavePlugin',
  'PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'Workflow',
  'mcp__claude-artifacts__*', 'mcp__claude-in-chrome__*', 'mcp__plugin_claude-platform_docs__*',
  // MCP 도구를 모두 물려받는 내장 서브에이전트. bridge 도구는 서브에이전트에 주지 않는다(4장).
  'Agent(general-purpose)', 'Agent(claude)', 'Agent(Explore)', 'Agent(Plan)', 'Agent(fork)',
  // 업무와 상관없이 토큰만 쓰는 내장 서브에이전트. web-fetch는 남긴다. 세션에 WebFetch가 없을 때 대신 웹을 읽고, bridge 도구는 받지 않는다.
  'Agent(claude-code-guide)', 'Agent(statusline-setup)',
  'Bash(git push *)',
]

/** 어느 업무의 세션도 읽거나 고치지 않을 파일. ~/.claude의 것을 고치면 다른 세션의 설정과 권한이 바뀐다. */
const DENIED_PATHS = [
  '~/.claude/agents/**', '~/.claude/settings*.json', '~/.claude/plugins/**', '~/.claude/.credentials.json', '~/.claude.json',
  '~/.ssh/**', '//**/.env', '//**/.env.*', '//**/*.pem', '//**/*.key', '//**/id_rsa', '//**/id_ed25519',
]

/** --agents로 넘기는 서브에이전트 하나 */
export interface Subagent {
  description: string
  prompt: string
  tools: string[]
  model: string
}

export interface LaunchInput {
  workId: string
  /** 운영 폴더 */
  root: string
  /** 링크를 푼 운영 폴더 */
  realRoot: string
  workspace: string
  /** 링크를 푼, 작업 폴더의 .claude */
  realClaudeDir: string
  sessionId: string
  /** true면 sessionId의 세션을 이어서 연다. */
  resume: boolean
  /** 창을 열 때마다 새로 만든다. */
  windowId: string
  model: string
  maxSubagents: number
  port: number
  hookToken: string
  subagents: Record<string, Subagent>
}

interface Settings {
  env: Record<string, string>
  permissions: { allow: string[]; deny: string[] }
  hooks: Record<string, unknown>
  [key: string]: unknown
}

export const runDir = (root: string, workId: string): string => join(root, '.run', workId)

/** C:\hub -> //c/hub. gitignore에서 뜻이 있는 글자는 ?(아무 한 글자)로 바꾼다. 넓게 막는 쪽이 안전하다. */
export function toPattern(path: string): string {
  const posix = path.replaceAll('\\', '/').replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)
  return `/${posix.replace(/[[\]]/g, '?')}`
}

export function buildLaunch(input: LaunchInput): { args: string[]; settings: Settings; env: Record<string, string> } {
  const { workId, root, realRoot, workspace, realClaudeDir, sessionId, resume, windowId, model, maxSubagents, port, hookToken, subagents } = input
  const dir = runDir(root, workId)
  const hub = `http://127.0.0.1:${port}`
  const denied = [...new Set([root, realRoot, join(workspace, '.claude'), realClaudeDir].map((path) => `${toPattern(path)}/**`)), ...DENIED_PATHS]

  const http = (event: string) => ({
    type: 'http', url: `${hub}/hooks/${event}`, timeout: HOOK_TIMEOUT_SEC,
    headers: { Authorization: 'Bearer $HUB_HOOK_TOKEN', 'X-Hub-Window': '$HUB_WINDOW_ID' },
    // 여기에 없는 변수는 오류 없이 빈 값이 되어 Hub가 이 창의 hook으로 보지 않는다.
    allowedEnvVars: ['HUB_HOOK_TOKEN', 'HUB_WINDOW_ID'],
  })
  const command = (event: string) => ({
    type: 'command', command: process.execPath, timeout: COMMAND_HOOK_TIMEOUT_SEC,
    args: [join(import.meta.dirname, 'session-hook.ts'), event, hub, dir],
  })
  const settings: Settings = {
    crossSessionInbound: 'refuse',
    disableClaudeAiConnectors: true,
    disableBundledSkills: true,
    enableArtifact: false,
    // 도구를 거부해도 내장 플러그인의 안내문은 문맥에 들어온다. 공식 문서에 없는 id라(설치된 CLI의 기록에서 확인) CLI를 올리면 /mcp로 다시 본다.
    enabledPlugins: { 'claude-platform@builtin': false },
    env: {
      CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: String(maxSubagents),
      CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1',
      CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0',
      // fork는 bridge 도구까지 메인과 같은 도구를 받는다.
      CLAUDE_CODE_FORK_SUBAGENT: '0',
    },
    permissions: {
      allow: [`${BRIDGE_TOOL_PREFIX}*`],
      // Read 거부는 Edit과 Write도 막지만, Bash의 출력 방향(>)은 Edit 규칙으로 본다.
      deny: [...DENIED_TOOLS, ...denied.flatMap((path) => [`Read(${path})`, `Edit(${path})`])],
    },
    hooks: Object.fromEntries([
      ...HTTP_EVENTS.map((event) => [event, [{ hooks: [http(event)] }]]),
      ...COMMAND_EVENTS.map((event) => [event, [{ hooks: [command(event)] }]]),
    ]),
  }

  const args = [
    '--name', workId, resume ? '--resume' : '--session-id', sessionId, '--model', model, '--permission-mode', 'auto',
    '--append-system-prompt-file', join(dir, 'prompt.md'), '--settings', join(dir, 'settings.json'),
    '--agents', JSON.stringify(subagents), '--setting-sources', 'project,local', '--tools', TOOLS.join(','), '--no-chrome',
    // 기본값이면 이어서 연 세션이 처음 열 때의 공통 지침을 계속 쓴다.
    '--system-prompt-snapshot', 'off',
    // 값을 여러 개 받는 옵션이라 마지막에 둔다.
    '--channels', `plugin:${PLUGIN}`,
  ]
  const env = {
    HUB_BRIDGE_ENTRY: join(import.meta.dirname, 'main.ts'),
    HUB_URL: `ws://127.0.0.1:${port}/session`,
    HUB_SESSION_ID: sessionId,
    HUB_WINDOW_ID: windowId,
    HUB_HOOK_TOKEN: hookToken,
    WORK_ID: workId,
    WORK_TOKEN_FILE: join(dir, 'bridge.token'),
    // 저장소의 설정 파일에 적은 OTEL_*는 무시되므로 환경 변수로 준다.
    ...usageEnv(`${hub}/hooks/usage`),
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${hookToken},X-Hub-Window=${windowId}`,
  }
  return { args, settings, env }
}

/** 토큰 사용량만 endpoint로 보내게 하는 환경 변수. 지시문과 도구의 내용은 기본으로 빠진다. scripts/measure-cli.ts도 쓴다. */
export const usageEnv = (endpoint: string): Record<string, string> => ({
  CLAUDE_CODE_ENABLE_TELEMETRY: '1',
  OTEL_LOGS_EXPORTER: 'otlp',
  OTEL_METRICS_EXPORTER: 'none',
  OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
  OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: endpoint,
})

/** Node가 만드는 명령줄의 글자 수. Node(libuv)와 같은 규칙으로 감싼다. */
export function commandLength(file: string, args: string[]): number {
  const quoted = [file, ...args].map((arg) =>
    arg !== '' && !/[\s"]/.test(arg) ? arg : `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`)
  return quoted.join(' ').length
}
