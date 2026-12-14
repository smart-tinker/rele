function Invoke-ReleCiDesktopSubcommand {
    param(
        [Parameter(Mandatory)][ValidateSet('desktop-package-probe', 'owner-smoke', 'desktop-tools-pipe')][string]$Subcommand,
        [Parameter(Mandatory)][scriptblock]$Command,
        [string]$ReportPath
    )

    Write-Host "RELE_CI_STEP16_SUBCOMMAND=$Subcommand outcome=started"
    $exitCode = 0
    $exception = $false
    try {
        $global:LASTEXITCODE = 0
        & $Command *> $null
        if ($null -ne $global:LASTEXITCODE) { $exitCode = [int]$global:LASTEXITCODE }
    } catch {
        $exitCode = 1
        $exception = $true
    }

    if ($Subcommand -eq 'desktop-package-probe') {
        $report = $null
        try {
            if ($ReportPath -and (Test-Path -LiteralPath $ReportPath -PathType Leaf)) {
                $report = Get-Content -LiteralPath $ReportPath -Raw -ErrorAction Stop | ConvertFrom-Json -ErrorAction Stop
            }
        } catch { }

        $result = 'unknown'
        if ($report.result -ceq 'passed') { $result = 'passed' }
        elseif ($report.result -ceq 'failed') { $result = 'failed' }

        $backendVersion = 'unconfirmed'
        if (($report.backendVersion -is [string]) -and ($report.backendVersion.Length -le 64) -and ($report.backendVersion -match '^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$')) {
            $backendVersion = $report.backendVersion
        }

        $backendExecuted = 'unknown'
        if ($report.backendExecuted -is [bool]) {
            if ($report.backendExecuted) { $backendExecuted = 'true' } else { $backendExecuted = 'false' }
        }

        $backendExit = 'unknown'
        if (($report.backendExitCode -is [int]) -or ($report.backendExitCode -is [long])) {
            if ([long]$report.backendExitCode -eq 0) { $backendExit = 'zero' } else { $backendExit = 'nonzero' }
        }

        $nativeGatePrepared = 'unknown'
        if ($report.nativeGatePrepared -is [bool]) {
            if ($report.nativeGatePrepared) { $nativeGatePrepared = 'true' } else { $nativeGatePrepared = 'false' }
        }

        Write-Host "RELE_CI_STEP16_PROBE result=$result backendVersion=$backendVersion backendExecuted=$backendExecuted backendExit=$backendExit nativeGatePrepared=$nativeGatePrepared"
    }

    if ($exception) { $outcome = 'exception' }
    elseif ($exitCode -ne 0) { $outcome = 'nonzero-exit' }
    else { $outcome = 'passed' }
    Write-Host "RELE_CI_STEP16_SUBCOMMAND=$Subcommand outcome=$outcome"
    return $exitCode
}
