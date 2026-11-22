# CHANGE-017 local validation

- Starting revision: `78b1370cb95fe6e994ac807ef1c93fdf7afe6df2`; implementation through `bb609f8` on `main`.
- `pnpm build`: passed; `pnpm test`: passed, 78 files and 773 tests.
- Focused UI, app, actions, broker, observation, listener and sessions checks passed during S1–S3. Two intermediate UI runs failed and passed after corrections.
- An isolated loopback fixture rendered the Inbox and detail in headless Chrome at a 390 px emulated viewport. Both screenshots were visually inspected; the detail had a 390 px document width and browser Back restored the Inbox. This does not establish real Android, HTTPS routing, standalone installation, or production behavior.
- The PNGs were generated from `/mnt/j/projects/chat-to-codex-gui/src-tauri/icons/icon.svg` at 192 and 512 pixels, visually inspected, and checked for PNG signature and dimensions in app tests.
- At the time of the local check, `adb` was unavailable and Android installation and standalone launch had not yet been verified. The owner subsequently confirmed both; see [production rollout](production-rollout.md).
- The owner authorized inclusion of the pre-existing CHANGE-015 and SPEC-002 rejection-only amendments on 2026-11-22.
- Following the owner's visual feedback, the Inbox and detail were revised and visually inspected using synthetic data in isolated Chrome at 320, 390 and 1024 px. The 390 px [Inbox](visual-inbox.png) and [detail](visual-detail.png) captures retain the reviewed appearance. Command filtering, the absence of command mutation controls and browser Back were checked in the fixture; document widths matched viewport widths.
- The subsequent `pnpm build` passed and `pnpm test` passed with 777 tests and one explicitly skipped WSL-only integration test. A preceding full run failed `web-manager-listener.test.ts` on `EADDRINUSE`; its focused retry and the subsequent full run passed.
