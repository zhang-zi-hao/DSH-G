# run-dsh.ps1 — launch dsh headless from the bench workspace CWD
# Usage: .\run-dsh.ps1 -OutFile <path> -ErrFile <path> -ExtraPatches <array> [-CanvasPatch] -TaskText <string>
#
# Sets cwd to D:\tmp\bench-indexer so session's recorded cwd = bench workspace.
# Launches via node with the tsx loader from the dsh monorepo node_modules.
param(
    [string]$OutFile,
    [string]$ErrFile,
    [string]$BenchDir = "D:\tmp\bench-indexer",
    [string[]]$ExtraPatches = @(),
    [switch]$CanvasPatch,
    [string]$TaskText
)

$repo = "D:\pythonproject\2"
$bench = $BenchDir
$node = "node"
$tsxLoader = "file:///D:/pythonproject/2/node_modules/.pnpm/tsx@4.23.13/node_modules/tsx/dist/esm/index.mjs"
$bin = "$repo\apps\cli\src\bin.ts"

if (-not $env:OPENAI_API_KEY) {
    $env:OPENAI_API_KEY = "magpie"
}
$env:TSX_TSCONFIG_PATH = "$repo\tsconfig.base.json"

# Build patch list
$patches = @("$repo\docx\canvas-bench\magpie.patch.yml")
foreach ($p in $ExtraPatches) { $patches += $p }
if ($CanvasPatch) { $patches += "$repo\packages\experimental\canvas-bundle\cordis.patch.yml" }

$patchArgs = $patches | ForEach-Object { "--patch", $_ }

# Quote arguments containing whitespace or quotes for Start-Process on Windows
function Quote-WinArg([string]$arg) {
    if ($arg -match '[\s"]') {
        return '"' + ($arg -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"'
    }
    return $arg
}

$rawArgs = @("--import", $tsxLoader, $bin,
             "--profile", "headless") +
           $patchArgs +
           @("--json",
             "--permission-mode", "workspace-write",
             "--approval-policy", "never",
             $TaskText)
$allArgs = $rawArgs | ForEach-Object { Quote-WinArg $_ }

Set-Location $bench
$env:NODE_PATH = "$repo\node_modules"

$proc = Start-Process -FilePath $node `
    -ArgumentList $allArgs `
    -WorkingDirectory $bench `
    -RedirectStandardOutput $OutFile `
    -RedirectStandardError $ErrFile `
    -NoNewWindow -PassThru

$finished = $proc.WaitForExit(900000)  # 15 min hard timeout
if (-not $finished) {
    $proc.Kill()
    $proc.WaitForExit(3000) | Out-Null
    try { Add-Content $ErrFile "TIMEOUT: killed after 900s" } catch {}
    exit 2
}
exit $proc.ExitCode
