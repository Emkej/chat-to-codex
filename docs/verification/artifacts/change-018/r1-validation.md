# CHANGE-018 R1 validation

- The client checks the session-bound endpoint and both encryption keys along with the stored VAPID public key. After a deliberate key change, the user can replace an obsolete browser subscription; an operation from an old session cannot unsubscribe a new session's browser subscription.
- `pnpm test`: passed, 83 files, 813 tests passed and one skipped. `pnpm build` and `git diff --check`: passed. Focused browser, route, session/store and broker tests also passed.
- Independent review identified and verified fixes for stale key reconciliation, unchanged endpoints with new encryption keys, and session changes during unsubscribe.
- Earlier complete-suite attempts failed intermittently in unrelated web-manager listener port reuse and write-owner lease release tests; focused retries and the final complete suite passed without changing those tests.
