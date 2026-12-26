// 1-4 작업 1의 버릴 시험 코드. 업무 세션을 여는 방법을 확인한다: node probe-1-4.mjs [trust|resume]
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DEFAULT_RUN_DIR, readToken, tokenPath } from './lib.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const parent = 'C:/work/hub-workspaces'
const workspace = `${parent}/probe-1-4`
const dir = join(DEFAULT_RUN_DIR, 'probe-1-4')
const mode = process.argv[2]
for (const d of [workspace, dir]) mkdirSync(d, { recursive: true })
for (const name of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK', 'DISABLE_TELEMETRY', 'DO_NOT_TRACK']) {
  if (name in process.env) throw new Error(`${name} 환경 변수를 지우고 새 창에서 다시 실행하세요`)
}

const found = execFileSync('where.exe', ['claude'], { encoding: 'utf8' }).split(/\r?\n/).filter(Boolean)
const claude = found.find((f) => f.toLowerCase().endsWith('.exe')) ??
  found.map((f) => join(dirname(f), 'node_modules/@anthropic-ai/claude-code/bin/claude.exe')).find(existsSync)
if (!claude) throw new Error('claude.exe를 찾지 못했습니다')
const run = (args, cwd = workspace) => execFileSync(claude, args, { cwd, stdio: 'inherit' })

if (mode === 'trust') {
  // 위 폴더를 신뢰하면 아래 업무 폴더는 다시 묻지 않는지 본다.
  spawn(claude, ['--setting-sources', 'project,local'], { cwd: parent, stdio: 'inherit' }).on('exit', (c) => process.exit(c ?? 1))
} else {
  if (mode !== 'resume') {
    run(['plugin', 'marketplace', 'add', join(here, '../apps/bridge/marketplace')])
    run(['plugin', 'install', 'hub-bridge@hub-local', '--scope', 'local'])
  }
  const idFile = join(dir, 'session-id')
  const id = mode === 'resume' ? readFileSync(idFile, 'utf8') : randomUUID()
  writeFileSync(idFile, id)
  const hub = 'http://127.0.0.1:47800'
  const http = (name) => [{ hooks: [{ type: 'http', url: `${hub}/hooks/${name}`, timeout: 5, headers: { Authorization: 'Bearer $HUB_HOOK_TOKEN' }, allowedEnvVars: ['HUB_HOOK_TOKEN'] }] }]
  const command = (name) => [{ hooks: [{ type: 'command', command: process.execPath, args: [join(here, 'session-start-hook.mjs'), name, hub, join(DEFAULT_RUN_DIR, 'log', 'session-hook.log')], timeout: 5 }] }]
  const settings = {
    disableClaudeAiConnectors: true, disableBundledSkills: true,
    crossSessionInbound: 'refuse',
    env: { CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: '2', CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: '1', CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS: '0' },
    permissions: { allow: ['mcp__plugin_hub-bridge_bridge__*'], deny: ['AskUserQuestion', 'mcp__claude-artifacts', 'mcp__claude-in-chrome', 'mcp__plugin_claude-platform_docs', 'Read(//c/project/auto_system/phase0/.run/**)'] },
    hooks: {
      SessionStart: command('SessionStart'), SessionEnd: command('SessionEnd'),
      ...Object.fromEntries(['PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure'].map((n) => [n, http(n)])),
    },
  }
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(settings, null, 2))
  writeFileSync(join(dir, 'prompt.md'), '# 시험 규칙\n\n채널 메시지를 받으면 먼저 그 message_id로 ack를 부르고, 시킨 일만 한 뒤 reply로 답한다.\n')
  const token = readToken(tokenPath(DEFAULT_RUN_DIR, 'hook'))
  const env = {
    ...process.env, HUB_HOOK_TOKEN: token, HUB_PROBE_RAW: 'inherited', HUB_BRIDGE_ENTRY: join(here, 'probe-1-4-bridge.mjs'),
    HUB_URL: 'ws://127.0.0.1:47800/session', HUB_SESSION_ID: id, WORK_ID: 'probe-1-4', WORK_TOKEN_FILE: tokenPath(DEFAULT_RUN_DIR, 'session'),
    CLAUDE_CODE_ENABLE_TELEMETRY: '1', OTEL_LOGS_EXPORTER: 'otlp', OTEL_METRICS_EXPORTER: 'none',
    OTEL_EXPORTER_OTLP_LOGS_PROTOCOL: 'http/json', OTEL_EXPORTER_OTLP_LOGS_ENDPOINT: 'http://127.0.0.1:47802/v1/logs',
    OTEL_EXPORTER_OTLP_HEADERS: `Authorization=Bearer ${token}`,
  }
  const args = [
    '--name', 'probe-1-4', mode === 'resume' ? '--resume' : '--session-id', id, '--model', 'opus', '--permission-mode', 'auto',
    '--setting-sources', 'project,local', '--settings', join(dir, 'settings.json'), '--append-system-prompt-file', join(dir, 'prompt.md'),
    '--no-chrome', '--channels', 'plugin:hub-bridge@hub-local',
  ]
  process.on('SIGINT', () => {})
  spawn(claude, args, { cwd: workspace, env, stdio: 'inherit' }).on('exit', (c) => process.exit(c ?? 1))
}
