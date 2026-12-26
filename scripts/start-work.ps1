# 업무 세션을 연다. 하는 일은 apps/bridge/src/start-work.ts에 있다.
#   start-work.ps1 <업무 id> -Root <운영 폴더> [-New]   이 창에서 연다. -New는 이어서 열지 않고 새로 연다.
#   start-work.ps1 -All -Root <운영 폴더>              열려 있지 않은 업무마다 새 창을 연다.
# 이 파일은 UTF-8(BOM)으로 저장해야 한다. BOM이 없으면 Windows PowerShell 5.1에서 한글이 깨진다.
param(
    [Parameter(Position = 0)][string]$WorkId,
    [Parameter(Mandatory = $true)][string]$Root,
    [switch]$New,
    [switch]$All
)
$node = @(Get-Command node.exe -CommandType Application -ErrorAction SilentlyContinue)
if ($node.Count -eq 0) {
    Write-Host 'node.exe를 찾을 수 없습니다. Node.js 24.16 이상을 설치하고 새 창에서 다시 실행하세요.'
    exit 1
}
# 5.1은 역슬래시로 끝나는 인자의 닫는 따옴표를 깨뜨린다. 점을 붙여도 같은 폴더다.
if ($Root.EndsWith('\')) { $Root += '.' }

$arguments = @((Join-Path $PSScriptRoot '..\apps\bridge\src\start-work.ts'))
if ($All) { $arguments += '--all' }
if ($New) { $arguments += '--new' }
# 빈 인자는 5.1이 버리므로 넣지 않는다.
if ($WorkId) { $arguments += $WorkId }
$arguments += $Root
& $node[0].Source @arguments
exit $LASTEXITCODE
