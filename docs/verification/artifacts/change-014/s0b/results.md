# CHANGE-014 S0b — isolated transport experiment

## Decision and limits

**NO-GO for automatic connection; no shipping transport selected.** A subsequent disposable-distro test demonstrated that a check can see the distro running, the distro can stop, and the following `wsl.exe --exec` wakes it. Both polling and watch use this unsafe check-then-exec pattern, so neither may automatically observe through it. The follow-up also confirmed that an isolated live watch keeps its distro running. Automatic observation remains blocked until a no-wake mechanism is demonstrated. The tested stopped-distro starts used an already-running shared WSL VM, so they are not cold-VM measurements.

The result favors **further SSE investigation**, not adoption. The watch POC covers one synthetic command creation and stream disconnect, not all durable lifecycle transitions, expiry scheduling, event-during-snapshot coalescing, robust network failure detection, or installed Windows application behavior. The 250 ms reconnect delay was chosen only to measure reconnect mechanics; it is not a proposed production retry rate. No SSE code or scheduler was added to production source.

## Method

Windows invoked `wsl.exe -d Ubuntu --exec /usr/bin/env ...` with a fixed argv, explicit isolated `C2C_STATE_DIR` and `C2C_HOME`, the verified Node 24.22.1 executable, and compiled POC CLI. The installed `/usr/local/bin/c2c --version` returned 0.2.0, but the installed app was not replaced: the measured S1a implementation and watch were compiled from the uncommitted worktree in an isolated copy. The real broker served a synthetic workspace and 13 pending command records at the beginning of the final run. Synthetic commands were requested but never approved or executed. The active user broker and profile were not stopped or changed.

The POC adds a loopback admin-token-guarded SSE route to **that copied broker process**. It registers a subscriber before emitting `ready`, and emits only `changed` after its synthetic create route has persisted the command. The watch translates validated SSE frames into versioned NDJSON. Stream EOF makes the watch exit nonzero; the Windows harness starts a new watch and takes a fresh inbox snapshot. The token stays inside WSL. The router additionally exposes synthetic create/disconnect hooks exclusively in the isolated copy; these are test instrumentation, not an application API.

Five warm snapshot processes were timed. Polling used one completion-driven loop with a 5 s interval, four snapshots and three changes approximately halfway between polls. Watch used three changes and a full S1a snapshot after each invalidation, plus a baseline snapshot. A separate watch was held for 15 s to measure its idle process cost. Timings start before Windows launches each synthetic trigger and therefore include trigger startup; they are comparable between the two paths but are not pure broker commit-to-notification latency. The reconnect timing includes that trigger and a 250 ms experimental delay. This measures a running distro, not a cold VM.

## Results

| Measurement | Result |
| --- | --- |
| Warm complete inbox process | 505–555 ms, five samples |
| Polling detection, complete snapshot | 2,956–3,006 ms, three samples |
| SSE signal / complete snapshot detection | 196–211 ms / 672–710 ms, three samples |
| Watch startup to ready | 497 ms |
| Disconnect to new ready / complete resnapshot | 881 ms / 1,344 ms, includes 250 ms experimental retry delay |
| Polling Node CPU, four snapshots | 1.780 s CPU; peak per-process RSS 120,140 KiB |
| Watch Node CPU, separate 15 s idle run | 0.452 s CPU including startup; peak RSS 122,304 KiB retained while running |
| Watch-triggered snapshots, baseline plus three changes | 1.702 s CPU total; peak per-process RSS 120,416 KiB, in addition to watch cost |

CPU is `process.cpuUsage()` for the compiled CLI process only; it excludes broker, Windows, VM and synthetic-trigger costs. Peak RSS is Linux `resourceUsage().maxRSS`, not an additive system-wide allocation. The Windows `wsl.exe` launcher used about 8.3 MB working set at one sample; the shared `VmmemWSL` working set was roughly 18 GB and changed during the run, so it cannot be attributed to this POC. The watcher remained alive for the requested 15 seconds; this does not establish WSL's ability to idle or stop while it is running.

## Stopped-distro and idle follow-up

An explicitly authorized disposable WSL 2 distro was imported from a local cached `node:24.22.1-bookworm-slim` container image. Only that distro was terminated during the controlled tests. The pre-existing Ubuntu and docker-desktop distros remained running, and the existing broker was not restarted. The test used compiled S1a and the retained synthetic SSE POC, with separate state and a non-executed synthetic workspace. No tokens were passed to Windows.

| Measurement | Result |
| --- | --- |
| Check of stopped distro without dispatch | Remained stopped; no command dispatched |
| Deliberate race | Running check passed; target was stopped; subsequent `--exec` started it |
| Start stopped distro and run `/bin/true` | 659.0, 783.9, 775.1 ms |
| Start stopped distro and run inbox with stopped broker | 1,248.5, 1,584.9, 1,342.1 ms; all returned unavailable and exit 1 |
| Natural distro stop after the last short process | Approximately 16.2 s |
| Watch and broker inside test distro | Both and the distro were alive at five samples through 25.2 s; distro remained running 10 s after watch ended while broker still ran; after broker exit it stopped naturally in 16.6 s |
| Watch alone in test distro, synthetic broker in Ubuntu | Watch and distro were alive at six samples through 30.3 s. Watch exited normally after its 35 s test deadline; test distro stopped naturally in 16.6 s while the separate broker remained running |

The separate-broker case isolates the client's lifetime effect: the watcher can keep a WSL distro running. It does **not** quantify additional idle cost when the real broker already keeps the same distro alive. The forced race was performed only on the disposable distro; it demonstrates the failure of a non-atomic precheck, not the impossibility of every alternative approach. A first lifecycle attempt hit a missing `/bin/kill` in the minimal image; the fixture script was corrected to signal only its recorded broker PID with Node and the test was rerun successfully.

The task-created broker, shared temporary state, Docker export container, imported WSL distro, VHD and temporary archives were removed after testing. The Docker image was not changed. Raw follow-up data is in [cold-measurements.json](cold-measurements.json); the `cold-*.ps1`, `idle-empty.ps1`, and `watch-alone.ps1` files retain the experiment logic and must only target a newly created disposable distro. Name and registry-path guards were added to the scripts after the measurements; they do not contribute additional runtime evidence.

## Isolation and checks

- The SSE endpoint returned HTTP 404 without its local admin token. The event stream contained only `schema_version` and `event`, never the token or request payload.
- Actual Windows invocation with a nonexistent profile returned `INBOX_UNAVAILABLE`, exit 1, rather than connecting to the isolated broker. Its nonexistent state directory was not created.
- After stopping **only the task-created broker**, Windows invocations of inbox and watch returned unavailable with exit 1. The stopped broker PID was absent, and hashes of all 23 retained state files were identical before and after those reads.
- A forced stream disconnect produced EOF and exit 1, followed by a new watch `ready` and a successful resnapshot. This is one controlled disconnect, not proof of robust reconnect under arbitrary failures.
- `/usr/bin/node` was Node 12 and failed to parse the compiled CLI. Measurements use the explicitly verified `/home/emkej/.nvm/versions/node/v24.22.1/bin/node`; neither non-interactive `PATH` nor `/usr/bin/node` was assumed. A preliminary TSX-based run included development-loader overhead and is excluded from the comparison.

## Reproducing the POC

The adjacent `poc-*.ts`, `measure.ps1`, and `instrumentation.patch` are experiment sources. In a disposable copy of the current S1a `src`, copy `poc-events.ts` into `src/broker`, `poc-watch.ts` into `src/cli`, and the host/trigger files into `src`; apply `instrumentation.patch` **to that copy only**. Copy the project `package.json` and `tsconfig.json`, provide its existing dependencies, compile with `tsc`, and create separate synthetic state, home, and workspace directories. Launch `poc-host` with explicit `C2C_STATE_DIR`, `C2C_HOME`, and `C2C_POC_TARGET`; adapt the fixed local paths in `measure.ps1` before invoking it on Windows. Stop and remove only the task-created fixture afterwards. Do not point these synthetic hooks at a live broker or profile.

Raw numeric observations are in [measurements.json](measurements.json). They are a small, single-host sample under a shared VM, not a power, cold-start, long-idle, or production-load benchmark.
