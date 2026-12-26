import { join } from 'node:path'
import { expect, test } from 'vitest'
import { buildLaunch, commandLength, type LaunchInput, toPattern } from '../src/launch.ts'

const TOKEN = 'c'.repeat(64)
const INPUT: LaunchInput = {
  workId: 'weekly-report', root: 'C:\\Hub 운영', realRoot: 'C:\\Hub 운영', realClaudeDir: 'C:\\work\\hub-workspaces\\weekly-report\\.claude', workspace: 'C:\\work\\hub-workspaces\\weekly-report',
  sessionId: '11111111-1111-4111-8111-111111111111', resume: false, windowId: 'w-1', model: 'opus', maxSubagents: 3, port: 5000, hookToken: TOKEN,
  subagents: { 'work-writer': { description: '"초안" \\ 쓰기', prompt: '한글\n"따옴표"', tools: ['Read'], model: 'sonnet' } },
}
const HTTP = ['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure']
const RUN = join(INPUT.root, '.run', INPUT.workId)

/** 옵션 다음에 온 값 */
const valueOf = (args: string[], name: string) => args[args.indexOf(name) + 1]

test('인자', () => {
  const { args } = buildLaunch(INPUT)
  const tools = valueOf(args, '--tools')
  expect(args).toEqual([
    '--name', 'weekly-report', '--session-id', INPUT.sessionId, '--model', 'opus', '--permission-mode', 'auto',
    '--append-system-prompt-file', join(RUN, 'prompt.md'), '--settings', join(RUN, 'settings.json'),
    '--agents', JSON.stringify(INPUT.subagents), '--setting-sources', 'project,local', '--tools', tools, '--no-chrome', '--system-prompt-snapshot', 'off',
    '--channels', 'plugin:hub-bridge@hub-local',
  ])
  // WebSearch와 WebFetch는 work-researcher가 쓴다. 메인에 없는 도구는 서브에이전트도 받지 못한다.
  expect(tools!.split(',').sort()).toEqual(['Agent', 'Bash', 'Edit', 'Glob', 'Grep', 'Read', 'TaskStop', 'ToolSearch', 'WebFetch', 'WebSearch', 'Write'])
  const resumed = buildLaunch({ ...INPUT, resume: true }).args
  expect(valueOf(resumed, '--resume')).toBe(INPUT.sessionId)
  expect(resumed).not.toContain('--session-id')
})

test('HTTP hook은 토큰과 창의 헤더를 보내고, 두 변수가 모두 allowedEnvVars에 있다', () => {
  const { settings: { hooks }, env } = buildLaunch(INPUT)
  expect(Object.keys(hooks).sort()).toEqual([...HTTP, 'SessionStart', 'SessionEnd'].sort())
  for (const name of HTTP) {
    expect(hooks[name]).toEqual([{ hooks: [{
      type: 'http', url: `http://127.0.0.1:5000/hooks/${name}`, timeout: 5,
      headers: { Authorization: 'Bearer $HUB_HOOK_TOKEN', 'X-Hub-Window': '$HUB_WINDOW_ID' },
      allowedEnvVars: ['HUB_HOOK_TOKEN', 'HUB_WINDOW_ID'],
    }] }])
  }
  expect([env.HUB_HOOK_TOKEN, env.HUB_WINDOW_ID]).toEqual([TOKEN, 'w-1'])
  for (const name of ['SessionStart', 'SessionEnd']) {
    expect(hooks[name]).toEqual([{ hooks: [{
      type: 'command', command: process.execPath, timeout: 15,
      args: [join(import.meta.dirname, '..', 'src', 'session-hook.ts'), name, 'http://127.0.0.1:5000', RUN],
    }] }])
  }
})

test('설정', () => {
  const { settings } = buildLaunch(INPUT)
  expect(settings).toMatchObject({
    crossSessionInbound: 'refuse', disableClaudeAiConnectors: true, disableBundledSkills: true, enableArtifact: false,
    enabledPlugins: { 'claude-platform@builtin': false },
    env: {
      CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '3', CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0',
      CLAUDE_CODE_FORK_SUBAGENT: '0',
    },
  })
  const { allow, deny } = settings.permissions
  expect(allow).toEqual(['mcp__plugin_hub-bridge_bridge__*'])
  const paths = ['//c/Hub 운영/**', '//c/work/hub-workspaces/weekly-report/.claude/**', '~/.claude/agents/**', '~/.claude/settings*.json', '~/.claude/plugins/**', '//**/.env', '~/.ssh/**']
  for (const path of paths) expect(deny).toEqual(expect.arrayContaining([`Read(${path})`, `Edit(${path})`]))
  expect(deny).toEqual(expect.arrayContaining([
    'Bash(git push *)', 'AskUserQuestion', 'Artifact', 'ArtifactComments', 'ArtifactData', 'RemoteTrigger', 'SendToProject', 'SendToProjectContext',
    'SavePlugin', 'PushNotification', 'CronCreate', 'CronDelete', 'CronList', 'Workflow',
    'mcp__claude-artifacts__*', 'mcp__claude-in-chrome__*', 'mcp__plugin_claude-platform_docs__*',
    'Agent(general-purpose)', 'Agent(claude)', 'Agent(Explore)', 'Agent(Plan)', 'Agent(fork)',
    'Agent(claude-code-guide)', 'Agent(statusline-setup)',
  ]))
  // 세션에는 WebFetch가 없어 웹 페이지를 이 내장 서브에이전트로 읽는다.
  expect(deny).not.toContain('Agent(web-fetch)')
  expect(new Set(deny).size).toBe(deny.length)
  // 링크로 적은 운영 폴더는 실제 위치도 막는다.
  const linked = buildLaunch({ ...INPUT, realRoot: 'D:\\real', realClaudeDir: 'E:\\w\\.claude' }).settings.permissions.deny
  expect(linked).toEqual(expect.arrayContaining(['Read(//c/Hub 운영/**)', 'Read(//d/real/**)', 'Read(//c/work/hub-workspaces/weekly-report/.claude/**)', 'Edit(//e/w/.claude/**)']))
})

test('경로는 규칙의 모양으로 바꾸고, 규칙에서 뜻이 있는 글자는 아무 글자로 본다', () => {
  expect(toPattern('C:\\hub')).toBe('//c/hub')
  expect(toPattern('D:\\a [b]\\c (1)')).toBe('//d/a ?b?/c (1)')
})

test('토큰은 환경 변수에만 있고, 텔레메트리는 로그만 Hub로 간다', () => {
  const { args, settings, env } = buildLaunch(INPUT)
  expect(JSON.stringify([args, settings])).not.toContain(TOKEN)
  expect(env).toEqual({
    HUB_BRIDGE_ENTRY: join(import.meta.dirname, '..', 'src', 'main.ts'), HUB_URL: 'ws://127.0.0.1:5000/session', HUB_SESSION_ID: INPUT.sessionId,
    HUB_WINDOW_ID: 'w-1', HUB_HOOK_TOKEN: TOKEN, WORK_ID: 'weekly-report', WORK_TOKEN_FILE: join(RUN, 'bridge.token'),
    CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none', OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json',
    OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:5000/hooks/usage',
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${TOKEN},X-Hub-Window=w-1`,
  })
})

test('명령줄의 길이는 따옴표와 역슬래시를 감싼 뒤의 것이다', () => {
  expect(commandLength('a.exe', ['b', 'c d'])).toBe('a.exe b "c d"'.length)
  expect(commandLength('a.exe', ['', 'q"q', 'e f\\'])).toBe('a.exe "" "q\\"q" "e f\\\\"'.length)
  expect(commandLength('a.exe', ['x\\"y'])).toBe('a.exe "x\\\\\\"y"'.length)
})
