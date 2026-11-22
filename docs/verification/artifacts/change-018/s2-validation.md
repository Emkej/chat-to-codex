# CHANGE-018 S2 validation

- The broker observes its existing Inbox invalidations only while eligible subscriptions exist, establishes a silent baseline, coalesces in-flight changes and sends payload-free, five-minute-TTL messages to the validated Chrome service. It rechecks session and subscription identity before each bounded send and removes matching stale registrations on 404/410.
- `pnpm test`: passed, 83 files, 811 tests passed and one skipped. `pnpm build`: passed. `git diff --check`: passed.
- Focused tests cover silent baseline, no overlapping snapshots, invalidation during reads, burst coalescing, overflow/recovery, revoked sessions, stale provider responses, replacement races, a stalled provider response and a real isolated broker wired to a mocked sender. No push-service delivery is claimed by these automated tests.
- Independent review led to fixes for in-flight coalescing, a response that never settles, expired-session observation and stale-response deletion after re-registration. `web-push` 4.0.0 uses Node HTTPS directly and does not follow provider redirects.
- Android production-integration smoke, including opt-out and session revocation, remains S3 and has not been run.
