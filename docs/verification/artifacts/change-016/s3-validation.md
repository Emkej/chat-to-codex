# CHANGE-016 S3 desktop verification

- 2026-11-22, Windows GUI `main` commit `458f1497f2addc0300d415555c2a23ccc4482f2a`: `npm test` passed 68 tests; the history controller's focused 3 tests, `npx tsc --noEmit`, and a Vite production build into task scratch all passed.
- Compared the built UI with the committed Compact visual guide in headless Chrome at 1100×760 and 720×500 using synthetic IPC data. Screenshots were visually inspected for layout, readability, clipping and overflow. At 720×500 the page width was 720 px, with list/detail widths of 295/419 px.
- Browser interactions verified keyboard focus across Arrow/Enter/Arrow, keyboard divider resizing (451 to 471 px), failures filtering, pagination, history remaining visible with an empty filtered inbox, literal output find, context copy, and safe rendering of synthetic HTML, ANSI and bidi characters.
- Independent static review identified and verified fixes for pending-detail invalidation, asynchronous selected-detail transitions, bounded sanitized excerpts, keyboard focus and Unicode search offsets. No real user requests or installed application were used.
- Native installed Windows/WSL smoke remains S4; the browser fixture does not establish native runtime behavior.
