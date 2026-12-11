function Wait-CanaryChild {
    param(
        [object]$Process,
        [DateTime]$Deadline,
        [string]$OutputPath,
        [switch]$ReserveInstaller,
        [scriptblock]$UtcNow = { [DateTime]::UtcNow },
        [scriptblock]$WaitForExit = { param($WaitProcess, $TimeoutMs) $WaitProcess.WaitForExit($TimeoutMs) }
    )
    $lastStage = $null
    $effectiveDeadline = $Deadline
    $reserveApplied = $false
    while (-not $Process.HasExited) {
        $now = & $UtcNow
        $stages = @(Get-Content -LiteralPath $OutputPath -Tail 64 -ErrorAction SilentlyContinue |
            Where-Object { $_ -cmatch '^RELE_CI_STAGE=[a-z0-9.-]{1,96}$' })
        $stage = $stages | Select-Object -Last 1
        if ($ReserveInstaller -and -not $reserveApplied -and $now -lt $Deadline -and
            $stages -ccontains 'RELE_CI_STAGE=installer') {
            # Anchor the one-time reserve to the original gate start so repeated lines cannot extend the cap.
            $effectiveDeadline = $Deadline.AddMinutes(25)
            $reserveApplied = $true
        }
        if ($stage -and $stage -ne $lastStage) {
            Write-Host ('Windows canary progress: ' + $stage)
            $lastStage = $stage
        }
        $remaining = [Math]::Max(0, [int](($effectiveDeadline - $now).TotalMilliseconds))
        if ($remaining -le 0) {
            return [pscustomobject]@{ completed = $false; outcome = 'deadline-expired'; installerReserveApplied = [bool]$reserveApplied; remainingMs = 0 }
        }
        $waitMilliseconds = [Math]::Min($remaining, 30000)
        if (& $WaitForExit $Process $waitMilliseconds) { break }
    }
    $remaining = [Math]::Max(0, [int](($effectiveDeadline - (& $UtcNow)).TotalMilliseconds))
    return [pscustomobject]@{ completed = $true; outcome = 'process-exited'; installerReserveApplied = [bool]$reserveApplied; remainingMs = $remaining }
}
