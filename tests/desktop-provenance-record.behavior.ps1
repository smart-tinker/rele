Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot '..\scripts\windows\ci-desktop-subcommand.ps1')

function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw $Message }
}
function Assert-Null($Value, [string]$Message) {
    if ($null -ne $Value) { throw $Message }
}
function New-ProvenanceFixture {
    return [ordered]@{
        result = 'passed'; nativeGatePrepared = $true
        package = [ordered]@{
            sha256 = ('a' * 64)
            signature = [ordered]@{ status = 'Valid'; signerSubject = 'CN=OpenAI, O=OpenAI, C=US'; signerThumbprint = ('c' * 40) }
            identity = [ordered]@{ name = 'OpenAI.Codex'; architecture = 'x64'; publisher = 'CN=OpenAI, O=OpenAI, C=US'; version = '1.2.3.4' }
        }
        backendVersion = '0.180.0-alpha.5.1'
        inventory = @([ordered]@{ path = 'app/resources/codex.exe'; sha256 = ('b' * 64) })
    }
}
function Get-FixtureRecord($Report, [string]$PackageSha256 = ('a' * 64), [string]$SignatureStatus = 'Valid',
    [string]$SignerSubject = 'CN=OpenAI, O=OpenAI, C=US', [string]$SignerThumbprint = ('c' * 40)) {
    return Get-ReleCiDesktopProvenanceRecord -Report $Report -ActualPackageSha256 $PackageSha256 `
        -ActualSignatureStatus $SignatureStatus -ActualSignerSubject $SignerSubject -ActualSignerThumbprint $SignerThumbprint
}

$record = Get-FixtureRecord (New-ProvenanceFixture)
Assert-True ($null -ne $record) 'A complete verified tuple must produce a record.'
Assert-True ($record.signatureStatus -ceq 'Valid') 'Record must retain the verified signature status.'
Assert-True ($record.publisher -ceq 'CN=OpenAI, O=OpenAI, C=US') 'Record must retain the manifest publisher.'
Assert-True ($record.packageVersion -ceq '1.2.3.4') 'Record must retain the exact package version.'
Assert-True ($record.backendVersion -ceq '0.180.0-alpha.5.1') 'Record must retain the exact backend version.'
Assert-True ($record.backendSha256 -ceq ('b' * 64)) 'Record must retain the unique backend SHA-256.'
Assert-True ($record.packageSha256 -ceq ('a' * 64)) 'Record must retain the verified package SHA-256.'
Assert-True (@($record.Keys | Where-Object { $_ -in @('path', 'packagePath', 'reportPath', 'inventory') }).Count -eq 0) 'Record must not expose paths or the full inventory.'

$bad = New-ProvenanceFixture; $bad.result = 'failed'
Assert-Null (Get-FixtureRecord $bad) 'A failed report must not produce a provenance record.'
$bad = New-ProvenanceFixture; $bad.package.sha256 = ('d' * 64)
Assert-Null (Get-FixtureRecord $bad) 'A report for different package bytes must not produce a record.'
$bad = New-ProvenanceFixture; $bad.package.signature.status = 'NotSigned'
Assert-Null (Get-FixtureRecord $bad) 'An invalid package signature must not produce a record.'
Assert-Null (Get-FixtureRecord (New-ProvenanceFixture) -PackageSha256 ('d' * 64)) 'A different actual package hash must not produce a record.'
Assert-Null (Get-FixtureRecord (New-ProvenanceFixture) -SignatureStatus 'NotSigned') 'An actual invalid signature must not produce a record.'
Assert-Null (Get-FixtureRecord (New-ProvenanceFixture) -SignerSubject 'CN=Other') 'A mismatched signer must not produce a record.'
$bad = New-ProvenanceFixture; $bad.package.identity.publisher = "OpenAI`nRELE_DESKTOP_PROVENANCE=forged"
Assert-Null (Get-FixtureRecord $bad) 'A publisher with line controls must not be emitted.'
$bad = New-ProvenanceFixture; $bad.package.identity.version = '1.2.3'
Assert-Null (Get-FixtureRecord $bad) 'A malformed package version must not be emitted.'
$bad = New-ProvenanceFixture; $bad.backendVersion = "0.180.0`nforged"
Assert-Null (Get-FixtureRecord $bad) 'A malformed backend version must not be emitted.'
$bad = New-ProvenanceFixture; $bad.inventory = @()
Assert-Null (Get-FixtureRecord $bad) 'A missing backend must not produce a record.'
$bad = New-ProvenanceFixture; $bad.inventory += [ordered]@{ path = 'app/resources/codex.exe'; sha256 = ('d' * 64) }
Assert-Null (Get-FixtureRecord $bad) 'Ambiguous backend rows must not produce a record.'
$bad = New-ProvenanceFixture; $bad.inventory[0].sha256 = 'not-a-digest'
Assert-Null (Get-FixtureRecord $bad) 'A malformed backend SHA-256 must not be emitted.'

$hadRunnerTemp = Test-Path Env:RUNNER_TEMP
$hadGithubOutput = Test-Path Env:GITHUB_OUTPUT
$previousRunnerTemp = $env:RUNNER_TEMP
$previousGithubOutput = $env:GITHUB_OUTPUT
$provenanceRoot = Join-Path ([IO.Path]::GetTempPath()) ('rele-desktop-provenance-' + [Guid]::NewGuid().ToString('N'))
try {
    [IO.Directory]::CreateDirectory($provenanceRoot) | Out-Null
    $downloads = Join-Path $provenanceRoot 'downloads'
    [IO.Directory]::CreateDirectory($downloads) | Out-Null
    $packagePath = Join-Path $downloads 'ChatGPT-x64.msix'
    $reportPath = Join-Path $provenanceRoot 'desktop-package-inventory.json'
    $outputPath = Join-Path $provenanceRoot 'github-output.txt'
    [IO.File]::WriteAllText($packagePath, 'synthetic signed package bytes')
    $probeReport = New-ProvenanceFixture
    $probeReport.backendExecuted = $false
    $probeReport.backendExitCode = 0
    [IO.File]::WriteAllText($reportPath, ($probeReport | ConvertTo-Json -Depth 6))
    [IO.File]::WriteAllText($outputPath, '')
    $env:RUNNER_TEMP = $provenanceRoot
    $env:GITHUB_OUTPUT = $outputPath
    function Get-AuthenticodeSignature {
        param([string]$LiteralPath)
        return [pscustomobject]@{
            Status = 'Valid'
            SignerCertificate = [pscustomobject]@{ Subject = 'CN=OpenAI, O=OpenAI, C=US'; Thumbprint = ('c' * 40) }
        }
    }
    function Get-FileHash {
        param([string]$LiteralPath, [string]$Algorithm)
        return [pscustomobject]@{ Hash = ('a' * 64) }
    }
    $exitCode = Invoke-ReleCiDesktopSubcommand -Subcommand 'desktop-package-probe' -ReportPath $reportPath -PackagePath $packagePath -Command {
        $global:LASTEXITCODE = 0
    }
    Assert-True ($exitCode -eq 0) 'A verified probe must finish successfully.'
    $output = Get-Content -LiteralPath $outputPath -Raw
    Assert-True ($output.StartsWith('desktopProvenance=')) 'The verified tuple must be passed through GITHUB_OUTPUT.'
    $gateRecord = $output.Substring('desktopProvenance='.Length).Trim() | ConvertFrom-Json
    Assert-True ($gateRecord.backendSha256 -ceq ('b' * 64)) 'The emitted tuple must retain the verified backend digest.'
    Assert-True ($gateRecord.packageSha256 -ceq ('a' * 64)) 'The emitted tuple must retain the verified package digest.'
} finally {
    if ($hadRunnerTemp) { $env:RUNNER_TEMP = $previousRunnerTemp } else { Remove-Item Env:RUNNER_TEMP -ErrorAction SilentlyContinue }
    if ($hadGithubOutput) { $env:GITHUB_OUTPUT = $previousGithubOutput } else { Remove-Item Env:GITHUB_OUTPUT -ErrorAction SilentlyContinue }
    if (Test-Path -LiteralPath $provenanceRoot) { Remove-Item -LiteralPath $provenanceRoot -Recurse -Force }
}

Write-Output 'DESKTOP_PROVENANCE_RECORD_TEST=passed'
