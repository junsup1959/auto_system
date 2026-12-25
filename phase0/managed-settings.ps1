# Run as administrator. Creates (or with -Remove deletes) the managed settings for phase 0 item 17.
# The managed file makes Claude Desktop turn WSL sessions off, so disableWslSessions=false is set as well.
param([switch]$Remove)
$ErrorActionPreference = 'Stop'
$file = 'C:\Program Files\ClaudeCode\managed-settings.json'
$key = 'HKLM:\SOFTWARE\Policies\Claude'
$name = 'disableWslSessions'
$json = '{"channelsEnabled":true,"allowedChannelPlugins":[{"marketplace":"phase0-local","plugin":"phase0-bridge"}]}'

$hasFile = Test-Path $file
if ($hasFile -and [IO.File]::ReadAllText($file) -ne $json) { throw "Content differs from what this script writes. Nothing changed: $file" }
$current = $null
if (Test-Path $key) { $current = (Get-Item $key).GetValue($name) }
if ($null -ne $current -and "$current" -ne 'false') { throw "$key $name is already '$current'. Nothing changed." }

if ($Remove) {
    if ($hasFile) { Remove-Item $file; "REMOVED $file" }
    if ($null -ne $current) {
        Remove-ItemProperty $key $name
        "REMOVED $key $name"
        $item = Get-Item $key
        if ($item.ValueCount -eq 0 -and $item.SubKeyCount -eq 0) { Remove-Item $key }
    }
    'DONE'
    return
}
# Registry first: the file alone would turn WSL sessions off.
if (-not (Test-Path $key)) { [void](New-Item $key -Force) }
[void](New-ItemProperty $key -Name $name -Value 'false' -PropertyType String -Force)
if (-not $hasFile) {
    [void](New-Item -ItemType Directory -Force (Split-Path $file))
    [IO.File]::WriteAllText($file, $json)
}
"OK $key $name = $((Get-Item $key).GetValue($name))"
"OK $file"
Get-Content $file
