import express from "express";
import { SESSION_TTL_MS, type WebSessions } from "./sessions.js";
import type { WebObservation } from "./observation.js";
import { html, javascript } from "./assets.js";
import { css } from "./mobile-styles.js";
import { icon192, icon512 } from "./pwa-assets.js";
import type { WebPatchActions } from "./actions.js";
import type { WebPushStore } from "./push-store.js";
import { parseChromePushSubscription } from "./push-validation.js";
import { pushJavascript, serviceWorker } from "./push-assets.js";

const COOKIE = "c2c_web_session";
const cookieOptions = { httpOnly: true, secure: true, sameSite: "strict" as const, path: "/" };

/** Construct only the isolated handler; the broker owns whether it is ever listened on. */
export function createWebManagerApp(origin: string, sessions: WebSessions, observation?: WebObservation, actions?: WebPatchActions, push?: WebPushStore, pushChanged?: () => void): express.Express {
  const url = new URL(origin);
  if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password) {
    throw new Error("Web manager requires an exact HTTPS origin.");
  }
  const app = express();
  app.disable("x-powered-by");
  app.disable("etag");
  app.set("trust proxy", false);
  // One process-wide limit also applies behind a loopback proxy, where client IPs
  // cannot be trusted. Pairing has a separate, tighter attempt limit.
  let windowStart = Date.now(), hits = 0;
  app.use((req, res, next) => {
    res.set("Cache-Control", "no-store");
    res.set("X-Content-Type-Options", "nosniff");
    res.set("Content-Security-Policy", "default-src 'none'; script-src 'self'; worker-src 'self'; style-src 'self'; img-src 'self'; manifest-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (Date.now() - windowStart >= 60_000) { windowStart = Date.now(); hits = 0; }
    if (++hits > 240) { res.status(429).end(); return; }
    if (req.get("host") !== url.host || (req.get("origin") && req.get("origin") !== origin) ||
      req.get("forwarded") || req.get("x-forwarded-host") || req.get("x-forwarded-proto") ||
      req.get("x-forwarded-user") || req.get("x-remote-user") || req.get("cf-connecting-ip")) {
      res.status(403).end(); return;
    }
    if (req.method !== "GET" && req.method !== "HEAD" &&
      (req.get("origin") !== origin || req.get("x-c2c-csrf") !== "1")) {
      res.status(403).end(); return;
    }
    next();
  });
  app.get("/", (_req, res) => { res.type("html").send(html); });
  app.get("/style.css", (_req, res) => { res.type("css").send(css); });
  app.get("/app.js", (_req, res) => { res.type("js").send(javascript); });
  app.get("/notifications.js", (_req, res) => { res.type("js").send(pushJavascript); });
  app.get("/sw.js", (_req, res) => { res.type("js").send(serviceWorker); });
  app.get("/manifest.webmanifest", (_req, res) => { res.type("application/manifest+json").send({ name: "C2C Manager", short_name: "C2C", id: "/", start_url: "/", scope: "/", display: "standalone", background_color: "#101419", theme_color: "#101419", icons: [{ src: "/icon-192.png", sizes: "192x192", type: "image/png" }, { src: "/icon-512.png", sizes: "512x512", type: "image/png" }] }); });
  app.get("/icon-192.png", (_req, res) => { res.type("png").send(icon192); });
  app.get("/icon-512.png", (_req, res) => { res.type("png").send(icon512); });
  app.use(express.json({ limit: "1kb", strict: true }));
  const token = (header: string | undefined): string => {
    const entries = (header ?? "").split(";").map((part) => part.trim().split("="));
    const matches = entries.filter(([name]) => name === COOKIE);
    return matches.length === 1 && matches[0].length === 2 ? matches[0][1] : "";
  };
  app.post("/session/pair", (req, res) => {
    if (!req.body || typeof req.body.code !== "string" || req.body.code.length > 32 || Object.keys(req.body).length !== 1) {
      res.status(400).json({ error: "Invalid request." }); return;
    }
    const secret = sessions.pair(req.body.code, req.socket.remoteAddress);
    if (!secret) { res.status(401).json({ error: "Pairing failed." }); return; }
    res.cookie(COOKIE, secret, { ...cookieOptions, maxAge: SESSION_TTL_MS });
    res.status(204).end();
  });
  app.get("/session", (req, res) => {
    if (!sessions.authenticated(token(req.get("cookie")))) { res.status(401).end(); return; }
    res.json({ patch_actions: Boolean(actions) });
  });
  app.post("/session/logout", (req, res) => {
    const secret = token(req.get("cookie"));
    const identity = sessions.identity(secret);
    if (!identity) { res.status(401).end(); return; }
    sessions.logout(secret);
    // Revocation remains effective even when stale push state cannot be cleaned.
    try { push?.remove(identity); } catch { /* Ineligible sessions cannot receive sends. */ }
    pushChanged?.();
    res.clearCookie(COOKIE, cookieOptions);
    res.status(204).end();
  });
  app.post(["/push/key", "/push/status", "/push/subscribe", "/push/unsubscribe"], (req, res) => {
    const identity = sessions.identity(token(req.get("cookie")));
    if (!identity) { res.status(401).end(); return; }
    if (!push) { res.status(503).end(); return; }
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) { res.status(400).end(); return; }
    try {
      if (req.path === "/push/key") {
        if (Object.keys(body).length) { res.status(400).end(); return; }
        res.json({ publicKey: push.publicKey() }); return;
      }
      if (req.path === "/push/subscribe") {
        const subscription = parseChromePushSubscription(body);
        if (!subscription) { res.status(400).end(); return; }
        push.add(identity, subscription, id => sessions.activeIdentity(id));
        pushChanged?.();
        res.status(204).end(); return;
      }
      if (req.path === "/push/status") {
        const submitted = (body as { subscription?: unknown }).subscription;
        if (Object.keys(body).join(",") !== "subscription" || submitted === undefined) { res.status(400).end(); return; }
        const subscription = submitted === null ? null : parseChromePushSubscription(submitted);
        if (submitted !== null && !subscription) { res.status(400).end(); return; }
        res.json({ registered: subscription ? push.matches({ session: identity, subscription }) : false, publicKey: push.existingPublicKey() }); return;
      }
      const endpoint = (body as { endpoint?: unknown }).endpoint;
      if (Object.keys(body).join(",") !== "endpoint" || typeof endpoint !== "string" || endpoint.length > 2048) { res.status(400).end(); return; }
      push.remove(identity, endpoint); pushChanged?.(); res.status(204).end();
    } catch { res.status(503).json({ error: "Notifications unavailable." }); }
  });
  app.get(["/inbox", "/inbox/:id"], async (req, res) => {
    if (!sessions.authenticated(token(req.get("cookie")))) { res.status(401).end(); return; }
    if (!observation) { res.status(503).json({ error: "Inbox unavailable." }); return; }
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once("aborted", abort);
    res.once("close", abort);
    try {
      const id = req.params.id;
      if (id !== undefined && typeof id !== "string") throw new Error("Invalid request");
      if (req.query.receipt !== undefined && (req.query.receipt !== "true" || !id)) throw new Error("Invalid request");
      const result = id ? await observation.detail(id, controller.signal, req.query.receipt === "true", "json") : await observation.inbox(controller.signal, "json");
      if (!res.destroyed) res.type("application/json").send(result);
    } catch {
      if (!res.destroyed) res.status(503).json({ error: "Inbox unavailable." });
    } finally {
      req.removeListener("aborted", abort);
      res.removeListener("close", abort);
    }
  });
  if (actions) app.post("/patch/:id/:action", async (req, res) => {
    if (!sessions.authenticated(token(req.get("cookie")))) { res.status(401).end(); return; }
    const { id, action } = req.params;
    if (typeof id !== "string" || (action !== "approve" && action !== "reject") || !/^wr_[a-f0-9]{24}$/.test(id) ||
      !req.body || typeof req.body.attempt_id !== "string" || Object.keys(req.body).length !== 1) {
      res.status(400).json({ error: "Invalid request." }); return;
    }
    try { res.json(await actions.dispatch(id, action, req.body.attempt_id)); }
    catch { res.status(409).json({ error: "Action failed; inspect the current receipt." }); }
  });
  app.use((_error: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    res.status(400).json({ error: "Request unavailable." });
  });
  return app;
}
