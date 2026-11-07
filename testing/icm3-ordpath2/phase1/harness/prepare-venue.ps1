# Author: Partner-Opus 2026-11-06T03:44-06:00
# A4 venue preparation: isolated dependency realization for the git-archived Core and the v1
# archive. No Core/provider launch, no lifecycle scripts, no network beyond package registries.
[CmdletBinding()]
param([ValidateSet('core','v1')][string]$Part = 'core')
$ErrorActionPreference = 'Stop'
$root = 'C:\ai-work\testing\_test-runs\icm3-a4-ordpath2'
$bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$owner = [IO.File]::ReadAllText("$root\test-root-owner.json") | ConvertFrom-Json
if ($owner.owner_session -cne 'ses_e50a9950fffeDqxFqYm6WeLm4T') { throw 'Wrong owner' }
foreach ($dir in @('home','appdata','local','programdata','config','data','state','cache','cache\bun','cache\npm','tmp','receipts')) {
    $target = Join-Path $root $dir
    if (-not (Test-Path -LiteralPath $target)) { [void][IO.Directory]::CreateDirectory($target) }
}
foreach ($name in @('npmrc','gitconfig')) { if (-not (Test-Path "$root\config\$name")) { [IO.File]::WriteAllText("$root\config\$name", '') } }
$environment = [ordered]@{
    SystemRoot='C:\Windows'; WINDIR='C:\Windows'; COMSPEC='C:\Windows\System32\cmd.exe'; PATHEXT='.COM;.EXE;.BAT;.CMD'
    PATH='C:\Program Files\Git\bin;C:\Program Files\Git\usr\bin;C:\Program Files\Git\cmd;C:\ai-work\testing\runtime\bun-1.4.2;C:\Program Files\nodejs;C:\Windows\System32;C:\Windows'
    HOME="$root\home"; USERPROFILE="$root\home"; APPDATA="$root\appdata"; LOCALAPPDATA="$root\local"; ProgramData="$root\programdata"
    XDG_CONFIG_HOME="$root\config"; XDG_DATA_HOME="$root\data"; XDG_STATE_HOME="$root\state"; XDG_CACHE_HOME="$root\cache"
    TEMP="$root\tmp"; TMP="$root\tmp"; TMPDIR="$root\tmp"; BUN_INSTALL="$root\home\.bun"; BUN_INSTALL_CACHE_DIR="$root\cache\bun"
    NPM_CONFIG_CACHE="$root\cache\npm"; NPM_CONFIG_USERCONFIG="$root\config\npmrc"; GIT_CONFIG_GLOBAL="$root\config\gitconfig"; GIT_CONFIG_NOSYSTEM='1'
    BUN_OPTIONS='--no-env-file'
}
if ($Part -eq 'core') {
    $code = "$root\core"; $exe = $bun
    $arguments = @('--no-env-file','install','--backend=copyfile','--frozen-lockfile','--ignore-scripts')
    $lock = 'bun.lock'
} else {
    $code = "$root\v1"; $exe = 'C:\Program Files\nodejs\npm.cmd'
    $arguments = @('ci','--ignore-scripts','--legacy-peer-deps','--no-audit','--no-fund')
    $lock = 'package-lock.json'
}
if (Test-Path -LiteralPath "$code\node_modules") { throw "Existing dependency realization in $code; never overlay blindly" }
$before = (Get-FileHash -LiteralPath "$code\$lock" -Algorithm SHA256).Hash
$receipt = "$root\receipts\deps-$Part-$(Get-Date -Format 'yyyyMMdd-HHmmss')"
[void][IO.Directory]::CreateDirectory($receipt)
$start = [Diagnostics.ProcessStartInfo]::new($exe)
$start.UseShellExecute = $false; $start.WorkingDirectory = $code
$start.RedirectStandardOutput = $true; $start.RedirectStandardError = $true
$start.Environment.Clear()
foreach ($e in $environment.GetEnumerator()) { $start.Environment[$e.Key] = [string]$e.Value }
foreach ($a in $arguments) { $start.ArgumentList.Add($a) }
$child = [Diagnostics.Process]::Start($start)
$out = $child.StandardOutput.ReadToEndAsync(); $err = $child.StandardError.ReadToEndAsync()
if (-not $child.WaitForExit(1500000)) { $child.Kill(); throw 'install exceeded 25 minutes' }
[IO.File]::WriteAllText("$receipt\stdout.txt", $out.GetAwaiter().GetResult())
[IO.File]::WriteAllText("$receipt\stderr.txt", $err.GetAwaiter().GetResult())
$after = (Get-FileHash -LiteralPath "$code\$lock" -Algorithm SHA256).Hash
$result = [ordered]@{ part=$Part; exit=$child.ExitCode; lockBefore=$before; lockAfter=$after; finished=(Get-Date -Format o) }
[IO.File]::WriteAllText("$receipt\result.json", ($result | ConvertTo-Json))
$result | ConvertTo-Json
if ($child.ExitCode -ne 0 -or $before -cne $after) { exit 1 }
