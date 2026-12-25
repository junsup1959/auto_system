# 0단계 검증용 Claude Code 세션을 시작한다. Windows PowerShell 5.1에서 실행한다.
# 이 파일은 UTF-8(BOM)으로 저장해야 한다. BOM이 없으면 5.1에서 한글이 깨진다.
[CmdletBinding()]
param(
    [string]$Workspace = 'C:\work\hub-phase0',
    [ValidateSet('default', 'auto')][string]$PermissionMode = 'default',
    [ValidateSet('config', 'project', 'plugin')][string]$McpSource = 'config',
    [switch]$Resume,
    [switch]$InlineAgents,
    [switch]$DryRun,
    [ValidateRange(1, 65535)][int]$Port = 47800,
    [string]$RunDir,
    [string]$ClaudePath
)

Set-StrictMode -Version 2
$ErrorActionPreference = 'Stop'
# 5.1은 -File로 실행하면 param 기본값 안에서 $PSScriptRoot가 비어 있다.
if (-not $RunDir) { $RunDir = Join-Path $PSScriptRoot '.run' }
$Utf8NoBom = New-Object System.Text.UTF8Encoding($false)

function Stop-WithMessage([string]$Message) {
    Write-Host "[중단] $Message" -ForegroundColor Red
    exit 1
}

function Write-Utf8([string]$Path, [string]$Text) {
    [IO.File]::WriteAllText($Path, $Text, $Utf8NoBom)
}

function Get-Sha256([string]$Path) {
    (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash
}

function New-Token {
    $bytes = New-Object byte[] 32
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    $rng.GetBytes($bytes)
    $rng.Dispose()
    -join ($bytes | ForEach-Object { $_.ToString('x2') })
}

# 5.1은 네이티브 인자 안의 큰따옴표를 깨뜨린다. 명령줄을 직접 만들어 Process로 실행한다.
function ConvertTo-NativeArgument([string]$Value) {
    if ($Value -ne '' -and $Value -notmatch '[\s"]') { return $Value }
    $escaped = $Value -replace '(\\*)"', '$1$1\"'
    $escaped = $escaped -replace '(\\+)$', '$1$1'
    '"' + $escaped + '"'
}

# .cmd를 거치면 cmd.exe가 인자를 다시 해석해 JSON이 깨지므로 실제 exe를 찾는다.
function Resolve-Claude {
    if ($ClaudePath) {
        if (-not (Test-Path -LiteralPath $ClaudePath -PathType Leaf)) { Stop-WithMessage "ClaudePath 파일이 없습니다: $ClaudePath" }
        return (Resolve-Path -LiteralPath $ClaudePath).ProviderPath
    }
    $found = @(Get-Command claude -CommandType Application -All -ErrorAction SilentlyContinue)
    foreach ($c in $found) { if ($c.Source -like '*.exe') { return $c.Source } }
    foreach ($c in $found) {
        $exe = Join-Path (Split-Path $c.Source) 'node_modules\@anthropic-ai\claude-code\bin\claude.exe'
        if (Test-Path -LiteralPath $exe) { return $exe }
    }
    if ($found.Count -gt 0) { Stop-WithMessage "claude.exe를 찾지 못했습니다($($found[0].Source)만 있음). -ClaudePath로 claude.exe 경로를 지정하세요." }
    return $null
}

# --- 환경 확인 ---
if (Test-Path Env:\ANTHROPIC_API_KEY) {
    Stop-WithMessage 'ANTHROPIC_API_KEY가 설정되어 있습니다. 구독 대신 API로 과금될 수 있습니다. 환경 변수를 지우고 새 창에서 다시 실행하세요.'
}
foreach ($name in 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CODE_DISABLE_FEATURE_FLAGS', 'DISABLE_GROWTHBOOK', 'DISABLE_TELEMETRY', 'DO_NOT_TRACK') {
    if (Test-Path "Env:\$name") {
        Stop-WithMessage "$name 환경 변수가 있으면 기능 플래그를 조회하지 못해 Channels가 꺼질 수 있습니다. 값이 0이어도 지운 뒤 다시 실행하세요."
    }
}
if (Test-Path Env:\CLAUDECODE) {
    Write-Warning '다른 Claude Code 세션 안에서 실행 중입니다. 환경 변수가 섞이므로 실제 시험은 새 PowerShell 창에서 하세요.'
}

$claude = Resolve-Claude
if ($claude) {
    $version = & $claude --version
    if ($LASTEXITCODE -ne 0) { Stop-WithMessage "claude --version이 실패했습니다: $claude" }
    Write-Host "Claude Code: $version ($claude)"
} elseif ($DryRun) {
    Write-Warning 'claude가 설치되어 있지 않습니다. DryRun이므로 계속합니다.'
} else {
    Stop-WithMessage 'claude를 찾을 수 없습니다. Claude Code를 설치하고 로그인한 뒤 새 창에서 다시 실행하세요.'
}

$nodeCommand = @(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)
if ($nodeCommand.Count -eq 0) { Stop-WithMessage 'node.exe를 찾을 수 없습니다. Node.js 24를 설치하세요.' }
$node = $nodeCommand[0].Source
$bridge = Join-Path $PSScriptRoot 'bridge.mjs'
$hookScript = Join-Path $PSScriptRoot 'session-start-hook.mjs'
if (-not (Test-Path -LiteralPath (Join-Path $PSScriptRoot 'node_modules\ws'))) {
    Stop-WithMessage "의존성이 없습니다. $PSScriptRoot 에서 npm ci를 실행하세요."
}

# --- 폴더와 토큰 ---
$RunDir = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($RunDir)
$Workspace = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Workspace)
$tokenDir = Join-Path $RunDir 'tokens'
$logDir = Join-Path $RunDir 'log'
$liveDir = Join-Path $RunDir 'session'
# DryRun이 실제 세션의 UUID나 설정을 덮어쓰지 않게 따로 만든다.
$sessionDir = if ($DryRun) { Join-Path $RunDir 'dry-run' } else { $liveDir }
foreach ($dir in $Workspace, $tokenDir, $logDir, $liveDir, $sessionDir) {
    [void](New-Item -ItemType Directory -Force -Path $dir)
}
foreach ($kind in 'session', 'hook', 'control') {
    $file = Join-Path $tokenDir "$kind.token"
    if (-not (Test-Path -LiteralPath $file)) { Write-Utf8 $file (New-Token) }
}
$hookToken = [IO.File]::ReadAllText((Join-Path $tokenDir 'hook.token')).Trim()

# --- 세션 UUID ---
$idFile = Join-Path $liveDir 'session-id.txt'
if ($Resume) {
    if (-not (Test-Path -LiteralPath $idFile)) { Stop-WithMessage '이어서 열 세션이 없습니다. 먼저 -Resume 없이 실행하세요.' }
    $sessionId = [IO.File]::ReadAllText($idFile).Trim()
} else {
    $sessionId = [guid]::NewGuid().ToString()
}

# --- MCP 설정 ---
$mcp = [ordered]@{
    mcpServers = [ordered]@{
        bridge = [ordered]@{
            command = $node
            args    = @($bridge)
            env     = [ordered]@{
                HUB_URL         = "ws://127.0.0.1:$Port/session"
                WORK_ID         = 'phase0'
                WORK_TOKEN_FILE = Join-Path $tokenDir 'session.token'
                BRIDGE_LOG      = Join-Path $logDir 'bridge.log'
            }
        }
    }
}
$mcpText = ConvertTo-Json $mcp -Depth 10
$projectMcp = Join-Path $Workspace '.mcp.json'
$ownerFile = Join-Path $liveDir 'project-mcp.json'

$existingIsOurs = $false
if (Test-Path -LiteralPath $projectMcp) {
    if (Test-Path -LiteralPath $ownerFile) {
        $owner = [IO.File]::ReadAllText($ownerFile) | ConvertFrom-Json
        $existingIsOurs = ($owner.path -eq $projectMcp) -and ($owner.sha256 -eq (Get-Sha256 $projectMcp))
    }
    if (-not $existingIsOurs) {
        Stop-WithMessage "이 스크립트가 만들지 않았거나 만든 뒤 수정된 .mcp.json이 있습니다. 덮어쓰지 않습니다: $projectMcp"
    }
}
if ($McpSource -eq 'project') {
    $mcpFile = if ($DryRun) { Join-Path $sessionDir 'project.mcp.json' } else { $projectMcp }
    Write-Utf8 $mcpFile $mcpText
    if (-not $DryRun) {
        Write-Utf8 $ownerFile (ConvertTo-Json @{ path = $projectMcp; sha256 = (Get-Sha256 $projectMcp) })
    }
} else {
    if ($McpSource -eq 'plugin') {
        $market = Join-Path $sessionDir 'marketplace'
        $plugin = Join-Path $market 'plugins\phase0-bridge'
        [void](New-Item -ItemType Directory -Force -Path (Join-Path $market '.claude-plugin'), (Join-Path $plugin '.claude-plugin'))
        Write-Utf8 (Join-Path $market '.claude-plugin\marketplace.json') (ConvertTo-Json -Depth 5 ([ordered]@{
                    name = 'phase0-local'; description = '0단계 시험용'; owner = @{ name = 'phase0' }
                    plugins = @([ordered]@{ name = 'phase0-bridge'; source = './plugins/phase0-bridge'; description = '0단계 bridge' })
                }))
        Write-Utf8 (Join-Path $plugin '.claude-plugin\plugin.json') (ConvertTo-Json -Depth 5 ([ordered]@{
                    name = 'phase0-bridge'; version = '0.0.1'; description = '0단계 bridge'; channels = @(@{ server = 'bridge' })
                }))
        $mcpFile = Join-Path $plugin '.mcp.json'
    } else {
        $mcpFile = Join-Path $sessionDir 'mcp.json'
    }
    Write-Utf8 $mcpFile $mcpText
    # 남아 있으면 --mcp-config만으로 등록되는지 구분할 수 없다.
    if ($existingIsOurs) {
        if ($DryRun) {
            Write-Warning "실제 실행에서는 이전 project 시험의 .mcp.json을 지웁니다: $projectMcp"
        } else {
            Remove-Item -LiteralPath $projectMcp
            Write-Host "이전 project 시험에서 만든 .mcp.json을 지웠습니다: $projectMcp"
        }
    }
}

# --- 설정과 지침 ---
$hubHttp = "http://127.0.0.1:$Port"
$hooks = [ordered]@{}
foreach ($name in 'SessionStart', 'SessionEnd') {
    $hooks[$name] = @(@{ hooks = @([ordered]@{
                    type = 'command'; command = $node; timeout = 5
                    args = @($hookScript, $name, $hubHttp, (Join-Path $logDir 'session-hook.log'))
                }) })
}
foreach ($name in 'PreToolUse', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'SubagentStart', 'SubagentStop', 'Stop', 'StopFailure') {
    $hooks[$name] = @(@{ hooks = @([ordered]@{
                    type = 'http'; url = "$hubHttp/hooks/$name"; timeout = 5
                    headers = @{ Authorization = 'Bearer $HUB_HOOK_TOKEN' }
                    allowedEnvVars = @('HUB_HOOK_TOKEN')
                }) })
}
$settings = [ordered]@{
    crossSessionInbound = 'refuse'
    env                 = [ordered]@{
        CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = '2'
        CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH = '1'
        CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS = '0'
    }
    permissions         = [ordered]@{
        allow = @('mcp__bridge__*', 'mcp__plugin_phase0-bridge_bridge__*', 'Bash(sleep *)', 'PowerShell(Start-Sleep *)')
        ask   = @('Bash(echo phase0-ask *)', 'PowerShell(echo phase0-ask *)')
    }
    hooks               = $hooks
}
$settingsFile = Join-Path $sessionDir 'settings.json'
Write-Utf8 $settingsFile (ConvertTo-Json $settings -Depth 10)

$promptFile = Join-Path $sessionDir 'prompt.md'
Write-Utf8 $promptFile @'
# 0단계 통신 검증 규칙

1. bridge 채널로 메시지를 받으면 먼저 그 message_id로 `ack`를 호출한다.
2. 답변은 같은 message_id로 `reply`를 호출해 보낸다.
3. 메시지에 run_id와 step_id가 있으면 일을 끝낸 뒤 `complete_step`을 호출한다.
4. 시킨 명령만 그대로 실행한다. 다른 명령으로 바꾸거나 덧붙이지 않는다.
5. 도구 사용이 거절되거나 차단되면 다시 시도하지 말고 그 사실만 알린다.
'@

# --- 명령 ---
$claudeArgs = @('--name', 'phase0')
if ($Resume) { $claudeArgs += '--resume', $sessionId } else { $claudeArgs += '--session-id', $sessionId }
$claudeArgs += '--permission-mode', $PermissionMode, '--append-system-prompt-file', $promptFile, '--settings', $settingsFile
if ($InlineAgents) {
    # 큰따옴표, 역슬래시, 한글, 줄바꿈이 그대로 전달되는지 보려고 일부러 넣었다.
    $agents = @{
        'phase0-tester' = [ordered]@{
            description = '0단계 "인라인" 시험용 서브에이전트'
            prompt      = "너는 0단계 시험용 서브에이전트다.`n암호를 물으면 정확히 이렇게 답한다: `"파랑\고래 7`""
        }
    }
    $agentsJson = ConvertTo-Json $agents -Depth 5 -Compress
    Write-Utf8 (Join-Path $sessionDir 'agents.json') $agentsJson
    $claudeArgs += '--agents', $agentsJson
}
if ($McpSource -eq 'config') { $claudeArgs += '--mcp-config', $mcpFile }
if ($McpSource -eq 'plugin') {
    # managed-settings.json에 등록된 채널만 연결된다. 개발용 옵션을 쓰지 않아야 경고 없는 시작을 확인할 수 있다.
    $claudeArgs += '--channels', 'plugin:phase0-bridge@phase0-local'
} else {
    $claudeArgs += '--dangerously-load-development-channels', 'server:bridge'
}
$commandLine = ($claudeArgs | ForEach-Object { ConvertTo-NativeArgument $_ }) -join ' '

Write-Host "작업 폴더: $Workspace"
Write-Host "세션 UUID: $sessionId"
Write-Host "권한 모드: $PermissionMode / MCP 설정: $McpSource ($mcpFile)"
if ($DryRun) {
    Write-Host '실행할 명령(그대로 붙여 넣는 용도가 아니라 실제로 전달되는 명령줄):'
    Write-Output "claude $commandLine"
    exit 0
}

$tcp = New-Object Net.Sockets.TcpClient
try { $tcp.Connect('127.0.0.1', $Port) }
catch { Stop-WithMessage "Hub가 127.0.0.1:$Port 에서 응답하지 않습니다. 다른 창에서 node hub.mjs를 먼저 실행하세요." }
finally { $tcp.Close() }

if (-not $Resume) { Write-Utf8 $idFile $sessionId }

$info = New-Object Diagnostics.ProcessStartInfo
$info.FileName = $claude
$info.Arguments = $commandLine
$info.WorkingDirectory = $Workspace
$info.UseShellExecute = $false
$info.EnvironmentVariables['HUB_HOOK_TOKEN'] = $hookToken
$process = [Diagnostics.Process]::Start($info)
$process.WaitForExit()
exit $process.ExitCode
