# Run as administrator. Creates (or with -Remove deletes) the managed settings for phase 0 item 17.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$file = 'C:\Program Files\ClaudeCode\managed-settings.json'
$json = '{"channelsEnabled":true,"allowedChannelPlugins":[{"marketplace":"phase0-local","plugin":"phase0-bridge"}]}'
if ($Remove) {
    if (-not (Test-Path $file)) { 'NOTHING TO REMOVE'; return }
    if ([IO.File]::ReadAllText($file) -ne $json) { throw "Content differs from what this script wrote. Not removed: $file" }
    Remove-Item $file
    "REMOVED $file"
    return
}
if (Test-Path $file) { throw "Already exists. Not changed: $file" }
[void](New-Item -ItemType Directory -Force (Split-Path $file))
[IO.File]::WriteAllText($file, $json)
"OK $file"
Get-Content $file
