# CHANGE-017: Mobile Web Manager Redesign, Branding and Installable PWA

- **Status:** Visual repair complete locally — updated deployment and Android review pending
- **Date:** 2026-11-22
- **Repository:** `chat-to-codex` (private Web Manager)
- **Related:** CHANGE-015 (production mobile manager), CHANGE-016 (desktop-only history), SPEC-002 (patch actions), SPEC-004 (command restrictions)
- **Visual guide:** [Mobile Compact/Familiar HTML prototype](../html/c2c-web-manager-mobile.html)
- **Logo master:** `chat-to-codex-gui/src-tauri/icons/icon.svg` (existing approved Windows logo, separate repository)

## 1. Problem and outcome

The production Web Manager is functional but its light stacked UI is slow to review on a phone and inconsistent with the approved Compact/Familiar desktop design. Reject currently requires opening a request detail. Chrome standalone app installation is not configured: the current Web Manager lacks a manifest and install icons; the precise browser-specific error has not been proven.

**Goal:** One coherent mobile-first Inbox with clear actions, full-screen detail, reused branding, and Android Chrome home-screen/standalone installation. Preserve the single authoritative broker and existing private security boundary.

## 2. Verified baseline and scope

- CHANGE-015 is live on the private HTTPS/Headscale–Caddy–SSH route. `src/web-manager/assets.ts` serves static HTML/CSS/vanilla JS, paired sessions, pending list, selected exact patch diff, read-only command argv, explicit action confirmation and same-ID unknown-outcome reconciliation.
- CHANGE-015 requires successful full-detail review before enabling patch actions. **CHANGE-017 narrowly relaxes that UI gate for Reject from the Inbox only**, not Approve and not backend authorization. The exception is explicitly recorded in SPEC-002 and cross-referenced in CHANGE-015; it does not relax any broker-side guard.
- CHANGE-016 authorizes 30-day history for the **desktop**, not Web Manager. Do not use it to expose mobile history or command outputs.
- The new C2C icon is already approved in `chat-to-codex-gui`. Reuse it; do not design a different logo or modify the GUI repository.

**In scope:** compact responsive UI, fullscreen detail, quick Reject with explicit confirmation, Review & Approve with complete diff, navigation/feedback, icon/branding, installable PWA manifest and web icons, narrow tests/docs.

**Out of scope:** new framework, UI library, backend write engine, database, new auth/session model, command approve/reject, bulk actions, offline mode or service worker, background sync, web push, public hosting, new history/output endpoints, changes to desktop GUI.

The HTML is a **visual/interaction fixture**, not an implementation or an authorization contract. Its sample History area is demonstrative only: **mobile History is deferred** and must not be wired to privileged storage by this CHANGE.

## 3. UX contract

1. **Mobile Inbox:** list fills the main screen, with compact cards showing request type, summary, workspace/worktree, expiry, and relevant patch file/change totals. Pending patch cards expose **Reject** and **Review & Approve**; pending command cards expose **View details** only. Keep complete bounded count, overflow, loading, empty, offline and error states.
2. **Quick Reject:** tapping Reject on a pending patch opens a confirmation with exact action, request ID, type and target; it does not fetch or require the full diff. The confirmation must say **the diff has not been reviewed**. Cancel changes nothing. On confirmation, call the **existing** authenticated per-ID reject route exactly once; the broker revalidates current target/status/CSRF and serializes lifecycle transitions. Disable duplicate actions and fail closed on incomplete or stale data.
3. **Review & Approve:** opens a fullscreen detail that loads the complete authoritative patch diff. Keep file navigation and explicit truncation/unavailable states. **Approve stays disabled until full diff is loaded and validated**, and always requires a second explicit confirmation. A first-tap approval from the list is forbidden. Reject may also be offered in detail.
4. **Command detail:** exact indexed argv, cwd, reason, expiry and local-user privilege warning. No command mutation UI or route.
5. **Fullscreen mobile detail:** top Back/status header, one readable content scrolling region, text-safe diffs and paths, bottom action area with safe-area padding. Use regular page navigation rather than modal/drawer for long content.
6. **Android/browser navigation:** one browser history entry on entering detail, Android Back returns to the list with scroll position and filters preserved in the current session; UI Back is equivalent. Reload may reset to Inbox. No deep-link router dependency.
7. **Outcomes:** show applied/rejected/expired/stale/failed and unknown outcomes explicitly. Reuse existing one-use attempt guard and same-ID reconciliation. A lost action response must **not** trigger a repeated POST. After confirmed success return to the list without an extra Done screen.
8. **Accessibility:** real buttons, visible focus, readable contrast, large mobile touch targets, safe text rendering, no hover-only features, keyboard usability on desktop. Neither modal nor sticky footer may obscure required review data.

## 4. Branding and installable PWA

- Reuse the approved SVG source at `chat-to-codex-gui/src-tauri/icons/icon.svg`; during implementation generate suitable local web assets (favicon and 192×192, 512×512 PNGs) with adequate padding. Do not redraw or modify the Windows source. Use Compact/Familiar dark palette and green UI accent; logo itself keeps its approved symbol/colors.
- Add same-origin `manifest.webmanifest` with `name: "C2C Manager"`, `short_name: "C2C"`, stable `id`, `start_url: "/"`, `scope: "/"`, `display: "standalone"`, matching `background_color` and `theme_color`, correctly typed PNG icon entries. Supply `<link rel="manifest">`, favicon and theme-color metadata. A maskable icon is optional only when verified safe.
- Serve only through the **existing private management HTTPS origin**. Add minimal static manifest/icon routes and compatible MIME types/CSP as needed. The manifest/icons may be accessible before pairing but must reveal no request data or credentials. Keep the existing narrow public-vs-private origin separation.
- **No service worker, offline diff storage, request-data caching, background sync or install-prompt framework.** Continue no-store for authenticated responses; the website stays usable when installation is unavailable.
- Verify on a real Android Chrome instance that the private origin can be added/installed and launches in standalone mode with the intended logo. Browser-specific install wording is not guaranteed; record the actual result.

## 5. Security and architecture

- Continue using broker-owned request services, the existing separate Web Manager listener, pairing/session cookies, Host/Origin and CSRF guards, and private proxy configuration. Never expose raw credentials, patch bodies, command logs, admin token or session data in static assets/notifications or device persistent storage.
- Quick Reject is an **explicit, rejection-only exception** to CHANGE-015's full-detail UI gate; server-side identity, request ownership, pending/stale checks and exact-ID dispatch are unchanged. Do not silently bypass client/server invariants to implement it; report blockers if the existing route cannot safely accept it.
- No remote command actions: SPEC-004 remains authoritative. No 30-day mobile History until separately authorized; preserve CHANGE-016 ownership.
- Retain existing polling/refresh and uncertainty handling. No second event channel, additional process or new API authorization surface.

## 6. Implementation slices and verification

**Owner outcome:** A secure, compact mobile Inbox with reviewed approval, confirmed quick rejection, and installable branding.

**Execution:** `/home/emkej/projects/chat-to-codex`, `main`, starting HEAD `78b1370cb95fe6e994ac807ef1c93fdf7afe6df2`; continuation runs 0, compactions 0, failed validations 3 (two UI iterations repaired; tracker flags unclaimed workflow metadata), owner decisions 0. Dirty-path tracker: `/home/emkej/.codex/workflows/scripts/track_dirty_paths.py`; manifest: `docs/verification/artifacts/change-017/task-ownership.json`. Baseline: Node 24.22.1, pnpm 11.24.0; focused UI, app and action tests passed (38 tests). Android installation remains a required real-device gate.

**Ledger:** S1 Completed; S2 Completed; S3 Completed; S1R Completed; S4 Blocked. The owner confirmed Android installation, standalone display and the intended icon on 2026-11-22, but reported the original design did not match the visual guide. S1R repairs the Inbox and detail presentation while retaining the security and History boundaries. The updated UI was visually inspected at 320, 390 and 1024 px; browser filter and Back checks passed. `pnpm build` and `pnpm test` passed (777 tests, one explicitly skipped WSL integration test); one earlier full run failed a listener port collision, and the focused retry passed. See [local validation](../verification/artifacts/change-017/local-validation.md) and the [Inbox](../verification/artifacts/change-017/visual-inbox.png) and [detail](../verification/artifacts/change-017/visual-detail.png) captures. Revision `da6ba50` remains deployed; updated deployment requires separate authorization and visual review on the owner's device. See [production rollout evidence](../verification/artifacts/change-017/production-rollout.md).

1. **S1 — Mobile UI:** Rework only the existing static HTML/CSS/JS to the Compact/Familiar Inbox and fullscreen detail. Keep pairing, logout, command detail and uncertain-outcome flows intact.
2. **S2 — Quick Reject:** Add list confirmation, backend-safe existing dispatch, and regression tests for pending/stale/expired/unauthorized/duplicate/unknown-outcome states. Full diff remains mandatory for Approve.
3. **S3 — Brand/PWA:** Generate web icon variants from approved SVG, add manifest/routes/metadata, respect private origin and API cache/CSP rules, no service worker.
4. **S4 — Docs and smoke:** Update operator documentation to match delivered behavior, keeping the SPEC-002 and CHANGE-015 rejection-only amendment intact; run focused tests and smoke on Android Chrome (browser and installed standalone). Do not change the Windows repo or commit/deploy unrelated work.

## 7. Acceptance criteria

| ID | Verification |
| --- | --- |
| A1 | Mobile Inbox matches Compact/Familiar; patch cards show Reject and Review & Approve; command cards only View details. Desktop browser remains usable. |
| A2 | List Reject is explicitly confirmed with exact ID/target and unreviewed-diff warning; pending revalidation/CSRF/attempt guard are retained; cancel cannot dispatch. |
| A3 | Approve requires complete authoritative diff and a separate confirmation; incomplete/failed detail blocks it; no mobile command actions. |
| A4 | Android Back, UI Back, selection/filters/scroll and focus work without unintended approval or accidental logout. |
| A5 | Stale/expired/unknown outcomes fail closed; reconciliation never silently repeats a mutation. |
| A6 | Reused approved logo and required PWA manifest/icons are present on private HTTPS; Android installation and standalone launch are actually verified. |
| A7 | No service worker/offline sensitive data, widened public routes, new remote history/output exposure or session-auth regression. |
| A8 | Existing CHANGE-015 regressions, targeted frontend/PWA checks and one real Android smoke establish the delivered behavior. |

## 8. Handoff

The canonical implementation requirements are in this CHANGE. The accompanying `docs/html/c2c-web-manager-mobile.html` is the approved **visual guide**, not a template to copy backend behavior from. Implementation belongs to the Web Manager in `chat-to-codex`; read the SVG from the separate GUI repo but do not alter that repo.

This contract-alignment patch changes documentation only; it does not implement or deploy the feature. Subsequent implementation is authorized within the scope and acceptance criteria of CHANGE-017. Preserve unrelated work; do not modify the separate Windows GUI repository.
