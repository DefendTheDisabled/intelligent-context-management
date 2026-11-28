# Author: Associate-GPT 2026-11-01T12:52-06:00
# Edited by: Associate-GPT 2026-11-01T15:52-06:00 — One capture-liveness predicate; explicit finite-driver completion, never a service-exit waiver.
<#
Assets only until the parent explicitly invokes this file. No installer, BunX,
Interlink/home service, TUI, A4 timing mode, queue admission or candidate build.

Invocation (parent supplies real, frozen values; there are no historical defaults):
  pwsh -NoProfile -File launch-a6.ps1 -Manifest <absolute.json> `
      -ManifestSha256 <64 hex> -Admitted

Parent-authored manifest contract, schema='icm3-native-a6-v2':
  root:<reusable container>, ownerSession, ownerFile (existing owner_session),
  runDirectory:<root>/runs/<safe-label>, database:<runDirectory>/a6-private.db,
  core:{directory:<root>/core-fe23,commit:<full b610758420...>,ownerSession,
         sourceHashes:[{path:<archive-relative>,sha256}],
         runtimeHashes:[{path:<absolute canonical in-container dependency>,sha256}],
         preload:<absolute canonical in-container OpenTUI preload file>},
  candidate:{directory:<root>/candidate...,frozen:true,sourceRevision:<parent WIP>,
         cliHost:'v2',files:[{path,sha256}]},
  icmSchema:<absolute manifest-hashed candidate icm.schema.json>.
sourceHashes must include CLI entry, Core's P13 load.ts/ordinals.ts, protocol
session/message, native provider and both SQL schemas (required paths below).
candidate files must include flat server.js, cli.js and bin/icm-cmd.cmd.
Current server.ts ALREADY uses adjacent ./cli.js and ./bin/; do not retarget old
strings. Build the CLI with __ICM_CLI_HOST__='v2'; record cliHost above.
This is a source-host native-test build, NOT an M3 release packet. The parent
build must resolve its lazy SDK from the host; never copy an SDK or .c0 here.

The container's existing HOME/cache/dependencies/archives are not runtime data
and are neither emptied nor copied. Only runDirectory is newly claimed, marked
before launch, then used for ALL runtime data/results. An existing nonempty
attempt is refused and retained. A fresh label reuses the hashed source/deps.
Keep the parent manifest/receipts outside the new runDirectory (in the container).
Nothing is deleted, including DB/WAL/SHM. Restart reuses the EXACT attempt DB.
The container owner marker proves source/dependency custody, NOT Native authority.
Only the parent may use -Admitted after its final gates/M2a and an actual grant.
#>
[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Manifest,
    [Parameter(Mandatory)][ValidatePattern('^[a-fA-F0-9]{64}$')][string]$ManifestSha256,
    [switch]$Admitted
)
$ErrorActionPreference = 'Stop'
if (-not $Admitted) { throw 'Asset construction is not launch authority; parent must explicitly admit Native A6.' }
function No-Link([string]$Value, [string]$Boundary) {
    $next = $Value
    while ($next.Length -ge $Boundary.Length) {
        if ((Get-Item -LiteralPath $next -Force).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw "Reparse input refused: $next" }
        if ($next -ieq $Boundary) { break }
        $next = [IO.Path]::GetDirectoryName($next)
    }
}
$utf8 = [Text.UTF8Encoding]::new($false)
$bun = 'C:\ai-work\testing\runtime\bun-1.4.2\bun.exe'
$bunHash = '15277C59CCD6C6C20F8DC9716C2B59C1776320D606B6A8658F70BE8799519CA4'
$Manifest = [IO.Path]::GetFullPath($Manifest)
if ($Manifest -notmatch '^C:\\ai-work\\testing\\_test-runs\\icm3-m2b-a6-[\w-]+\\.+\.json$' -or $Manifest -match '(^|[\\/])\.env') { throw 'Parent manifest must be an explicit A6-root JSON, never an environment file' }
No-Link $Manifest 'C:\ai-work\testing\_test-runs'
if ((Get-FileHash -LiteralPath $bun -Algorithm SHA256).Hash -cne $bunHash) { throw 'Wrong cached Bun (no BunX fallback)' }
if ((Get-FileHash -LiteralPath $Manifest -Algorithm SHA256).Hash -ine $ManifestSha256) { throw 'Parent manifest hash mismatch' }
$m = [IO.File]::ReadAllText($Manifest) | ConvertFrom-Json -AsHashtable
if ($m.schema -cne 'icm3-native-a6-v2') { throw 'An explicit v2 container/attempt manifest is required' }
$container = [IO.Path]::GetFullPath($m.root).TrimEnd('\')
if ($container -notmatch '^C:\\ai-work\\testing\\_test-runs\\icm3-m2b-a6-[\w-]+$') { throw 'Not a parent-bound A6 container' }
function Within([string]$Base, [string]$Value) {
    $full = [IO.Path]::GetFullPath($Value)
    if (-not $full.StartsWith($Base.TrimEnd('\') + '\', [StringComparison]::OrdinalIgnoreCase)) { throw "Escaped bound root: $Value" }
    if ($full -match '(^|[\\/])\.env([^\\/]*)([\\/]|$)') { throw 'Environment files are never test inputs' }
    $full
}
function Attempt-Path([string]$Container, [string]$RunDirectory) {
    $parent = Join-Path $Container 'runs'
    $full = Within $Container $RunDirectory
    $label = [IO.Path]::GetFileName($full)
    if ([IO.Path]::GetDirectoryName($full) -ine $parent -or $label -cnotmatch '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$' -or
        $label -match '^(con|prn|aux|nul|com[0-9]|lpt[0-9])$') { throw 'Attempt must be exactly <container>\runs\<safe-label>' }
    $full
}
if (-not (Test-Path -LiteralPath $container -PathType Container)) { throw 'Parent must allocate and own the container first' }
No-Link $container 'C:\ai-work\testing\_test-runs'
$ownerFile = Within $container $m.ownerFile
No-Link $ownerFile $container
$null = Within $container $Manifest
$owner = [IO.File]::ReadAllText($ownerFile) | ConvertFrom-Json -AsHashtable
if (-not $m.ownerSession -or $owner.owner_session -cne $m.ownerSession -or $m.core.ownerSession -cne $m.ownerSession) { throw 'Parent/Core archive ownership not established' }
$code = Within $container $m.core.directory
$candidate = Within $container $m.candidate.directory
if ([IO.Path]::GetFileName($code) -cne 'core-fe23' -or $m.core.commit -cne 'b61075842016f82288ac84b8362a91e29f3e8fa3') { throw 'A6 requires the full fe23/P13 archive, never a05 or a live worktree' }
if ($m.candidate.frozen -ne $true -or -not $m.candidate.sourceRevision -or $m.candidate.cliHost -cne 'v2') { throw 'Candidate must be frozen with flat adjacent CLI/bin and __ICM_CLI_HOST__="v2"' }
No-Link $code $container; No-Link $candidate $container
foreach ($bad in @('.git','.c0','node_modules\@opencode','node_modules\@opencode-v2','node_modules\@opencode-ai\sdk')) {
    if (Test-Path -LiteralPath (Join-Path $candidate $bad)) { throw "Candidate contains forbidden copied Core/SDK surface: $bad" }
}
if (Test-Path -LiteralPath "$code\.git") { throw 'Source archive required; no Core worktree Git checks' }
$required = @('packages/cli/src/index.ts','packages/core/src/acf/context/load.ts','packages/core/src/acf/context/ordinals.ts',
    'packages/core/src/acf/context/sql.ts','packages/core/src/session/sql.ts','packages/protocol/src/groups/session.ts',
    'packages/protocol/src/groups/message.ts','packages/core/src/provider.ts','packages/ai/src/providers/openai-compatible.ts')
foreach ($p in $required) { if ($p -cnotin @($m.core.sourceHashes | ForEach-Object path)) { throw "Missing source hash: $p" } }
foreach ($p in @('server.js','cli.js','bin/icm-cmd.cmd','icm.schema.json')) {
    if ($p -cnotin @($m.candidate.files | ForEach-Object path)) { throw "Missing frozen candidate file: $p" }
}
function Verify-Files([string]$Base, $Entries) {
    if (-not $Entries.Count) { throw "Empty hash manifest: $Base" }
    foreach ($entry in $Entries) {
        if (-not $entry.path -or $entry.sha256 -notmatch '^[A-Fa-f0-9]{64}$') { throw 'Malformed hash entry' }
        $physical = Within $Base (Join-Path $Base $entry.path)
        No-Link $physical $Base
        if ((Get-FileHash -LiteralPath $physical -Algorithm SHA256).Hash -ine $entry.sha256) { throw "Frozen input hash mismatch: $physical" }
    }
}
function Binding {
    Verify-Files $code $m.core.sourceHashes
    if (-not $m.core.runtimeHashes.Count) { throw 'Missing canonical dependency hash manifest' }
    foreach ($entry in $m.core.runtimeHashes) {
        if (-not [IO.Path]::IsPathFullyQualified($entry.path) -or $entry.sha256 -notmatch '^[A-Fa-f0-9]{64}$') { throw 'Runtime hash paths must be absolute canonical in-container files' }
        $physical = Within $container $entry.path
        # Do not ban Bun's normal internal links. The owner names the canonical
        # physical preload/dependency path instead of its junction alias.
        No-Link $physical $container
        if ((Get-FileHash -LiteralPath $physical -Algorithm SHA256).Hash -ine $entry.sha256) { throw "Dependency hash mismatch: $physical" }
    }
    Verify-Files $candidate $m.candidate.files
}
Binding
$preload = Within $container $m.core.preload
if (-not [IO.Path]::IsPathFullyQualified($m.core.preload)) { throw 'Name the canonical in-container preload file, not a dependency junction alias' }
if ($m.core.preload -cnotin @($m.core.runtimeHashes | ForEach-Object path)) { throw 'OpenTUI preload must be dependency-hashed' }
$schemaPath = Within $candidate $m.icmSchema
if ($schemaPath -ine (Join-Path $candidate 'icm.schema.json')) { throw 'Frozen candidate schema required' }
$schema = [IO.File]::ReadAllText($schemaPath) | ConvertFrom-Json -AsHashtable
$ca = $schema.properties.contextAwareness.properties
foreach ($p in @('stepProtection','accumulationInterval','agentOverrides','modelModes','overflowProtection')) {
    if (-not $ca.ContainsKey($p)) { throw "Fixture config key not present in the candidate schema: $p" }
}
$root = Attempt-Path $container $m.runDirectory
$db = Within $root $m.database
if ($db -ine (Join-Path $root 'a6-private.db')) { throw 'Manifest must bind the exact absolute attempt DB' }
$runs = Join-Path $container 'runs'
if (-not (Test-Path -LiteralPath $container -PathType Container)) { throw 'Container disappeared before attempt claim' }
if (-not (Test-Path -LiteralPath $runs)) { [void][IO.Directory]::CreateDirectory($runs) }
No-Link $runs $container
if (Test-Path -LiteralPath $root) {
    No-Link $root $container
    if (-not (Test-Path -LiteralPath $root -PathType Container) -or [Linq.Enumerable]::Any([IO.Directory]::EnumerateFileSystemEntries($root))) { throw 'Retained/nonempty attempt refused; choose a fresh safe label, never clean or reuse it' }
} else {
    if (-not (Test-Path -LiteralPath $runs -PathType Container)) { throw 'Missing owned runs parent' }
    [void][IO.Directory]::CreateDirectory($root)
}
$run = [Guid]::NewGuid().ToString('N')
$attemptOwner = @{schema='icm3-native-a6-attempt-v1';containerRoot=$container;runDirectory=$root;database=$db;
    run=$run;parentOwnerSession=$m.ownerSession;parentOwnerFile=$ownerFile;manifestSha256=$ManifestSha256;
    creator=@{pid=$PID;birth=(Get-Process -Id $PID).StartTime.ToString('o')};created=(Get-Date).ToString('o');retention='Retain on success or failure; no automatic cleanup'}
$ownerBytes = $utf8.GetBytes((ConvertTo-Json -InputObject $attemptOwner -Depth 20)+"`n")
$ownerStream = [IO.File]::Open((Join-Path $root 'attempt-owner.json'), [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None)
try { $ownerStream.Write($ownerBytes, 0, $ownerBytes.Length) } finally { $ownerStream.Dispose() }
foreach ($dir in @('home','appdata','local','programdata','config','config\opencode','data','state','cache','tmp','bun-home','bun-cache','project','captures','launch')) {
    $target = Join-Path $root $dir
    if (-not (Test-Path -LiteralPath ([IO.Path]::GetDirectoryName($target)))) { throw "Parent directory missing: $target" }
    [void][IO.Directory]::CreateDirectory($target); No-Link $target $root
}
function Save([string]$Name, $Value) {
    $file = Within $root (Join-Path $root $Name)
    if (-not (Test-Path -LiteralPath ([IO.Path]::GetDirectoryName($file)))) { throw 'Missing result parent' }
    [IO.File]::WriteAllText($file, (ConvertTo-Json -InputObject $Value -Depth 100) + "`n", $utf8)
}
$password = 'a6-owned-loopback-http-fixture-not-an-account'
$known = [Collections.Generic.List[object]]::new()
$children = [Collections.Generic.List[object]]::new()
$descendants = [Collections.Generic.List[object]]::new()
$result = [ordered]@{schema='icm3-native-a6-result-v1';run=$run;root=$root;container=$container;manifest=$Manifest;manifestSha256=$ManifestSha256;
    coreCommit=$m.core.commit;candidate=$candidate;candidateSource=$m.candidate.sourceRevision;started=(Get-Date).ToString('o');
    functional=$false;complete=$false;pass=$false;verdict='NOT_ESTABLISHED';phases=@();requiredOutstanding=@();teardown=@();owed=@('A4: SKIP; no timing/queue mode is available in this launcher');
    limits=@('Controlled usage is fixture data, not billing/cache/model cognition','Native A6 is a minimal source-host build, not M3 release/cutover acceptance','Fetch/preconnect guard is not an OS sandbox','Bounded lineage capture is not a universal orphan-proof guarantee; inspection/ownership uncertainty fails clean teardown')}
$environment = [ordered]@{
    SystemRoot='C:\Windows';WINDIR='C:\Windows';COMSPEC='C:\Windows\System32\cmd.exe';PATHEXT='.COM;.EXE;.BAT;.CMD'
    PATH='C:\ai-work\testing\runtime\bun-1.4.2;C:\ai-work\testing\runtime\ripgrep-15.1.0;C:\Program Files\Git\cmd;C:\Program Files\Git\bin;C:\Program Files\Git\usr\bin;C:\Program Files\PowerShell\7;C:\Program Files\nodejs;C:\Windows\System32;C:\Windows'
    HOME="$root\home";USERPROFILE="$root\home";APPDATA="$root\appdata";LOCALAPPDATA="$root\local";ProgramData="$root\programdata"
    HOMEDRIVE='C:';HOMEPATH="$root\home".Substring(2)
    XDG_CONFIG_HOME="$root\config";XDG_DATA_HOME="$root\data";XDG_STATE_HOME="$root\state";XDG_CACHE_HOME="$root\cache"
    OPENCODE_CONFIG_DIR="$root\config\opencode";OPENCODE_DB=$db;TEMP="$root\tmp";TMP="$root\tmp";TMPDIR="$root\tmp"
    BUN_RUNTIME_TRANSPILER_CACHE_PATH='0';BUN_INSTALL_CACHE_DIR="$root\bun-cache";BUN_INSTALL="$root\bun-home"
    OPENCODE_DISABLE_AUTOUPDATE='1';OPENCODE_DISABLE_MODELS_FETCH='1';OPENCODE_DISABLE_CLAUDE_CODE='1'
    OPENCODE_DISABLE_PROJECT_CONFIG='1';OPENCODE_DISABLE_EXTERNAL_SKILLS='1';OPENCODE_DISABLE_DEFAULT_PLUGINS='1'
    OPENCODE_DISABLE_FILEWATCHER='1';OPENCODE_DISABLE_FFF='1';OPENCODE_PASSWORD=$password;OPENCODE_SERVER_PASSWORD=$password
    POWERSHELL_TELEMETRY_OPTOUT='1';POWERSHELL_UPDATECHECK='Off';TERM='xterm-256color';COLORTERM='truecolor'
    HTTP_PROXY='http://127.0.0.1:9';HTTPS_PROXY='http://127.0.0.1:9';ALL_PROXY='http://127.0.0.1:9';NO_PROXY='127.0.0.1'
    A6_ROOT=$root;A6_CONTAINER_ROOT=$container;A6_RUN=$run;A6_MANIFEST_SHA256=$ManifestSha256;A6_CANDIDATE=$candidate;A6_CANDIDATE_CLI="$candidate\cli.js"
    A6_SERVER_SHA256=($m.candidate.files | Where-Object path -CEQ 'server.js').sha256
}
# All children receive a new environment. No inherited provider/auth/session/IPC,
# Node options, Bun options, home-service address or credentials are enumerated/copied.
$guard = Join-Path $PSScriptRoot 'network-guard.ts'
$assetHashes=@(foreach ($name in @('launch-a6.ps1','fake-provider.ts','walk-driver.ts','network-guard.ts')) {
    @{path=(Join-Path $PSScriptRoot $name);sha256=(Get-FileHash -LiteralPath (Join-Path $PSScriptRoot $name) -Algorithm SHA256).Hash}
})
function Start-Owned([string]$Name, [string[]]$Arguments, [string]$Role, [switch]$InputPipe) {
    $start = [Diagnostics.ProcessStartInfo]::new($bun)
    $start.UseShellExecute=$false; $start.WorkingDirectory="$root\project"
    $start.RedirectStandardOutput=$true; $start.RedirectStandardError=$true; $start.RedirectStandardInput=[bool]$InputPipe
    $start.StandardOutputEncoding=$utf8; $start.StandardErrorEncoding=$utf8
    $start.Environment.Clear()
    foreach ($item in $environment.GetEnumerator()) { $start.Environment[$item.Key]=[string]$item.Value }
    $start.Environment['A6_ROLE']=$Role
    $start.Environment['BUN_OPTIONS']="--no-env-file --no-install --conditions=browser --preload=`"$guard`"" + $(if ($Role -eq 'core') { " --preload=`"$preload`"" } else { '' })
    foreach ($arg in $Arguments) { $start.ArgumentList.Add($arg) }
    $p = [Diagnostics.Process]::Start($start)
    # Process.Start retains its creation handle. Register that original object
    # FIRST: even Handle/Id/StartTime/CIM/stdout/Save failure cannot lose it.
    $child = Register-Created $p $Name $Arguments
    $child.handle=$p.Handle
    if (-not $child.handle -or $child.handle -eq [IntPtr]::Zero) { throw 'Creator handle unavailable; original creation object remains registered for teardown' }
    $child.record.pid=$p.Id; $child.record.birth=$p.StartTime.ToString('o')
    $live=Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)" -Property ProcessId,ParentProcessId,CreationDate,CommandLine
    $child.record.commandLine=$live.CommandLine
    if (-not $live.CommandLine -or -not (Identity $live $child.record)) { throw 'Creator metadata unavailable/mismatched; original creating handle retained for teardown' }
    $child.record.proof='creator handle + PID/birth/parent/argv'
    $child.error=$p.StandardError.ReadToEndAsync()
    Save "launch\creator-$Name.json" $child.record
    $child
}
function Register-Created($Process, [string]$Name, [string[]]$Arguments) {
    $record=@{pid=$null;birth=$null;parent=$PID;commandLine=$null;name=$Name;arguments=$Arguments;depth=0;captureCompleted=$false;stopAccounted=$false;proof='original Process.Start creation object; metadata pending'}
    $child=[pscustomobject]@{process=$Process;handle=$null;creator=$true;record=$record;prefix=[Collections.Generic.List[string]]::new();tail=$null;error=$null}
    $children.Add($child); $known.Add($record)
    $child
}
function Teardown-Failure([string]$Where, $ErrorValue) {
    $row=@{where=$Where;failure=[string]$ErrorValue}
    $result.teardown+=@($row)
    try { [Console]::Error.WriteLine(('A6 teardown/evidence failure: '+($row | ConvertTo-Json -Compress))) } catch { <# A broken evidence sink cannot block stops. #> }
}
function Evidence([string]$Name, $Value) {
    try { Save $Name $Value } catch { Teardown-Failure "save $Name" $_.Exception.Message }
}
function Identity($Live, $Record) {
    $Live -and $Record.birth -and $Record.commandLine -and $Live.ProcessId -eq $Record.pid -and $Live.ParentProcessId -eq $Record.parent -and
        $Live.CommandLine -ceq $Record.commandLine -and [Math]::Abs(($Live.CreationDate-[datetime]$Record.birth).TotalMilliseconds) -le 100
}
function Capture-CreatorValid($Child, [bool]$ExpectedCompletion, [string]$At) {
    if ($Child.record.stopAccounted -or $ExpectedCompletion -or -not $Child.process.HasExited) { return $true }
    Teardown-Failure "creator capture $($Child.record.name)" "Unaccounted service creator observed exited at $At; capture cannot establish containment"
    return $false
}
function Capture-Descendants($RootChild, [switch]$ExpectedCompletion) {
    $family=[Collections.Generic.List[object]]::new(); $family.Add($RootChild)
    foreach ($retained in @($descendants | Where-Object {$_.record.rootCreator -eq $RootChild.record.name})) { $family.Add($retained) }
    $failuresBefore=@($result.teardown | Where-Object failure).Count
    $completed=$false; $RootChild.record.captureCompleted=$false
    try {
        if (-not (Capture-CreatorValid $RootChild ([bool]$ExpectedCompletion) 'entry')) { return }
        if ($RootChild.process.HasExited -and $RootChild.record.stopAccounted) { $completed=$true; return }
        if (-not $RootChild.handle) { $RootChild.handle=$RootChild.process.Handle }
        if (-not $RootChild.record.pid) { $RootChild.record.pid=$RootChild.process.Id }
        if (-not $RootChild.record.birth) { $RootChild.record.birth=$RootChild.process.StartTime.ToString('o') }
        # Unrelated command lines can contain credentials. Read ONLY these three
        # fields globally; argv/handles are fetched after lineage/birth admission.
        $snapshot=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
        # Metadata-only classification of THIS census, not additional discovery
        # or kill authority. An exited node cannot silently erase its known branch.
        $hasUnresolved = { param($parentID, $parentBirth)
            @($snapshot | Where-Object {
                $candidate=$_
                $candidate.ParentProcessId -eq $parentID -and $candidate.CreationDate -ge [datetime]$parentBirth -and
                    -not @($family | Where-Object {$_.record.pid -eq $candidate.ProcessId -and $_.record.birth -and
                        [Math]::Abs(($candidate.CreationDate-[datetime]$_.record.birth).TotalMilliseconds) -le 100}).Count
            }).Count -gt 0
        }
        for ($index=0; $index -lt $family.Count; $index++) {
            $parent=$family[$index]
            if ($parent.process.HasExited) {
                $null=Capture-CreatorValid $RootChild ([bool]$ExpectedCompletion) 'census traversal'
                if (& $hasUnresolved $parent.record.pid $parent.record.birth) {
                    Teardown-Failure "census branch $($parent.record.name)" 'Parent exited with prospective unresolved children in the captured census; ownership/containment unknown'
                }
                continue
            }
            foreach ($row in $snapshot) {
                if ($row.ParentProcessId -ne $parent.record.pid -or $row.CreationDate -lt [datetime]$parent.record.birth -or
                    @($family | Where-Object {$_.record.pid -eq $row.ProcessId}).Count) { continue }
                $opened=$null
                try {
                    $opened=Get-Process -Id $row.ProcessId -ErrorAction Stop
                    $handle=$opened.Handle
                    if (-not $handle -or $handle -eq [IntPtr]::Zero) { throw 'Lineage candidate native handle unavailable' }
                    if ($opened.HasExited) {
                        if (& $hasUnresolved $row.ProcessId $row.CreationDate) {
                            Teardown-Failure "census candidate $($row.ProcessId)" 'Candidate exited before binding with an unresolved observed branch; descendants left unproved and untouched'
                        }
                        continue
                    }
                    if ([Math]::Abs(($opened.StartTime-$row.CreationDate).TotalMilliseconds) -gt 100 -or $parent.process.HasExited) { throw 'Candidate incarnation/parent no longer proved' }
                    $r=@{pid=$row.ProcessId;parent=$row.ParentProcessId;birth=$opened.StartTime.ToString('o');name="descendant-$($row.ProcessId)";rootCreator=$RootChild.record.name;commandLine=$null;depth=([int]$parent.record.depth+1);proof='pending'}
                    $live=Get-CimInstance Win32_Process -Filter "ProcessId=$($row.ProcessId)" -Property ProcessId,ParentProcessId,CreationDate,CommandLine
                    $r.commandLine=$live.CommandLine
                    if (-not (Identity $live $r)) { throw 'Lineage candidate PID/birth/parent/argv did not survive handle binding' }
                    $r.proof='live owned-parent lineage + PID/birth/parent/argv + retained native handle'
                    $child=[pscustomobject]@{process=$opened;handle=$handle;creator=$false;record=$r}
                    $family.Add($child); $descendants.Add($child); $known.Add($r)
                    $opened=$null # retained, never reopened by PID at termination
                } catch { Teardown-Failure "descendant of $($parent.record.name)" $_.Exception.Message }
                finally { if ($opened) { $opened.Dispose() } }
            }
        }
        $completed=$true
    } catch { Teardown-Failure "family capture $($RootChild.record.name)" $_.Exception.Message }
    finally {
        Evidence "launch\family-$($RootChild.record.name)-before-stop.json" @($family | ForEach-Object {$_.record})
        # Final liveness observation, AFTER fallible capture/evidence work and
        # immediately before publishing completion. No claim about later races.
        if ($completed -and @($result.teardown | Where-Object failure).Count -eq $failuresBefore) {
            $completed=Capture-CreatorValid $RootChild ([bool]$ExpectedCompletion) 'capture completion'
        }
        $RootChild.record.captureCompleted=$completed -and @($result.teardown | Where-Object failure).Count -eq $failuresBefore
    }
}
function Stop-One($Child) {
    $r=$Child.record
    if (-not $Child.creator -and (-not $Child.handle -or $r.proof -ne 'live owned-parent lineage + PID/birth/parent/argv + retained native handle')) { throw 'Unproved descendant left untouched' }
    # Never acquire a different process by port/name/PID here. Creators remain
    # stoppable through their ORIGINAL creation object even if CIM/Save failed.
    $p=$Child.process
    if (-not $p.HasExited) { $p.Kill(); if (-not $p.WaitForExit(15000)) { throw 'Owned native handle did not reach exit' } }
    $result.teardown+=@{name=$r.name;pid=$r.pid;birth=$r.birth;parent=$r.parent;proof=$r.proof;disposition='retained owned native process exited'}
}
function Finish-CapturedStop($Child, [int]$FailuresBefore) {
    foreach ($item in @($descendants | Where-Object {$_.record.rootCreator -eq $Child.record.name} | Sort-Object {$_.record.depth} -Descending)) {
        try { Stop-One $item } catch { Teardown-Failure "stop $($item.record.name)" $_.Exception.Message }
    }
    Stop-One $Child
    if (-not $Child.record.captureCompleted -or @($result.teardown | Where-Object failure).Count -gt $FailuresBefore) { throw 'Owned-family teardown/evidence was not established; root stop attempted, no restart admission' }
    # Exit alone is insufficient. Only a completed bounded capture AND proved
    # retained-handle stops, without new failure, earn the quiet finally recheck.
    if (-not $Child.process.HasExited) { throw 'Creator stop not proved' }
    $Child.record.stopAccounted=$true
}
function Stop-Exact($Child) {
    # Capture before an intentional root stop; killing Core does not run the
    # scope finalizers of its native shell children (fe23 shell.ts305–335).
    $failuresBefore=@($result.teardown | Where-Object failure).Count
    try { Capture-Descendants $Child } catch { Teardown-Failure 'family capture wrapper' $_.Exception.Message }
    Finish-CapturedStop $Child $failuresBefore
}
function Ready($Child, [string]$Pattern) {
    $end=[datetime]::UtcNow.AddSeconds(120)
    while ([datetime]::UtcNow -lt $end) {
        $line=$Child.process.StandardOutput.ReadLineAsync()
        if (-not $line.Wait([Math]::Max(1,[int]($end-[datetime]::UtcNow).TotalMilliseconds))) { throw 'Ready log deadline' }
        $text=$line.GetAwaiter().GetResult(); if ($null -eq $text) { throw 'Child exited before readiness' }
        $Child.prefix.Add($text)
        if ($text -match $Pattern) { $Child.tail=$Child.process.StandardOutput.ReadToEndAsync(); return $Matches[1] }
    }
    throw 'No readiness receipt'
}
function Start-Core([string]$Generation) {
    Binding
    $environment.A6_GENERATION=$Generation
    $environment.Remove('A6_CORE_PID'); $environment.Remove('A6_CORE_ORIGIN')
    $child=Start-Owned "core-$Generation" @('--no-env-file',"$code\packages\cli\src\index.ts",'serve','--hostname','127.0.0.1','--port','0','--print-logs') 'core'
    $server=Ready $child 'server listening on (http://127\.0\.0\.1:[0-9]+)'
    $headers=@{Authorization='Basic '+[Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes("opencode:$password"))}
    $info=Invoke-RestMethod -Uri "$server/api/info" -Headers $headers -TimeoutSec 30 -MaximumRedirection 0
    if ($info.pid -ne $child.process.Id) { throw 'Serving PID does not match creating receipt' }
    $listeners=@(Get-NetTCPConnection -OwningProcess $child.process.Id -State Listen)
    if (-not $listeners.Count -or @($listeners | Where-Object LocalAddress -NE '127.0.0.1').Count) { throw 'Core listeners are not exclusively owned IPv4 loopback' }
    $environment.A6_CORE_PID=[string]$child.process.Id; $environment.A6_CORE_ORIGIN=$server
    Save "launch\ready-$Generation.json" @{origin=$server;pid=$info.pid;birth=$child.record.birth;parent=$PID;listeners=@($listeners | ForEach-Object {"$($_.LocalAddress):$($_.LocalPort)"});db=$db}
    $child
}
function Driver([string]$Phase) {
    Save "launch\driver-$Phase.json" @{root=$root;container=$container;run=$run;server=$environment.A6_CORE_ORIGIN;provider=$environment.A6_PROVIDER_ORIGIN;
        project="$root\project";database=$db;password=$password;phase=$Phase;corePid=[int]$environment.A6_CORE_PID;
        coreCommit=$m.core.commit;candidate=$candidate;generation=$environment.A6_GENERATION;coreBirth=$coreChild.record.birth}
    $d=Start-Owned "driver-$Phase" @('--no-env-file',"$PSScriptRoot\walk-driver.ts","$root\launch\driver-$Phase.json") 'driver'
    # Only this finite controller may complete naturally DURING capture. This
    # changes no ownership/branch checks or the 0/2 + functional-result guards.
    $driverFailuresBefore=@($result.teardown | Where-Object failure).Count
    Capture-Descendants $d -ExpectedCompletion
    $d.tail=$d.process.StandardOutput.ReadToEndAsync()
    if (-not $d.process.WaitForExit(900000)) { Stop-Exact $d; throw 'A6 driver deadline; no model polling' }
    Finish-CapturedStop $d $driverFailuresBefore
    if ($d.process.ExitCode -notin @(0,2)) { throw "A6 $Phase failed; retained walk-$Phase.json carries the exact gate" }
    $walk=[IO.File]::ReadAllText("$root\captures\walk-$Phase.json") | ConvertFrom-Json
    if ($walk.functional -ne $true -or $walk.gates.Count -eq 0 -or @($walk.gates | Where-Object ok -NE $true).Count) { throw 'Driver exit alone is not functional native evidence' }
    $result.phases+=@(@{phase=$Phase;functional=$walk.functional;complete=$walk.complete;verdict=$walk.verdict;clauseVerdicts=$walk.clauseVerdicts})
    $result.requiredOutstanding+=@($walk.requiredOutstanding)
    $result.owed+=@($walk.owed)
}
$provider=$null; $coreChild=$null
try {
    Save 'launch\run-a6.json' @{run=$run;container=$container;runDirectory=$root;attemptOwner=$attemptOwner;ownerSession=$m.ownerSession;supervisor=@{pid=$PID;birth=(Get-Process -Id $PID).StartTime.ToString('o')};manifest=$m;assets=$assetHashes;database=$db;retention='Retain all results, DB, WAL, SHM; no automatic deletion'}
    Save 'captures\schema-fixture.json' @{schemaSha256=(Get-FileHash -LiteralPath $schemaPath).Hash;contextAwareness=$ca;effectiveStepKey='contextAwareness.stepProtection';fixtureStepValue=0}
    Save 'launch\provider-input.json' @{root=$root;container=$container;run=$run;database=$db}
    $provider=Start-Owned 'provider' @('--no-env-file',"$PSScriptRoot\fake-provider.ts","$root\launch\provider-input.json") 'provider' -InputPipe
    $pinfo=(Ready $provider '^A6_PROVIDER_READY (.+)$') | ConvertFrom-Json
    if ($pinfo.pid -ne $provider.process.Id -or $pinfo.run -cne $run -or $pinfo.origin -notmatch '^http://127\.0\.0\.1:[0-9]+$') { throw 'Fake provider identity mismatch' }
    $environment.A6_PROVIDER_ORIGIN=$pinfo.origin
    $rules=@(@{action='*';resource='*';effect='deny'})+@('read','shell','extract-distill','compress','prune','execute-management' | ForEach-Object {@{action=$_;resource='*';effect='allow'}})
    $models=@{}
    foreach ($id in @('allow','refuse','compact','floor','aux')) {
        $models[$id]=@{modelID=$id;name="A6 $id";limit=@{context=$(if($id -eq 'floor'){60000}else{1000000});input=$(if($id -eq 'floor'){60000}else{1000000});output=1024};
            capabilities=@{tools=$true;input=@('text');output=@('text')};settings=@{notices=@{requestOnly=$(if($id -in @('refuse','compact')){'refuse'}else{'allow'})}}}
    }
    $agents=@{}
    foreach ($name in @('a6-opt','a6-zero','a6-compact')) { $agents[$name]=@{mode='primary';description='A6 mechanically scripted fixture';system='Credential-free A6 fixture. The loopback provider scripts mechanical actions; not model judgment.';model='a6-fake/allow'} }
    $agents['a6-disabled']=@{mode='subagent';description='A6 disabled enrollment negative';permissions=@('extract-distill','compress','prune','execute-management' | ForEach-Object {@{action=$_;resource='*';effect='deny'}})}
    $agents['title']=@{disabled=$true}; $agents['compaction']=@{model='a6-fake/aux'}
    # fe23 ConfigPluginSource.scan drops configured FILE paths. Directory Host.resolve
    # selects conventional server.js without a package.json; its bytes stay hashed.
    Save 'config\opencode\opencode.json' @{plugins=@(@{package=([uri]::new($candidate.TrimEnd('\')+'\')).AbsoluteUri});snapshots=$false;warming=$false;share='disabled';update='disable';
        shell='C:\Program Files\PowerShell\7\pwsh.exe';model='a6-fake/allow';default_agent='a6-opt';permissions=$rules;agents=$agents;
        compaction=@{auto=$false;keep=@{tokens=0}};tool_output=@{max_bytes=262144;max_lines=4000};
        providers=@{'a6-fake'=@{package='@opencode/ai/providers/openai-compatible';settings=@{baseURL="$($pinfo.origin)/v1";encoding='none'};models=$models}}}
    Save 'config\opencode\icm.jsonc' @{enabled=$true;debug=$true;snapshots='all';protectedUserMessages=$true;protectedCompressedBlocks=$false;protectedDistilledOutputs=$false;protectedFilePatterns=@();
        commands=@{protectedTools=@()};tools=@{settings=@{protectedTools=@();appliedCallPlaceholders=$true};compress=@{permission='allow';protectedTools=@()};prune=@{permission='allow'};distill=@{permission='allow'}};
        contextAwareness=@{mode='optimize';stepProtection=0;thresholds=@{managementPhase=99;critical=100};accumulationInterval=@{optimize=4096;cyclic=0;compact=0};
            statusInjection='every-step';disabledAgents=@('a6-disabled');modelModes=@{'a6-fake/compact'='compact';'a6-fake/floor'='cyclic'};
            agentOverrides=@{'a6-zero'=@{accumulationInterval=@{optimize=0}}};overflowProtection=@{enabled=$true;safetyMargin=4000;operationalRoom=8000;maxWithheldOutputs=16;reachBackstopPct=1}}}
    $coreChild=Start-Core 'first'; Driver 'before-restart'
    Stop-Exact $coreChild
    if (-not $coreChild.process.HasExited) { throw 'Refusing overlap: first Core has not exited' }
    Save 'launch\restart-proof.json' @{old=$coreChild.record;exited=$true;database=$db;at=(Get-Date).ToString('o');deletes=@()}
    $held=[IO.File]::ReadAllText("$root\captures\restart-held.json") | ConvertFrom-Json
    [void](Invoke-RestMethod -Method POST -Uri "$($environment.A6_PROVIDER_ORIGIN)/__a6/abandon" -Headers @{'x-a6-run'=$run} -ContentType 'application/json' -Body (@{n=$held.n;reason='exact owned Core exit'} | ConvertTo-Json) -MaximumRedirection 0 -TimeoutSec 30)
    $coreChild=Start-Core 'second'; Driver 'after-restart'
    $result.functional=$true
} catch { $result.failure=$_.Exception.Message; $result.stack=$_.ScriptStackTrace }
finally {
    # Every evidence operation is subordinate to stop attempts. A missing ready
    # receipt/$provider variable does not hide an already registered creator.
    foreach ($c in @($children | Where-Object {$_.record.name -ne 'provider'})) { try { Stop-Exact $c } catch {Teardown-Failure "stop $($c.record.name)" $_.Exception.Message} }
    foreach ($c in @($children | Where-Object {$_.record.name -eq 'provider'})) {
        try {
            $providerFailuresBefore=@($result.teardown | Where-Object failure).Count
            Capture-Descendants $c
            foreach ($d in @($descendants | Where-Object {$_.record.rootCreator -eq $c.record.name} | Sort-Object {$_.record.depth} -Descending)) { try {Stop-One $d} catch {Teardown-Failure 'provider descendant stop' $_.Exception.Message} }
            if (-not $c.process.HasExited) { $c.process.StandardInput.Close(); if (-not $c.process.WaitForExit(10000)) { Stop-One $c } }
            if ($c.process.ExitCode -ne 0) { Teardown-Failure 'provider exit' 'Fake provider recorded a fault or unanswered request' }
            Finish-CapturedStop $c $providerFailuresBefore
        } catch { Teardown-Failure 'provider close' $_.Exception.Message; try { Stop-One $c } catch {Teardown-Failure 'provider fallback stop' $_.Exception.Message} }
    }
    foreach ($c in $children) {
        try {
            if (-not $c.tail) {$c.tail=$c.process.StandardOutput.ReadToEndAsync()}
            if (-not $c.error) {$c.error=$c.process.StandardError.ReadToEndAsync()}
            if (-not $c.tail.Wait(10000) -or -not $c.error.Wait(10000)) {throw 'Output drain deadline'}
            [IO.File]::WriteAllText("$root\launch\$($c.record.name)-stdout.txt",($c.prefix -join "`n")+"`n"+$c.tail.GetAwaiter().GetResult(),$utf8)
            [IO.File]::WriteAllText("$root\launch\$($c.record.name)-stderr.txt",$c.error.GetAwaiter().GetResult(),$utf8)
        } catch {Teardown-Failure 'output drain/evidence' $_.Exception.Message}
    }
    $hookDiagnostics=@(foreach ($c in $children | Where-Object {$_.record.name -like 'core-*'}) {
        if ($c.error -and $c.error.IsCompletedSuccessfully) {
            foreach ($line in ($c.error.GetAwaiter().GetResult() -split '\r?\n')) {
                $own=$line -match 'ICM applied-call restoration (pending past one prepared attempt|included in prepared load|deferred)'
                $other=(-not $own) -and $line -match '(preRender|pre-render)' -and $line -match '(timeout|timed out|budget|overrun|exceed|fail)'
                if ($own -or $other) {@{generation=$c.record.name;class=$(if($own){'R77-own-restoration'}else{'other-Core-preRender-overrun'});line=$line}}
            }
        }
    })
    Evidence 'captures\core-hook-diagnostics.json' @{rows=$hookDiagnostics;note='Own restoration visibility is separately measured by wire inputs; missing log lines are unknown. These are Native A6 diagnostics, not A4 timing results.'}
    try {Binding} catch {Teardown-Failure 'frozen input recheck' $_.Exception.Message}
    foreach ($asset in $assetHashes) {try {if ((Get-FileHash -LiteralPath $asset.path -Algorithm SHA256).Hash -cne $asset.sha256) {throw "Test asset changed during run: $($asset.path)"}} catch {Teardown-Failure 'asset recheck' $_.Exception.Message}}
    $remaining=@(); $censusKnown=$false
    try {
        $census=@(Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate)
        $remaining=@($census | Where-Object {$x=$_; @($known | Where-Object {$_.pid -eq $x.ProcessId -and $_.birth -and [Math]::Abs(($x.CreationDate-[datetime]$_.birth).TotalMilliseconds) -le 100}).Count -gt 0})
        $censusKnown=$true
    } catch {Teardown-Failure 'remaining known-family census' $_.Exception.Message}
    Evidence 'launch\remaining-family.json' @{established=$censusKnown;knownOnly=$true;rows=@($remaining | ForEach-Object {@{pid=$_.ProcessId;birth=$_.CreationDate;parent=$_.ParentProcessId}})}
    $result.remaining=$(if($censusKnown){$remaining.Count}else{$null})
    $result.complete=$result.phases.Count -eq 2 -and $result.requiredOutstanding.Count -eq 0 -and @($result.phases | Where-Object complete -NE $true).Count -eq 0
    $result.pass=$result.functional -and $result.complete -and $censusKnown -and $remaining.Count -eq 0 -and @($result.teardown | Where-Object failure).Count -eq 0
    $result.verdict=$(if($result.pass){'PASS'}elseif($result.failure -or @($result.teardown | Where-Object failure).Count -or @($result.requiredOutstanding | Where-Object status -EQ 'FAIL').Count){'FAIL'}else{'INCOMPLETE'})
    $result.finished=(Get-Date).ToString('o')
    try {Save 'result-a6.json' $result; $result.persistence='saved'} catch {Teardown-Failure 'final result persistence' $_.Exception.Message; $result.pass=$false; $result.verdict='FAIL'; $result.persistence='FAILED; stdout/stderr is authoritative for this failure'}
}
$result | ConvertTo-Json -Depth 25
if (-not $result.pass) {exit 1}
