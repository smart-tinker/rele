function Invoke-ReleCiDesktopSubcommand {
    param(
        [Parameter(Mandatory)][ValidateSet('desktop-package-probe', 'owner-smoke', 'desktop-tools-pipe')][string]$Subcommand,
        [Parameter(Mandatory)][scriptblock]$Command
    )

    try {
        $global:LASTEXITCODE = 0
        & $Command *> $null
        if ($null -eq $global:LASTEXITCODE) { return 0 }
        return [int]$global:LASTEXITCODE
    } catch {
        return 1
    }
}
