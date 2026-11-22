param([string]$Distro = 'C2C-S0B-9F237C2A')
$ErrorActionPreference = 'Stop'
if ($Distro -ne 'C2C-S0B-9F237C2A') { throw 'This probe only permits the named disposable distro.' }
$expected = Join-Path (Join-Path $env:TEMP 'c2c-s0b-9f237c2a') 'distro'
$entries = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' | ForEach-Object { $v = Get-ItemProperty $_.PSPath; if ($v.DistributionName -eq $Distro) { $v } })
if ($entries.Count -ne 1 -or $entries[0].BasePath -ne $expected) { throw 'Disposable distro identity mismatch.' }
function Running {
  $lines = @(wsl.exe --list --running --quiet | ForEach-Object { ($_ -replace "`0", '').Trim() })
  if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect WSL state' }
  return $lines -contains $Distro
}
function Stop-Target {
  if (Running) {
    wsl.exe --terminate $Distro | Out-Null
    if ($LASTEXITCODE -ne 0) { throw 'Cannot stop isolated target' }
  }
  if (Running) { throw 'Isolated target still running' }
}
function Start-Probe {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  wsl.exe -d $Distro --exec /bin/true
  if ($LASTEXITCODE -ne 0) { throw 'Isolated exec failed' }
  $sw.Stop()
  return [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
}
Stop-Target
$before = Running
$wouldExec = Running
if ($wouldExec) { throw 'Expected stopped target for no-wake guard' }
$afterGuard = Running
if ($afterGuard) { throw 'No-op state check woke target' }
$cold = @()
for ($i = 0; $i -lt 3; $i++) {
  Stop-Target; $cold += Start-Probe
  if (-not (Running)) { throw 'Expected running target after exec' }
}
$passedPrecheck = Running
Stop-Target
$runningBeforeExec = Running
$raceExec = Start-Probe
$runningAfterExec = Running
if (-not $passedPrecheck -or $runningBeforeExec -or -not $runningAfterExec) { throw 'Race setup did not match the required states' }
@{ guard_before = $before; guard_dispatched = $wouldExec; guard_after = $afterGuard; stopped_distro_exec_ms = $cold; race_precheck_running = $passedPrecheck; race_stopped_before_exec = -not $runningBeforeExec; race_exec_ms = $raceExec; race_running_after_exec = $runningAfterExec } | ConvertTo-Json -Compress
