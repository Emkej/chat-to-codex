export const serviceWorker = `"use strict";
self.addEventListener("push", event => {
  event.waitUntil(self.registration.showNotification("C2C Manager", { body: "New request to review", icon: "/icon-192.png", tag: "c2c-requests" }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  event.waitUntil((async () => {
    const windows = await clients.matchAll({ type: "window", includeUncontrolled: true });
    const existing = windows.find(client => new URL(client.url).origin === self.location.origin);
    if (existing) { const client = await existing.navigate("/"); if (client) await client.focus(); }
    else await clients.openWindow("/");
  })());
});`;

export const pushJavascript = `"use strict";
(() => {
  const button = document.getElementById("notifications"), message = document.getElementById("notification-message");
  let active = false, generation = 0, current = null, busy = false;
  const headers = {"Content-Type":"application/json", "X-C2C-CSRF":"1"};
  const supported = () => "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
  const subscriptionKey = subscription => {
    const key = subscription?.options?.applicationServerKey;
    return key ? btoa(String.fromCharCode(...new Uint8Array(key))).split("+").join("-").split("/").join("_").replace(/=+$/, "") : null;
  };
  function show(state, explanation = "") { button.textContent = "Notifications: " + state; message.textContent = explanation; button.disabled = busy || state === "Unsupported" || state === "Blocked"; }
  async function post(path, body) {
    const controller = new AbortController(), timer = setTimeout(() => controller.abort(), 8000);
    try {
      const response = await fetch(path, {method:"POST", headers, body:JSON.stringify(body), cache:"no-store", signal:controller.signal});
      if (!response.ok) throw new Error("Unavailable");
      return response.status === 204 ? null : await response.json();
    } finally { clearTimeout(timer); }
  }
  async function refresh() {
    const version = ++generation;
    current = null;
    if (!active) return;
    button.disabled = true;
    if (!supported()) { show("Unsupported"); return; }
    if (Notification.permission === "denied") { show("Blocked", "Allow notifications in browser and Android settings."); return; }
    if (Notification.permission !== "granted") { show("Off"); return; }
    try {
      const registration = await navigator.serviceWorker.getRegistration("/");
      const subscription = registration ? await registration.pushManager.getSubscription() : null;
      if (!active || version !== generation) return;
      const result = await post("/push/status", {subscription:subscription ? subscription.toJSON() : null});
      if (!active || version !== generation) return;
      if (typeof result.registered !== "boolean" || (result.publicKey !== null && typeof result.publicKey !== "string") || (result.registered && !result.publicKey)) throw new Error("Invalid status");
      current = result.registered === true && subscriptionKey(subscription) === result.publicKey && typeof result.publicKey === "string" ? subscription : null;
      show(current ? "On" : "Off", subscription && !current ? "Tap to register this browser again." : "");
    } catch { if (active && version === generation) show("Unavailable", "Try again when the private connection is available."); }
  }
  button.addEventListener("click", async () => {
    if (!active || busy || !supported()) return;
    const version = ++generation;
    const checkSession = () => { if (!active || generation !== version) throw new Error("Session changed"); };
    busy = true; button.disabled = true;
    try {
      if (current) {
        const subscription = current;
        await post("/push/unsubscribe", {endpoint:subscription.endpoint});
        checkSession();
        if (!await subscription.unsubscribe()) throw new Error("Unsubscribe failed");
        current = null;
      } else {
        const permission = await Notification.requestPermission();
        checkSession();
        if (permission !== "granted") { busy = false; await refresh(); return; }
        const {publicKey} = await post("/push/key", {});
        checkSession();
        await navigator.serviceWorker.register("/sw.js");
        let timer;
        const registration = await Promise.race([navigator.serviceWorker.ready, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Worker unavailable")), 8000); })]).finally(() => clearTimeout(timer));
        checkSession();
        const existing = await registration.pushManager.getSubscription();
        checkSession();
        if (existing && subscriptionKey(existing) !== publicKey) {
          await post("/push/unsubscribe", {endpoint:existing.endpoint});
          checkSession();
          if (!await existing.unsubscribe()) throw new Error("Subscription replacement failed");
        }
        checkSession();
        const subscription = await registration.pushManager.subscribe({userVisibleOnly:true, applicationServerKey:publicKey});
        checkSession();
        await post("/push/subscribe", subscription.toJSON());
      }
      busy = false; await refresh();
    } catch { busy = false; if (active && generation === version) show("Unavailable", "Try again when the private connection is available."); else if (active) void refresh(); }
  });
  window.c2cPushSession = value => { active = value; void refresh(); };
})();`;
