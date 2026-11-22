# ADR: Direct actions from desktop notifications

Status: Accepted by user, 2026-11-21. Applies to CHANGE-014.

## Context

The desktop previously required a full diff or literal command review in the window before approval or rejection. The user explicitly selected direct actions from notification buttons, accepting that the notification does not show those details.

## Decision

A click on Approve or Reject is the explicit per-request confirmation and is handled only by the native notification callback. The callback binds the exact validated request ID and installation captured when the notification was created. It uses the same in-flight exclusion, broker action, command tracking, outcome classification and reconciliation as window actions. The broker remains authoritative for expiry, stale content and action validity. Unknown outcomes are never retried automatically. Command approval persists the ID before dispatch and respects legacy tracking and capacity checks. Clicking the notification body opens the request without taking action.

Notifications are actionable only while the app instance that issued them remains running. Stale notifications, disconnected or mismatched installations, duplicate actions and unrecognized activation arguments fail closed. Notifications do not contain patch contents, command arguments or tokens.

## Consequences

The user can approve or reject without viewing the request content. This is a deliberate change in risk, not evidence that the request was reviewed. Existing broker safeguards and explicit confirmation remain, but cannot substitute for human content review. Result visibility and Windows activation must be tested with the installed application and an isolated broker before release.
