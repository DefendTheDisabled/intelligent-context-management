# Copied from testing/icm3-a6final/prepare/prepare-deps.ps1 (35cab4f3) by Associate-Opus (ses_e06e963ecffe95injinxJX8EAL) 2026-11-20 for CP-ctx-088's native gates:
# only the venue (the icm3-appliedas run root), its owner check and the pinned Bun hash's source differ.
# Author: Associate-Opus (ses_e410670d1ffeNKUEHs5PBEFQfR) 2026-11-09T00:33-06:00
# Ported from the M2b venue's prepare-deps.ps1 (Partner-GPT); the Core pin is a parameter.
# Isolated dependency realization for one extracted Core archive: constructed environment (nothing inherited),
# venue-private HOME/XDG/caches, exact cached Bun, frozen lockfile, copyfile backend, no lifecycle scripts.
# No Core/provider launch. Run inside a host-queue disk claim.
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Venue,
    [Parameter(Mandatory)][ValidatePattern('^[a-f0-9]{40}$')][string]$CoreCommit
)
$ErrorActionPreference = 'Stop'
$root = [IO.Path]::GetFullPath($Venue).TrimEnd('\')
if ($root -notmatch '^C:\\ai-work\\testing\\_test-runs\\icm3-appliedas$') { throw 'Venue must be the owned icm3-appliedas run root' }
$short = $CoreCommit.Substring(0, 8)
$code = "$root\core-$short"
$bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$owner = [IO.File]::ReadAllText("$root\owner.json") | ConvertFrom-Json
$bunSha256 = '15277C59CCD6C6C20F8DC9716C2B59C1776320D606B6A8658F70BE8799519CA4'
$source = [IO.File]::ReadAllText("$root\source-archive-$short.json") | ConvertFrom-Json
$extracted = [IO.File]::ReadAllText("$code\.archive-owner.json") | ConvertFrom-Json
if ($owner.session -cne 'ses_e0d0e1e03ffeo6yIYV64g0SqjH' -or $source.commit -cne $CoreCommit -or $source.missingEntries -ne 0 -or
    $extracted.commit -cne $CoreCommit -or $extracted.phase -cne 'extracted' -or $extracted.archiveSha256 -cne $source.sha256) { throw 'Wrong owner/pin or unverified source extraction' }
if ((Get-FileHash -LiteralPath "$root\core-$short.tar" -Algorithm SHA256).Hash.ToLowerInvariant() -cne $source.sha256) { throw 'Source archive changed' }
if ((Get-FileHash -LiteralPath $bun -Algorithm SHA256).Hash -cne $bunSha256) { throw 'Wrong cached Bun executable' }
if (-not (Test-Path -LiteralPath "$code\package.json") -or -not (Test-Path -LiteralPath "$code\bun.lock")) { throw 'Incomplete source' }
if (Test-Path -LiteralPath "$code\node_modules") { throw 'Existing dependency realization retained; never overlay/retry blindly' }
$private = "$root\deps-home"
foreach ($dir in @('', 'home', 'appdata', 'local', 'programdata', 'config', 'cache', 'cache\bun', 'cache\npm', 'tmp', 'receipts')) {
    $target = if ($dir) { Join-Path $private $dir } else { $private }
    if (-not (Test-Path -LiteralPath $target)) { [void][IO.Directory]::CreateDirectory($target) }
    if ((Get-Item -LiteralPath $target -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Linked root refused: $target" }
}
foreach ($name in @('npmrc', 'gitconfig')) { if (-not (Test-Path -LiteralPath "$private\config\$name")) { [IO.File]::WriteAllText("$private\config\$name", '') } }
$receiptRoot = "$private\receipts\dependency-$short-$(Get-Date -Format 'yyyyMMdd-HHmmssfff')"
[void][IO.Directory]::CreateDirectory($receiptRoot)
$environment = [ordered]@{
    SystemRoot='C:\Windows'; WINDIR='C:\Windows'; COMSPEC='C:\Windows\System32\cmd.exe'; PATHEXT='.COM;.EXE;.BAT;.CMD'
    PATH='C:\Program Files\Git\bin;C:\Program Files\Git\usr\bin;C:\Program Files\Git\cmd;C:\ai-work\testing\runtime\bun-1.4.2;C:\Program Files\PowerShell\7;C:\Program Files\nodejs;C:\Windows\System32;C:\Windows'
    HOME="$private\home"; USERPROFILE="$private\home"; APPDATA="$private\appdata"; LOCALAPPDATA="$private\local"; ProgramData="$private\programdata"
    XDG_CONFIG_HOME="$private\config"; XDG_DATA_HOME="$private\home\.local\share"; XDG_STATE_HOME="$private\home\.local\state"; XDG_CACHE_HOME="$private\cache"
    TEMP="$private\tmp"; TMP="$private\tmp"; TMPDIR="$private\tmp"; BUN_INSTALL="$private\home\.bun"; BUN_INSTALL_CACHE_DIR="$private\cache\bun"
    NPM_CONFIG_CACHE="$private\cache\npm"; NPM_CONFIG_USERCONFIG="$private\config\npmrc"; GIT_CONFIG_GLOBAL="$private\config\gitconfig"; GIT_CONFIG_NOSYSTEM='1'
    BUN_OPTIONS='--no-env-file'; POWERSHELL_TELEMETRY_OPTOUT='1'; POWERSHELL_UPDATECHECK='Off'
}
$before = @{package=(Get-FileHash -LiteralPath "$code\package.json" -Algorithm SHA256).Hash; lock=(Get-FileHash -LiteralPath "$code\bun.lock" -Algorithm SHA256).Hash}
$start = [Diagnostics.ProcessStartInfo]::new($bun)
$start.UseShellExecute=$false; $start.WorkingDirectory=$code
$start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true
$start.Environment.Clear()
foreach ($entry in $environment.GetEnumerator()) { $start.Environment[$entry.Key]=[string]$entry.Value }
foreach ($arg in @('--no-env-file','install','--backend=copyfile','--frozen-lockfile','--ignore-scripts')) { $start.ArgumentList.Add($arg) }
$child=$null
$result=[ordered]@{purpose='A6 dependency realization, not Core/model execution or timing'; core=$CoreCommit; runtime=$bun; inheritedEnvironment=$false;
    receipts=$receiptRoot; before=$before; pass=$false; started=(Get-Date).ToString('o')}
try {
    $child=[Diagnostics.Process]::Start($start)
    $null=$child.Handle
    $stdout=$child.StandardOutput.ReadToEndAsync(); $stderr=$child.StandardError.ReadToEndAsync()
    if (-not $child.WaitForExit(1200000)) { throw 'Dependency realization exceeded the 20-minute deadline' }
    [IO.File]::WriteAllText("$receiptRoot\stdout.txt", $stdout.GetAwaiter().GetResult())
    [IO.File]::WriteAllText("$receiptRoot\stderr.txt", $stderr.GetAwaiter().GetResult())
    $result.exit=$child.ExitCode
    $result.after=@{package=(Get-FileHash -LiteralPath "$code\package.json" -Algorithm SHA256).Hash; lock=(Get-FileHash -LiteralPath "$code\bun.lock" -Algorithm SHA256).Hash}
    if ($result.exit -ne 0 -or $result.after.package -cne $before.package -or $result.after.lock -cne $before.lock) { throw 'Install failed or changed frozen declarations' }
    $result.pass=$true
} catch { $result.failure=$_.Exception.Message }
finally {
    if ($child -and -not $child.HasExited) { $child.Kill(); [void]$child.WaitForExit(15000) }
    $result.childExited=$null -eq $child -or $child.HasExited
    $result.finished=(Get-Date).ToString('o')
    [IO.File]::WriteAllText("$receiptRoot\result.json", ($result | ConvertTo-Json -Depth 8))
}
$result | ConvertTo-Json -Depth 8
if (-not $result.pass -or -not $result.childExited) { exit 1 }
