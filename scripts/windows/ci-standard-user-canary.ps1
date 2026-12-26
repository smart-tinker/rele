param([ValidateSet('Parent', 'Child')][string]$Mode = 'Parent', [string]$FixtureRoot, [string]$Nonce, [switch]$RunGates, [switch]$InstallerWithoutSweep, [ValidateRange(-1, 4)][int]$SharedShard = -1, [ValidateSet('Shared', 'Installer')][string]$Phase = 'Installer', [string]$DesktopBundle, [string]$DesktopInventory, [string]$DesktopPackage, [Alias('Standalone')][switch]$StandaloneShared, [string]$PowerShell7Path, [string]$AcceptanceComputerName)
$script:CodexVersions = @('0.163.0', '0.163.0-alpha.10.2', '0.163.0-alpha.11', '0.163.0-alpha.11.2', '0.164.0-alpha.11.1', '0.165.0-alpha.1.2', '0.166.0-alpha.5.1', '0.166.0-alpha.6', '0.167.0-alpha.3.2', '0.167.0-alpha.4.1', '0.169.0-alpha.11.1', '0.171.0-alpha.13', '0.171.0-alpha.13.2', '0.174.0-alpha.17', '0.177.0-alpha.2.1', '0.177.1', '0.177.3', '0.177.4', '0.178.0-alpha.5', '0.179.0-alpha.5.1', '0.180.0-alpha.5.1')
$script:SharedReportNames = @($script:CodexVersions | ForEach-Object { 'shared-results-' + $_ + '.json' }) + @('shared-results-actual-desktop.json')
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'canary-shared-shards.ps1')
if ($SharedShard -ne -1 -and ($Mode -ne 'Parent' -or $Phase -ne 'Shared' -or -not $RunGates -or $StandaloneShared)) { throw 'Shared shards require a CI parent Shared fixture.' }
if ($InstallerWithoutSweep -and ($Mode -ne 'Parent' -or $Phase -ne 'Installer' -or -not $RunGates -or -not $DesktopBundle -or $StandaloneShared)) { throw 'Only the CI Desktop installer fixture may omit the separately gated sweep.' }
if ($StandaloneShared -and ($Mode -ne 'Parent' -or -not $RunGates)) { throw 'Standalone mode requires Parent -RunGates.' }
if ($StandaloneShared -and $Phase -eq 'Installer' -and ([string]::IsNullOrWhiteSpace($AcceptanceComputerName) -or [Environment]::MachineName -ine $AcceptanceComputerName)) { throw 'Standalone installer acceptance requires an explicit matching -AcceptanceComputerName.' }
if ($Phase -eq 'Shared' -and -not $RunGates) { throw 'Shared-only mode requires -RunGates.' }
if (($DesktopBundle -or $DesktopInventory -or $DesktopPackage) -and ($Mode -ne 'Parent' -or -not $RunGates -or -not $DesktopBundle -or -not $DesktopInventory -or -not $DesktopPackage)) { throw 'Actual Desktop inputs require Parent -RunGates and payload, inventory, and signed MSIX paths.' }
$sourceRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..'))
. (Join-Path $PSScriptRoot 'shared-engine-diagnostics.ps1')
$shell = if ($PowerShell7Path) { $PowerShell7Path } else { Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'PowerShell\7\pwsh.exe' }
if (-not [IO.Path]::IsPathFullyQualified($shell) -or [IO.Path]::GetFileName($shell) -ine 'pwsh.exe' -or -not (Test-Path -LiteralPath $shell -PathType Leaf) -or [Diagnostics.FileVersionInfo]::GetVersionInfo($shell).FileMajorPart -ne 7) { throw 'A fully qualified PowerShell 7 executable is required for this canary.' }
if ($PowerShell7Path -and (Get-AuthenticodeSignature -LiteralPath $shell).Status -ne 'Valid') { throw 'The portable PowerShell 7 executable must have a valid Authenticode signature.' }
function Assert-StandaloneScratchTree([string]$Path) {
    $full = [IO.Path]::GetFullPath($Path).TrimEnd('\')
    if (-not $full.StartsWith(($standaloneRoot + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'Standalone source and tools must be disposable copies under RUNNER_TEMP.' }
    $entry = Get-Item -LiteralPath $full -Force
    while ($entry) {
        if (($entry.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Standalone fixture paths must not contain reparse points.' }
        $entry = $entry.Parent
    }
    if (Get-ChildItem -LiteralPath $full -Recurse -Force -Attributes ReparsePoint | Select-Object -First 1) { throw 'Standalone fixture trees must not contain reparse points.' }
}
function Quote([string]$Value) { if ($Value.Contains('"')) { throw 'Invalid fixture argument.' }; return '"' + $Value + '"' }
function Read-InstallerPhaseReceipt([string]$Path, [string]$Nonce, [string]$Sid) {
    try {
        if (-not (Test-Path -LiteralPath $Path -PathType Leaf -ErrorAction Stop)) {
            return [pscustomobject]@{ outcome = 'missing'; receipt = $null }
        }
        $receipt = Get-Content -LiteralPath $Path -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
    } catch {
        return [pscustomobject]@{ outcome = 'invalid'; receipt = $null }
    }
    if ($null -eq $receipt -or $receipt -isnot [pscustomobject] -or $receipt.nonce -isnot [string] -or $receipt.nonce -cne $Nonce -or $receipt.sid -isnot [string] -or $receipt.sid -cne $Sid -or $receipt.phase -isnot [string] -or $receipt.phase -cne 'Installer') {
        return [pscustomobject]@{ outcome = 'invalid'; receipt = $null }
    }
    return [pscustomobject]@{ outcome = 'verified'; receipt = $receipt }
}
function Token-Elevated {
    $helper = Join-Path $FixtureRoot 'FixtureElevation.exe'
    $result = & $helper $PID ([Diagnostics.Process]::GetCurrentProcess().MainModule.FileName)
    if ($LASTEXITCODE -ne 0) { throw 'Fixture process token could not be verified.' }
    return ($result | ConvertFrom-Json).elevated
}
function Read-RdpMode {
    $result = @{ fDenyTSConnections = (Get-Item -LiteralPath $terminalPath).GetValue('fDenyTSConnections', $null) }
    try {
        $mode = Get-CimInstance -Namespace 'root/cimv2/TerminalServices' -ClassName Win32_TerminalServiceSetting -Property AllowTSConnections, PolicySourceAllowTSConnections
        $result.allowTSConnections = [int]$mode.AllowTSConnections; $result.policySourceAllowTSConnections = [int]$mode.PolicySourceAllowTSConnections
    } catch { $result.errorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
    return $result
}
function Remove-Canary([string]$Sid) {
    $scheduler = New-Object -ComObject 'Schedule.Service'; $scheduler.Connect(); $folder = $scheduler.GetFolder('\')
    $name = 'Rele-CI-Canary-' + $Nonce
    try { $task = $folder.GetTask($name) } catch { return }
    $definition = $task.Definition
    $owner = [string]$definition.Principal.UserId
    if ($owner -notmatch '^S-1-') { $owner = (New-Object Security.Principal.NTAccount $owner).Translate([Security.Principal.SecurityIdentifier]).Value }
    $arguments = '--canary ' + (Quote $FixtureRoot) + ' ' + $Nonce + ' ' + $Sid
    if ($owner -ne $Sid -or $definition.Actions.Count -ne 1 -or $definition.Actions.Item(1).Path -ne (Join-Path $FixtureRoot 'FixtureElevation.exe') -or $definition.Actions.Item(1).Arguments -ne $arguments) { throw 'Refusing to remove a foreign canary task.' }
    try { $task.Stop(0) } catch { }
    $folder.DeleteTask($name, 0)
}
function Remove-FixtureProfile([string]$Sid, [hashtable]$Facts) {
    $deadline = [DateTime]::UtcNow.AddSeconds(20); $lastError = $null
    do {
        $profile = Get-CimInstance Win32_UserProfile -Filter ("SID='$Sid'")
        if ($profile -and $profile.Special) { throw 'Refusing to remove a special user profile.' }
        if ($profile -and -not $profile.Loaded) {
            try { $profile | Remove-CimInstance; $lastError = $null } catch { $lastError = $_.Exception }
            $profile = Get-CimInstance Win32_UserProfile -Filter ("SID='$Sid'")
        }
        if (-not $profile) {
            $remainingHive = [Microsoft.Win32.Registry]::Users.OpenSubKey($Sid)
            try { if (-not $remainingHive) { $Facts.profileAbsent = $true; $Facts.hivePresent = $false; return } }
            finally { if ($remainingHive) { $remainingHive.Dispose() } }
        }
        Start-Sleep -Milliseconds 250
    } while ([DateTime]::UtcNow -lt $deadline)
    $Facts.cimLoaded = [bool]$profile.Loaded
    $Facts.profileAbsent = $null -eq $profile
    $hive = $null; $profileKey = $null
    try {
        $hive = [Microsoft.Win32.Registry]::Users.OpenSubKey($Sid)
        $Facts.hivePresent = $null -ne $hive
        $profileKey = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE\Microsoft\Windows NT\CurrentVersion\ProfileList\' + $Sid)
        $Facts.profileListPresent = $null -ne $profileKey
        if ($profileKey) {
            foreach ($name in @('State', 'Flags', 'RefCount')) {
                $value = $profileKey.GetValue($name, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
                if ($value -is [int] -or $value -is [long]) { $Facts[$name] = $value }
            }
        }
    } catch { $Facts.registryErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
    finally { if ($profileKey) { $profileKey.Dispose() }; if ($hive) { $hive.Dispose() } }
    $detail = if ($lastError) { $lastError.Message } else { 'The fixture profile is still loaded.' }
    throw ('Fixture profile cleanup timed out; Loaded=' + $profile.Loaded + '; refCount=' + $profile.refCount + '; ' + $detail)
}
. (Join-Path $PSScriptRoot 'canary-child-wait.ps1')
if ($Mode -eq 'Child') {
    $marker = Get-Content -LiteralPath (Join-Path $FixtureRoot 'parent.json') -Raw | ConvertFrom-Json
    $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    if ($marker.nonce -isnot [string] -or $marker.nonce -cne $Nonce -or
        $marker.sid -isnot [string] -or $marker.sid -cne $sid -or
        $marker.phase -isnot [string] -or $marker.phase -cne $Phase -or
        [bool]$marker.runGates -ne $RunGates.IsPresent -or ($Phase -eq 'Shared' -and -not $RunGates)) { throw 'Standard-user fixture identity mismatch.' }
    $profile = [Environment]::GetFolderPath('UserProfile')
    $system = [Environment]::GetFolderPath('System'); $windows = [IO.Directory]::GetParent($system).FullName
    foreach ($entry in @(Get-ChildItem Env:)) { Remove-Item -LiteralPath ('Env:' + $entry.Name) }
    $env:SystemRoot = $windows; $env:WINDIR = $windows; $env:ComSpec = Join-Path $system 'cmd.exe'; $env:PATH = $system
    $env:USERPROFILE = $profile; $env:LOCALAPPDATA = Join-Path $profile 'AppData\Local'; $env:APPDATA = Join-Path $profile 'AppData\Roaming'
    $env:TEMP = Join-Path $FixtureRoot 'tmp'; $env:TMP = $env:TEMP
    if ([bool]$marker.sharedDiagnostics) { $env:RELE_CI_SHARED_DIAGNOSTICS = '1' }
    New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
    $evidence = @{ nonce = $Nonce; sid = $sid; phase = $Phase; result = 'failed'; selfElevated = $null; taskElevated = $null; stage = 'token'; selfSessionId = [Diagnostics.Process]::GetCurrentProcess().SessionId }
    $task = $null; $running = $null
    try {
        $compiler = Join-Path $windows 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
        & $compiler /nologo /target:exe /platform:x64 /codepage:65001 ('/out:' + (Join-Path $FixtureRoot 'FixtureElevation.exe')) (Join-Path $PSScriptRoot 'FixtureElevation.cs')
        if ($LASTEXITCODE -ne 0) { throw 'Fixture elevation helper compilation failed.' }
        $evidence.selfElevated = Token-Elevated
        if ($evidence.selfElevated) { throw 'Standard-user child ran elevated.' }
        if ($RunGates) {
            $env:CI = 'true'; $env:RUNNER_OS = 'Windows'; $env:RUNNER_TEMP = $env:TEMP
            $env:PATH = @((Split-Path $marker.node), (Split-Path $marker.python), (Join-Path (Split-Path $marker.python) 'Scripts'), $system, (Join-Path $system 'WindowsPowerShell\v1.0')) -join ';'
            $env:PYTHONNOUSERSITE = '1'; $env:PYTHONDONTWRITEBYTECODE = '1'
            $env:RELE_TEST_REPORT_DIR = Join-Path $FixtureRoot 'reports'; New-Item -ItemType Directory -Path $env:RELE_TEST_REPORT_DIR -Force | Out-Null
            $env:RELE_TEST_CODEX_PREFIX = $marker.prefixes[0]; $env:RELE_TEST_CODEX_VERSION = '0.163.0'
            $evidence.gates = @()
            $packageVersion = (Get-Content -LiteralPath (Join-Path $sourceRoot 'package.json') -Raw | ConvertFrom-Json).version
            if ($packageVersion -notmatch '^\d+\.\d+\.\d+(?:-rc\.\d+)?$') { throw 'Invalid packaged Rele version.' }
            $applicationTemplate = Join-Path $sourceRoot ('release\rele-' + $packageVersion + '-windows-x64')
            foreach ($relative in @('Rele.exe', 'dist\native\Rele.Process.exe', 'dist\server\engine.js', 'dist\server\codex.js', 'node_modules\ws\package.json')) {
                if (-not (Test-Path -LiteralPath (Join-Path $applicationTemplate $relative) -PathType Leaf)) { throw ('Packaged shared gate input is missing: ' + $relative) }
            }
        }
        function Invoke-SharedGates {
            if ($marker.desktopBundle) {
                $evidence.stage = 'desktop-appx-registration'
                Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
                $windowsPowerShell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
                $env:RELE_CI_DESKTOP_APPX_NAME = [string]$marker.desktopIdentityName
                $env:RELE_CI_DESKTOP_APPX_VERSION = [string]$marker.desktopIdentityVersion
                $registrationScript = @'
$ErrorActionPreference = 'Stop'
$name = $env:RELE_CI_DESKTOP_APPX_NAME
if ($name -notin @('OpenAI.Codex', 'OpenAI.ChatGPT')) { throw 'Unexpected Desktop package identity.' }
$packages = @(Get-AppxPackage -Name $name)
if ($packages.Count -ne 1 -or $packages[0].Version.ToString() -ne $env:RELE_CI_DESKTOP_APPX_VERSION -or -not $packages[0].InstallLocation) { throw 'The signed Desktop package was not registered for this user.' }
[Console]::Out.WriteLine('RELE_DESKTOP_APPX_REGISTERED=' + $packages[0].Name + ':' + $packages[0].Version)
'@
                try {
                    $registration = @(& $windowsPowerShell -NoProfile -NonInteractive -Command $registrationScript 2>&1)
                    $registrationExit = $LASTEXITCODE
                    if ($registrationExit -ne 0 -or -not ($registration -match ('^RELE_DESKTOP_APPX_REGISTERED=' + [regex]::Escape($marker.desktopIdentityName) + ':' + [regex]::Escape($marker.desktopIdentityVersion) + '$'))) {
                        $registration | ForEach-Object { Write-Output $_ }
                        throw 'The verified Desktop MSIX could not be registered for the standard user.'
                    }
                    $evidence.gates += 'desktop-appx-registration'
                } finally {
                    Remove-Item Env:\RELE_CI_DESKTOP_APPX_NAME, Env:\RELE_CI_DESKTOP_APPX_VERSION -ErrorAction SilentlyContinue
                }
                $evidence.stage = 'shared-actual-desktop'
                Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
                & $marker.python (Join-Path $sourceRoot 'scripts\shared-protocol-probe.py') --desktop-bundle $marker.desktopBundle --desktop-inventory $marker.desktopInventory --expected-version $marker.desktopVersion --windows-app-template $applicationTemplate --windows-runtime packaged --report (Join-Path $env:RELE_TEST_REPORT_DIR 'shared-results-actual-desktop.json')
                $evidence.sharedProbeExitCode = $LASTEXITCODE
                $evidence.sharedProbeReportPresent = [bool](Test-Path -LiteralPath (Join-Path $env:RELE_TEST_REPORT_DIR 'shared-results-actual-desktop.json') -PathType Leaf)
                if ($evidence.sharedProbeExitCode -ne 0) { throw 'The standard-user actual Desktop bootstrap gate failed.' }
                $evidence.gates += 'shared-actual-desktop'
                $evidence.actualDesktopGui = $false
            }
            $versions = $script:CodexVersions
            if ($marker.installerWithoutSweep) { return }
            $indices = if ($marker.sharedShard -ge 0) { @(Get-CanarySharedIndices $versions.Count $marker.sharedShard) } else { @(0..($versions.Count - 1)) }
            foreach ($index in $indices) {
                $version = $versions[$index]; $evidence.stage = 'shared-' + $version
                Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
                & $marker.python (Join-Path $sourceRoot 'scripts\shared-protocol-probe.py') --codex-prefix $marker.prefixes[$index] --expected-version $version --windows-app-template $applicationTemplate --windows-runtime packaged --report (Join-Path $env:RELE_TEST_REPORT_DIR ('shared-results-' + $version + '.json'))
                $evidence.sharedProbeExitCode = $LASTEXITCODE
                $evidence.sharedProbeReportPresent = [bool](Test-Path -LiteralPath (Join-Path $env:RELE_TEST_REPORT_DIR ('shared-results-' + $version + '.json')) -PathType Leaf)
                if ($evidence.sharedProbeExitCode -ne 0) { throw ('The standard-user native shared gate failed for ' + $version + '.') }
                $evidence.gates += 'shared-' + $version
            }
        }
        if ($Phase -ne 'Shared' -or $marker.sharedShard -ge 0) {
            $evidence.stage = 'interactive-token'
            Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
            $scheduler = New-Object -ComObject 'Schedule.Service'; $scheduler.Connect(); $folder = $scheduler.GetFolder('\')
            $definition = $scheduler.NewTask(0)
            $definition.Principal.UserId = $sid; $definition.Principal.LogonType = 3; $definition.Principal.RunLevel = 0
            $definition.Settings.ExecutionTimeLimit = 'PT30S'; $definition.Settings.DisallowStartIfOnBatteries = $false; $definition.Settings.StopIfGoingOnBatteries = $false
            $action = $definition.Actions.Create(0); $action.Path = Join-Path $FixtureRoot 'FixtureElevation.exe'; $action.WorkingDirectory = $FixtureRoot
            $action.Arguments = '--canary ' + (Quote $FixtureRoot) + ' ' + $Nonce + ' ' + $sid
            $task = $folder.RegisterTaskDefinition(('Rele-CI-Canary-' + $Nonce), $definition, 2, $sid, $null, 3, $null)
            $evidence.runMode = 'registered-user'
            $running = $task.Run($null)
            $evidence.runReturned = $true
            $deadline = [DateTime]::UtcNow.AddSeconds(20); $receiptPath = Join-Path $FixtureRoot 'canary.json'
            while ([DateTime]::UtcNow -lt $deadline -and (-not (Test-Path -LiteralPath $receiptPath) -or $task.LastTaskResult -ne 0)) { Start-Sleep -Milliseconds 100 }
            $evidence.lastTaskResult = ('0x{0:X8}' -f $task.LastTaskResult)
            if (-not (Test-Path -LiteralPath $receiptPath) -or $task.LastTaskResult -ne 0) { throw ('InteractiveToken canary did not complete; LastTaskResult=' + $evidence.lastTaskResult) }
            $receipt = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json
            if ($receipt.nonce -isnot [string] -or $receipt.nonce -cne $Nonce -or $receipt.sid -isnot [string] -or $receipt.sid -cne $sid -or
                $receipt.elevated -isnot [bool] -or $receipt.elevated -or
                ($marker.rdpSessionId -isnot [int] -and $marker.rdpSessionId -isnot [long]) -or $marker.rdpSessionId -le 0 -or
                ($receipt.sessionId -isnot [int] -and $receipt.sessionId -isnot [long]) -or $receipt.sessionId -ne $marker.rdpSessionId) { throw 'Invalid InteractiveToken canary receipt.' }
            $evidence.taskElevated = $receipt.elevated; $evidence.taskSessionId = $receipt.sessionId; $evidence.canary = 'passed'
            $evidence.rdpUsed = $true
        }
        if ($Phase -eq 'Shared') {
            if ($marker.sharedShard -ge 0) { Invoke-SharedGates }
            $evidence.stage = 'owner-primitive'
            Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
            if ((Get-FileHash -LiteralPath (Join-Path $sourceRoot 'dist\native\Rele.Process.exe') -Algorithm SHA256).Hash -ne
                (Get-FileHash -LiteralPath (Join-Path $applicationTemplate 'dist\native\Rele.Process.exe') -Algorithm SHA256).Hash) { throw 'Source and packaged ProcessHost bytes differ.' }
            & $marker.node (Join-Path $sourceRoot 'scripts\smoke-windows-codex-owner.mjs')
            if ($LASTEXITCODE -ne 0) { throw 'The standard-user ProcessHost primitive gate failed.' }
            $evidence.gates += 'owner-primitive'
            $evidence.actualDesktopGui = $false
            if (-not $marker.desktopBundle) {
                $evidence.stage = 'native-cleanup'
                Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
                & $marker.node (Join-Path $sourceRoot 'scripts\probe-installer-cleanup.mjs') --native
                if ($LASTEXITCODE -ne 0) { throw 'The standard-user native stop/workdir cleanup gate failed.' }
                $evidence.gates += 'native-cleanup'
            }
        } else {
            if ($RunGates) {
                $evidence.stage = 'owner-control'
                Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
                $env:RELE_TEST_RELE_STAGE = $applicationTemplate
                if ($marker.desktopBundle) { $nativeCandidates = @(Join-Path $marker.desktopBundle 'app\resources\codex.exe') }
                else {
                    $nativeCandidates = @(Get-ChildItem -LiteralPath (Join-Path $marker.prefixes[0] 'node_modules\@openai') -Directory -Filter 'codex-*' |
                        ForEach-Object { Get-ChildItem -LiteralPath (Join-Path $_.FullName 'vendor') -Directory } |
                        ForEach-Object { Join-Path $_.FullName 'bin\codex.exe' } | Where-Object { Test-Path -LiteralPath $_ -PathType Leaf })
                }
                if ($nativeCandidates.Count -ne 1) { throw 'Expected one exact native executable for the owner control gate.' }
                $env:RELE_TEST_CODEX_EXE = $nativeCandidates[0]
                & $marker.node (Join-Path $sourceRoot 'scripts\smoke-windows-codex-control.mjs')
                if ($LASTEXITCODE -ne 0) { throw 'The standard-user installed Codex control gate failed.' }
                $evidence.gates += 'owner-control'
                Invoke-SharedGates
                $evidence.stage = 'installer'
                Write-Output ('RELE_CI_STAGE=' + $evidence.stage)
                Write-Output ('RELE_CI_INSTALLER_STARTED_UTC=' + [DateTime]::UtcNow.ToString('o', [Globalization.CultureInfo]::InvariantCulture))
                & $marker.node (Join-Path $sourceRoot 'scripts\smoke-windows-installer.mjs')
                if ($LASTEXITCODE -ne 0) { throw 'The standard-user Windows installer lifecycle gate failed.' }
                $evidence.gates += 'installer'
                $evidence.rdpUsed = $true
            }
        }
        $evidence.result = 'passed'; $evidence.stage = 'complete'
    } catch {
        $evidence.error = $_.Exception.Message
        $evidence.errorHResult = ('0x{0:X8}' -f $_.Exception.HResult)
        if ($_.Exception.InnerException) { $evidence.innerErrorHResult = ('0x{0:X8}' -f $_.Exception.InnerException.HResult) }
    }
    finally {
        try {
            if ($task) {
                $fresh = $folder.GetTask('Rele-CI-Canary-' + $Nonce)
                $settings = $fresh.Definition.Settings
                $evidence.registeredTask = @{ state = [int]$fresh.State; lastTaskResult = ('0x{0:X8}' -f $fresh.LastTaskResult); lastRunTime = $fresh.LastRunTime.ToUniversalTime().ToString('o'); enabled = [bool]$settings.Enabled; allowDemandStart = [bool]$settings.AllowDemandStart; runOnlyIfIdle = [bool]$settings.RunOnlyIfIdle; runOnlyIfNetworkAvailable = [bool]$settings.RunOnlyIfNetworkAvailable }
            }
            if ($running) {
                $running.Refresh()
                $evidence.runningTask = @{ state = [int]$running.State; enginePid = [int]$running.EnginePID; currentAction = [string]$running.CurrentAction }
            }
        } catch { $evidence.taskEvidenceError = $_.Exception.Message }
        $canaryError = Join-Path $FixtureRoot 'canary-error.json'
        if (Test-Path -LiteralPath $canaryError) { $evidence.canaryError = Get-Content -LiteralPath $canaryError -Raw | ConvertFrom-Json }
        try { if ($task) { Remove-Canary $sid } } catch { $evidence.cleanupError = $_.Exception.Message; $evidence.result = 'failed' }
        $evidence | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $FixtureRoot 'windows-standard-user-results.json') -Encoding UTF8
    }
    if ($evidence.result -ne 'passed') { throw 'The standalone shared fixture failed; see its bounded diagnostics.' }
    exit 0
}

if (-not $StandaloneShared -and ($env:GITHUB_ACTIONS -ne 'true' -or $env:CI -ne 'true' -or $env:RUNNER_OS -ne 'Windows')) { throw 'Run this canary only on a disposable GitHub Windows runner.' }
$standaloneRoot = $null
if ($StandaloneShared) {
    if (-not $env:RUNNER_TEMP -or -not [IO.Path]::IsPathFullyQualified($env:RUNNER_TEMP) -or -not (Test-Path -LiteralPath $env:RUNNER_TEMP -PathType Container)) { throw 'Standalone mode requires an explicit disposable RUNNER_TEMP directory.' }
    $standaloneRoot = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\')
    if ($standaloneRoot -eq [IO.Path]::GetPathRoot($standaloneRoot).TrimEnd('\')) { throw 'Standalone RUNNER_TEMP must not be a volume root.' }
    Assert-StandaloneScratchTree $sourceRoot
    Assert-StandaloneScratchTree (Split-Path $shell)
}
$Nonce = [Guid]::NewGuid().ToString('N'); $account = 'ReleCi' + $Nonce.Substring(0, 8)
$operationalLog = 'Microsoft-Windows-TaskScheduler/Operational'
# The unchanged RDP fixture requires a fresh nonce directory directly under the volume root.
$fixtureParent = if ($StandaloneShared -and $Phase -eq 'Shared') { $standaloneRoot } else { [IO.Path]::GetPathRoot($env:RUNNER_TEMP) }
$FixtureRoot = Join-Path $fixtureParent ('rc-' + $Nonce.Substring(0, 8))
if (Test-Path -LiteralPath $FixtureRoot) { throw 'Fixture directory already exists.' }
New-Item -ItemType Directory -Path $FixtureRoot | Out-Null
$user = $null; $child = $null; $credential = $null; $password = $null; $rdp = $null; $sharedOutcome = $null; $gatesStartedAt = $null; $gatesDeadline = $null; $parentStage = 'setup'; $ownerControlFailure = @{ available = $false; value = $null }
$installerChildStarted = $false; $installerCleanupConfirmed = $false; $installerWaitEvidence = $null; $installerReceiptOutcome = 'not-checked'
$sharedWait = $null; $sharedReceiptEvidence = $null
$rdpSettingsChanged = $false; $serviceStartupChanged = $false; $serviceStarted = $false
$operationalLogWasEnabled = $null; $operationalLogChanged = $false; $rdpClientLogWasEnabled = $null; $rdpClientLogChanged = $false
$redirectorStartupChanged = $false; $redirectorStarted = $false
$rdpStartedAt = $null; $rdpModeBefore = $null; $rdpModeAfter = $null; $rdpTransport = @{}
$rdpClientLog = 'Microsoft-Windows-TerminalServices-RDPClient/Operational'
$terminalPath = 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server'
try {
    if ($Phase -eq 'Installer' -or $SharedShard -ge 0) {
        $operationalLogWasEnabled = [bool](Get-WinEvent -ListLog $operationalLog -ErrorAction Stop).IsEnabled
        if (-not $operationalLogWasEnabled) {
            $operationalLogChanged = $true
            & (Join-Path ([Environment]::GetFolderPath('System')) 'wevtutil.exe') sl $operationalLog /e:true
            if ($LASTEXITCODE -ne 0) { throw 'Cannot enable the disposable runner Task Scheduler diagnostic channel.' }
        }
    }
    $bytes = New-Object byte[] 32; $random = [Security.Cryptography.RandomNumberGenerator]::Create(); $random.GetBytes($bytes); $random.Dispose()
    $password = ConvertTo-SecureString ('Aa1!' + [Convert]::ToBase64String($bytes)) -AsPlainText -Force; [Array]::Clear($bytes, 0, $bytes.Length)
    $user = New-LocalUser -Name $account -Password $password -AccountNeverExpires -PasswordNeverExpires -Description 'Disposable Rele native CI fixture'
    $sid = $user.SID.Value
    if (@(Get-LocalGroupMember -SID 'S-1-5-32-545' | Where-Object { $_.SID.Value -eq $sid }).Count -eq 0) { Add-LocalGroupMember -SID 'S-1-5-32-545' -Member $account }
    if (@(Get-LocalGroupMember -SID 'S-1-5-32-544' | Where-Object { $_.SID.Value -eq $sid }).Count -ne 0) { throw 'Fixture user must not be an administrator.' }
    if ($Phase -eq 'Installer' -or $SharedShard -ge 0) { Add-LocalGroupMember -SID 'S-1-5-32-555' -Member $account }
    & icacls.exe $sourceRoot /grant ('*' + $sid + ':(OI)(CI)(RX)') /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot grant fixture source read access.' }
    & icacls.exe $FixtureRoot /grant ('*' + $sid + ':(OI)(CI)(M)') /T /C | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot grant fixture write access.' }
    $marker = @{ nonce = $Nonce; sid = $sid; phase = 'Installer'; sharedShard = $SharedShard; installerWithoutSweep = $InstallerWithoutSweep.IsPresent; runGates = $RunGates.IsPresent; sharedDiagnostics = [bool]($RunGates.IsPresent -and ($DesktopBundle -or $SharedShard -ge 0) -and $env:RELE_CI_SHARED_DIAGNOSTICS -eq '1'); desktopBundle = $null; desktopInventory = $null; desktopPackage = $null }
    if ($RunGates) {
        $marker.node = (Get-Command node.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
        $marker.python = (Get-Command python.exe -CommandType Application -TotalCount 1 -ErrorAction Stop).Source
        foreach ($executable in @($marker.node, $marker.python)) {
            if ($executable -isnot [string] -or -not [IO.Path]::IsPathFullyQualified($executable) -or [IO.Path]::GetExtension($executable) -ne '.exe' -or -not (Test-Path -LiteralPath $executable -PathType Leaf)) { throw 'An isolated gate runtime must resolve to one fully qualified executable.' }
        }
        $marker.prefixes = @($script:CodexVersions | ForEach-Object { Join-Path $env:RUNNER_TEMP ('codex-probe-' + $_) })
        $desktopReadPaths = @()
        if ($DesktopBundle) {
            $marker.desktopBundle = [IO.Path]::GetFullPath($DesktopBundle)
            $marker.desktopInventory = [IO.Path]::GetFullPath($DesktopInventory)
            $marker.desktopPackage = [IO.Path]::GetFullPath($DesktopPackage)
            $runnerRoot = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\') + '\'
            foreach ($path in @($marker.desktopBundle, $marker.desktopInventory, $marker.desktopPackage)) {
                if (-not $path.StartsWith($runnerRoot, [StringComparison]::OrdinalIgnoreCase) -or -not (Test-Path -LiteralPath $path)) { throw 'Desktop gate inputs must be existing paths under this disposable RUNNER_TEMP.' }
            }
            $inventory = Get-Content -LiteralPath $marker.desktopInventory -Raw | ConvertFrom-Json
            if ($inventory.result -ne 'passed' -or $inventory.nativeGatePrepared -ne $true -or $inventory.package.signature.status -ne 'Valid' -or $inventory.backendVersion -isnot [string] -or $inventory.backendVersion -notmatch '^\d+\.\d+\.\d+(?:-[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?(?:\+[0-9A-Za-z]+(?:\.[0-9A-Za-z]+)*)?$') { throw 'The actual Desktop inventory is not a successful signed and versioned preparation.' }
            if ([IO.Path]::GetFileName($marker.desktopPackage) -ine 'ChatGPT-x64.msix' -or [IO.Path]::GetExtension($marker.desktopPackage) -ine '.msix' -or $inventory.package.identity.name -notin @('OpenAI.Codex', 'OpenAI.ChatGPT') -or $inventory.package.identity.version -notmatch '^\d+(?:\.\d+){3}$' -or $inventory.package.sha256 -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $marker.desktopPackage -Algorithm SHA256).Hash.ToLowerInvariant() -ne $inventory.package.sha256) { throw 'The Desktop MSIX does not match the verified signed package inventory.' }
            $marker.desktopVersion = $inventory.backendVersion
            $marker.desktopIdentityName = $inventory.package.identity.name
            $marker.desktopIdentityVersion = $inventory.package.identity.version
            $desktopReadPaths = @($marker.desktopBundle, (Split-Path $marker.desktopInventory), (Split-Path $marker.desktopPackage))
        }
        $portableShellPaths = if ($StandaloneShared) { @((Split-Path $shell)) } else { @() }
        $readPrefixes = if ($SharedShard -ge 0) { @(@(0) + @(Get-CanarySharedIndices $script:CodexVersions.Count $SharedShard) | Select-Object -Unique | ForEach-Object { $marker.prefixes[$_] }) } else { $marker.prefixes }
        foreach ($path in (@((Split-Path $marker.node), (Split-Path $marker.python)) + $readPrefixes + $desktopReadPaths + $portableShellPaths)) {
            if (-not (Test-Path -LiteralPath $path -PathType Container) -or -not [IO.Path]::IsPathRooted($path)) { throw 'An isolated gate runtime or native package is unavailable.' }
            if ($StandaloneShared) { Assert-StandaloneScratchTree $path }
            & icacls.exe $path /grant ('*' + $sid + ':(OI)(CI)(RX)') /T /C | Out-Null
            if ($LASTEXITCODE -ne 0) { throw 'Cannot grant fixture gate runtime read access.' }
        }
    }
    $credential = New-Object System.Management.Automation.PSCredential ($env:COMPUTERNAME + '\' + $account), $password
    $resultPath = Join-Path $FixtureRoot 'windows-standard-user-results.json'
    # Full gates get 195 minutes; only the post-RDP installer wait keeps its existing one-shot 25-minute reserve.
    if ($RunGates) { $gatesStartedAt = [DateTime]::UtcNow; $gatesDeadline = $gatesStartedAt.AddMinutes($(if ($Phase -eq 'Shared') { 60 } else { 195 })) }
    if ($RunGates -and $SharedShard -lt 0) {
        $parentStage = 'shared'
        $marker.phase = 'Shared'; $marker | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $FixtureRoot 'parent.json') -Encoding UTF8
        $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Quote $PSCommandPath) + ' -Mode Child -FixtureRoot ' + (Quote $FixtureRoot) + ' -Nonce ' + $Nonce + ' -RunGates -Phase Shared'
        if ($PowerShell7Path) { $arguments += ' -PowerShell7Path ' + (Quote $shell) }
        $child = Start-Process -FilePath $shell -ArgumentList $arguments -Credential $credential -LoadUserProfile -UseNewEnvironment -WorkingDirectory $FixtureRoot -RedirectStandardOutput (Join-Path $FixtureRoot 'stdout.log') -RedirectStandardError (Join-Path $FixtureRoot 'stderr.log') -PassThru
        $sharedWait = Wait-CanaryChild -Process $child -GateStartedAt $gatesStartedAt -Deadline $gatesDeadline -OutputPath (Join-Path $FixtureRoot 'stdout.log')
        $receipt = $null
        $sharedVersions = if ($Phase -eq 'Shared' -and $SharedShard -ge 0) { @(Get-CanarySharedIndices $script:CodexVersions.Count $SharedShard | ForEach-Object { $script:CodexVersions[$_] }) } else { @() }
        $sharedReceiptEvidence = Get-CanarySharedReceiptEvidence -Path $resultPath -Nonce $Nonce -Sid $sid -Completed $sharedWait.completed -Receipt ([ref]$receipt) -AllowedVersions $sharedVersions
        if (-not $sharedWait.completed) { throw 'The standard-user shared phase timed out.' }
        if ($sharedReceiptEvidence.outcome -ne 'valid') { throw 'The standard-user shared phase did not produce a valid receipt.' }
        $receipt.PSObject.Properties.Remove('nonce'); $receipt.PSObject.Properties.Remove('sid'); $sharedOutcome = $receipt
        if ($child.ExitCode -ne 0 -or $receipt.result -ne 'passed' -or $receipt.selfElevated -ne $false) { throw 'The standard-user native shared phase failed; see the bounded fixture report.' }
        $child.Dispose(); $child = $null
        Remove-Item -LiteralPath $resultPath
        if ($Phase -eq 'Shared') {
            $sharedOutcome | Add-Member -NotePropertyName rdpUsed -NotePropertyValue $false
            $sharedOutcome | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $sourceRoot 'windows-standard-user-results.json') -Encoding UTF8
            return
        }
        $marker.phase = 'Installer'
    }
    $parentStage = 'rdp-session'
    $marker.phase = $Phase
    $marker | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $FixtureRoot 'parent.json') -Encoding UTF8
    $compiler = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
    $rdpAssembly = Join-Path $FixtureRoot 'FixtureRdpSession.dll'
    & $compiler /nologo /target:library /platform:x64 /codepage:65001 ('/out:' + $rdpAssembly) (Join-Path $PSScriptRoot 'FixtureRdpSession.cs')
    if ($LASTEXITCODE -ne 0) { throw 'Loopback RDP fixture helper compilation failed.' }
    [Reflection.Assembly]::Load([IO.File]::ReadAllBytes($rdpAssembly)) | Out-Null
    Remove-Item -LiteralPath $rdpAssembly
    try {
        $provider = Get-WinEvent -ListProvider 'Microsoft-Windows-TerminalServices-ClientActiveXCore'
        if (@($provider.LogLinks | Where-Object { $_.LogName -eq $rdpClientLog }).Count -ne 1) { throw 'The fixed RDP client diagnostic channel is unavailable.' }
        $rdpClientLogWasEnabled = [bool](Get-WinEvent -ListLog $rdpClientLog -ErrorAction Stop).IsEnabled
        if (-not $rdpClientLogWasEnabled) {
            $rdpClientLogChanged = $true
            & (Join-Path ([Environment]::GetFolderPath('System')) 'wevtutil.exe') sl $rdpClientLog /e:true
            if ($LASTEXITCODE -ne 0) { throw 'Cannot enable the fixed RDP client diagnostic channel.' }
        }
    } catch { $rdpTransport.logSetupErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
    $rdpModeBefore = Read-RdpMode
    $priorDeny = (Get-Item -LiteralPath $terminalPath).GetValue('fDenyTSConnections', $null)
    if ($null -eq $priorDeny -or $priorDeny -ne 0) { Set-ItemProperty -LiteralPath $terminalPath -Name fDenyTSConnections -Value 0; $rdpSettingsChanged = $true }
    $service = Get-Service -Name TermService
    $redirector = Get-Service -Name UmRdpService
    $rdpTransport.servicesBefore = @{ TermService = [string]$service.Status; UmRdpService = [string]$redirector.Status }
    $priorServiceStartup = $service.StartType
    $priorRedirectorStartup = $redirector.StartType
    if ($priorServiceStartup -eq 'Disabled') { Set-Service -Name TermService -StartupType Manual; $serviceStartupChanged = $true }
    if ($service.Status -ne 'Running') { Start-Service -Name TermService; $serviceStarted = $true }
    if ($priorRedirectorStartup -eq 'Disabled') { Set-Service -Name UmRdpService -StartupType Manual; $redirectorStartupChanged = $true }
    if ($redirector.Status -ne 'Running') { $redirectorStarted = $true; $redirector.Refresh(); if ($redirector.Status -eq 'Stopped') { $redirector.Start() } }
    $redirector.WaitForStatus([ServiceProcess.ServiceControllerStatus]::Running, [TimeSpan]::FromSeconds(10))
    $service.Refresh(); $redirector.Refresh()
    $rdpTransport.servicesAfter = @{ TermService = [string]$service.Status; UmRdpService = [string]$redirector.Status }
    $listenerDeadline = [DateTime]::UtcNow.AddSeconds(10)
    while (-not (Get-NetTCPConnection -LocalPort 3389 -State Listen -ErrorAction SilentlyContinue)) {
        if ([DateTime]::UtcNow -ge $listenerDeadline) { throw 'The disposable runner RDP listener did not become ready.' }
        Start-Sleep -Milliseconds 100
    }
    $rdpModeAfter = Read-RdpMode
    $rdp = [FixtureRdpSession]::new($account, $env:COMPUTERNAME, $password, $sid)
    try { $rdpTransport.logonRights = [FixtureRdpSession]::ReadRemoteLogonRights($sid) }
    catch { $rdpTransport.logonRightsErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
    if ($RunGates -and ($gatesDeadline - [DateTime]::UtcNow).TotalSeconds -lt 60) { throw 'The common native gate deadline has insufficient time for the unchanged RDP timeout.' }
    $rdpStartedAt = [DateTime]::UtcNow
    $rdp.Connect($FixtureRoot, $Nonce)
    $parentStage = if ($Phase -eq 'Shared') { 'shared' } else { 'installer' }
    $marker.rdpSessionId = $rdp.SessionId; $marker | ConvertTo-Json | Set-Content -LiteralPath (Join-Path $FixtureRoot 'parent.json') -Encoding UTF8
    $arguments = '-NoProfile -NonInteractive -ExecutionPolicy Bypass -File ' + (Quote $PSCommandPath) + ' -Mode Child -FixtureRoot ' + (Quote $FixtureRoot) + ' -Nonce ' + $Nonce
    if ($RunGates) { $arguments += ' -RunGates' }
    if ($Phase -eq 'Shared') { $arguments += ' -Phase Shared' }
    if ($PowerShell7Path) { $arguments += ' -PowerShell7Path ' + (Quote $shell) }
    # RDP already loaded this exact user's hive and stays alive until this child exits.
    $profileHive = [Microsoft.Win32.Registry]::Users.OpenSubKey($sid)
    try { if ($marker.phase -ne $Phase -or $null -eq $profileHive) { throw 'The isolated RDP fixture profile is not loaded.' } }
    finally { if ($profileHive) { $profileHive.Dispose() } }
    $childDeadline = if ($RunGates) { [Math]::Max(0, [int](($gatesDeadline - [DateTime]::UtcNow).TotalMilliseconds)) } else { 60000 }
    if ($childDeadline -le 0) { throw 'The standard-user native gates exceeded their common deadline.' }
    $installerChildStarted = $true
    $child = Start-Process -FilePath $shell -ArgumentList $arguments -Credential $credential -LoadUserProfile:$false -UseNewEnvironment -WorkingDirectory $FixtureRoot -RedirectStandardOutput (Join-Path $FixtureRoot 'stdout.log') -RedirectStandardError (Join-Path $FixtureRoot 'stderr.log') -PassThru
    $credential = $null; $password.Dispose(); $password = $null
    if ($RunGates) { $childDeadline = [Math]::Max(0, [int](($gatesDeadline - [DateTime]::UtcNow).TotalMilliseconds)) }
    if ($childDeadline -le 0) { throw 'The standard-user native gates exceeded their common deadline.' }
    if ($RunGates -and $Phase -eq 'Shared') {
        $sharedWait = Wait-CanaryChild -Process $child -GateStartedAt $gatesStartedAt -Deadline $gatesDeadline -OutputPath (Join-Path $FixtureRoot 'stdout.log')
        $childCompleted = $sharedWait.completed
    } elseif ($RunGates) {
        $installerWaitEvidence = Wait-CanaryChild -Process $child -GateStartedAt $gatesStartedAt -Deadline $gatesDeadline -OutputPath (Join-Path $FixtureRoot 'stdout.log') -ReserveInstaller
        $childCompleted = $installerWaitEvidence.completed
    } else { $childCompleted = $child.WaitForExit($childDeadline) }
    if ($Phase -eq 'Shared') {
        $receipt = $null
        $sharedVersions = @(Get-CanarySharedIndices $script:CodexVersions.Count $SharedShard | ForEach-Object { $script:CodexVersions[$_] })
        $sharedReceiptEvidence = Get-CanarySharedReceiptEvidence -Path $resultPath -Nonce $Nonce -Sid $sid -Completed $childCompleted -Receipt ([ref]$receipt) -AllowedVersions $sharedVersions
        if (-not $childCompleted) { throw 'The standard-user shared phase timed out.' }
        if ($sharedReceiptEvidence.outcome -ne 'valid') { throw 'The standard-user shared phase did not produce a valid receipt.' }
        $receipt.PSObject.Properties.Remove('nonce'); $receipt.PSObject.Properties.Remove('sid'); $sharedOutcome = $receipt
        if ($child.ExitCode -ne 0 -or $receipt.result -ne 'passed' -or $receipt.canary -cne 'passed' -or $receipt.rdpUsed -ne $true) { throw 'The standard-user native shared phase failed.' }
        $installerCleanupConfirmed = $true
        $sharedOutcome | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath (Join-Path $sourceRoot 'windows-standard-user-results.json') -Encoding UTF8
        $child.Dispose(); $child = $null
        Remove-Item -LiteralPath $resultPath
        return
    }
    if (-not $childCompleted) { throw 'Standard-user fixture child timed out.' }
    $receiptEvidence = Read-InstallerPhaseReceipt -Path $resultPath -Nonce $Nonce -Sid $sid
    $installerReceiptOutcome = $receiptEvidence.outcome
    if ($installerReceiptOutcome -ne 'verified') {
        if ($installerReceiptOutcome -eq 'missing') { throw 'The standard-user installer phase did not produce a receipt.' }
        throw 'Invalid standard-user installer phase receipt.'
    }
    $result = $receiptEvidence.receipt
    $installerCleanupConfirmed = $child.ExitCode -eq 0 -and $result.result -eq 'passed' -and $result.stage -eq 'complete'
    $result.PSObject.Properties.Remove('nonce'); $result.PSObject.Properties.Remove('sid')
    if ($child.ExitCode -ne 0 -or $result.selfElevated -ne $false) { $result.result = 'failed' }
    $result | Add-Member -NotePropertyName verifiedRdpSessionId -NotePropertyValue $rdp.SessionId
    $ownEvents = @()
    try {
        $ownTaskXPath = "*[EventData[Data[@Name='TaskName']='\Rele-CI-Canary-$Nonce']]"
        foreach ($event in @(Get-WinEvent -LogName $operationalLog -FilterXPath $ownTaskXPath -MaxEvents 32 -ErrorAction Stop)) {
            $record = @{ eventId = [int]$event.Id }
            $xml = [xml]$event.ToXml()
            foreach ($datum in @($xml.Event.EventData.Data)) {
                if ([string]$datum.Name -in @('ErrorValue', 'ResultCode', 'HRESULT')) { $record[[string]$datum.Name] = [string]$datum.InnerText }
            }
            $ownEvents += $record
        }
    } catch { $result | Add-Member -NotePropertyName taskEventsErrorHResult -NotePropertyValue ('0x{0:X8}' -f $_.Exception.HResult) }
    $result | Add-Member -NotePropertyName taskEvents -NotePropertyValue $ownEvents
    if (@($ownEvents | Where-Object { $_.eventId -eq 332 }).Count -ne 0) {
        try {
            $template = [string]((Get-WinEvent -ListProvider 'Microsoft-Windows-TaskScheduler').Events | Where-Object { $_.Id -eq 332 } | Select-Object -First 1 -ExpandProperty Description)
            $result | Add-Member -NotePropertyName event332Template -NotePropertyValue $template.Substring(0, [Math]::Min(1024, $template.Length))
        } catch { $result | Add-Member -NotePropertyName event332TemplateErrorHResult -NotePropertyValue ('0x{0:X8}' -f $_.Exception.HResult) }
    }
    $timeoutReportPath = Join-Path $FixtureRoot 'reports\shared-results-actual-desktop.json'
    if ($RunGates -and $Phase -eq 'Installer' -and $child.ExitCode -ne 0 -and (Test-Path -LiteralPath $timeoutReportPath -PathType Leaf)) {
        try {
            $timeoutReport = Get-Content -LiteralPath $timeoutReportPath -Raw | ConvertFrom-Json
            if ($null -ne $timeoutReport.heldRequestTimeout) {
                $result | Add-Member -Force -NotePropertyName heldRequestTimeout -NotePropertyValue $timeoutReport.heldRequestTimeout
            }
            if ($null -ne $timeoutReport.afterShellCancelWaitFailure) {
                $result | Add-Member -Force -NotePropertyName afterShellCancelWaitFailure -NotePropertyValue $timeoutReport.afterShellCancelWaitFailure
            }
            if ($null -ne $timeoutReport.cancellationRequestTimeout) {
                $result | Add-Member -Force -NotePropertyName cancellationRequestTimeout -NotePropertyValue $timeoutReport.cancellationRequestTimeout
            }
        } catch {
            $result | Add-Member -Force -NotePropertyName timeoutEvidenceReadHResult -NotePropertyValue ('0x{0:X8}' -f $_.Exception.HResult)
        }
    }
    $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $resultPath -Encoding UTF8
    Copy-Item -LiteralPath $resultPath -Destination (Join-Path $sourceRoot 'windows-standard-user-results.json')
    if ($result.result -ne 'passed') {
        throw 'The standard-user canary or native gate failed; see the bounded fixture reports.'
    }
} catch {
    $publishedResult = Join-Path $sourceRoot 'windows-standard-user-results.json'
    if (-not (Test-Path -LiteralPath $publishedResult)) {
        @{ result = 'failed'; stage = $parentStage; error = $_.Exception.Message; errorHResult = ('0x{0:X8}' -f $_.Exception.HResult) } | ConvertTo-Json | Set-Content -LiteralPath $publishedResult -Encoding UTF8
    }
    throw 'The isolated Windows canary failed; see the bounded fixture reports.'
} finally {
    if ($rdpStartedAt) {
        $rdpClientPid = [int]$rdp.Diagnostics['mstscPid']
        try {
            if ($rdpClientPid -le 0) { throw 'The owned RDP client process did not start.' }
            $connections = @(Get-CimInstance -Namespace 'root/StandardCimv2' -ClassName MSFT_NetTCPConnection -Filter ("OwningProcess = $rdpClientPid AND RemoteAddress = '127.0.0.1' AND RemotePort = 3389") -Property State -ErrorAction Stop)
            $rdpTransport.loopbackConnectionCount = $connections.Count; $rdpTransport.tcpStates = @($connections | ForEach-Object { [int]$_.State })
        } catch { $rdpTransport.tcpErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
        $rdpTransport.events = @()
        try {
            $since = $rdpStartedAt.ToString('yyyy-MM-ddTHH:mm:ss.fffffffZ')
            if ($rdpClientPid -le 0) { throw 'The owned RDP client process did not start.' }
            $xpath = "*[System[Execution[@ProcessID='$rdpClientPid'] and TimeCreated[@SystemTime>='$since']]]"
            foreach ($event in @(Get-WinEvent -LogName $rdpClientLog -FilterXPath $xpath -MaxEvents 32 -ErrorAction Stop)) {
                $record = @{ eventId = [int]$event.Id }; $xml = [xml]$event.ToXml()
                foreach ($datum in @($xml.Event.EventData.Data)) {
                    if ([string]$datum.Name -in @('ErrorCode', 'Error', 'Status', 'Result', 'ResultCode', 'HRESULT', 'DisconnectReason', 'ExtendedDisconnectReason', 'Reason', 'State') -and [string]$datum.InnerText -match '^(0[xX][0-9a-fA-F]{1,16}|-?[0-9]{1,20})$') { $record[[string]$datum.Name] = [string]$datum.InnerText }
                }
                $rdpTransport.events += $record
            }
        } catch { $rdpTransport.eventsErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
        try {
            $observed = @($rdpTransport.events | ForEach-Object { $_.eventId })
            $rdpTransport.eventTemplates = @((Get-WinEvent -ListProvider 'Microsoft-Windows-TerminalServices-ClientActiveXCore').Events | Where-Object { $_.Id -in @(1024, 1028, 1029, 1102, 1103) -and $_.Id -in $observed } | Sort-Object Id -Unique | Select-Object -First 5 | ForEach-Object { $description = [string]$_.Description; @{ eventId = [int]$_.Id; description = $description.Substring(0, [Math]::Min(512, $description.Length)) } })
        } catch { $rdpTransport.templateErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
        $rdpTransport.serverEvents = @()
        foreach ($server in @(
            @{ provider = 'Microsoft-Windows-TerminalServices-RemoteConnectionManager'; eventId = 1149; fields = @('Param1', 'Param2') },
            @{ provider = 'Microsoft-Windows-TerminalServices-LocalSessionManager'; eventId = 21; fields = @('User', 'SessionID') }
        )) {
            $record = @{ eventId = $server.eventId; events = @(); schemaVerified = 0 }
            $rdpTransport.serverEvents += $record
            try {
                $log = $server.provider + '/Operational'; $provider = Get-WinEvent -ListProvider $server.provider
                $metadata = @($provider.Events | Where-Object { $_.Id -eq $server.eventId } | Select-Object -First 1)
                if (@($provider.LogLinks | Where-Object { $_.LogName -eq $log }).Count -ne 1 -or $metadata.Count -ne 1 -or $metadata[0].LogLink.LogName -ne $log) { throw 'The fixed RDP server event channel is unavailable.' }
                $template = [xml]$metadata[0].Template
                foreach ($field in $server.fields) {
                    $type = if ($field -eq 'SessionID') { 'win:UInt32' } else { 'win:UnicodeString' }
                    if (-not $template.SelectSingleNode("//*[local-name()='data' and @name='$field' and @inType='$type']")) { throw 'The inbox RDP server event schema is unsupported.' }
                }
                $record.schemaVerified = 1; $record.logEnabled = [int](Get-WinEvent -ListLog $log).IsEnabled
                if (-not $record.logEnabled) { continue }
                $identity = [Environment]::MachineName + '\' + $account
                $owner = if ($server.eventId -eq 1149) { "Param1='$account' and (Param2='$([Environment]::MachineName)' or Param2='.')" } else { "User='$identity'" }
                $xpath = "*[System[EventID=$($server.eventId) and TimeCreated[@SystemTime>='$since']] and UserData[EventXML[$owner]]]"
                foreach ($event in @(Get-WinEvent -LogName $log -FilterXPath $xpath -MaxEvents 16 -ErrorAction Stop)) {
                    $xml = [xml]$event.ToXml(); $data = $xml.SelectSingleNode("//*[local-name()='UserData']/*[local-name()='EventXML']")
                    foreach ($field in $server.fields) { if (-not $data -or -not $data.SelectSingleNode("*[local-name()='$field']")) { throw 'The RDP server event payload is unsupported.' } }
                    if ($server.eventId -eq 1149) { if ([string]$data.Param1 -ne $account -or [string]$data.Param2 -notin @([Environment]::MachineName, '.')) { continue } }
                    elseif ([string]$data.User -ne $identity) { continue }
                    $item = @{ eventId = [int]$event.Id }
                    if ($server.eventId -eq 21 -and [string]$data.SessionID -match '^[0-9]{1,10}$') { $item.sessionId = [long][string]$data.SessionID }
                    $record.events += $item
                }
            } catch {
                if ($_.FullyQualifiedErrorId -eq 'NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand') { $record.noMatchingEvents = 1 }
                else { $record.errorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
            }
        }
        $rdpTransport.logonEvents = @()
        try {
            $xpath = "*[System[(EventID=4624 or EventID=4625) and TimeCreated[@SystemTime>='$since']] and EventData[Data[@Name='TargetUserSid']='$sid' or Data[@Name='TargetUserName']='$account']]"
            foreach ($event in @(Get-WinEvent -LogName Security -FilterXPath $xpath -MaxEvents 32 -ErrorAction Stop)) {
                $values = @{}; $xml = [xml]$event.ToXml()
                foreach ($datum in @($xml.Event.EventData.Data)) { $values[[string]$datum.Name] = [string]$datum.InnerText }
                if ($values.TargetUserSid -ne $sid -and ($values.TargetUserName -ne $account -or $values.TargetDomainName -notin @([Environment]::MachineName, '.'))) { continue }
                $record = @{ eventId = [int]$event.Id }
                foreach ($name in @('LogonType', 'Status', 'SubStatus')) { if ($values[$name] -match '^(0[xX][0-9a-fA-F]{1,8}|[0-9]{1,10})$') { $record[$name] = $values[$name] } }
                if ($values.AuthenticationPackageName -in @('NTLM', 'Kerberos', 'Negotiate')) { $record.authenticationPackage = $values.AuthenticationPackageName }
                $rdpTransport.logonEvents += $record
            }
        } catch {
            if ($_.FullyQualifiedErrorId -eq 'NoMatchingEventsFound,Microsoft.PowerShell.Commands.GetWinEventCommand') { $rdpTransport.logonNoMatchingEvents = $true }
            else { $rdpTransport.logonEventsErrorHResult = ('0x{0:X8}' -f $_.Exception.HResult) }
        }
    }
    $credential = $null; if ($password) { $password.Dispose() }
    $cleanupFailures = @()
    $retainedSharedFixtures = @()
    # A timeout can end Python before its retainedFixture JSON is written. The
    # matching successful child receipt is the only destructive-cleanup permit.
    if ($installerChildStarted -and -not $installerCleanupConfirmed) { $retainedSharedFixtures += $FixtureRoot }
    foreach ($name in $script:SharedReportNames) {
        $reportPath = Join-Path $FixtureRoot ('reports\' + $name)
        if (Test-Path -LiteralPath $reportPath -PathType Leaf) {
            $reportTimer = [Diagnostics.Stopwatch]::StartNew()
            try {
                $sharedReport = Get-Content -LiteralPath $reportPath -Raw | ConvertFrom-Json
                if ($sharedReport.retainedFixture) {
                    $retained = [IO.Path]::GetFullPath([string]$sharedReport.retainedFixture)
                    if (-not $retained.StartsWith(($FixtureRoot + '\'), [StringComparison]::OrdinalIgnoreCase)) { throw 'A retained shared fixture escaped the owning scratch directory.' }
                    $retainedSharedFixtures += $retained
                }
            } catch {
                $retainedSharedFixtures += $FixtureRoot
                $cleanupFailures += @{ step = 'retained-shared-report'; errorType = $_.Exception.GetType().Name; hresult = ('0x{0:X8}' -f $_.Exception.HResult); elapsedMs = [Math]::Min(600000, [Math]::Max(0, [long]$reportTimer.ElapsedMilliseconds)) }
            }
        }
    }
    $profileCleanupFacts = @{}
    $installerProgress = [Collections.Generic.List[string]]::new()
    $cleanupStep = 0
    foreach ($action in @(
        { if ($child) { if (-not $child.HasExited) { Stop-Process -Id $child.Id -Force }; if (-not $child.WaitForExit(5000)) { throw 'The owned fixture child did not exit.' }; $child.Dispose() } },
        { if ($rdp) { $rdp.Dispose() } },
        { if ($rdpSettingsChanged) { if ($null -eq $priorDeny) { Remove-ItemProperty -LiteralPath $terminalPath -Name fDenyTSConnections } else { Set-ItemProperty -LiteralPath $terminalPath -Name fDenyTSConnections -Value $priorDeny } } },
        { if ($redirectorStarted) { Stop-Service -Name UmRdpService } },
        { if ($redirectorStartupChanged) { Set-Service -Name UmRdpService -StartupType $priorRedirectorStartup } },
        { if ($serviceStarted) { Stop-Service -Name TermService } },
        { if ($serviceStartupChanged) { Set-Service -Name TermService -StartupType $priorServiceStartup } },
        { if ($operationalLogChanged) {
            & (Join-Path ([Environment]::GetFolderPath('System')) 'wevtutil.exe') sl $operationalLog ('/e:' + $operationalLogWasEnabled.ToString().ToLowerInvariant())
            if ($LASTEXITCODE -ne 0 -or [bool](Get-WinEvent -ListLog $operationalLog -ErrorAction Stop).IsEnabled -ne $operationalLogWasEnabled) { throw 'Task Scheduler diagnostic channel state was not restored.' }
        } },
        { if ($rdpClientLogChanged) {
            & (Join-Path ([Environment]::GetFolderPath('System')) 'wevtutil.exe') sl $rdpClientLog ('/e:' + $rdpClientLogWasEnabled.ToString().ToLowerInvariant())
            if ($LASTEXITCODE -ne 0 -or [bool](Get-WinEvent -ListLog $rdpClientLog -ErrorAction Stop).IsEnabled -ne $rdpClientLogWasEnabled) { throw 'RDP diagnostic channel state was not restored.' }
        } },
        { if ($user -and ($Phase -eq 'Installer' -or $SharedShard -ge 0)) { Remove-Canary $user.SID.Value } },
        { if ($user -and $retainedSharedFixtures.Count -eq 0) { Remove-FixtureProfile $user.SID.Value $profileCleanupFacts } },
        { if ($user -and $retainedSharedFixtures.Count -eq 0) { Remove-LocalUser -SID $user.SID } },
        { if ($RunGates) {
            $installerReports = @('installer-results.json', 'installer-failure-results.json', 'installer-native-cleanup-results.json')
            foreach ($name in ($installerReports + $script:SharedReportNames)) { $report = Join-Path $FixtureRoot ('reports\' + $name); if (Test-Path -LiteralPath $report) { Copy-Item -LiteralPath $report -Destination (Join-Path $sourceRoot $name) } }
            $stdout = Join-Path $FixtureRoot 'stdout.log'
            if (Test-Path -LiteralPath $stdout) {
                $allowed = @('Windows installer smoke: an unknown startup script is preserved', 'Windows installer smoke: a previous portable process is not killed', 'Windows installer smoke: foreign Desktop settings are preserved without blocking installation', 'Windows installer smoke: the Codex wrapper preserves argv, profile, data and raw bytes', 'Windows installer smoke: launcher restart', 'Windows installer smoke: same-version upgrade with backup', 'Windows installer smoke: panel opt-out survives default upgrade and explicit installer choices take precedence', 'Windows installer smoke: owned Desktop settings restore and later foreign changes survive uninstall', 'Windows installer smoke: uninstall preserves data', 'Windows installer cleanup: desktop-environment', 'Windows installer cleanup: held-adapter', 'Windows installer cleanup: native-daemon', 'Windows installer cleanup: files', 'Windows installer cleanup: complete')
                Get-Content -LiteralPath $stdout -Tail 64 | Where-Object { $_ -in $allowed -or $_ -cmatch '^RELE_CI_STAGE=[a-z0-9.-]{1,96}$' } | Select-Object -Last 32 | ForEach-Object { $installerProgress.Add([string]$_) }
            }
                 if ($result -and $result.phase -eq 'Installer' -and $result.stage -eq 'owner-control' -and (Test-Path -LiteralPath $stdout -PathType Leaf)) {
                     try {
                         $parser = Join-Path $sourceRoot 'scripts\windows\owner-control-diagnostics.mjs'
                         $parsed = & $marker.node $parser $stdout 2>$null
                         if ($LASTEXITCODE -eq 0 -and $parsed) {
                             $failure = ($parsed | Out-String).Trim() | ConvertFrom-Json
                             if ($failure.phase -is [string] -and $failure.phase -in @('preflight', 'status-missing', 'start-initial', 'status-live', 'native-initialize', 'legacy-task-fixture', 'start-repair-active', 'stage-gui-successor', 'reject-unknown-successor-action', 'status-before-native-crash', 'crash-own-native', 'wait-task-recovery', 'promote-cold-successor', 'verify-recovered-native', 'cleanup-after-recovery', 'status-after-stop', 'foreign-port-refusal', 'cleanup-final', 'unknown') -and
                                 $failure.errorType -is [string] -and $failure.errorType -in @('assertion', 'error', 'type', 'range', 'reference', 'syntax', 'timeout', 'aggregate', 'other') -and
                                 $failure.outcome -is [string] -and $failure.outcome -in @('codex-start-timeout', 'codex-start-spawn-error', 'codex-start-exit-nonzero', 'codex-status-timeout', 'codex-status-exit-retries-exhausted', 'other') -and
                                 $failure.cleanup -is [string] -and $failure.cleanup -in @('passed', 'unconfirmed')) {
                                 $ownerControlFailure.value = [ordered]@{ phase = [string]$failure.phase; errorType = [string]$failure.errorType; cleanup = [string]$failure.cleanup; outcome = [string]$failure.outcome }
                                 $ownerControlFailure.available = $true
                             }
                         }
                     } catch { }
                 }
        } },
        { if ($retainedSharedFixtures.Count -eq 0) { Remove-Item -LiteralPath $FixtureRoot -Recurse -Force } }
    )) {
        $stepName = @('child', 'rdp-session', 'rdp-setting', 'redirector-stop', 'redirector-startup', 'service-stop', 'service-startup', 'task-diagnostic-channel', 'rdp-diagnostic-channel', 'task', 'profile', 'user', 'reports', 'fixture')[$cleanupStep++]
        $cleanupTimer = [Diagnostics.Stopwatch]::StartNew()
        try { & $action } catch { $cleanupFailures += @{ step = $stepName; errorType = $_.Exception.GetType().Name; hresult = ('0x{0:X8}' -f $_.Exception.HResult); elapsedMs = [Math]::Min(600000, [Math]::Max(0, [long]$cleanupTimer.ElapsedMilliseconds)) } }
    }
    $publishedResult = Join-Path $sourceRoot 'windows-standard-user-results.json'
    if (Test-Path -LiteralPath $publishedResult) {
        $result = Get-Content -LiteralPath $publishedResult -Raw | ConvertFrom-Json
        if ($sharedOutcome) { $result | Add-Member -Force -NotePropertyName sharedPhase -NotePropertyValue $sharedOutcome }
        if ($rdp) { $result | Add-Member -Force -NotePropertyName rdpDiagnostics -NotePropertyValue $rdp.Diagnostics }
        if ($rdp) { $result | Add-Member -NotePropertyName rdpWindows -NotePropertyValue ($rdp.MstscWindows.ToArray()) }
        if ($rdpStartedAt) { $result | Add-Member -NotePropertyName rdpClient -NotePropertyValue 'mstsc' }
        $result | Add-Member -NotePropertyName rdpTransport -NotePropertyValue $rdpTransport
        $result | Add-Member -NotePropertyName rdpModeBefore -NotePropertyValue $rdpModeBefore
        $result | Add-Member -NotePropertyName rdpModeAfter -NotePropertyValue $rdpModeAfter
        if ($profileCleanupFacts.Count -ne 0) { $result | Add-Member -NotePropertyName profileCleanup -NotePropertyValue $profileCleanupFacts }
        if ($retainedSharedFixtures.Count -ne 0) {
            $result.result = 'failed'
            $result | Add-Member -NotePropertyName retainedFixture -NotePropertyValue $FixtureRoot
            $result | Add-Member -NotePropertyName retainedSharedFixtures -NotePropertyValue $retainedSharedFixtures
            if ($installerChildStarted -and -not $installerCleanupConfirmed) {
                $result | Add-Member -NotePropertyName retainedFixtureReason -NotePropertyValue 'interactive-child-cleanup-unconfirmed'
            }
        }
        if ($installerProgress.Count -ne 0) { $result | Add-Member -NotePropertyName installerProgress -NotePropertyValue ($installerProgress.ToArray()) }
        if ($cleanupFailures.Count -ne 0) { $result.result = 'failed'; $result | Add-Member -NotePropertyName cleanupErrors -NotePropertyValue $cleanupFailures }
        $result | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $publishedResult -Encoding UTF8
        if ($RunGates -and $result.result -ne 'passed') {
            $sharedDiagnosticName = $null
            if ($parentStage -eq 'shared' -and $Phase -eq 'Shared') {
                if ($sharedReceiptEvidence.outcome -eq 'valid' -and $sharedReceiptEvidence.reportVersion) { $sharedDiagnosticName = 'shared-results-' + $sharedReceiptEvidence.reportVersion + '.json' }
            } elseif ($result.phase -eq 'Installer') {
                $sharedDiagnosticName = 'shared-results-actual-desktop.json'
                if ([string]$result.stage -match '^shared-(\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?)$' -and $Matches[1] -cin $script:CodexVersions) { $sharedDiagnosticName = 'shared-results-' + $Matches[1] + '.json' }
            }
            $sharedDiagnosticPath = if ($sharedDiagnosticName) { Join-Path $sourceRoot $sharedDiagnosticName } else { $null }
            $childStage = 'unknown'
            if ($result.phase -eq 'Installer' -and ($result.stage -in @('token', 'interactive-token', 'owner-control', 'owner-primitive', 'native-cleanup', 'desktop-appx-registration', 'shared-actual-desktop', 'installer', 'complete') -or [string]$result.stage -match '^shared-\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$')) { $childStage = [string]$result.stage }
            $parentStage = if ($parentStage -in @('shared', 'rdp-session', 'installer')) { $parentStage } else { 'unknown' }
            $summary = [ordered]@{ stage = $parentStage; parentStage = $parentStage; childReceiptAvailable = $false; childStage = $childStage; reportAvailable = $false; sharedReportAvailable = $false }
            if ($sharedWait) {
                $summary.sharedWaitOutcome = $sharedWait.outcome
                $summary.sharedChildExit = $sharedWait.exitOutcome
                $summary.sharedReceipt = $sharedReceiptEvidence
            }
            $summary.installerWaitOutcome = if ($installerWaitEvidence -and $installerWaitEvidence.outcome -in @('process-exited', 'deadline-expired')) { [string]$installerWaitEvidence.outcome } else { 'unknown' }
            $summary.installerReserveApplied = [bool]($installerWaitEvidence -and $installerWaitEvidence.installerReserveApplied)
            $summary.installerWaitRemainingMs = if ($installerWaitEvidence -and $installerWaitEvidence.remainingMs -is [int]) { [Math]::Max(0, [Math]::Min(11700000, [int]$installerWaitEvidence.remainingMs)) } else { 0 }
            if ($Phase -eq 'Installer') {
                $receiptOutcome = if ($installerReceiptOutcome -in @('not-checked', 'missing', 'invalid', 'verified')) { [string]$installerReceiptOutcome } else { 'unknown' }
                $summary.childReceiptAvailable = $receiptOutcome -eq 'verified'
                $summary.installerCanaryOutcome = if ($result.result -in @('passed', 'failed')) { [string]$result.result } else { 'unknown' }
                $summary.installerReceiptOutcome = $receiptOutcome
                $summary.installerParentPostflightOutcome = if ($receiptOutcome -ne 'verified') { 'not-reached' } elseif ($cleanupFailures.Count -ne 0) { 'failed' } elseif ($retainedSharedFixtures.Count -ne 0) { 'unconfirmed' } else { 'passed' }
            }
            if ($result.phase -eq 'Installer' -and $result.stage -eq 'owner-control') {
                $summary.ownerControlFailureAvailable = [bool]$ownerControlFailure.available
                if ($ownerControlFailure.available) { $summary.ownerControlFailure = $ownerControlFailure.value }
            }
            if ($result.cleanupErrors) {
                $summary.canaryCleanupErrors = @($result.cleanupErrors | Select-Object -Last 8 | ForEach-Object { [ordered]@{
                    step = if ($_.step -in @('retained-shared-report', 'child', 'rdp-session', 'rdp-setting', 'redirector-stop', 'redirector-startup', 'service-stop', 'service-startup', 'task-diagnostic-channel', 'rdp-diagnostic-channel', 'task', 'profile', 'user', 'reports', 'fixture')) { [string]$_.step } else { 'other' }
                    errorType = if ([string]$_.errorType -match '^[A-Za-z]{1,48}$') { [string]$_.errorType } else { 'other' }
                    hresult = if ([string]$_.hresult -match '^0x[0-9A-Fa-f]{8}$') { [string]$_.hresult } else { $null }
                    elapsedMs = if ($_.elapsedMs -is [int] -or $_.elapsedMs -is [long]) { [Math]::Max(0, [Math]::Min(600000, [long]$_.elapsedMs)) } else { 0 }
                } })
            }
            if ($sharedDiagnosticPath -and (Test-Path -LiteralPath $sharedDiagnosticPath -PathType Leaf)) {
                try {
                    $sharedDiagnostic = Get-Content -LiteralPath $sharedDiagnosticPath -Raw | ConvertFrom-Json
                    $summary.reportAvailable = $true
                    $summary.sharedReportAvailable = $true
                    $summary.result = if ($sharedDiagnostic.result -in @('passed', 'failed')) { $sharedDiagnostic.result } else { 'unknown' }
                    if ($sharedDiagnostic.failureType) { $summary.failureType = if ([string]$sharedDiagnostic.failureType -match '^[A-Za-z]{1,48}$') { [string]$sharedDiagnostic.failureType } else { 'other' } }
                    if ($sharedDiagnostic.failureLocation -and [string]$sharedDiagnostic.failureLocation.function -match '^[A-Za-z_][A-Za-z0-9_]{0,63}$' -and ($sharedDiagnostic.failureLocation.line -is [int] -or $sharedDiagnostic.failureLocation.line -is [long]) -and [long]$sharedDiagnostic.failureLocation.line -ge 1 -and [long]$sharedDiagnostic.failureLocation.line -le 100000) { $summary.failureLocation = [ordered]@{ function = [string]$sharedDiagnostic.failureLocation.function; line = [int]$sharedDiagnostic.failureLocation.line } }
                    if ($sharedDiagnostic.failureCode) { $summary.failureCode = if ([string]$sharedDiagnostic.failureCode -in @('native-background-terminals-not-empty', 'native-cancellation-queue-not-empty', 'engine-driver-exited-before-response')) { [string]$sharedDiagnostic.failureCode } else { 'other' } }
                    if ($sharedDiagnostic.nativeStartFailure) { $summary.nativeStartFailure = Get-SafeNativeStartFailure -Diagnostic $sharedDiagnostic.nativeStartFailure }
                    if (($sharedDiagnostic.engineDriverExitCode -is [int] -or $sharedDiagnostic.engineDriverExitCode -is [long]) -and [long]$sharedDiagnostic.engineDriverExitCode -ge -2147483648 -and [long]$sharedDiagnostic.engineDriverExitCode -le 4294967295) { $summary.engineDriverExitCode = [long]$sharedDiagnostic.engineDriverExitCode }
                    if ([string]$sharedDiagnostic.engineDriverStage -in @('codex-connect', 'shared-codex-resolution', 'shared-codex-resolved', 'thread-catalog', 'engine-start', 'native-diagnostics', 'desktop-package-verification', 'ready', 'windows-profile-resolution', 'windows-installation', 'windows-owner-status', 'windows-desktop-discovery', 'windows-desktop-selection', 'windows-package-preparation', 'windows-package-verification', 'windows-version-command', 'windows-owner-start', 'windows-owner-receipt', 'windows-owner-executable', 'windows-socket-verification', 'engine-close-request', 'engine-close-ack', 'engine-close-process-exit')) { $summary.engineDriverStage = [string]$sharedDiagnostic.engineDriverStage }
                    if ($null -ne $sharedDiagnostic.PSObject.Properties['engineDriverOperation']) {
                        $driverOperation = $sharedDiagnostic.engineDriverOperation
                        $summary.engineDriverOperation = if ($driverOperation -is [string] -and $driverOperation -cin @('wait-running', 'wait-approval', 'wait-completion', 'cancel', 'snapshot-process', 'ingest', 'other')) { [string]$driverOperation } else { 'other' }
                    }
                    if ($sharedDiagnostic.engineDriverDiagnostics) { $summary.engineDriverDiagnostics = @(Get-SafeEngineDriverDiagnostics -Diagnostics $sharedDiagnostic.engineDriverDiagnostics) }
                    $summary.codexVersion = if ([string]$sharedDiagnostic.codexVersion -match '^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$') { [string]$sharedDiagnostic.codexVersion } else { 'unknown' }
                    $checks = @($sharedDiagnostic.checks.PSObject.Properties)
                    $summary.checksPassed = @($checks | Where-Object { $_.Value -eq $true }).Count
                    $summary.checksFailed = @($checks | Where-Object { $_.Value -eq $false }).Count
                    if ($sharedDiagnostic.cleanupErrors) {
                        $summary.cleanupErrors = @($sharedDiagnostic.cleanupErrors | Select-Object -Last 8 | ForEach-Object { [ordered]@{
                            operation = if ($_.operation -in @('engine.close', 'observer.close', 'peer.close', 'native.stop')) { [string]$_.operation } else { 'other' }
                            errorType = if ([string]$_.errorType -match '^[A-Za-z]{1,48}$') { [string]$_.errorType } else { 'other' }
                            elapsedMs = if ($_.elapsedMs -is [int] -or $_.elapsedMs -is [long]) { [Math]::Max(0, [Math]::Min(600000, [long]$_.elapsedMs)) } else { 0 }
                            resource = if ($_.resource -in @('engine-driver-process', 'desktop-shim-process', 'direct-websocket', 'native-owner', 'native-daemon')) { [string]$_.resource } else { 'other' }
                            failureCode = if ($_.failureCode -in @('native-background-terminals-not-empty', 'native-cancellation-queue-not-empty', 'engine-driver-exited-before-response')) { [string]$_.failureCode } elseif ($_.failureCode) { 'other' } else { $null }
                            engineDriverExitCode = if ($_.engineDriverExitCode -is [int] -or $_.engineDriverExitCode -is [long]) { [Math]::Max(-2147483648, [Math]::Min(4294967295, [long]$_.engineDriverExitCode)) } else { $null }
                            engineDriverStage = if ($_.engineDriverStage -in @('codex-connect', 'shared-codex-resolution', 'shared-codex-resolved', 'thread-catalog', 'engine-start', 'native-diagnostics', 'desktop-package-verification', 'ready', 'windows-profile-resolution', 'windows-installation', 'windows-owner-status', 'windows-desktop-discovery', 'windows-desktop-selection', 'windows-package-preparation', 'windows-package-verification', 'windows-version-command', 'windows-owner-start', 'windows-owner-receipt', 'windows-owner-executable', 'windows-socket-verification', 'engine-close-request', 'engine-close-ack', 'engine-close-process-exit')) { [string]$_.engineDriverStage } else { $null }
                            failureLocation = if ($_.failureLocation -and [string]$_.failureLocation.function -match '^[A-Za-z_][A-Za-z0-9_]{0,63}$' -and ($_.failureLocation.line -is [int] -or $_.failureLocation.line -is [long]) -and [long]$_.failureLocation.line -ge 1 -and [long]$_.failureLocation.line -le 100000) { [ordered]@{ function = [string]$_.failureLocation.function; line = [int]$_.failureLocation.line } } else { $null }
                        } })
                    }
                    $shellEvidence = $sharedDiagnostic.shellStartEvidence
                    if ($shellEvidence) {
                        $shellProviderActions = @()
                        if ($shellEvidence.providerActions -is [array]) {
                            $shellProviderActions = @($shellEvidence.providerActions | Select-Object -Last 8 | ForEach-Object {
                                $action = if ($_.action -is [string] -and $_.action -cin @('initial', 'final', 'hold', 'shell', 'approval', 'question', 'other')) { [string]$_.action } else { 'other' }
                                $providerResult = if ($_.result -is [string] -and $_.result -cin @('pending', 'sent', 'disconnected', 'other')) { [string]$_.result } else { 'other' }
                                [ordered]@{ action = $action; result = $providerResult }
                            })
                        }
                        $shellRequestMatched = ($shellEvidence.requestCorrelation -is [string]) -and ($shellEvidence.requestCorrelation -ceq 'matched')
                        $shellProviderMatched = ($shellEvidence.providerCorrelation -is [string]) -and ($shellEvidence.providerCorrelation -ceq 'matched')
                        $shellActionSent = $shellRequestMatched -and $shellProviderMatched -and
                            ($shellEvidence.shellActionSent -is [bool]) -and ($shellEvidence.shellActionSent -eq $true) -and
                            (@($shellProviderActions | Where-Object { $_.action -ceq 'shell' -and $_.result -ceq 'sent' }).Count -gt 0)
                        $shellApprovalAccepted = ($shellEvidence.approvalAccepted -is [bool]) -and ($shellEvidence.approvalAccepted -eq $true) -and
                            $shellRequestMatched -and ($shellEvidence.approvalCorrelation -is [string]) -and ($shellEvidence.approvalCorrelation -ceq 'matched') -and
                            ($shellEvidence.approvalMethod -is [string]) -and ($shellEvidence.approvalMethod -ceq 'commandExecution')
                        $summary.shellStartEvidence = [ordered]@{
                            requestCorrelation = if ($shellEvidence.requestCorrelation -is [string] -and $shellEvidence.requestCorrelation -cin @('matched', 'missing', 'ambiguous', 'unknown')) { [string]$shellEvidence.requestCorrelation } else { 'unknown' }
                            requestStatus = if ($shellEvidence.requestStatus -is [string] -and $shellEvidence.requestStatus -cin @('queued', 'transcribing', 'starting', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted', 'cancelled', 'uncertain', 'unknown')) { [string]$shellEvidence.requestStatus } else { 'unknown' }
                            approvalCorrelation = if ($shellEvidence.approvalCorrelation -is [string] -and $shellEvidence.approvalCorrelation -cin @('matched', 'missing', 'ambiguous', 'unknown')) { [string]$shellEvidence.approvalCorrelation } else { 'unknown' }
                            approvalStatus = if ($shellEvidence.approvalStatus -is [string] -and $shellEvidence.approvalStatus -cin @('pending', 'answered', 'expired', 'unknown')) { [string]$shellEvidence.approvalStatus } else { 'unknown' }
                            approvalMethod = if ($shellEvidence.approvalMethod -is [string] -and $shellEvidence.approvalMethod -cin @('commandExecution', 'other', 'unknown')) { [string]$shellEvidence.approvalMethod } else { 'unknown' }
                            approvalAccepted = $shellApprovalAccepted
                            providerCorrelation = if ($shellEvidence.providerCorrelation -is [string] -and $shellEvidence.providerCorrelation -cin @('matched', 'missing', 'unknown')) { [string]$shellEvidence.providerCorrelation } else { 'unknown' }
                            providerActions = $shellProviderActions
                            providerActionsTruncated = ($shellEvidence.providerActionsTruncated -is [bool]) -and ($shellEvidence.providerActionsTruncated -eq $true)
                            shellActionSent = $shellActionSent
                            shellChildReady = $shellActionSent -and ($shellEvidence.shellChildReady -is [bool]) -and ($shellEvidence.shellChildReady -eq $true)
                        }
                    }
                    $evidence = $sharedDiagnostic.heldRequestTimeout
                    if (-not $evidence) { $evidence = $sharedDiagnostic.afterShellCancelWaitFailure }
                    if (-not $evidence) { $evidence = $sharedDiagnostic.cancellationRequestTimeout }
                    if ($evidence) {
                        $summary.providerRequestCount = if ($evidence.providerRequestCount -is [int] -or $evidence.providerRequestCount -is [long]) { [Math]::Max(0, [int]$evidence.providerRequestCount) } else { 0 }
                        $requestStatuses = [ordered]@{}
                        foreach ($status in @('queued', 'transcribing', 'starting', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted', 'cancelled', 'uncertain')) {
                            $requestStatuses[$status] = @($evidence.engineRequests | Where-Object { $_.status -eq $status }).Count
                        }
                        $summary.engineRequestStatuses = $requestStatuses
                        $summary.engineRequestDetails = @($evidence.engineRequests | Select-Object -Last 8 | ForEach-Object {
                            [ordered]@{
                                event = if ($_.eventId -in @('cancel', 'after-shell-cancel')) { [string]$_.eventId } else { 'other' }
                                status = if ($_.status -in @('queued', 'transcribing', 'starting', 'running', 'waiting_approval', 'completed', 'failed', 'interrupted', 'cancelled', 'uncertain')) { [string]$_.status } else { 'unknown' }
                            }
                        })
                        $summary.engineProtocolEvents = @($evidence.engineProtocolEvents | Select-Object kind, method | Select-Object -Last 24)
                        $summary.reconciliationStages = @($evidence.reconciliationStageTrace | Select-Object operation, phase, @{ Name = 'elapsedMs'; Expression = { if (($_.elapsedMs -is [int] -or $_.elapsedMs -is [long]) -and [long]$_.elapsedMs -ge 0 -and [long]$_.elapsedMs -le 10200000) { [long]$_.elapsedMs } else { $null } } }, resultState, errorType | Select-Object -Last 32)
                        $approvalStatuses = [ordered]@{}
                        foreach ($status in @('pending', 'answered', 'expired')) { $approvalStatuses[$status] = @($evidence.engineApprovals | Where-Object { $_.status -eq $status }).Count }
                        $summary.approvalStatuses = $approvalStatuses
                        $summary.nativeTurnStatus = if ($evidence.nativeTurnStatus -in @('idle', 'active', 'systemError')) { [string]$evidence.nativeTurnStatus } else { 'unknown' }
                        $nativeRequest = $evidence.nativeRequest
                        $summary.nativeRequestLookup = if ($nativeRequest) { 'read' } elseif ($evidence.nativeRequestErrorType) { 'error' } elseif ($evidence.nativeRequestTimedOut -eq $true) { 'timeout' } else { 'unavailable' }
                        if ($evidence.nativeRequestErrorType) { $summary.nativeRequestErrorType = if ($evidence.nativeRequestErrorType -in @('ConnectionResetError', 'CodexTransportError', 'CodexRpcError', 'Error', 'UnknownError')) { [string]$evidence.nativeRequestErrorType } else { 'other' } }
                        $summary.nativeRequestState = if ($nativeRequest.state -in @('queued', 'running', 'completed', 'failed', 'interrupted', 'not_found')) { [string]$nativeRequest.state } else { 'unknown' }
                        $summary.nativeRequestTurnAssigned = $nativeRequest.turnAssigned -eq $true
                        $summary.nativeRequestQueuedSubmissionFound = $nativeRequest.queuedSubmissionFound -eq $true
                        $summary.nativeRequestMixed = $nativeRequest.mixed -eq $true
                        $summary.nativeRequestFinalAnswerPresent = $nativeRequest.finalAnswerPresent -eq $true
                        $summary.observedTurnStarts = @($evidence.observedTurns | Where-Object { $_.method -eq 'turn/started' }).Count
                        $summary.observedTurnCompletions = @($evidence.observedTurns | Where-Object { $_.method -eq 'turn/completed' }).Count
                        $providerActions = [ordered]@{}
                        foreach ($action in @('initial', 'final', 'hold', 'shell', 'approval', 'question')) { $providerActions[$action] = @($evidence.providerTrace | Where-Object { $_.action -eq $action }).Count }
                        $summary.providerActions = $providerActions
                        $providerResults = [ordered]@{}
                        foreach ($status in @('pending', 'sent', 'disconnected')) { $providerResults[$status] = @($evidence.providerTrace | Where-Object { $_.result -eq $status }).Count }
                        $summary.providerResults = $providerResults
                        $summary.driverOperations = @($evidence.driverOperations | Select-Object -Last 16)
                        $summary.rpcTrace = @($evidence.rpcTrace | Select-Object -Last 16)
                    }
                } catch { $summary.reportAvailable = $false }
            }
            if ($result.installerProgress) { $summary.installerProgress = @($result.installerProgress | Select-Object -Last 16) }
            $installerSmoke = [ordered]@{ reportAvailable = $false; outcome = 'unknown'; failureType = 'unknown' }
            $installerFailurePath = Join-Path $sourceRoot 'installer-failure-results.json'
            $installerSuccessPath = Join-Path $sourceRoot 'installer-results.json'
            try {
                $hasInstallerFailure = Test-Path -LiteralPath $installerFailurePath -PathType Leaf
                $hasInstallerSuccess = Test-Path -LiteralPath $installerSuccessPath -PathType Leaf
                if ($hasInstallerFailure -and -not $hasInstallerSuccess) {
                    $installerSmokeReport = Get-Content -LiteralPath $installerFailurePath -Raw | ConvertFrom-Json
                    if ($installerSmokeReport.platform -is [string] -and $installerSmokeReport.platform -eq 'windows' -and $installerSmokeReport.result -is [string] -and $installerSmokeReport.result -eq 'failed') {
                        $installerSmoke.reportAvailable = $true
                        $installerSmoke.outcome = 'failed'
                        $installerSmoke.failureType = if ($installerSmokeReport.failureType -is [string] -and $installerSmokeReport.failureType -in @('assertion', 'timeout', 'error')) { [string]$installerSmokeReport.failureType } else { 'other' }
                    }
                } elseif ($hasInstallerSuccess -and -not $hasInstallerFailure) {
                    $installerSmokeReport = Get-Content -LiteralPath $installerSuccessPath -Raw | ConvertFrom-Json
                    if ($installerSmokeReport.platform -is [string] -and $installerSmokeReport.platform -eq 'windows' -and $installerSmokeReport.result -is [string] -and $installerSmokeReport.result -eq 'passed') {
                        $installerSmoke.reportAvailable = $true
                        $installerSmoke.outcome = 'passed'
                    }
                }
            } catch { }
            $summary.installerSmoke = $installerSmoke
            Write-Output ('Windows canary bounded diagnostic: ' + ($summary | ConvertTo-Json -Compress -Depth 4))
        }
    }
    if ($cleanupFailures.Count -ne 0) { throw 'The isolated Windows canary cleanup did not complete.' }
}
