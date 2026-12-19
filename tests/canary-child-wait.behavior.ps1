$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows\canary-child-wait.ps1')
$root = Join-Path ([IO.Path]::GetTempPath()) ('rele-canary-wait-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$outputPath = Join-Path $root 'stdout.log'
function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}
function Get-InstallerMarkerLines {
    param([DateTime]$At)
    return @(
        'RELE_CI_STAGE=installer',
        ('RELE_CI_INSTALLER_STARTED_UTC=' + $At.ToString('o', [Globalization.CultureInfo]::InvariantCulture))
    )
}
function Invoke-WaitScenario {
    param(
        [DateTime]$Start,
        [DateTime]$GateStartedAt,
        [DateTime]$Deadline,
        $ExitAt,
        [string[]]$Lines,
        [string[]]$LinesDuringWait,
        [object[]]$Timeline = @(),
        [int]$CallLimit = 250,
        [switch]$EmitDuringLastWait,
        [switch]$ReserveInstaller,
        [int]$ExitCode = 0
    )
    if ($Lines.Count -gt 0) { [IO.File]::WriteAllLines($outputPath, $Lines, [Text.Encoding]::ASCII) }
    else { [IO.File]::WriteAllText($outputPath, '') }
    $state = @{ now = $Start; gateStartedAt = $GateStartedAt; deadline = $Deadline; exitAt = $ExitAt; exited = $false; calls = 0;
        outputPath = $outputPath; linesDuringWait = $LinesDuringWait; emitDuringLastWait = [bool]$EmitDuringLastWait; emitted = $false; firstObservedAt = $null;
        timeline = @($Timeline); timelineIndex = 0; callLimit = $CallLimit }
    $process = New-Object PSObject
    Add-Member -InputObject $process -MemberType NoteProperty -Name ExitCode -Value $ExitCode
    $hasExited = { return [bool]$state.exited }.GetNewClosure()
    Add-Member -InputObject $process -MemberType ScriptProperty -Name HasExited -Value $hasExited
    $utcNow = {
        if ($state.emitted -and $null -eq $state.firstObservedAt) { $state.firstObservedAt = $state.now }
        return [DateTime]$state.now
    }.GetNewClosure()
    $waitForExit = {
        param($WaitProcess, $TimeoutMs)
        $state.calls++
        if ($state.calls -gt $state.callLimit) { throw 'The wait did not honor its bounded deadline.' }
        $next = $state.now.AddMilliseconds($TimeoutMs)
        $observedThrough = $next
        if ($null -ne $state.exitAt -and $state.exitAt -le $next) { $observedThrough = $state.exitAt }
        while ($state.timelineIndex -lt $state.timeline.Count -and $state.timeline[$state.timelineIndex].at -le $observedThrough) {
            $line = [string]$state.timeline[$state.timelineIndex].line
            [IO.File]::AppendAllText([string]$state.outputPath, $line + [Environment]::NewLine, [Text.Encoding]::ASCII)
            $state.timelineIndex++
        }
        if ($state.emitDuringLastWait -and -not $state.emitted -and $next -ge $state.deadline) {
            [IO.File]::WriteAllLines([string]$state.outputPath, [string[]]$state.linesDuringWait, [Text.Encoding]::ASCII)
            $state.emitted = $true
        }
        if ($null -ne $state.exitAt -and $state.exitAt -le $next) {
            $state.now = $state.exitAt
            $state.exited = $true
            return $true
        }
        $state.now = $next
        return $false
    }.GetNewClosure()
    $result = Wait-CanaryChild -Process $process -GateStartedAt $GateStartedAt -Deadline $Deadline -OutputPath $outputPath -ReserveInstaller:$ReserveInstaller -UtcNow $utcNow -WaitForExit $waitForExit
    return [pscustomobject]@{ result = $result; now = $state.now; calls = $state.calls; emitted = $state.emitted; observedAt = $state.firstObservedAt }
}
try {
    $receiptPath = Join-Path $root 'shared-receipt.json'
    $shared = Invoke-WaitScenario -Start ([DateTime]::UtcNow) -GateStartedAt ([DateTime]::UtcNow) -Deadline ([DateTime]::UtcNow.AddMinutes(1)) -ExitAt ([DateTime]::UtcNow.AddSeconds(1)) -Lines @() -ExitCode 7
    Assert-True ($shared.result.exitOutcome -ceq 'nonzero') 'A shared child nonzero exit must be distinguishable from a timeout.'
    $missing = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true
    Assert-True ($missing.outcome -ceq 'missing') 'An absent shared receipt must be reported.'
    [IO.File]::WriteAllText($receiptPath, '{"nonce":"synthetic-nonce","sid":"synthetic-sid","phase":"Shared","selfElevated":false,"result":"failed","stage":"shared-0.163.0","sharedProbeExitCode":7,"sharedProbeReportPresent":false,"private":"not-for-output"}')
    $failed = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true -AllowedVersions @('0.163.0')
    Assert-True ($failed.outcome -ceq 'valid' -and $failed.result -ceq 'failed') 'A valid failed shared receipt must be distinguishable.'
    Assert-True ($failed.stage -ceq 'shared-0.163.0' -and $failed.probeExit -ceq 'nonzero' -and $failed.reportPresent -eq $false) 'A verified receipt must retain only bounded probe evidence.'
    Assert-True (($failed | ConvertTo-Json -Compress) -notmatch 'not-for-output|synthetic-nonce|synthetic-sid') 'Shared evidence must not disclose receipt identity or raw data.'
    $versioned = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true -AllowedVersions @('0.163.0')
    Assert-True ($versioned.reportVersion -ceq '0.163.0') 'A verified shared receipt must select its assigned versioned report.'
    $foreignVersion = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true -AllowedVersions @('0.163.0-alpha.11')
    Assert-True ($null -eq $foreignVersion.reportVersion) 'A receipt from another shard must not select a report.'
    $row = Get-Content -LiteralPath $receiptPath -Raw | ConvertFrom-Json

    $identityJson = '{"nonce":"synthetic-nonce","sid":"synthetic-sid","phase":"Shared","selfElevated":false,"result":"failed","stage":"complete"}'
    $identityFields = @{ nonce = 'synthetic-nonce'; sid = 'synthetic-sid'; phase = 'Shared' }
    foreach ($field in @('nonce', 'sid', 'phase')) {
        $expectedIdentity = $identityFields[$field]
        $missingIdentity = ConvertFrom-Json -InputObject $identityJson
        $missingIdentity.PSObject.Properties.Remove($field)
        $wrongTypeIdentity = ConvertFrom-Json -InputObject $identityJson
        $wrongTypeIdentity.$field = @($expectedIdentity)
        $caseMismatchIdentity = ConvertFrom-Json -InputObject $identityJson
        $caseMismatchIdentity.$field = $expectedIdentity.ToUpperInvariant()
        foreach ($candidate in @($missingIdentity, $wrongTypeIdentity, $caseMismatchIdentity)) {
            $candidate | ConvertTo-Json -Compress | Set-Content -LiteralPath $receiptPath
            $accepted = $null
            $identityEvidence = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true -Receipt ([ref]$accepted)
            Assert-True ($identityEvidence.outcome -ceq 'invalid' -and $null -eq $accepted) 'Each Shared identity field must be a present, exact-case JSON string.'
        }
    }
    foreach ($case in @(
        @{ result = 'passed'; stage = 'shared-0.163.0'; outcome = 'invalid' },
        @{ result = 'passed'; stage = 'shared-0.163.0-alpha.11'; outcome = 'invalid' },
        @{ result = 'failed'; stage = 'shared-0.163.0-alpha.11'; outcome = 'invalid' },
        @{ result = 'passed'; stage = 'complete'; outcome = 'valid' },
        @{ result = 'failed'; stage = 'token'; outcome = 'valid' }
    )) {
        $row.result = $case.result; $row.stage = $case.stage
        $row | ConvertTo-Json -Compress | Set-Content -LiteralPath $receiptPath
        $accepted = $null
        $evidence = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true -Receipt ([ref]$accepted) -AllowedVersions @('0.163.0')
        Assert-True ($evidence.outcome -ceq $case.outcome) 'Shared receipt stage must agree with the assigned shard and result.'
        Assert-True (($null -ne $accepted) -eq ($case.outcome -ceq 'valid')) 'The parent must not receive an invalid shared receipt.'
    }
    $invalid = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'wrong' -Sid 'synthetic-sid' -Completed $true
    Assert-True ($invalid.outcome -ceq 'invalid' -and $invalid.result -ceq 'unknown') 'A foreign shared receipt must not be accepted.'
    $unconfirmed = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $false
    Assert-True ($unconfirmed.outcome -ceq 'unconfirmed' -and $unconfirmed.result -ceq 'unknown') 'A receipt before exit must not be trusted.'
    [IO.File]::WriteAllText($receiptPath, '{invalid')
    $malformed = Get-CanarySharedReceiptEvidence -Path $receiptPath -Nonce 'synthetic-nonce' -Sid 'synthetic-sid' -Completed $true
    Assert-True ($malformed.outcome -ceq 'invalid') 'Malformed shared receipts must remain invalid.'

    $gateStartedAt = [DateTime]::Parse('2026-01-01T00:00:00Z').ToUniversalTime()
    $deadline = $gateStartedAt.AddMinutes(170)

    $lateTime = $deadline.AddMinutes(-1)
    $lateLines = Get-InstallerMarkerLines -At $lateTime
    $late = Invoke-WaitScenario -Start $lateTime -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt ($deadline.AddMinutes(17.5)) -Lines $lateLines -ReserveInstaller
    Assert-True ($late.result.completed -and $late.result.outcome -eq 'process-exited') 'A timely late marker must allow exit after the original deadline.'
    Assert-True ($late.result.installerReserveApplied) 'A timely exact installer timestamp must apply the reserve.'
    Assert-True ($late.result.remainingMs -eq [int](($deadline.AddMinutes(25) - $late.now).TotalMilliseconds)) 'The reserve must be anchored to the original deadline.'

    $boundaryLines = Get-InstallerMarkerLines -At ($deadline.AddSeconds(-1))
    $boundary = Invoke-WaitScenario -Start ($deadline.AddSeconds(-30)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt ($deadline.AddMinutes(17.5)) -Lines @() -LinesDuringWait $boundaryLines -EmitDuringLastWait -ReserveInstaller
    Assert-True ($boundary.emitted -and $boundary.observedAt -eq $deadline) 'The marker must be emitted during the last wait and first read at the old deadline.'
    Assert-True ($boundary.result.completed -and $boundary.result.installerReserveApplied) 'A timely stamp read at expiry must still grant the bounded reserve.'

    $absent = Invoke-WaitScenario -Start ($deadline.AddSeconds(-30)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt $null -Lines @() -ReserveInstaller
    Assert-True (-not $absent.result.completed -and $absent.result.outcome -eq 'deadline-expired') 'An absent marker must keep the original deadline.'
    Assert-True (-not $absent.result.installerReserveApplied) 'An absent marker must not apply the reserve.'

    $unstamped = Invoke-WaitScenario -Start ($deadline.AddSeconds(-30)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt $null -Lines @('RELE_CI_STAGE=installer') -ReserveInstaller
    Assert-True (-not $unstamped.result.installerReserveApplied) 'A stage without the exact timestamp must not apply the reserve.'

    $staleLines = Get-InstallerMarkerLines -At ($gateStartedAt.AddSeconds(-1))
    $stale = Invoke-WaitScenario -Start ($deadline.AddSeconds(-30)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt $null -Lines $staleLines -ReserveInstaller
    Assert-True (-not $stale.result.installerReserveApplied) 'A timestamp from before this gate must not apply the reserve.'

    $futureLines = Get-InstallerMarkerLines -At ($deadline.AddSeconds(-1))
    $future = Invoke-WaitScenario -Start ($deadline.AddSeconds(-2)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt $null -Lines $futureLines -ReserveInstaller
    Assert-True (-not $future.result.completed -and -not $future.result.installerReserveApplied) 'A future stamp must be rejected on first observation and never become valid later.'

    $postExpiryLines = Get-InstallerMarkerLines -At ($deadline.AddSeconds(1))
    $postExpiry = Invoke-WaitScenario -Start ($deadline.AddSeconds(1)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt $null -Lines $postExpiryLines -ReserveInstaller
    Assert-True (-not $postExpiry.result.completed -and -not $postExpiry.result.installerReserveApplied) 'A post-expiry timestamp must not revive the child.'

    $repeatedLines = Get-InstallerMarkerLines -At ($deadline.AddMinutes(-2))
    $repeatedLines += Get-InstallerMarkerLines -At ($deadline.AddMinutes(-2))
    $repeated = Invoke-WaitScenario -Start ($deadline.AddMinutes(-1)) -GateStartedAt $gateStartedAt -Deadline $deadline -ExitAt $null -Lines $repeatedLines -ReserveInstaller
    Assert-True (-not $repeated.result.completed -and $repeated.result.outcome -eq 'deadline-expired') 'Repeated installer markers must still expire.'
    Assert-True ($repeated.result.installerReserveApplied) 'The first timely marker must apply the reserve once.'
    Assert-True ($repeated.now -eq $deadline.AddMinutes(25)) 'Repeated markers must not extend beyond 195 minutes from gate start.'
    Assert-True ($repeated.calls -le 55) 'The wait must not keep extending its deadline.'

    $canaryPath = Join-Path $PSScriptRoot '..\scripts\windows\ci-standard-user-canary.ps1'
    $canarySource = [IO.File]::ReadAllText($canaryPath)
    $versionsMatch = [regex]::Match($canarySource, '(?m)^\$script:CodexVersions\s*=\s*@\((?<versions>[^)]*)\)')
    if (-not $versionsMatch.Success) { throw 'Cannot read the canonical Windows Codex version list.' }
    $versions = @([regex]::Matches($versionsMatch.Groups['versions'].Value, "'(?<version>[^']+)'") | ForEach-Object { $_.Groups['version'].Value })
    Assert-True ($versions.Count -eq 19) 'The full-sweep scenario must preserve all 19 canonical versions.'

    $gateBudgetMatch = [regex]::Match($canarySource, '\$gatesDeadline\s*=\s*\$gatesStartedAt\.AddMinutes\(\$\(if\s*\(\$Phase\s*-eq\s*''Shared''\)\s*\{\s*60\s*\}\s*else\s*\{\s*(?<minutes>\d+)\s*\}\s*\)\s*\)')
    if (-not $gateBudgetMatch.Success) { throw 'Cannot read the shared installer gate deadline.' }
    $gateMinutes = [int]$gateBudgetMatch.Groups['minutes'].Value
    $workflowPath = Join-Path $PSScriptRoot '..\.github\workflows\verify.yml'
    $workflowSource = [IO.File]::ReadAllText($workflowPath)
    $outerBudgetMatch = [regex]::Match($workflowSource, 'timeout-minutes:\s*\$\{\{\s*matrix\.os\s*==\s*''windows-2025''\s*&&\s*(?<minutes>\d+)')
    if (-not $outerBudgetMatch.Success) { throw 'Cannot read the Windows job deadline.' }
    $outerMinutes = [int]$outerBudgetMatch.Groups['minutes'].Value

    $wholeTimeline = [Collections.Generic.List[object]]::new()
    $wholeTimeline.Add([pscustomobject]@{ at = $gateStartedAt.AddMinutes(1.75); line = 'RELE_CI_STAGE=owner-control' })
    $wholeTimeline.Add([pscustomobject]@{ at = $gateStartedAt.AddMinutes(8.75); line = 'RELE_CI_STAGE=shared-actual-desktop' })
    $firstVersionAt = $gateStartedAt.AddMinutes(17.25)
    # Observed version-stage starts averaged about 9m26s in the failed run.
    $versionIntervalMinutes = 9.44
    # The installer job no longer runs the version sweep in its interactive session.
    $installerAt = $firstVersionAt
    foreach ($line in (Get-InstallerMarkerLines -At $installerAt)) {
        $wholeTimeline.Add([pscustomobject]@{ at = $installerAt; line = $line })
    }
    foreach ($progress in @(
        @{ offset = 0; line = 'RELE_CI_STAGE=installer-same-version-upgrade-start' },
        @{ offset = 3; line = 'RELE_CI_STAGE=installer-same-version-upgrade-verified' },
        @{ offset = 14; line = 'RELE_CI_STAGE=installer-panel-opt-out-preserve-opt-out-start' },
        @{ offset = 15.5; line = 'RELE_CI_STAGE=installer-panel-opt-out-preserve-opt-out-verified' },
        @{ offset = 16; line = 'RELE_CI_STAGE=installer-uninstall' },
        @{ offset = 16.5; line = 'RELE_CI_STAGE=installer-uninstall-verified' },
        @{ offset = 17; line = 'RELE_CI_STAGE=installer-reinstall' },
        @{ offset = 17.5; line = 'RELE_CI_STAGE=installer-reinstall-ready' },
        @{ offset = 18; line = 'RELE_CI_STAGE=installer-reinstall-owner-verified' },
        @{ offset = 18.5; line = 'Windows installer cleanup: complete' }
    )) {
        $wholeTimeline.Add([pscustomobject]@{ at = $installerAt.AddMinutes($progress.offset); line = $progress.line })
    }
    $wholeExitAt = $installerAt.AddMinutes(18.5)
    $wholeDeadline = $gateStartedAt.AddMinutes($gateMinutes)
    # Count observed job-to-step18 and the full step18-to-first-marker gap before gate start.
    $preStepMinutes = 9 + (20 / 60)
    $step18SetupMinutes = 1 + (45 / 60)
    $postStepMinutes = 5 + (13 / 60)
    # Gate start precedes the first marker; treating its full observed gap as setup is conservative.
    $jobStartedAt = $gateStartedAt.AddMinutes(-($preStepMinutes + $step18SetupMinutes))
    $outerDeadline = $jobStartedAt.AddMinutes($outerMinutes)
    $wholeTimelineItems = $wholeTimeline.ToArray()
    $whole = Invoke-WaitScenario -Start $gateStartedAt -GateStartedAt $gateStartedAt -Deadline $wholeDeadline -ExitAt $wholeExitAt -Lines @() -Timeline $wholeTimelineItems -CallLimit ($outerMinutes * 2 + 1) -ReserveInstaller
    $wholeLines = @(Get-Content -LiteralPath $outputPath)
    Assert-True (-not ($wholeLines -cmatch '^RELE_CI_STAGE=shared-0\.')) 'The installer scenario must not repeat the separately required version sweep.'
    Assert-True ($whole.result.completed -and $whole.result.outcome -eq 'process-exited') ('The complete shared sweep and installer cleanup must finish within the ' + $outerMinutes + '-minute job cap; outcome was ' + $whole.result.outcome + '.')
    Assert-True ($whole.result.installerReserveApplied) 'The timely installer boundary must apply the existing one-time reserve.'
    # Round the observed parent receipt/report cleanup tail (1:43) up to 1:45; this is one-run evidence, not a universal bound.
    $parentCleanupMinutes = 1 + (45 / 60)
    $wholeJobCompletedAt = $whole.now.AddMinutes($parentCleanupMinutes + $postStepMinutes)
    Assert-True ($wholeJobCompletedAt -lt $outerDeadline) 'The modeled whole job, including pre-step, conservative setup, parent cleanup, and post-step time, must stay inside the unchanged outer cap.'
    Assert-True ($whole.now -le $wholeDeadline.AddMinutes(25)) 'The whole sweep must remain inside the existing one-time reserve cap.'
    $expectedStages = @('RELE_CI_STAGE=owner-control', 'RELE_CI_STAGE=shared-actual-desktop', 'RELE_CI_STAGE=installer', 'RELE_CI_STAGE=installer-same-version-upgrade-start',
          'RELE_CI_STAGE=installer-same-version-upgrade-verified', 'RELE_CI_STAGE=installer-panel-opt-out-preserve-opt-out-start',
          'RELE_CI_STAGE=installer-panel-opt-out-preserve-opt-out-verified', 'RELE_CI_STAGE=installer-uninstall',
          'RELE_CI_STAGE=installer-uninstall-verified', 'RELE_CI_STAGE=installer-reinstall',
          'RELE_CI_STAGE=installer-reinstall-ready', 'RELE_CI_STAGE=installer-reinstall-owner-verified')
    foreach ($expected in $expectedStages) { Assert-True ($wholeLines -ccontains $expected) ('The whole-sweep timeline must retain ' + $expected + '.') }
    Assert-True ($wholeLines -ccontains 'Windows installer cleanup: complete') 'The synthetic installer must reach cleanup before child exit.'
    . (Join-Path $PSScriptRoot '..\scripts\windows\canary-shared-shards.ps1')
    foreach ($count in @(1, 19, 20, 21)) {
        $indices = @(foreach ($shard in 0..3) { Get-CanarySharedIndices $count $shard })
        Assert-True ($indices.Count -eq $count) 'Every version must be assigned once.'
        Assert-True ((@($indices | Sort-Object) -join ',') -eq (@(0..($count - 1)) -join ',')) 'No version may be omitted or repeated.'
        foreach ($shard in 0..3) {
            $assigned = @(Get-CanarySharedIndices $count $shard)
            Assert-True ($assigned.Count -le [Math]::Ceiling($count / 4.0)) 'Each shared fixture must remain bounded.'
            $sharedDeadline = $gateStartedAt.AddMinutes(60)
            $sharedExit = $gateStartedAt.AddMinutes($assigned.Count * $versionIntervalMinutes + 5)
            $shared = Invoke-WaitScenario -Start $gateStartedAt -GateStartedAt $gateStartedAt -Deadline $sharedDeadline -ExitAt $sharedExit -Lines @()
            Assert-True (-not $shared.result.installerReserveApplied) 'Shared shards must never apply the installer reserve.'
            if ($count -eq $versions.Count) { Assert-True ($sharedExit -lt $sharedDeadline) 'Every current version must fit its shared shard budget.' }
            if ($sharedExit -lt $sharedDeadline) {
                Assert-True $shared.result.completed 'A modeled shard inside its deadline must finish.'
            } else {
                Assert-True (-not $shared.result.completed -and $shared.result.outcome -eq 'deadline-expired') 'An oversized modeled shard must expire at its own deadline.'
            }
        }
    }
    foreach ($shard in @(-1, 4)) {
        $rejected = $false
        try { Get-CanarySharedIndices 19 $shard | Out-Null } catch { $rejected = $true }
        Assert-True $rejected 'Invalid shard must be rejected.'
    }
    Write-Output 'CANARY_WAIT_BEHAVIOR=passed'
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
