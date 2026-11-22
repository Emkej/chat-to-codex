import vm from "node:vm";
import { describe, expect, it, vi } from "vitest";
import { pushJavascript, serviceWorker } from "../src/web-manager/push-assets.js";

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

function setup(options: { permission?: string; registered?: boolean; available?: boolean; statusWait?: Promise<void>; readyWait?: Promise<void>; unsubscribeWait?: Promise<void>; rotated?: boolean } = {}) {
  const button = { textContent: "", disabled: false, listener: () => {}, addEventListener(_name: string, fn: () => void) { this.listener = fn; } };
  const message = { textContent: "" };
  const subscription = { endpoint: "https://fcm.googleapis.com/fcm/send/test", options: { applicationServerKey: new Uint8Array(options.rotated ? [9] : [1, 2, 3]) }, toJSON: () => ({ endpoint: "test" }), unsubscribe: vi.fn(async () => true) };
  let existing: typeof subscription | null = options.registered ? subscription : null;
  const pushManager = { getSubscription: vi.fn(async () => existing), subscribe: vi.fn(async () => { existing = subscription; return subscription; }) };
  const register = vi.fn(async () => ({ pushManager }));
  const notification = { permission: options.permission ?? "granted", requestPermission: vi.fn(async () => notification.permission) };
  const fetch = vi.fn(async (url: string) => { if (url === "/push/status") await options.statusWait; if (url === "/push/unsubscribe") await options.unsubscribeWait; return ({ ok: options.available !== false, status: url.endsWith("subscribe") ? 204 : 200,
    json: async () => url === "/push/key" ? { publicKey: "AQID" } : { registered: options.registered ?? false, publicKey: "AQID" } }); });
  const window: { Notification: typeof notification; PushManager: object; c2cPushSession?: (value: boolean) => void } = { Notification: notification, PushManager: {} };
  const document = { getElementById: (id: string) => id === "notifications" ? button : message };
  vm.runInNewContext(pushJavascript, { window, document, navigator: { serviceWorker: { getRegistration: async () => ({ pushManager }), register, ready: (options.readyWait ?? Promise.resolve()).then(() => ({ pushManager })) } }, Notification: notification, fetch, AbortController, setTimeout, clearTimeout, btoa: (s: string) => Buffer.from(s, "binary").toString("base64"), Uint8Array });
  return { window, button, message, notification, fetch, register, subscription, pushManager };
}

describe("notification controls", () => {
  it("does not ask permission automatically and reports a registered browser", async () => {
    const ui = setup({ registered: true }); ui.window.c2cPushSession!(true); await flush();
    expect(ui.button.textContent).toBe("Notifications: On");
    expect(ui.notification.requestPermission).not.toHaveBeenCalled();
  });
  it("only requests permission after an explicit click", async () => {
    const ui = setup(); ui.window.c2cPushSession!(true); await flush();
    expect(ui.button.textContent).toBe("Notifications: Off");
    ui.button.listener(); await flush();
    expect(ui.notification.requestPermission).toHaveBeenCalledOnce();
    expect(ui.register).toHaveBeenCalledWith("/sw.js");
    expect(ui.fetch.mock.calls.some(([url]) => url === "/push/subscribe")).toBe(true);
  });
  it("shows blocked or unavailable rather than claiming enabled", async () => {
    const blocked = setup({ permission: "denied" }); blocked.window.c2cPushSession!(true); await flush();
    expect(blocked.button.textContent).toBe("Notifications: Blocked");
    const unavailable = setup({ available: false }); unavailable.window.c2cPushSession!(true); await flush();
    expect(unavailable.button.textContent).toBe("Notifications: Unavailable");
    const reset = setup({ permission: "default", registered: true }); reset.window.c2cPushSession!(true); await flush();
    expect(reset.button.textContent).toBe("Notifications: Off");
  });
  it("disables the control until session status is reconciled", async () => {
    let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
    const ui = setup({ registered: true, statusWait: wait }); ui.window.c2cPushSession!(true); await flush();
    expect(ui.button.disabled).toBe(true); release(); await flush();
    expect(ui.button.disabled).toBe(false); expect(ui.button.textContent).toBe("Notifications: On");
  });
  it("waits for the service worker to activate before subscribing", async () => {
    let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
    const ui = setup({ readyWait: wait }); ui.window.c2cPushSession!(true); await flush();
    ui.button.listener(); await flush(); expect(ui.pushManager.subscribe).not.toHaveBeenCalled();
    release(); await flush(); expect(ui.pushManager.subscribe).toHaveBeenCalledOnce();
  });
  it("offers user-initiated replacement when the server key changed", async () => {
    const ui = setup({ registered: true, rotated: true }); ui.window.c2cPushSession!(true); await flush();
    expect(ui.button.textContent).toBe("Notifications: Off");
    ui.button.listener(); await flush();
    expect(ui.subscription.unsubscribe).toHaveBeenCalledOnce();
    expect(ui.pushManager.subscribe).toHaveBeenCalledOnce();
  });
  it("does not complete opt-in after the authenticated session changes", async () => {
    let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
    const ui = setup({ readyWait: wait }); ui.window.c2cPushSession!(true); await flush();
    ui.button.listener(); await flush(); ui.window.c2cPushSession!(false); ui.window.c2cPushSession!(true);
    release(); await flush(); expect(ui.pushManager.subscribe).not.toHaveBeenCalled();
    expect(ui.fetch.mock.calls.some(([url]) => url === "/push/subscribe")).toBe(false);
  });
  it("does not unsubscribe another session's browser after a session change", async () => {
    let release!: () => void; const wait = new Promise<void>(resolve => { release = resolve; });
    const ui = setup({ registered: true, unsubscribeWait: wait }); ui.window.c2cPushSession!(true); await flush();
    ui.button.listener(); await flush(); ui.window.c2cPushSession!(false); ui.window.c2cPushSession!(true);
    release(); await flush(); expect(ui.subscription.unsubscribe).not.toHaveBeenCalled();
  });
  it("displays a generic notification without storing or fetching request data", async () => {
    const handlers = new Map<string, (event: any) => void>(), showNotification = vi.fn(async () => {});
    vm.runInNewContext(serviceWorker, { self: { addEventListener: (name: string, fn: (event: any) => void) => handlers.set(name, fn), registration: { showNotification } } });
    let done: Promise<void> | undefined;
    handlers.get("push")!({ waitUntil: (promise: Promise<void>) => { done = promise; } }); await done;
    expect(showNotification).toHaveBeenCalledWith("C2C Manager", { body: "New request to review", icon: "/icon-192.png", tag: "c2c-requests" });
    expect([...handlers.keys()].sort()).toEqual(["notificationclick", "push"]);
  });
});
