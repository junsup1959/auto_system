# 관리자 PowerShell에서 실행한다. 업무 세션의 채널(hub-bridge)을 허용한다. -Remove는 되돌린다.
# 관리 설정 파일이 있으면 Claude 데스크톱 앱이 WSL 세션을 끄므로 disableWslSessions=false를 함께 넣는다.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$file = 'C:\Program Files\ClaudeCode\managed-settings.json'
$key = 'HKLM:\SOFTWARE\Policies\Claude'
$name = 'disableWslSessions'
$json = '{"channelsEnabled":true,"allowedChannelPlugins":[{"marketplace":"hub-local","plugin":"hub-bridge"}]}'
# 0단계 시험이 만든 내용. 이것만 새 내용으로 바꾼다.
$phase0 = '{"channelsEnabled":true,"allowedChannelPlugins":[{"marketplace":"phase0-local","plugin":"phase0-bridge"}]}'

$admin = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw '관리자 PowerShell에서 실행하세요. 바꾼 것은 없습니다.' }

$old = $null
if (Test-Path -LiteralPath $file) { $old = [IO.File]::ReadAllText($file).Trim() }
if ($null -ne $old -and $old -ne $json -and $old -ne $phase0) { throw "이 스크립트가 만들지 않은 내용이 있습니다. 바꾼 것은 없습니다: $file" }
$current = $null
if (Test-Path $key) { $current = (Get-Item $key).GetValue($name) }
if ($null -ne $current -and "$current" -ne 'false') { throw "$key $name 이 이미 '$current'입니다. 바꾼 것은 없습니다." }

if ($Remove) {
    if ($null -ne $old) { Remove-Item -LiteralPath $file; "REMOVED $file" }
    if ($null -ne $current) {
        Remove-ItemProperty $key $name
        "REMOVED $key $name"
        $item = Get-Item $key
        if ($item.ValueCount -eq 0 -and $item.SubKeyCount -eq 0) { Remove-Item $key }
    }
    'DONE'
    return
}
# 레지스트리를 먼저 쓴다. 파일만 있으면 WSL 세션이 꺼진다.
if (-not (Test-Path $key)) { [void](New-Item $key -Force) }
[void](New-ItemProperty $key -Name $name -Value 'false' -PropertyType String -Force)
if ($old -ne $json) {
    [void](New-Item -ItemType Directory -Force (Split-Path $file))
    [IO.File]::WriteAllText($file, $json)
}
"OK $key $name = $((Get-Item $key).GetValue($name))"
"OK $file"
Get-Content -LiteralPath $file
