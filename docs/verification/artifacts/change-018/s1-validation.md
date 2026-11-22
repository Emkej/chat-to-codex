# CHANGE-018 S1 validation

- The local S1 implementation adds authenticated browser subscription registration and removal, owner-only bounded push state, session binding, a notification-only worker and an explicit control. Delivery is S2; no production opt-in has been deployed.
- `pnpm test`: passed, 82 files, 801 tests passed and one skipped. `pnpm build`: passed. `git diff --check`: passed.
- A local Chromium smoke at 320 × 800 showed the Off control without visible overlap or clipping, horizontal overflow, or page errors. The smoke used an isolated HTTP fixture, not the real phone or production integration.
- Independent review identified and drove fixes for revocation with corrupt state, UI reconciliation and session races, request timeout, worker activation, normalized endpoint segments and short VAPID private scalars. Focused tests cover these paths.
- Earlier full-suite attempts included a transient `EADDRINUSE` in the existing web-manager listener test; its isolated retry and the final full suite passed. An intermediate run overlapped active edits and is not used as final evidence.
- Actual production integration and Android opt-out/revocation behavior remain for S3.
