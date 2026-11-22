param([string]$Distro = 'C2C-S0B-9F237C2A')
$ErrorActionPreference = 'Stop'
if ($Distro -ne 'C2C-S0B-9F237C2A') { throw 'This probe only permits the named disposable distro.' }
$expected = Join-Path (Join-Path $env:TEMP 'c2c-s0b-9f237c2a') 'distro'
$entries = @(Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Lxss' | ForEach-Object { $v = Get-ItemProperty $_.PSPath; if ($v.DistributionName -eq $Distro) { $v } })
if ($entries.Count -ne 1 -or $entries[0].BasePath -ne $expected) { throw 'Disposable distro identity mismatch.' }
$wsl = "$env:WINDIR\System32\wsl.exe"
$common = "-d $Distro --exec /usr/bin/env C2C_STATE_DIR=/root/c2c-fixture/state C2C_HOME=/root/c2c-fixture/home C2C_POC_TARGET=/root/c2c-fixture/target C2C_POC_METRICS=1"
$entry = '/root/c2c-fixture/runtime/dist/cli/index.js'
function Start-Wsl([string]$tail) {
  $info = [Diagnostics.ProcessStartInfo]::new(); $info.FileName = $wsl; $info.Arguments = "$common $tail"
  $info.UseShellExecute = $false; $info.CreateNoWindow = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  $p = [Diagnostics.Process]::new(); $p.StartInfo = $info
  if (-not $p.Start()) { throw 'Cannot start isolated command' }
  return $p
}
function Read-Line($p, [int]$timeout = 15000) {
  $task = $p.StandardOutput.ReadLineAsync()
  if (-not $task.Wait($timeout) -or $null -eq $task.Result) { throw 'Expected line was not received' }
  return $task.Result
}
function Running {
  $lines = @(wsl.exe --list --running --quiet | ForEach-Object { ($_ -replace "`0", '').Trim() })
  if ($LASTEXITCODE -ne 0) { throw 'Cannot inspect WSL state' }
  return $lines -contains $Distro
}
function Stop-Target {
  if (Running) { wsl.exe --terminate $Distro | Out-Null; if ($LASTEXITCODE -ne 0) { throw 'Cannot terminate isolated distro' } }
  if (Running) { throw 'Target still running' }
}
function Wait-ProcessResult($p, [int]$timeout = 15000) {
  $out = $p.StandardOutput.ReadToEndAsync(); $err = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($timeout)) { throw 'Process timed out' }
  return @{ exit = $p.ExitCode; stdout = $out.GetAwaiter().GetResult(); stderr = $err.GetAwaiter().GetResult() }
}
$broker = $null; $watch = $null; $completed = $false
try {
  $cold = @()
  for ($i = 0; $i -lt 3; $i++) {
    Stop-Target; $sw = [Diagnostics.Stopwatch]::StartNew()
    $p = Start-Wsl "/usr/local/bin/node $entry inbox --json"; $r = Wait-ProcessResult $p; $sw.Stop()
    $body = $r.stdout | ConvertFrom-Json
    if ($r.exit -ne 1 -or $body.state -ne 'unavailable' -or $body.error -ne 'INBOX_UNAVAILABLE') { throw 'Stopped broker did not fail closed' }
    $cold += [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
  }
  $broker = Start-Wsl '/usr/local/bin/node /root/c2c-fixture/runtime/dist/poc-host.js'
  $hostInfo = (Read-Line $broker) | ConvertFrom-Json
  if (-not $hostInfo.ready -or $hostInfo.pid -le 0) { throw 'Isolated broker did not start' }
  $p = Start-Wsl "/usr/local/bin/node $entry inbox --json"; $snapshot = Wait-ProcessResult $p
  if ($snapshot.exit -ne 0 -or ($snapshot.stdout | ConvertFrom-Json).state -ne 'ok') { throw 'Fixture snapshot failed' }
  $watch = Start-Wsl "C2C_POC_DURATION_MS=30000 /usr/local/bin/node $entry watch --json"
  $ready = (Read-Line $watch) | ConvertFrom-Json
  if ($ready.event -ne 'ready' -or $ready.schema_version -ne 1) { throw 'Watch ready missing' }
  $samples = @(); $sw = [Diagnostics.Stopwatch]::StartNew()
  for ($i = 0; $i -lt 5; $i++) {
    Start-Sleep -Seconds 5; $watch.Refresh(); $broker.Refresh()
    $samples += @{ elapsed_ms = [math]::Round($sw.Elapsed.TotalMilliseconds, 1); distro_running = (Running); watch_alive = -not $watch.HasExited; broker_alive = -not $broker.HasExited }
  }
  $watchOut = $watch.StandardOutput.ReadToEndAsync(); $watchErr = $watch.StandardError.ReadToEndAsync()
  if (-not $watch.WaitForExit(15000)) { throw 'Watch did not stop at its deadline' }
  $watchMetrics = ($watchErr.GetAwaiter().GetResult().Trim() -split "`n" | Select-Object -Last 1) | ConvertFrom-Json
  Start-Sleep -Seconds 10; $broker.Refresh(); $afterWatch = @{ distro_running = (Running); broker_alive = -not $broker.HasExited }
  if ($broker.HasExited) { throw 'Fixture broker exited unexpectedly' }
  wsl.exe -d $Distro --exec /usr/local/bin/node -e 'process.kill(Number(process.argv[1]),15)' ([string]$hostInfo.pid)
  if ($LASTEXITCODE -ne 0 -or -not $broker.WaitForExit(15000)) { throw 'Unable to stop task-owned broker' }
  $idle = & '\\wsl.localhost\Ubuntu\home\emkej\projects\worktrees\chat-to-codex\change-014-inbox\docs\verification\artifacts\change-014\s0b\idle-empty.ps1' | ConvertFrom-Json
  $completed = $true
  @{ cold_inbox_unavailable_ms = $cold; idle_watch_samples = $samples; watch_exit = $watch.ExitCode; watch_cpu_us = $watchMetrics.cpu_us; watch_peak_rss_kib = $watchMetrics.max_rss_kib; ten_seconds_after_watch = $afterWatch; broker_exit = $broker.ExitCode; idle_after_broker_exit = $idle } | ConvertTo-Json -Depth 7 -Compress
} finally {
  if (-not $completed) { Stop-Target }
}
