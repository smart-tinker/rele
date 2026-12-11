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
        [switch]$EmitDuringLastWait,
        [switch]$ReserveInstaller
    )
    if ($Lines.Count -gt 0) { [IO.File]::WriteAllLines($outputPath, $Lines, [Text.Encoding]::ASCII) }
    else { [IO.File]::WriteAllText($outputPath, '') }
    $state = @{ now = $Start; gateStartedAt = $GateStartedAt; deadline = $Deadline; exitAt = $ExitAt; exited = $false; calls = 0;
        outputPath = $outputPath; linesDuringWait = $LinesDuringWait; emitDuringLastWait = [bool]$EmitDuringLastWait; emitted = $false; firstObservedAt = $null }
    $process = New-Object PSObject
    $hasExited = { return [bool]$state.exited }.GetNewClosure()
    Add-Member -InputObject $process -MemberType ScriptProperty -Name HasExited -Value $hasExited
    $utcNow = {
        if ($state.emitted -and $null -eq $state.firstObservedAt) { $state.firstObservedAt = $state.now }
        return [DateTime]$state.now
    }.GetNewClosure()
    $waitForExit = {
        param($WaitProcess, $TimeoutMs)
        $state.calls++
        if ($state.calls -gt 250) { throw 'The wait did not honor its bounded deadline.' }
        $next = $state.now.AddMilliseconds($TimeoutMs)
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
    Write-Output 'CANARY_WAIT_BEHAVIOR=passed'
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
