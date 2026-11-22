$ErrorActionPreference = 'Stop'
$base = '/home/emkej/projects/worktrees/chat-to-codex/change-014-inbox/work/change-014-s0b'
$runtime = "$base/runtime"
$entry = "$runtime/dist/cli/index.js"
$trigger = "$runtime/dist/poc-trigger.js"
$node = '/home/emkej/.nvm/versions/node/v24.22.1/bin/node'
$wsl = "$env:WINDIR\System32\wsl.exe"
$common = "-d Ubuntu --exec /usr/bin/env C2C_STATE_DIR=$base/state C2C_HOME=$base/home C2C_POC_METRICS=1"
function Start-JobProcess([string]$tail) {
  $info = [System.Diagnostics.ProcessStartInfo]::new()
  $info.FileName = $wsl; $info.Arguments = "$common $tail"
  $info.UseShellExecute = $false; $info.CreateNoWindow = $true
  $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
  $p = [System.Diagnostics.Process]::new(); $p.StartInfo = $info
  if (-not $p.Start()) { throw 'Process failed to start' }
  return $p
}
function Wait-JobProcess($p, [int]$timeout = 15000) {
  $stdout = $p.StandardOutput.ReadToEndAsync(); $stderr = $p.StandardError.ReadToEndAsync()
  if (-not $p.WaitForExit($timeout)) { $p.Kill(); throw 'Process timed out' }
  return @{ exit = $p.ExitCode; stdout = $stdout.GetAwaiter().GetResult(); stderr = $stderr.GetAwaiter().GetResult() }
}
function Snapshot {
  $sw = [Diagnostics.Stopwatch]::StartNew()
  $p = Start-JobProcess "$node $entry inbox --json"
  $r = Wait-JobProcess $p; $sw.Stop()
  if ($r.exit -ne 0) { throw "Snapshot failed: $($r.stderr) $($r.stdout)" }
  $body = $r.stdout | ConvertFrom-Json
  if ($body.schema_version -ne 1 -or $body.state -ne 'ok') { throw 'Bad snapshot' }
  $metric = ($r.stderr.Trim() -split "`n" | Select-Object -Last 1) | ConvertFrom-Json
  return @{ elapsed_ms = [math]::Round($sw.Elapsed.TotalMilliseconds, 1); count = $body.total_pending; cpu_us = $metric.cpu_us; max_rss_kib = $metric.max_rss_kib }
}
function Trigger([string]$action) {
  $p = Start-JobProcess "$node $trigger $action"
  $r = Wait-JobProcess $p
  if ($r.exit -ne 0 -or -not (($r.stdout | ConvertFrom-Json).ok)) { throw "Trigger failed: $($r.stderr)" }
}
function Read-Event($p, [string]$expected, $sw) {
  $task = $p.StandardOutput.ReadLineAsync()
  if (-not $task.Wait(10000)) { throw "Watch timed out waiting for $expected" }
  $elapsed = [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
  $event = $task.Result | ConvertFrom-Json
  if ($event.schema_version -ne 1 -or $event.event -ne $expected -or @($event.PSObject.Properties).Count -ne 2) { throw "Unexpected event: $($task.Result)" }
  return $elapsed
}
function VmSample {
  return @(Get-Process -Name 'VmmemWSL','vmmem' -ErrorAction SilentlyContinue | ForEach-Object { @{ process = $_.ProcessName; working_set_bytes = $_.WorkingSet64; cpu_s = $_.CPU } })
}
$result = @{ wsl_distro = 'Ubuntu'; installed_cli = '/usr/local/bin/c2c'; poc_cli = "$node $entry"; polling_interval_ms = 5000; vm_before = @(VmSample) }
$warm = @(); for ($i = 0; $i -lt 5; $i++) { $warm += Snapshot }
$result.warm_snapshots = $warm
$poll = @(); $before = Snapshot; $pollCpu = $before.cpu_us; $pollRss = $before.max_rss_kib
for ($i = 0; $i -lt 3; $i++) {
  Start-Sleep -Milliseconds 2500
  $sw = [Diagnostics.Stopwatch]::StartNew(); Trigger 'change'
  $remaining = 2500 - [int]$sw.ElapsedMilliseconds
  if ($remaining -gt 0) { Start-Sleep -Milliseconds $remaining }
  do {
    $after = Snapshot; $pollCpu += $after.cpu_us; $pollRss = [math]::Max($pollRss, $after.max_rss_kib)
    if ($after.count -le $before.count) { Start-Sleep -Milliseconds 5000 }
  } while ($after.count -le $before.count -and $sw.ElapsedMilliseconds -lt 16000)
  if ($after.count -le $before.count) { throw 'Polling did not detect change' }
  $poll += [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
  $before = $after
}
$result.polling = @{ detection_ms = $poll; cli_cpu_us = $pollCpu; cli_peak_rss_kib = $pollRss; snapshot_count = 4 }
$sw = [Diagnostics.Stopwatch]::StartNew()
$watch = Start-JobProcess "C2C_POC_DURATION_MS=15000 $node $entry watch --json"
$ready = Read-Event $watch 'ready' $sw
$watchSnapshot = Snapshot; $watchSnapshotCpu = $watchSnapshot.cpu_us; $watchSnapshotRss = $watchSnapshot.max_rss_kib
$watchEvents = @(); $watchComplete = @()
for ($i = 0; $i -lt 3; $i++) {
  $sw.Restart(); $pending = $watch.StandardOutput.ReadLineAsync()
  $triggerProcess = Start-JobProcess "$node $trigger change"
  if (-not $pending.Wait(10000)) { throw 'Watch change timed out' }
  $watchEvents += [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
  $event = $pending.Result | ConvertFrom-Json
  if ($event.event -ne 'changed' -or $event.schema_version -ne 1 -or @($event.PSObject.Properties).Count -ne 2) { throw 'Invalid change event' }
  $triggerResult = Wait-JobProcess $triggerProcess
  if ($triggerResult.exit -ne 0) { throw 'Trigger failed' }
  $after = Snapshot
  if ($after.count -le $watchSnapshot.count) { throw 'Watch snapshot missed the change' }
  $watchSnapshot = $after; $watchSnapshotCpu += $after.cpu_us; $watchSnapshotRss = [math]::Max($watchSnapshotRss, $after.max_rss_kib)
  $watchComplete += [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
}
$sw.Restart(); $next = $watch.StandardOutput.ReadLineAsync(); Trigger 'disconnect'
if (-not $next.Wait(10000) -or $null -ne $next.Result) { throw 'Missing disconnect EOF' }
$firstErr = $watch.StandardError.ReadToEndAsync()
if (-not $watch.WaitForExit(10000) -or $watch.ExitCode -ne 1) { throw 'Disconnect was not reported as failure' }
Start-Sleep -Milliseconds 250
$idleWatch = Start-JobProcess "C2C_POC_DURATION_MS=15000 $node $entry watch --json"
$reconnect = Read-Event $idleWatch 'ready' $sw
$resync = Snapshot; $reconnectSnapshot = [math]::Round($sw.Elapsed.TotalMilliseconds, 1)
$wsRss = $idleWatch.WorkingSet64; $wsCpu = $idleWatch.TotalProcessorTime.TotalMilliseconds
$out = $idleWatch.StandardOutput.ReadToEndAsync(); $err = $idleWatch.StandardError.ReadToEndAsync()
if (-not $idleWatch.WaitForExit(20000)) { $idleWatch.Kill(); throw 'Watch did not exit' }
$watchMetric = ($err.GetAwaiter().GetResult().Trim() -split "`n" | Select-Object -Last 1) | ConvertFrom-Json
$result.watch = @{ ready_ms = $ready; signal_detection_ms = $watchEvents; complete_snapshot_detection_ms = $watchComplete; change_snapshot_cpu_us = $watchSnapshotCpu; change_snapshot_peak_rss_kib = $watchSnapshotRss; reconnect_ready_ms = $reconnect; reconnect_snapshot_ms = $reconnectSnapshot; reconnect_test_delay_ms = 250; disconnect_exit_code = $watch.ExitCode; duration_ms = 15000; cli_cpu_us = $watchMetric.cpu_us; cli_peak_rss_kib = $watchMetric.max_rss_kib; windows_wsl_working_set_bytes = $wsRss; windows_wsl_cpu_ms = $wsCpu; exit_code = $idleWatch.ExitCode }
$result.vm_after = @(VmSample)
$result | ConvertTo-Json -Depth 8 -Compress
