# ADR: Bounded desktop reconciliation stream

Status: Accepted for implementation, 2026-11-22.

## Context

The desktop checks tracked command receipts individually through the existing identity-verified CLI. At the 100-ID tracking limit repeated WSL and CLI startup dominates the measured synthetic pass. The broker remains authoritative, and watch invalidations can arrive while a pass is in flight.

## Decision

Add a narrow, versioned, read-only CLI batch operation for 1–100 unique command IDs and the expected installation. It uses the existing same-ID observation and its validation; the broker API is unchanged. Each bounded NDJSON record carries exactly one requested ID and its status or unavailable/not-found result. A pending result includes its expiry. Do not send tokens, command arguments, or output in records. Emit results progressively; failure or cancellation leaves unobserved IDs unavailable. Do not retry actions or infer terminal outcomes.

The GUI uses one existing shared read slot for the batch, and the CLI performs one same-ID observation at a time so an interactive read can use the other slot. The desktop validates every line and exact ID before applying tracking or notification effects. Bound line size, process duration and stderr, cancel on connection epoch change, and retain tracked IDs without a confirmed result. The existing watch invalidation coalescing and notification-before-removal semantics remain authoritative.

## Consequences

This reduces process starts without a second broker owner or new service. It serializes batch reads to preserve the global two-read bound and interactive access; slow IDs can delay later IDs. Existing CLI installations without the batch command report results unavailable until the backend and GUI versions are updated together; no silent fallback or broker start is introduced. An isolated production-path measurement and failure-path tests are required before release.
