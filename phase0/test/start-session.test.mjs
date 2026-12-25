import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { ROOT, run, setupHub } from './helpers.mjs'

const SCRIPT = join(ROOT, 'start-session.ps1')
const STOP_VARS = ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK', 'DISABLE_TELEMETRY', 'DO_NOT_TRACK']

// 받은 인자, 작업 폴더, hook 토큰을 파일에 적는 가짜 claude.exe
const FAKE = `
using System; using System.IO;
class P { static int Main(string[] a) {
  if (a.Length == 1 && a[0] == "--version") { Console.WriteLine("0.0.0 (fake)"); return 0; }
  string d = Path.GetDirectoryName(System.Reflection.Assembly.GetExecutingAssembly().Location);
  File.WriteAllText(Path.Combine(d, "args.bin"), string.Join("\\0", a));
  File.WriteAllText(Path.Combine(d, "env.txt"), Environment.CurrentDirectory + "\\n" + Environment.GetEnvironmentVariable("HUB_HOOK_TOKEN"));
  return 7;
} }`

async function setup(t) {
  const h = await setupHub(t)
  const workspace = join(h.runDir, '작업 폴더')
  const env = { ...process.env }
  for (const k of STOP_VARS) delete env[k]
  const start = (args, extraEnv) => run('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', SCRIPT, '-RunDir', h.runDir, '-Port', String(h.port), '-Workspace', workspace, ...args,
  ], { env: { ...env, ...extraEnv } })
  return { h, workspace, start, session: join(h.runDir, 'session') }
}

async function buildFake(h) {
  const dir = join(h.runDir, 'fake claude')
  mkdirSync(dir)
  writeFileSync(join(dir, 'p.cs'), FAKE)
  const csc = join(process.env.SystemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe')
  const r = await run(csc, ['/nologo', `/out:${join(dir, 'claude.exe')}`, join(dir, 'p.cs')])
  assert.equal(r.code, 0, r.stdout)
  return {
    exe: join(dir, 'claude.exe'),
    args: () => readFileSync(join(dir, 'args.bin'), 'utf8').split('\0'),
    env: () => readFileSync(join(dir, 'env.txt'), 'utf8').split('\n'),
  }
}

const json = file => JSON.parse(readFileSync(file, 'utf8'))
const skip = process.platform !== 'win32' && 'Windows 전용'

test('-RunDir 없이 실행해도 스크립트 폴더를 찾는다', { skip }, async t => {
  const { h } = await setup(t)
  const copy = join(h.runDir, 'start-session.ps1')
  copyFileSync(SCRIPT, copy)
  const env = { ...process.env }
  for (const k of STOP_VARS) delete env[k]
  const r = await run('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', copy, '-DryRun', '-Workspace', join(h.runDir, 'w')], { env })
  assert.doesNotMatch(r.stdout + r.stderr, /ParameterArgumentValidationError/)
  assert.ok(r.stdout.includes(h.runDir) && r.stdout.includes('npm ci'), r.stdout)
})

test('DryRun은 설정을 만들고 명령을 출력하지만 실제 세션 파일은 건드리지 않는다', { skip }, async t => {
  const { h, workspace, start, session } = await setup(t)
  const r = await start(['-DryRun', '-InlineAgents'])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, /claude --name phase0 --session-id [0-9a-f-]{36} --permission-mode default /)
  for (const k of ['session', 'hook', 'control']) assert.ok(!r.stdout.includes(h.token(k)))
  assert.ok(!existsSync(join(session, 'session-id.txt')))
  assert.ok(!existsSync(join(workspace, '.mcp.json')))

  const s = json(join(h.runDir, 'dry-run', 'settings.json'))
  assert.equal(s.crossSessionInbound, 'refuse')
  assert.deepEqual(s.permissions.allow, ['mcp__bridge__*', 'mcp__plugin_phase0-bridge_bridge__*', 'Bash(sleep *)', 'PowerShell(Start-Sleep *)'])
  assert.deepEqual(Object.keys(s.hooks).sort(), ['PermissionRequest', 'PostToolUse', 'PostToolUseFailure', 'PreToolUse', 'SessionEnd', 'SessionStart', 'Stop', 'StopFailure', 'SubagentStart', 'SubagentStop'])
  assert.deepEqual(s.hooks.PreToolUse, [{ hooks: [{
    type: 'http', url: `${h.base}/hooks/PreToolUse`, timeout: 5,
    headers: { Authorization: 'Bearer $HUB_HOOK_TOKEN' }, allowedEnvVars: ['HUB_HOOK_TOKEN'],
  }] }])
  assert.equal(s.hooks.SessionStart[0].hooks[0].type, 'command')
  assert.equal(s.hooks.SessionStart[0].hooks[0].args.length, 4)
  const mcp = json(join(h.runDir, 'dry-run', 'mcp.json')).mcpServers.bridge
  assert.deepEqual(mcp.args, [join(ROOT, 'bridge.mjs')])
  assert.equal(mcp.env.HUB_URL, `ws://127.0.0.1:${h.port}/session`)
})

test('인자가 깨지지 않고 전달되며 -Resume은 같은 UUID를 쓴다', { skip }, async t => {
  const { h, workspace, start, session } = await setup(t)
  const fake = await buildFake(h)
  const r = await start(['-ClaudePath', fake.exe, '-InlineAgents', '-PermissionMode', 'auto'])
  assert.equal(r.code, 7, r.stdout + r.stderr)
  assert.match(r.stdout, /0\.0\.0 \(fake\)/)
  const args = fake.args()
  const id = readFileSync(join(session, 'session-id.txt'), 'utf8')
  const agents = args[args.indexOf('--agents') + 1]
  assert.deepEqual(args, [
    '--name', 'phase0', '--session-id', id, '--permission-mode', 'auto',
    '--append-system-prompt-file', join(session, 'prompt.md'), '--settings', join(session, 'settings.json'),
    '--agents', agents, '--mcp-config', join(session, 'mcp.json'),
    '--dangerously-load-development-channels', 'server:bridge',
  ])
  assert.equal(JSON.parse(agents)['phase0-tester'].prompt, '너는 0단계 시험용 서브에이전트다.\n암호를 물으면 정확히 이렇게 답한다: "파랑\\고래 7"')
  assert.deepEqual(fake.env(), [workspace, h.token('hook')])

  await start(['-ClaudePath', fake.exe, '-Resume'])
  assert.deepEqual(fake.args().slice(2, 4), ['--resume', id])
  assert.equal(readFileSync(join(session, 'session-id.txt'), 'utf8'), id)
})

test('project 방식은 자기가 만든 .mcp.json만 바꾸거나 지운다', { skip }, async t => {
  const { h, workspace, start } = await setup(t)
  const fake = await buildFake(h)
  const file = join(workspace, '.mcp.json')
  const project = ['-ClaudePath', fake.exe, '-McpSource', 'project']
  for (let i = 0; i < 2; i++) assert.equal((await start(project)).code, 7)
  assert.ok(json(file).mcpServers.bridge)
  assert.ok(!fake.args().includes('--mcp-config'))
  assert.equal((await start(['-ClaudePath', fake.exe])).code, 7)
  assert.ok(!existsSync(file))
  writeFileSync(file, '{"mcpServers":{}}')
  for (const args of [project, ['-ClaudePath', fake.exe], ['-DryRun']]) assert.equal((await start(args)).code, 1)
  assert.equal(readFileSync(file, 'utf8'), '{"mcpServers":{}}')
})

test('plugin 방식은 마켓플레이스를 만들고 개발용 옵션 없이 실행한다', { skip }, async t => {
  const { h, start } = await setup(t)
  const r = await start(['-DryRun', '-McpSource', 'plugin'])
  assert.equal(r.code, 0, r.stdout + r.stderr)
  assert.match(r.stdout, / --channels plugin:phase0-bridge@phase0-local\s/)
  assert.doesNotMatch(r.stdout, /--dangerously|--mcp-config/)
  const market = join(h.runDir, 'dry-run', 'marketplace')
  const plugin = join(market, 'plugins', 'phase0-bridge')
  assert.equal(json(join(market, '.claude-plugin', 'marketplace.json')).plugins[0].source, './plugins/phase0-bridge')
  assert.deepEqual(json(join(plugin, '.claude-plugin', 'plugin.json')).channels, [{ server: 'bridge' }])
  assert.ok(json(join(plugin, '.mcp.json')).mcpServers.bridge)
})

test('과금이나 Channels에 영향을 주는 환경 변수가 있으면 멈춘다', { skip }, async t => {
  const { start } = await setup(t)
  for (const name of STOP_VARS.slice(0, 3)) {
    const r = await start(['-DryRun'], { [name]: '0' })
    assert.equal(r.code, 1, name)
  }
})
