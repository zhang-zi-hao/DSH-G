# run-session.ps1 — run one headless dsh session from the bench workspace
# Sets cwd to D:\tmp\bench-indexer before launch so the session's recorded cwd = bench workspace.
# pnpm dsh is run via the monorepo's own bin entry which uses tsx/esm.
#
# Usage:
#   .\run-session.ps1 -Tag <name> [-CanvasPatch] [-DsFlash] -TaskText <string>
#
# Output:
#   docx\canvas-bench\runs\<tag>.ndjson   (stdout NDJSON events)
#   docx\canvas-bench\runs\<tag>.err      (stderr / diagnostics)
#
# Exit codes:
#   0 = dsh exited 0 (task completed)
#   1 = dsh exited 1 (task failed / model stopped)
#   2 = killed by 15-minute timeout
#   3 = other launch error

param(
    [Parameter(Mandatory)][string]$Tag,
    [switch]$CanvasPatch,
    [switch]$DsFlash,
    [Parameter(Mandatory)][string]$TaskText
)

$repo    = "D:\pythonproject\2"
$bench   = "D:\tmp\bench-indexer"
$outDir  = "$repo\docx\canvas-bench\runs"
$outFile = "$outDir\$Tag.ndjson"
$errFile = "$outDir\$Tag.err"

$env:OPENAI_API_KEY = "magpie"

# Build the pnpm dsh argument list
$dshArgs = @(
    "dsh",
    "--profile", "headless",
    "--json",
    "--permission-mode", "workspace-write",
    "--approval-policy", "never",
    "--patch", "$repo\docx\canvas-bench\magpie.patch.yml"
)

if ($DsFlash) {
    $dshArgs += @("--patch", "$repo\docx\canvas-bench\magpie-dsflash.patch.yml")
}
if ($CanvasPatch) {
    $dshArgs += @("--patch", "$repo\packages\experimental\canvas-bundle\cordis.patch.yml")
}
$dshArgs += $TaskText

Write-Host "Running: pnpm $($dshArgs -join ' ')"
Write-Host "CWD: $bench"
Write-Host "Output: $outFile"

# Use pnpm from the repo, cwd = bench workspace for session recording
Push-Location $bench
try {
    $proc = Start-Process -FilePath "corepack" `
        -ArgumentList (@("pnpm") + $dshArgs) `
        -WorkingDirectory $repo `
        -Environment @{ OPENAI_API_KEY = "magpie" } `
        -RedirectStandardOutput $outFile `
        -RedirectStandardError $errFile `
        -NoNewWindow -PassThru

    $finished = $proc.WaitForExit(900000)
    if (-not $finished) {
        $proc.Kill()
        "[TIMEOUT: killed after 900s]" | Add-Content $errFile
        Write-Host "TIMEOUT"
        exit 2
    }
    Write-Host "EXIT: $($proc.ExitCode)"
    exit $proc.ExitCode
} finally {
    Pop-Location
}
