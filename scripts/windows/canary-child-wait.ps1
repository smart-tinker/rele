function Get-CanarySharedReceiptEvidence {
    param([string]$Path, [string]$Nonce, [string]$Sid, [bool]$Completed, [ref]$Receipt, [string[]]$AllowedVersions = @())
    $safe = [ordered]@{ outcome = 'unconfirmed'; result = 'unknown'; stage = 'unknown'; probeExit = 'unconfirmed'; reportPresent = $null; reportVersion = $null }
    if (-not $Completed) { return [pscustomobject]$safe }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { $safe.outcome = 'missing'; return [pscustomobject]$safe }
    $safe.outcome = 'invalid'
    try {
        $row = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
        if ($row.nonce -isnot [string] -or $row.nonce -cne $Nonce -or $row.sid -isnot [string] -or $row.sid -cne $Sid -or
            $row.phase -isnot [string] -or $row.phase -cne 'Shared' -or $row.result -isnot [string] -or $row.result -cnotin @('passed', 'failed') -or
            $row.selfElevated -isnot [bool] -or $row.selfElevated) { return [pscustomobject]$safe }
        if ($row.stage -isnot [string]) { return [pscustomobject]$safe }
        $versionMatch = $null
        foreach ($version in $AllowedVersions) {
            if ($row.stage -ceq ('shared-' + $version)) { $versionMatch = $version; break }
        }
        $earlyStages = @('token', 'desktop-appx-registration', 'shared-actual-desktop', 'owner-primitive', 'native-cleanup', 'complete')
        if (($row.result -ceq 'passed' -and $row.stage -cne 'complete') -or
            ($row.stage -cnotin $earlyStages -and -not $versionMatch)) { return [pscustomobject]$safe }
        $safe.outcome = 'valid'; $safe.result = $row.result; $safe.stage = $row.stage; $safe.reportVersion = $versionMatch
        if ($row.sharedProbeExitCode -is [int] -or $row.sharedProbeExitCode -is [long]) {
            $safe.probeExit = if ($row.sharedProbeExitCode -eq 0) { 'zero' } else { 'nonzero' }
        }
        if ($row.sharedProbeReportPresent -is [bool]) { $safe.reportPresent = $row.sharedProbeReportPresent }
        if ($Receipt) { $Receipt.Value = $row }
    } catch { }
    return [pscustomobject]$safe
}

function Wait-CanaryChild {
    param(
        [object]$Process,
        [DateTime]$GateStartedAt,
        [DateTime]$Deadline,
        [string]$OutputPath,
        [switch]$ReserveInstaller,
        [scriptblock]$UtcNow = { [DateTime]::UtcNow },
        [scriptblock]$WaitForExit = { param($WaitProcess, $TimeoutMs) $WaitProcess.WaitForExit($TimeoutMs) }
    )
    $lastStage = $null
    $effectiveDeadline = $Deadline
    $reserveApplied = $false
    $installerStartExamined = $false
    $installerStartedAt = $null
    $timestampPattern = '^RELE_CI_INSTALLER_STARTED_UTC=(?<timestamp>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{7}Z)$'
    while (-not $Process.HasExited) {
        $now = & $UtcNow
        $tail = @(Get-Content -LiteralPath $OutputPath -Tail 64 -ErrorAction SilentlyContinue)
        $stages = @($tail | Where-Object { $_ -cmatch '^RELE_CI_STAGE=[a-z0-9.-]{1,96}$' })
        $stage = $stages | Select-Object -Last 1
        $stampLine = $tail | Where-Object { $_ -cmatch '^RELE_CI_INSTALLER_STARTED_UTC=' } | Select-Object -Last 1
        if ($ReserveInstaller -and -not $installerStartExamined -and
            $stages -ccontains 'RELE_CI_STAGE=installer' -and $stampLine) {
            $installerStartExamined = $true
            $stampMatch = [regex]::Match($stampLine, $timestampPattern)
            if ($stampMatch.Success) {
                try {
                    $installerStartedAt = [DateTime]::ParseExact(
                        $stampMatch.Groups['timestamp'].Value,
                        'o',
                        [Globalization.CultureInfo]::InvariantCulture,
                        [Globalization.DateTimeStyles]::RoundtripKind
                    )
                } catch { $installerStartedAt = $null }
                if ($null -ne $installerStartedAt -and $installerStartedAt.Kind -eq [DateTimeKind]::Utc -and
                    $GateStartedAt.Kind -eq [DateTimeKind]::Utc -and $Deadline.Kind -eq [DateTimeKind]::Utc -and
                    $installerStartedAt -ge $GateStartedAt -and $installerStartedAt -lt $Deadline -and $installerStartedAt -le $now) {
                    # Anchor the one-time reserve to the original gate start so repeated lines cannot extend the cap.
                    $effectiveDeadline = $Deadline.AddMinutes(25)
                    $reserveApplied = $true
                } else { $installerStartedAt = $null }
            }
        }
        if ($stage -and $stage -ne $lastStage) {
            Write-Host ('Windows canary progress: ' + $stage)
            $lastStage = $stage
        }
        $remaining = [Math]::Max(0, [int](($effectiveDeadline - $now).TotalMilliseconds))
        if ($remaining -le 0) {
            return [pscustomobject]@{ completed = $false; outcome = 'deadline-expired'; exitOutcome = 'unconfirmed'; installerReserveApplied = [bool]$reserveApplied; remainingMs = 0 }
        }
        $waitMilliseconds = [Math]::Min($remaining, 30000)
        if (& $WaitForExit $Process $waitMilliseconds) { break }
    }
    $remaining = [Math]::Max(0, [int](($effectiveDeadline - (& $UtcNow)).TotalMilliseconds))
    $exitOutcome = try { if ($null -eq $Process.ExitCode) { 'unconfirmed' } elseif ($Process.ExitCode -eq 0) { 'zero' } else { 'nonzero' } } catch { 'unconfirmed' }
    return [pscustomobject]@{ completed = $true; outcome = 'process-exited'; exitOutcome = $exitOutcome; installerReserveApplied = [bool]$reserveApplied; remainingMs = $remaining }
}
