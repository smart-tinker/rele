function Get-SafeEngineDriverDiagnostics {
    param([object[]]$Diagnostics)
    $classes = @('AbortError', 'CodexTransportError', 'Error', 'RangeError', 'SharedCodexError', 'TimeoutError', 'TypeError')
    $codes = @('invalid-shared-profile', 'invalid-shared-target', 'shared-cli-unavailable', 'shared-cli-unverified',
        'shared-control-migration-required', 'shared-daemon-invalid', 'shared-daemon-unavailable', 'shared-desktop-conflict',
        'shared-desktop-package-invalid', 'shared-owner-unknown', 'shared-package-incomplete', 'shared-profile-mismatch')
    $sources = @('desktop-process', 'desktop-install', 'path', 'standard')
    $results = @('native-entrypoint-rejected', 'candidate-resolution-failed', 'shared-cli-unavailable',
        'shared-cli-unverified', 'shared-desktop-package-invalid')
    $discoveryResults = @('supported-version', 'unsupported-version', 'version-unconfirmed')
    $ownerExecutableOutcomes = @('timeout', 'output-limit', 'spawn-error', 'nonzero-exit', 'exit-unconfirmed', 'unsupported-version',
        'invalid-output', 'path-resolution-error', 'path-mismatch', 'other')
    $safe = [Collections.Generic.List[object]]::new()
    foreach ($diagnostic in @($Diagnostics | Select-Object -Last 4)) {
        if ($diagnostic.kind -eq 'codex-connect-error') {
            $safe.Add([ordered]@{
                kind = 'codex-connect-error'
                errorClass = if ($diagnostic.errorClass -in $classes) { [string]$diagnostic.errorClass } else { 'other' }
                errorCode = if ($diagnostic.errorCode -in $codes) { [string]$diagnostic.errorCode } else { 'other' }
            })
        } elseif ($diagnostic.kind -eq 'windows-desktop-candidates') {
            $candidates = [Collections.Generic.List[object]]::new()
            foreach ($candidate in @($diagnostic.candidates | Select-Object -First 8)) {
                if ($candidate.source -notin $sources -or $candidate.result -notin $results) { continue }
                $row = [ordered]@{ source = [string]$candidate.source }
                if ($candidate.version -is [string] -and $candidate.version.Length -le 96 -and $candidate.version -match '^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][A-Za-z0-9.-]+)?$') { $row.version = [string]$candidate.version }
                $row.result = [string]$candidate.result
                $candidates.Add($row)
            }
            $discovered = [Collections.Generic.List[object]]::new()
            foreach ($candidate in @($diagnostic.discovered | Select-Object -First 8)) {
                if ($candidate.source -notin $sources -or $candidate.result -notin $discoveryResults) { continue }
                $row = [ordered]@{ source = [string]$candidate.source }
                if ($candidate.version -is [string] -and $candidate.version.Length -le 96 -and $candidate.version -match '^[0-9]+[.][0-9]+[.][0-9]+(?:[-+][A-Za-z0-9.-]+)?$') { $row.version = [string]$candidate.version }
                $row.result = [string]$candidate.result
                $discovered.Add($row)
            }
            $truncated = $diagnostic.discoveryTruncated -is [bool] -and $diagnostic.discoveryTruncated
            $safe.Add([ordered]@{
                kind = 'windows-desktop-candidates'; candidates = $candidates.ToArray()
                discovered = $discovered.ToArray(); discoveryTruncated = $truncated
            })
        } elseif ($diagnostic.kind -is [string] -and $diagnostic.kind -ceq 'windows-desktop-selection' -and
            $diagnostic.outcome -is [string] -and $diagnostic.outcome -ceq 'candidate-resolution-start') {
            $safe.Add([ordered]@{ kind = 'windows-desktop-selection'; outcome = 'candidate-resolution-start' })
        } elseif ($diagnostic.kind -is [string] -and $diagnostic.kind -ceq 'windows-native-start' -and
            $diagnostic.phase -is [string] -and $diagnostic.phase -cin @('validation', 'profile', 'lock', 'existing-owner', 'prepare', 'register', 'task-run', 'receipt-wait') -and
            $diagnostic.reason -is [string] -and $diagnostic.reason -cin @('uncertain', 'busy', 'clients-open', 'unsupported-diagnostics')) {
            $safe.Add([ordered]@{ kind = 'windows-native-start'; phase = [string]$diagnostic.phase; reason = [string]$diagnostic.reason })
        } elseif ($diagnostic.kind -ceq 'windows-owner-start' -and $diagnostic.outcome -is [string] -and
            $diagnostic.outcome -cin @('timeout', 'output-limit', 'spawn-error', 'nonzero-exit', 'exit-unconfirmed', 'invalid-receipt', 'other')) {
            $safe.Add([ordered]@{ kind = 'windows-owner-start'; outcome = [string]$diagnostic.outcome })
        } elseif ($diagnostic.kind -ceq 'windows-owner-status' -and $diagnostic.outcome -is [string] -and
            $diagnostic.outcome -cin @('command-failed')) {
            $safe.Add([ordered]@{ kind = 'windows-owner-status'; outcome = [string]$diagnostic.outcome })
        } elseif ($diagnostic.kind -ceq 'windows-owner-readiness' -and $diagnostic.outcome -is [string] -and
            $diagnostic.outcome -cin @('listener-not-ready')) {
            $safe.Add([ordered]@{ kind = 'windows-owner-readiness'; outcome = [string]$diagnostic.outcome })
        } elseif ($diagnostic.kind -ceq 'windows-owner-executable' -and $diagnostic.outcome -is [string] -and
            $diagnostic.outcome -cin $ownerExecutableOutcomes) {
            $safe.Add([ordered]@{ kind = 'windows-owner-executable'; outcome = [string]$diagnostic.outcome })
        }
    }
    return $safe.ToArray()
}

function Get-SafeNativeStartFailure {
    param([object]$Diagnostic)
    if (-not $Diagnostic -or $Diagnostic.operation -cnotin @('start', 'restart')) { return $null }
    $exitCode = $null
    if (($Diagnostic.exitCode -is [int] -or $Diagnostic.exitCode -is [long]) -and
        [long]$Diagnostic.exitCode -ge -2147483648 -and [long]$Diagnostic.exitCode -le 4294967295) {
        $exitCode = [long]$Diagnostic.exitCode
    }
    return [ordered]@{
        operation = [string]$Diagnostic.operation
        exitCode = $exitCode
        status = if ($Diagnostic.status -cin @('uncertain', 'refused')) { [string]$Diagnostic.status } else { 'unknown' }
        reasonCode = if ($Diagnostic.reasonCode -cin @('uncertain', 'clients-open', 'unsupported-diagnostics', 'busy')) { [string]$Diagnostic.reasonCode } else { 'unknown' }
    }
}
