param([string]$Distro = 'C2C-S0B-9F237C2A', [int]$TimeoutSeconds = 75)
$ErrorActionPreference = 'Stop'
if ($Distro -ne 'C2C-S0B-9F237C2A') { throw 'This probe only permits the named disposable distro.' }
function Running {
  $lines = @(wsl.exe --list --running --quiet | ForEach-Object { ($_ -replace "`0", '').Trim() })
  if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect WSL state' }
  return $lines -contains $Distro
}
$sw = [Diagnostics.Stopwatch]::StartNew()
$initial = Running
while ((Running) -and $sw.Elapsed.TotalSeconds -lt $TimeoutSeconds) { Start-Sleep -Seconds 2 }
$stopped = -not (Running)
@{ initially_running = $initial; stopped_without_terminate = $stopped; elapsed_ms = [math]::Round($sw.Elapsed.TotalMilliseconds, 1); timeout_seconds = $TimeoutSeconds } | ConvertTo-Json -Compress
