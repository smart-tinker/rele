function Get-CanarySharedIndices([int]$Count, [int]$Shard) {
    if ($Count -lt 1 -or $Shard -lt 0 -or $Shard -ge 5) { throw 'Invalid shared sweep shard.' }
    for ($i = 0; $i -lt $Count; $i++) { if ($i % 5 -eq $Shard) { $i } }
}
