# CHANGE-018 S0 Android POC

- 2026-11-22: On the installed Android Chrome PWA, an explicitly initiated subscription produced an HTTPS endpoint at `fcm.googleapis.com` with path prefix `/fcm/send/`. The subscription token and keys were not retained.
- A temporary same-origin notification-only service worker was served by the existing private manager. The owner authorized its temporary deployment and broker restarts; the original deployed file was restored and compared byte-for-byte. The broker was active, private root returned HTTP 200, and the temporary worker path returned 404 after restoration.
- With the PWA removed from recent apps, `web-push` returned HTTP 201 and the owner confirmed the generic system notification appeared. With Headscale/Tailscale connected, tapping it opened the Inbox.
- With Headscale/Tailscale disabled and ordinary Internet available, a second send returned HTTP 201; the owner confirmed the notification appeared and the Inbox was unavailable after tapping it. This is a point-in-time Android result, not a delivery guarantee.
- The temporary browser subscription and worker registration were removed. No subscription credentials or VAPID private key were retained. First attempt using DevTools interception alone returned 404 for the worker script; the successful run used the authorized temporary origin route.
