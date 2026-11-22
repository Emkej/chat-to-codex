import { Agent } from "node:https";
import { sendNotification } from "web-push";
import type { InboxEvents } from "../broker/inbox-events.js";
import type { WebSessions } from "./sessions.js";
import { parseChromePushSubscription } from "./push-validation.js";
import type { WebPushStore, PushEntry } from "./push-store.js";

type Snapshot = { state: string; total_pending: number; overflow: boolean; requests: Array<{ request_id: string; kind: string; status: string }> };
type Keys = { publicKey: string; privateKey: string };
type Send = (entry: PushEntry, keys: Keys) => Promise<void>;

export async function sendPush(entry: PushEntry, keys: Keys): Promise<void> {
  // An absolute deadline also bounds DNS/connect time, not only socket inactivity.
  const agent = new Agent();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => { agent.destroy(); reject(new Error("Push deadline exceeded")); }, 10_000);
      timer.unref();
    });
    await Promise.race([sendNotification(entry.subscription, undefined, { TTL: 300, timeout: 10_000, agent,
      vapidDetails: { subject: "mailto:notifications@example.invalid", ...keys } }), deadline]);
  } finally { if (timer) clearTimeout(timer); agent.destroy(); }
}

/** Best-effort invalidation observer; request creation never waits for delivery. */
export class PushDelivery {
  private unsubscribe?: () => void;
  private running = false;
  private dirty = false;
  private generation = 0;
  private baseline: Set<string> | null = null;
  private controller?: AbortController;

  constructor(private readonly events: InboxEvents, private readonly observe: (signal: AbortSignal) => Promise<Snapshot>,
    private readonly store: WebPushStore, private readonly sessions: WebSessions,
    private readonly warn: (message: string) => void, private readonly send: Send = sendPush) {}

  reconcile(): void {
    try {
      const active = this.store.eligible(id => this.sessions.activeIdentity(id));
      if (!active?.subscriptions.length) { this.stop(); return; }
      if (this.unsubscribe) return;
      const generation = ++this.generation;
      this.baseline = null;
      this.unsubscribe = this.events.onChanged(() => queueMicrotask(() => this.invalidate()));
      this.dirty = true;
      void this.scan(generation);
    } catch { this.stop(); this.warn("Push observation unavailable."); }
  }

  stop(): void {
    this.generation++;
    this.unsubscribe?.(); this.unsubscribe = undefined;
    this.controller?.abort(); this.baseline = null; this.dirty = false;
  }

  private invalidate(): void {
    if (!this.unsubscribe) return;
    this.reconcile();
    if (!this.unsubscribe) return;
    this.dirty = true;
    if (!this.running) void this.scan(this.generation);
  }

  private async scan(generation: number): Promise<void> {
    if (this.running) return;
    this.running = true;
    let notify = false;
    let suppressBurst = false;
    try {
      while (this.dirty && this.unsubscribe && generation === this.generation) {
        this.dirty = false;
        const controller = new AbortController(); this.controller = controller;
        try {
          const snapshot = await this.observe(controller.signal);
          if (generation !== this.generation) break;
          if (snapshot.state !== "ok" || snapshot.overflow !== false || !Number.isSafeInteger(snapshot.total_pending) ||
              snapshot.total_pending < 0 || snapshot.total_pending > 100 || !Array.isArray(snapshot.requests) || snapshot.requests.length !== snapshot.total_pending ||
              !snapshot.requests.every(item => item && item.status === "pending" &&
                ((item.kind === "patch" && /^wr_[a-f0-9]{24}$/.test(item.request_id)) ||
                 (item.kind === "command" && /^cr_[a-f0-9]{24}$/.test(item.request_id))))) throw new Error("Incomplete snapshot");
          const ids = new Set(snapshot.requests.map(item => item.request_id));
          if (ids.size !== snapshot.requests.length) throw new Error("Duplicate request");
          if (!suppressBurst && this.baseline && [...ids].some(id => !this.baseline!.has(id))) notify = true;
          this.baseline = ids;
        } catch {
          this.baseline = null; notify = false;
          if (generation === this.generation) this.warn("Push observation unavailable.");
        } finally { if (this.controller === controller) this.controller = undefined; }
        if (this.dirty || generation !== this.generation) continue;
        if (notify) {
          notify = false;
          await this.deliver(generation);
          suppressBurst = this.dirty;
        } else suppressBurst = false;
      }
    } finally {
      this.running = false;
      // A stop followed by a new activation can occur while an old read settles.
      if (this.dirty && this.unsubscribe) void this.scan(this.generation);
    }
  }

  private async deliver(generation: number): Promise<void> {
    try {
      const state = this.store.eligible(id => this.sessions.activeIdentity(id));
      if (!state) return;
      await Promise.all(state.subscriptions.map(async entry => {
        try {
          if (generation !== this.generation || !this.sessions.activeIdentity(entry.session) ||
              !this.store.matches(entry) || !parseChromePushSubscription(entry.subscription)) return;
          await this.send(entry, { publicKey: state.publicKey, privateKey: state.privateKey });
        } catch (error) {
          const status = (error as { statusCode?: unknown })?.statusCode;
          if (status === 404 || status === 410) {
            try { this.store.removeIfMatch(entry); } catch { this.warn("Could not remove stale push subscription."); }
          } else this.warn("Push delivery unavailable.");
        }
      }));
      this.reconcile();
    } catch { this.baseline = null; this.warn("Push delivery unavailable."); }
  }
}
