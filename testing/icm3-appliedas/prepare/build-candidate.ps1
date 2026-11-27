# Author: Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20T08:10-06:00
# Edited by: Partner-Opus 2026-11-22T15:44-06:00 - -Bun parameter (the 3.0.2-era packets build on Bun 1.4.4); ICM_HOST_REPO set for the whole build, since common's c0:export reads it
# CP-ctx-088 native gates: build and seal a candidate ICM packet from a COMMITTED tip of agent/icm3-appliedas, in a clean
# clone inside the run root, then import it with packets.mjs (which checks HEAD, cleanliness, the packet MANIFEST and the
# 9-check verification, and writes packet-<i8>, its external seal and packet-<i8>-receipt.json).
#   pwsh prepare/build-candidate.ps1 -Commit <40-hex>
# Then run any gate on it:  $env:FX_CANDIDATE = '<40-hex>'; bun --no-env-file --preload=./network-guard.ts gates.ts <gate> <label>
param(
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$Commit,
    [ValidatePattern('^[a-f0-9]{40}$')][string]$C0Pin = '7de7ae1b28108e339ed07a23260160a9ce9a24c2',
    # The Bun that builds, verifies and imports the packet (1.4.2 or later; the packet runs on 1.3.14 or later).
    [string]$Bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
)
$ErrorActionPreference = 'Stop'
$root = 'C:\ai-work\testing\_test-runs\icm3-appliedas'
$worktree = 'C:\ai-work\DTD\_agent-worktrees\context-management\intelligent-context-management\icm3-appliedas\worktree'
$hostRepo = 'C:\ai-work\DTD\opencode-pr\opencode_main' # Core, read through git objects only (c0:export, verify-packet)
$bun = $Bun; if (-not (Test-Path -LiteralPath $bun)) { throw "no Bun at $bun" }
$i8 = $Commit.Substring(0, 8); $src = Join-Path $root "src-$i8"
if ((Get-Content (Join-Path $root 'owner.json') -Raw | ConvertFrom-Json).session -ne 'ses_e0d0e1e03ffeo6yIYV64g0SqjH') { throw 'run root owner mismatch' }
if (Test-Path $src) { throw "$src already exists" }
if (Test-Path (Join-Path $root "packet-$i8")) { throw "packet-$i8 already exists" }
git -C $worktree cat-file -e "$Commit^{commit}"; if ($LASTEXITCODE) { throw "unknown commit $Commit" }
git clone --quiet --no-hardlinks --no-checkout $worktree $src; if ($LASTEXITCODE) { throw 'clone' }
git -C $src -c advice.detachedHead=false checkout --quiet --detach $Commit; if ($LASTEXITCODE) { throw 'checkout' }
# Dependencies: the worktree's installed tree, used only when the commit's lockfile is byte-identical to the worktree's.
$lockCommit = git -C $src rev-parse "HEAD:package-lock.json"; $lockWorktree = git -C $worktree hash-object package-lock.json
if ($lockCommit -ne $lockWorktree) { throw 'package-lock.json differs from the worktree; install this commit''s dependencies first' }
robocopy (Join-Path $worktree 'node_modules') (Join-Path $src 'node_modules') /E /NFL /NDL /NJH /NJS /NP | Out-Null
if ($LASTEXITCODE -ge 8) { throw "robocopy failed ($LASTEXITCODE)" }
Push-Location $src
$env:ICM_HOST_REPO = $hostRepo
try {
    npm run --silent generate:prompts; if ($LASTEXITCODE) { throw 'generate:prompts' }
    npm run --silent c0:export -- $C0Pin $hostRepo; if ($LASTEXITCODE) { throw 'c0:export' }
    git checkout -- c0-pin.json # c0:export rewrites it with LF endings
    npm run --silent build; if ($LASTEXITCODE) { throw 'build' }
    & $bun scripts/v2/build.ts; if ($LASTEXITCODE) { throw 'v2 build' }
    & $bun scripts/v2/verify-packet.ts; if ($LASTEXITCODE) { throw 'verify-packet' }
    if (git status --porcelain --untracked-files=no) { throw 'the build changed tracked files' }
} finally { Remove-Item Env:ICM_HOST_REPO; Pop-Location }
& $bun --no-env-file (Join-Path $PSScriptRoot 'packets.mjs') import $root $src $Commit; if ($LASTEXITCODE) { throw 'import' }
Write-Output "candidate packet-$i8 ready; set FX_CANDIDATE=$Commit"
