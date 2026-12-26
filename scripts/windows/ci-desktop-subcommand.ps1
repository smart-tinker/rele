function Get-ReleCiDesktopProvenanceRecord {
    param(
        [Parameter(Mandatory)][object]$Report,
        [Parameter(Mandatory)][string]$ActualPackageSha256,
        [Parameter(Mandatory)][string]$ActualSignatureStatus,
        [Parameter(Mandatory)][string]$ActualSignerSubject,
        [Parameter(Mandatory)][string]$ActualSignerThumbprint
    )

    try {
        if ($Report.result -cne 'passed' -or $Report.nativeGatePrepared -ne $true) { return $null }
        $package = $Report.package
        $signature = $package.signature
        $identity = $package.identity
        $reportedPackageSha256 = ([string]$package.sha256).ToLowerInvariant()
        $actualPackageSha256 = $ActualPackageSha256.ToLowerInvariant()
        if ($reportedPackageSha256 -notmatch '^[a-f0-9]{64}$' -or $actualPackageSha256 -cne $reportedPackageSha256) { return $null }
        if ($ActualSignatureStatus -cne 'Valid' -or [string]$signature.status -cne 'Valid') { return $null }
        $signerSubject = [string]$ActualSignerSubject
        $reportedSignerSubject = [string]$signature.signerSubject
        $signerThumbprint = $ActualSignerThumbprint.ToLowerInvariant()
        $reportedSignerThumbprint = ([string]$signature.signerThumbprint).ToLowerInvariant()
        $safeNamePattern = '^[\p{L}\p{N} .,_=()+\-]{1,256}$'
        if ($signerSubject -cne $reportedSignerSubject -or $signerSubject -notmatch $safeNamePattern -or $signerThumbprint -notmatch '^(?:[a-f0-9]{40}|[a-f0-9]{64})$' -or $signerThumbprint -cne $reportedSignerThumbprint) { return $null }
        $publisher = [string]$identity.publisher
        $packageVersion = [string]$identity.version
        if ($identity.name -notin @('OpenAI.Codex', 'OpenAI.ChatGPT') -or [string]$identity.architecture -cne 'x64' -or $publisher -notmatch $safeNamePattern -or $packageVersion.Length -gt 64 -or $packageVersion -notmatch '^\d+(?:\.\d+){3}$') { return $null }
        $backendVersion = [string]$Report.backendVersion
        if ($backendVersion.Length -gt 64 -or $backendVersion -notmatch '^(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$') { return $null }
        $backends = @($Report.inventory | Where-Object { $_.path -is [string] -and $_.path -ieq 'app/resources/codex.exe' })
        if ($backends.Count -ne 1) { return $null }
        $backendSha256 = ([string]$backends[0].sha256).ToLowerInvariant()
        if ($backendSha256 -notmatch '^[a-f0-9]{64}$') { return $null }
        return [ordered]@{
            signatureStatus = 'Valid'
            signerSubject = $signerSubject
            signerThumbprint = $signerThumbprint
            publisher = $publisher
            packageVersion = $packageVersion
            backendVersion = $backendVersion
            packageSha256 = $actualPackageSha256
            backendSha256 = $backendSha256
        }
    } catch { return $null }
}

function Invoke-ReleCiDesktopSubcommand {
    param(
        [Parameter(Mandatory)][ValidateSet('desktop-package-probe', 'owner-smoke', 'desktop-tools-pipe')][string]$Subcommand,
        [Parameter(Mandatory)][scriptblock]$Command,
        [string]$ReportPath,
        [string]$PackagePath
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
        $provenance = $null
        try {
            if ($PackagePath -and $env:RUNNER_TEMP -and (Test-Path -LiteralPath $PackagePath -PathType Leaf)) {
                $runnerRoot = [IO.Path]::GetFullPath($env:RUNNER_TEMP).TrimEnd('\') + '\'
                $packageFullPath = [IO.Path]::GetFullPath($PackagePath)
                if ($packageFullPath.StartsWith($runnerRoot, [StringComparison]::OrdinalIgnoreCase) -and [IO.Path]::GetExtension($packageFullPath) -ieq '.msix') {
                    $actualSignature = Get-AuthenticodeSignature -LiteralPath $packageFullPath
                    $actualPackageSha256 = (Get-FileHash -LiteralPath $packageFullPath -Algorithm SHA256).Hash.ToLowerInvariant()
                    $provenance = Get-ReleCiDesktopProvenanceRecord -Report $report -ActualPackageSha256 $actualPackageSha256 `
                        -ActualSignatureStatus ([string]$actualSignature.Status) `
                        -ActualSignerSubject ([string]$actualSignature.SignerCertificate.Subject) `
                        -ActualSignerThumbprint ([string]$actualSignature.SignerCertificate.Thumbprint)
                }
            }
        } catch { $provenance = $null }
        if ($provenance) {
            $provenanceJson = $provenance | ConvertTo-Json -Compress -Depth 3
            Write-Host ('RELE_DESKTOP_PROVENANCE=' + $provenanceJson)
            if ($env:GITHUB_OUTPUT) {
                [IO.File]::AppendAllText($env:GITHUB_OUTPUT, ('desktopProvenance=' + $provenanceJson + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
            }
        } else {
            Write-Host 'RELE_DESKTOP_PROVENANCE=unavailable'
            if ($env:GITHUB_OUTPUT) {
                [IO.File]::AppendAllText($env:GITHUB_OUTPUT, ('desktopProvenance=unavailable' + [Environment]::NewLine), [Text.UTF8Encoding]::new($false))
            }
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
