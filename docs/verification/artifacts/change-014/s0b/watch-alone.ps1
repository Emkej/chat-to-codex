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
$info = [Diagnostics.ProcessStartInfo]::new()
$info.FileName = "$env:WINDIR\System32\wsl.exe"
$info.Arguments = "-d $Distro --exec /usr/bin/env C2C_STATE_DIR=/mnt/wsl/c2c-s0b-9f237c2a/state C2C_HOME=/mnt/wsl/c2c-s0b-9f237c2a/home C2C_POC_METRICS=1 C2C_POC_DURATION_MS=35000 /usr/local/bin/node /root/c2c-fixture/runtime/dist/cli/index.js watch --json"
$info.UseShellExecute = $false; $info.CreateNoWindow = $true; $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true
$watch = [Diagnostics.Process]::new(); $watch.StartInfo = $info; $completed = $false
try {
  if (-not $watch.Start()) { throw 'Cannot start watch' }
  $readyTask = $watch.StandardOutput.ReadLineAsync()
  if (-not $readyTask.Wait(15000) -or -not $readyTask.Result) { throw 'No ready event' }
  $ready = $readyTask.Result | ConvertFrom-Json
  if ($ready.event -ne 'ready' -or $ready.schema_version -ne 1) { throw 'Invalid ready event' }
  $samples = @(); $sw = [Diagnostics.Stopwatch]::StartNew()
  for ($i = 0; $i -lt 6; $i++) {
    Start-Sleep -Seconds 5; $watch.Refresh()
    $samples += @{ elapsed_ms = [math]::Round($sw.Elapsed.TotalMilliseconds, 1); distro_running = (Running); watch_alive = -not $watch.HasExited }
  }
  $out = $watch.StandardOutput.ReadToEndAsync(); $err = $watch.StandardError.ReadToEndAsync()
  if (-not $watch.WaitForExit(15000) -or $watch.ExitCode -ne 0) { throw 'Watch did not finish normally' }
  $metric = ($err.GetAwaiter().GetResult().Trim() -split "`n" | Select-Object -Last 1) | ConvertFrom-Json
  $idle = & '\\wsl.localhost\Ubuntu\home\emkej\projects\worktrees\chat-to-codex\change-014-inbox\docs\verification\artifacts\change-014\s0b\idle-empty.ps1' | ConvertFrom-Json
  $completed = $true
  @{ external_fixture_broker = $true; samples = $samples; watch_exit = $watch.ExitCode; watch_cpu_us = $metric.cpu_us; watch_peak_rss_kib = $metric.max_rss_kib; after_watch = $idle } | ConvertTo-Json -Depth 6 -Compress
} finally {
  if (-not $completed -and (Running)) { wsl.exe --terminate $Distro | Out-Null }
}
