$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows\canary-child-wait.ps1')
$root = Join-Path ([IO.Path]::GetTempPath()) ('rele-canary-wait-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $root | Out-Null
$outputPath = Join-Path $root 'stdout.log'
function Assert-True {
    param([bool]$Condition, [string]$Message)
    if (-not $Condition) { throw $Message }
}
function Invoke-WaitScenario {
    param([DateTime]$Start, [DateTime]$Deadline, $ExitAt, [string[]]$Lines, [switch]$ReserveInstaller)
    if ($Lines.Count -gt 0) { [IO.File]::WriteAllLines($outputPath, $Lines, [Text.Encoding]::ASCII) }
    else { [IO.File]::WriteAllText($outputPath, '') }
    $state = @{ now = $Start; exitAt = $ExitAt; exited = $false; calls = 0 }
    $process = New-Object PSObject
    $hasExited = { return [bool]$state.exited }.GetNewClosure()
    Add-Member -InputObject $process -MemberType ScriptProperty -Name HasExited -Value $hasExited
    $utcNow = { return [DateTime]$state.now }.GetNewClosure()
    $waitForExit = {
        param($WaitProcess, $TimeoutMs)
        $state.calls++
        if ($state.calls -gt 250) { throw 'The wait did not honor its bounded deadline.' }
        $next = $state.now.AddMilliseconds($TimeoutMs)
        if ($null -ne $state.exitAt -and $state.exitAt -le $next) {
            $state.now = $state.exitAt
            $state.exited = $true
            return $true
        }
        $state.now = $next
        return $false
    }.GetNewClosure()
    $result = Wait-CanaryChild -Process $process -Deadline $Deadline -OutputPath $outputPath -ReserveInstaller:$ReserveInstaller -UtcNow $utcNow -WaitForExit $waitForExit
    return [pscustomobject]@{ result = $result; now = $state.now; calls = $state.calls }
}
try {
    $start = [DateTime]::Parse('2026-01-01T00:00:00Z').ToUniversalTime()
    $deadline = $start.AddMinutes(170)
    $late = Invoke-WaitScenario -Start ($deadline.AddMinutes(-1)) -Deadline $deadline -ExitAt ($deadline.AddMinutes(17.5)) -Lines @('RELE_CI_STAGE=installer') -ReserveInstaller
    Assert-True ($late.result.completed -and $late.result.outcome -eq 'process-exited') 'A timely installer marker must let the child finish after the original deadline.'
    Assert-True ($late.result.installerReserveApplied) 'A timely exact installer marker must apply the reserve.'
    Assert-True ($late.result.remainingMs -eq [int](($deadline.AddMinutes(25) - $late.now).TotalMilliseconds)) 'The reserve must be anchored to the original deadline.'

    $absent = Invoke-WaitScenario -Start ($deadline.AddSeconds(-30)) -Deadline $deadline -ExitAt $null -Lines @() -ReserveInstaller
    Assert-True (-not $absent.result.completed -and $absent.result.outcome -eq 'deadline-expired') 'An absent marker must keep the original deadline.'
    Assert-True (-not $absent.result.installerReserveApplied) 'An absent marker must not apply the reserve.'

    $lateMarker = Invoke-WaitScenario -Start ($deadline.AddSeconds(1)) -Deadline $deadline -ExitAt $null -Lines @('RELE_CI_STAGE=installer') -ReserveInstaller
    Assert-True (-not $lateMarker.result.completed -and $lateMarker.result.outcome -eq 'deadline-expired') 'A marker first observed after expiry must not revive the child.'
    Assert-True (-not $lateMarker.result.installerReserveApplied) 'A post-expiry marker must not apply the reserve.'

    $repeated = Invoke-WaitScenario -Start ($deadline.AddMinutes(-1)) -Deadline $deadline -ExitAt $null -Lines @('RELE_CI_STAGE=installer', 'RELE_CI_STAGE=installer') -ReserveInstaller
    Assert-True (-not $repeated.result.completed -and $repeated.result.outcome -eq 'deadline-expired') 'Repeated installer markers must still expire.'
    Assert-True ($repeated.result.installerReserveApplied) 'The first timely marker must apply the reserve exactly once.'
    Assert-True ($repeated.now -eq $deadline.AddMinutes(25)) 'Repeated markers must not extend beyond 195 minutes from gate start.'
    Assert-True ($repeated.calls -le 53) 'The wait must not keep extending its deadline.'
    Write-Output 'CANARY_WAIT_BEHAVIOR=passed'
}
finally {
    Remove-Item -LiteralPath $root -Recurse -Force -ErrorAction SilentlyContinue
}
