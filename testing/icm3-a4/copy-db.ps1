# Author: Partner-Opus 2026-11-08T06:55-06:00
# Run-database copies with a known file-cache state (cold-burst stall A/B, outer 53a9e3ac, recommendation 3;
# method and calibration from agent/icm3-owns-native b8da0a37 testing/icm3-cold-burst-ab/):
#   cold  = robocopy /J (unbuffered: the copy is not in the system file cache); verified by size, never read back;
#   warm  = Copy-Item, then ONE full buffered read (FileOptions.None), which also hashes the copy;
#   plain = Copy-Item alone (calibrated 42-55% uncached), hashed by a read of the copy.
# Each copy is then probed (cache-probe.cjs: 2,000 random 4 KiB reads, warming 8 MiB) and the source hash is
# checked (cold: size only, since reading the copy would warm it). Dot-source; call Copy-RunDb.
$script:sourceHashes = @{}
function Get-SourceHash([string]$path) {
  $item = Get-Item -LiteralPath $path
  $key = "$path|$($item.Length)|$($item.LastWriteTimeUtc.Ticks)"
  if (-not $script:sourceHashes.ContainsKey($key)) { $script:sourceHashes[$key] = (Get-FileHash -LiteralPath $path -Algorithm SHA256).Hash }
  $script:sourceHashes[$key]
}
function Copy-RunDb([string]$src, [string]$dst, [ValidateSet('plain','cold','warm')][string]$mode) {
  $dir = Split-Path $dst -Parent; $leaf = Split-Path $dst -Leaf
  Get-ChildItem -LiteralPath $dir -Filter "$leaf*" -ErrorAction SilentlyContinue | Remove-Item -Force
  $srcHash = Get-SourceHash $src
  $bytes = (Get-Item -LiteralPath $src).Length
  $clock = [Diagnostics.Stopwatch]::StartNew(); $warmS = $null; $copyHash = $null
  if ($mode -eq 'cold') {
    $stage = Join-Path $dir "stage-$([guid]::NewGuid().ToString('N').Substring(0,8))"; [void][IO.Directory]::CreateDirectory($stage)
    robocopy (Split-Path $src -Parent) $stage (Split-Path $src -Leaf) /J /NJH /NJS /NP /NFL /NDL /R:0 /W:0 | Out-Null
    if ($LASTEXITCODE -ge 8) { throw "robocopy exit $LASTEXITCODE" }
    Move-Item -LiteralPath (Join-Path $stage (Split-Path $src -Leaf)) -Destination $dst -Force; Remove-Item -LiteralPath $stage
    if ((Get-Item -LiteralPath $dst).Length -ne $bytes) { throw "cold copy of $src has the wrong size" }
  } else { Copy-Item -LiteralPath $src -Destination $dst -Force }
  $copyS = [math]::Round($clock.Elapsed.TotalSeconds, 1)
  if ($mode -ne 'cold') {
    $warmClock = [Diagnostics.Stopwatch]::StartNew()
    $hash = [Security.Cryptography.IncrementalHash]::CreateHash([Security.Cryptography.HashAlgorithmName]::SHA256)
    $fs = [IO.FileStream]::new($dst, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite, 1048576, [IO.FileOptions]::None)
    $buf = [byte[]]::new(4194304)
    while (($n = $fs.Read($buf, 0, $buf.Length)) -gt 0) { $hash.AppendData($buf, 0, $n) }
    $fs.Dispose()
    $copyHash = [Convert]::ToHexString($hash.GetHashAndReset())
    if ($copyHash -ne $srcHash) { throw "copy of $src differs from its source" }
    if ($mode -eq 'warm') { $warmS = [math]::Round($warmClock.Elapsed.TotalSeconds, 1) }
  }
  foreach ($x in '-wal','-shm') { if (Test-Path -LiteralPath "$src$x") { Copy-Item -LiteralPath "$src$x" -Destination "$dst$x" -Force } }
  $probe = (node "$PSScriptRoot\cache-probe.cjs" $dst 2000 ([long](Get-Date).Ticks % 100000) 2>&1 | Out-String).Trim()
  [ordered]@{ mode = $mode; bytes = $bytes; copyS = $copyS; warmS = $warmS; sourceSha256 = $srcHash; verified = $(if ($mode -eq 'cold') { 'size' } else { 'sha256' }); probe = $(try { $probe | ConvertFrom-Json } catch { $probe }) }
}
