import { escapeTerminalText } from "../terminal/escape.js";

export const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><meta name="theme-color" content="#101419">
<title>C2C Web Manager</title><link rel="manifest" href="/manifest.webmanifest"><link rel="icon" type="image/png" href="/icon-192.png"><link rel="stylesheet" href="/style.css"><script src="/notifications.js" defer></script><script src="/app.js" defer></script></head>
<body><main><header class="app-header"><div class="top-line"><div class="brand"><img src="/icon-192.png" alt="" width="32" height="32"><span>CHAT TO CODEX <span class="app-name">/ WEB MANAGER</span></span></div><div class="top-actions"><span class="connected">● Connected</span><button id="refresh" type="button" aria-label="Refresh requests" title="Refresh">↻</button><button id="logout" hidden>Log out</button></div></div><div class="inbox-heading"><h1>Requests</h1><p>Review changes and manage pending approvals.</p></div></header>
<section id="pair" hidden><h2>Connect this browser</h2><p>Enter the one-time code issued locally on your workstation.</p>
<form id="pair-form"><label for="code">Pairing code</label><input id="code" required autocomplete="off" maxlength="32"><button>Connect</button></form></section>
<section id="manager" hidden><section id="inbox"><div class="notifications"><button id="notifications" type="button">Notifications: Off</button><span id="notification-message" role="status"></span></div><div class="filter-row"><div class="filters" role="group" aria-label="Request type"><button id="filter-all" type="button" aria-pressed="true">All</button><button id="filter-patch" type="button" aria-pressed="false">Patches</button><button id="filter-command" type="button" aria-pressed="false">Commands</button></div><select id="workspace-filter" aria-label="Filter by workspace"><option value="">All projects</option></select></div><select id="kind-filter" hidden><option value="all">All</option><option value="patch">Patches</option><option value="command">Commands</option></select>
<div class="inbox-content"><div class="section-head"><h2>◷ &nbsp; Inbox</h2><p id="status" role="status" aria-live="polite"></p></div><ul id="list"></ul><p id="filter-empty" hidden>No pending requests match your filters.</p><section id="unknown" hidden><h3>Unresolved outcomes</h3><ul id="unknown-list"></ul></section></div></section><section id="detail-page" hidden><div class="detail-header"><button id="back">← Back</button><span>Request details</span></div><section id="detail" aria-live="polite"></section></section></section>
<p id="error" role="alert"></p><button id="retry" hidden>Retry connection</button></main></body></html>`;

export const javascript = `"use strict";
const escapeTerminalText = ${escapeTerminalText.toString()};
const el = id => document.getElementById(id);
const pair = el("pair"), manager = el("manager"), logout = el("logout"), status = el("status"), list = el("list"), detail = el("detail"), error = el("error"), unknown = el("unknown"), unknownList = el("unknown-list");
let active = false, canAct = false, running = false, queued = false, timer = null, controller = null, detailController = null, selectedCheck = null, detailVersion = 0, sessionEpoch = 0, selectedId = null, selectedPending = false;
const uncertain = new Map();
const inbox = el("inbox"), detailPage = el("detail-page");
let inboxItems = [], actionNotice = "";
function canQuickReject(item) { return active && canAct && inboxItems.includes(item) && validItem(item) && item.kind === "patch" && Date.parse(item.expires_at) > Date.now() && !uncertain.has(item.request_id); }
function renderList() {
  list.replaceChildren();
  const matching = inboxItems.filter(item => (el("kind-filter").value === "all" || item.kind === el("kind-filter").value) && (!el("workspace-filter").value || item.workspace_id === el("workspace-filter").value));
  el("filter-empty").hidden = inboxItems.length === 0 || matching.length > 0;
  for (const item of matching) {
    const li = document.createElement("li"); li.className = "request " + item.kind + " " + (item.kind === "patch" && canAct ? "has-reject" : "read-only");
    const files = item.kind === "patch" ? item.summary.file_count + " files · +" + item.summary.files.reduce((n, f) => n + f.additions, 0) + " / −" + item.summary.files.reduce((n, f) => n + f.deletions, 0) : item.summary.executable + " · " + item.summary.reason;
    const b = document.createElement("button");
    const badge = text("strong", item.kind.toUpperCase()); badge.className = "badge";
    const summary = text("span", item.kind === "patch" ? (item.summary.files[0]?.path || "Patch request") : item.summary.executable); summary.className = "card-summary";
    const target = text("span", item.workspace_id + (item.worktree_id ? " / " + item.worktree_id : "")); target.className = "card-meta";
    const expiry = text("span", files + " · Expires " + item.expires_at); expiry.className = "card-meta";
    const identity = text("span", item.request_id); identity.className = "card-id";
    const action = text("span", item.kind === "patch" ? (canAct ? "Review & Approve →" : "Review patch →") : "View details →"); action.className = "card-action";
    b.append(badge, summary, target, expiry, identity, action);
    b.addEventListener("click", () => openDetail(item.request_id)); li.append(b);
    if (item.kind === "patch" && canAct) { const reject = text("button", "Reject"); reject.className = "quick-reject"; reject.disabled = !canQuickReject(item); reject.addEventListener("click", () => act(item, "reject", true)); li.append(reject); }
    list.append(li);
  }
}
el("kind-filter").addEventListener("change", renderList);
el("workspace-filter").addEventListener("change", renderList);
function updateWorkspaces() { const select = el("workspace-filter"), selected = select.value; const values = [...new Set(inboxItems.map(item => item.workspace_id).concat(selected ? [selected] : []))].sort(); const all = text("option", "All projects"); all.value = ""; select.replaceChildren(all); for (const value of values) { const option = text("option", value); option.value = value; select.append(option); } select.value = selected; }
for (const kind of ["all", "patch", "command"]) el("filter-" + kind).addEventListener("click", () => { el("kind-filter").value = kind; for (const option of ["all", "patch", "command"]) el("filter-" + option).setAttribute("aria-pressed", String(option === kind)); renderList(); });
let detailOpen = false, inboxScroll = 0, returnFocus = null;
function enterDetail() { if (!detailOpen) { inboxScroll = window.scrollY; returnFocus = document.activeElement; history.pushState({c2cDetail:true}, "", location.pathname); detailOpen = true; inbox.hidden = true; detailPage.hidden = false; window.scrollTo(0, 0); } }
function openDetail(id) { enterDetail(); return showDetail(id); }
function closeDetail() { if (!detailOpen) return; detailOpen = false; inbox.hidden = false; detailPage.hidden = true; detailVersion++; selectedId = null; selectedPending = false; detailController?.abort(); selectedCheck?.abort(); window.scrollTo(0, inboxScroll); (returnFocus?.isConnected ? returnFocus : el("refresh")).focus(); }
el("back").addEventListener("click", () => { if (detailOpen) history.back(); });
window.addEventListener("popstate", () => closeDetail());
const headers = {"Content-Type":"application/json", "X-C2C-CSRF":"1"};
async function request(path, options = {}) {
  const epoch = sessionEpoch, current = new AbortController(), parent = options.signal;
  let timedOut = false;
  const cancel = () => current.abort();
  parent?.addEventListener("abort", cancel, {once:true}); if (parent?.aborted) cancel();
  const timeout = setTimeout(() => { timedOut = true; current.abort(); }, 8000);
  try {
    const r = await fetch(path, {...options, cache:"no-store", signal:current.signal});
    if (!r.ok) { if (r.status === 401 && active && epoch === sessionEpoch) showSession(false); throw new Error(r.status === 401 ? "Session expired or pairing failed." : "Service unavailable."); }
    return r.status === 204 ? null : await r.json();
  } catch (e) { if (timedOut) throw new Error("Request timed out."); throw e; }
  finally { clearTimeout(timeout); parent?.removeEventListener("abort", cancel); }
}
function showSession(on) { if (active !== on) sessionEpoch++; active = on; window.c2cPushSession?.(on); pair.hidden = on; manager.hidden = !on; logout.hidden = !on; if (!on) { closeDetail(); inboxItems = []; actionNotice = ""; el("filter-empty").hidden = true; el("workspace-filter").value = ""; updateWorkspaces(); el("kind-filter").value = "all"; for (const kind of ["all", "patch", "command"]) el("filter-" + kind).setAttribute("aria-pressed", String(kind === "all")); detailVersion++; selectedId = null; selectedPending = false; clearTimeout(timer); controller?.abort(); detailController?.abort(); selectedCheck?.abort(); uncertain.clear(); renderUnknown(); list.replaceChildren(); detail.replaceChildren(); } }
function text(tag, value, preserveNewlines = false) { const n = document.createElement(tag); n.textContent = escapeTerminalText(String(value), preserveNewlines); return n; }
function renderUnknown() { unknown.hidden = uncertain.size === 0; unknownList.replaceChildren(); for (const id of uncertain.keys()) { const li = document.createElement("li"), button = text("button", "Check unknown outcome · " + id); button.addEventListener("click", () => { enterDetail(); return reconcile(id); }); li.append(button); unknownList.append(li); } }
async function reconcile(id) { const epoch = sessionEpoch, version = ++detailVersion; selectedId = id; selectedPending = false; detailController?.abort(); selectedCheck?.abort(); const current = new AbortController(); detailController = current; detail.replaceChildren(text("p", "Checking " + id + "…")); try { const receipt = await request("/inbox/" + encodeURIComponent(id) + "?receipt=true", {signal:current.signal}); if (!active || epoch !== sessionEpoch) return; const expected = uncertain.get(id); if (!expected || !validDetail(receipt, id) || receipt.kind !== "patch" || receipt.workspace_id !== expected.workspace_id || receipt.worktree_id !== expected.worktree_id) throw new Error("Invalid receipt."); if (receipt.status !== "pending") { uncertain.delete(id); renderUnknown(); } if (version !== detailVersion) return; detail.replaceChildren(text("h2", "Patch · " + id), text("p", "Observed: " + receipt.status)); if (receipt.status === "pending") detail.append(text("p", "Outcome remains unknown — actions are disabled for this session.")); } catch { if (active && epoch === sessionEpoch && version === detailVersion) detail.replaceChildren(text("p", "Outcome unknown — receipt unavailable for " + id)); } finally { if (detailController === current) detailController = null; } }
function validItem(item) {
  if (!item || item.status !== "pending" || !["patch", "command"].includes(item.kind) || typeof item.request_id !== "string" || !/^(wr|cr)_[a-f0-9]{24}$/.test(item.request_id) ||
      !item.request_id.startsWith(item.kind === "patch" ? "wr_" : "cr_") || typeof item.workspace_id !== "string" || !item.workspace_id ||
      (item.worktree_id !== undefined && (typeof item.worktree_id !== "string" || !item.worktree_id)) ||
      typeof item.created_at !== "string" || !Number.isFinite(Date.parse(item.created_at)) || typeof item.expires_at !== "string" || !Number.isFinite(Date.parse(item.expires_at)) || !item.summary) return false;
  if (item.kind === "command") return typeof item.summary.executable === "string" && typeof item.summary.reason === "string";
  return Number.isSafeInteger(item.summary.file_count) && item.summary.file_count >= 0 && Array.isArray(item.summary.files) &&
    item.summary.files.length === item.summary.file_count && item.summary.files.every(f => f && typeof f.path === "string" && Number.isSafeInteger(f.additions) && f.additions >= 0 && Number.isSafeInteger(f.deletions) && f.deletions >= 0);
}
function validInbox(data) {
  return data && data.schema_version === 1 && data.state === "ok" && Number.isSafeInteger(data.total_pending) && data.total_pending >= 0 &&
    data.overflow === (data.total_pending > 100) && Array.isArray(data.requests) && data.requests.length === Math.min(100, data.total_pending) &&
    data.requests.every(validItem) && new Set(data.requests.map(item => item.request_id)).size === data.requests.length;
}
function validDetail(r, id) {
  if (!r || r.request_id !== id || r.kind !== (id.startsWith("wr_") ? "patch" : "command") ||
      typeof r.workspace_id !== "string" || !r.workspace_id ||
      (r.worktree_id !== undefined && (typeof r.worktree_id !== "string" || !r.worktree_id)) ||
      typeof r.created_at !== "string" || !Number.isFinite(Date.parse(r.created_at)) ||
      (r.expires_at !== undefined && (typeof r.expires_at !== "string" || !Number.isFinite(Date.parse(r.expires_at)))) ||
      (r.status === "pending" && (typeof r.expires_at !== "string" || !Number.isFinite(Date.parse(r.expires_at))))) return false;
  if (r.status !== "pending" && r.status !== "running" && r.status !== "expired" &&
      (typeof r.resolved_at !== "string" || !Number.isFinite(Date.parse(r.resolved_at)))) return false;
  if (r.kind === "command") return ["pending", "running", "completed", "failed", "interrupted", "rejected", "expired"].includes(r.status) &&
    Array.isArray(r.argv) && r.argv.length > 0 && r.argv.every(arg => typeof arg === "string") && typeof r.cwd === "string" && !!r.cwd && typeof r.reason === "string" && !!r.reason;
  return ["pending", "applied", "rejected", "stale", "expired", "failed"].includes(r.status) && Array.isArray(r.files) &&
    r.files.length > 0 && r.files.every(f => f && typeof f.path === "string" && !!f.path && ["create", "update"].includes(f.action) &&
      Number.isSafeInteger(f.additions) && f.additions >= 0 && Number.isSafeInteger(f.deletions) && f.deletions >= 0);
}
function validHunks(lines, start, end, file) {
  let cursor = start + 2, count = 0, additions = 0, deletions = 0;
  const clean = line => line.endsWith(String.fromCharCode(13)) ? line.slice(0, -1) : line;
  const marker = String.fromCharCode(92) + " No newline at end of file";
  while (cursor < end) {
    const line = clean(lines[cursor]);
    if (line === "" || line.startsWith("diff --git ") || (line.startsWith("index ") && !line.trimEnd().endsWith(" 160000"))) { cursor++; continue; }
    const match = /^@@ -([0-9]+)(?:,([0-9]+))? [+]([0-9]+)(?:,([0-9]+))? @@/.exec(line);
    if (!match) return false;
    const oldCount = match[2] === undefined ? 1 : Number(match[2]), newCount = match[4] === undefined ? 1 : Number(match[4]);
    if (![Number(match[1]), Number(match[3]), oldCount, newCount].every(Number.isSafeInteger)) return false;
    let oldSeen = 0, newSeen = 0, contentLines = 0; cursor++; count++;
    while (oldSeen < oldCount || newSeen < newCount) {
      if (cursor >= end) return false;
      const content = clean(lines[cursor++]);
      if (content === marker) { if (!contentLines) return false; continue; }
      const prefix = content[0];
      if (![" ", "+", "-"].includes(prefix)) return false;
      contentLines++;
      if (prefix === "+") additions++;
      if (prefix === "-") deletions++;
      if (prefix !== "+") oldSeen++;
      if (prefix !== "-") newSeen++;
      if (oldSeen > oldCount || newSeen > newCount) return false;
    }
    if (!contentLines) return false;
    while (cursor < end && clean(lines[cursor]) === marker) cursor++;
  }
  return (count > 0 || file.action === "create") && additions === file.additions && deletions === file.deletions;
}
async function checkSelected(id) {
  if (selectedCheck) return;
  const current = new AbortController(), version = detailVersion, epoch = sessionEpoch;
  selectedCheck = current;
  const buttons = Array.from(detail.querySelectorAll("button")).filter(button => button.textContent === "Approve" || button.textContent === "Reject");
  buttons.forEach(button => { button.disabled = true; });
  try {
    const receipt = await request("/inbox/" + encodeURIComponent(id) + "?receipt=true", {signal:current.signal});
    if (!active || epoch !== sessionEpoch || version !== detailVersion) return;
    if (!validDetail(receipt, id)) throw new Error("Invalid receipt.");
    if (receipt.status === "pending") buttons.forEach(button => { button.disabled = uncertain.has(id); });
    else { selectedPending = false; void showDetail(id); }
  } catch (e) {
    if (active && epoch === sessionEpoch && version === detailVersion && e.name !== "AbortError") status.textContent = "Selected request unavailable; actions are disabled.";
  } finally { if (selectedCheck === current) selectedCheck = null; }
}
function renderPatch(r) {
  const files = Array.isArray(r.files) ? r.files : [], lines = typeof r.diff === "string" ? r.diff.split("\\n") : [];
  const positions = r.file_lines;
  const header = line => { const value = line.endsWith(String.fromCharCode(13)) ? line.slice(0, -1) : line; return value.slice(4).split(String.fromCharCode(9))[0].split(String.fromCharCode(92)).join("/"); };
  const complete = typeof r.diff === "string" && Array.isArray(positions) && positions.length === files.length && files.length > 0 &&
    lines.slice(0, positions[0]).every(raw => { const line = raw.endsWith(String.fromCharCode(13)) ? raw.slice(0, -1) : raw; return line === "" || line.startsWith("diff --git ") || (line.startsWith("index ") && !line.trimEnd().endsWith(" 160000")); }) &&
    positions.every((n, i) => {
      if (!Number.isSafeInteger(n) || n < 0 || n + 1 >= lines.length || (i > 0 && n <= positions[i - 1]) || (i + 1 < positions.length && n + 1 >= positions[i + 1]) || !lines[n].startsWith("--- ") || !lines[n + 1].startsWith("+++ ")) return false;
      const oldPath = header(lines[n]), newPath = header(lines[n + 1]), path = files[i].path.split(String.fromCharCode(92)).join("/");
      const matches = files[i].action === "create" ? oldPath === "/dev/null" && (newPath === path || newPath === "b/" + path) :
        (oldPath === path && newPath === path) || (oldPath === "a/" + path && newPath === "b/" + path);
      return matches && validHunks(lines, n, positions[i + 1] ?? lines.length, files[i]);
    });
  detail.append(text("h3", "Files"));
  const segments = [];
  if (complete) {
    for (let i = 0; i < positions.length; i++) {
      const end = positions[i + 1] ?? lines.length;
      const segment = lines.slice(positions[i], end).join("\\n") + (end < lines.length ? "\\n" : "");
      segments.push(text("pre", segment, true));
    }
  }
  files.forEach((f, i) => { const label = f.path + " · +" + f.additions + " −" + f.deletions; if (complete) { const button = text("button", label); button.className = "file-link"; button.addEventListener("click", () => segments[i].scrollIntoView({block:"start"})); detail.append(button); } else detail.append(text("p", label)); });
  detail.append(text("h3", "Full diff"), text("p", "Control characters and backslashes are shown as escapes."));
  if (complete) { if (positions[0] > 0) detail.append(text("pre", lines.slice(0, positions[0]).join("\\n") + "\\n", true)); detail.append(...segments); }
  else detail.append(text("pre", typeof r.diff === "string" ? r.diff : "Full diff unavailable; request cannot be reviewed.", true));
  if (typeof r.diff === "string" && !complete) detail.append(text("p", "File navigation is unavailable; actions are disabled."));
  return complete;
}
async function refresh() {
  if (!active || document.hidden) return;
  if (running) { queued = true; return; }
  const epoch = sessionEpoch; running = true; clearTimeout(timer); controller = new AbortController(); status.textContent = "Loading…";
  try {
    const data = await request("/inbox", {signal:controller.signal});
    if (!active || epoch !== sessionEpoch) return;
    if (!validInbox(data)) throw new Error("Incomplete inbox.");
    inboxItems = data.requests; status.textContent = (actionNotice ? actionNotice + " " : "") + (data.total_pending === 0 ? "No pending requests." : data.total_pending + " pending" + (data.overflow ? " — showing first 100." : ".")); actionNotice = ""; updateWorkspaces(); renderList();
    if (selectedId && selectedPending && !uncertain.has(selectedId) && !data.requests.some(item => item.request_id === selectedId)) void checkSelected(selectedId);
  } catch (e) { if (active && epoch === sessionEpoch && e.name !== "AbortError") { inboxItems = []; list.replaceChildren(); el("filter-empty").hidden = true; detailVersion++; selectedId = null; selectedPending = false; detailController?.abort(); selectedCheck?.abort(); detail.replaceChildren(); status.textContent = "Inbox unavailable. " + e.message; } }
  finally { running = false; controller = null; if (active && !document.hidden) { if (queued) { queued = false; void refresh(); } else timer = setTimeout(refresh, 10000); } }
}
async function showDetail(id) {
  const version = ++detailVersion;
  selectedId = id; selectedPending = false;
  detailController?.abort(); selectedCheck?.abort();
  const current = new AbortController(); detailController = current;
  detail.replaceChildren(text("p", "Loading request…"));
  try { const r = await request("/inbox/" + encodeURIComponent(id), {signal:current.signal}); if (version !== detailVersion) return; if (!validDetail(r, id)) throw new Error("Invalid request."); selectedPending = r.status === "pending"; const kind = text("p", r.kind.toUpperCase()); kind.className = "detail-kind " + r.kind; const state = text("p", r.status); state.className = "detail-state"; const title = text("h2", r.kind === "patch" ? r.files[0].path : r.argv[0]); const target = text("p", "Target: " + r.workspace_id + (r.worktree_id ? " / " + r.worktree_id : "")); const identity = text("p", "Request ID: " + r.request_id); identity.className = "detail-identity"; const expiry = text("p", "Expires: " + (r.expires_at || "unavailable")); detail.replaceChildren(kind, state, title, target, identity, expiry);
    if (r.kind === "patch") { const complete = renderPatch(r);
      if (canAct && r.status === "pending" && complete) { const actions = document.createElement("div"); actions.className = "detail-actions"; for (const action of ["approve", "reject"]) { const button = text("button", action === "approve" ? "Approve" : "Reject"); button.setAttribute("data-action", action); button.disabled = uncertain.has(id); button.addEventListener("click", () => act(r, action)); actions.append(button); } detail.append(actions); }
      if (uncertain.has(id)) detail.append(text("p", "Outcome unknown — actions are disabled for this session.")); }
    else if (r.kind === "command") { detail.append(text("p", "Commands run with local-user privileges and are not sandboxed."), text("h3", "Arguments")); r.argv.forEach((arg, i) => detail.append(text("pre", "[" + i + "] " + arg))); detail.append(text("p", "Working directory: " + r.cwd), text("p", "Reason: " + r.reason)); }
  } catch (e) { if (version === detailVersion && e.name !== "AbortError") detail.replaceChildren(text("p", "Request unavailable. " + e.message)); }
  finally { if (detailController === current) detailController = null; }
}
async function act(r, action, fromInbox = false) {
  if (uncertain.has(r.request_id) || (fromInbox ? action !== "reject" || !canQuickReject(r) : !selectedPending || selectedId !== r.request_id)) return;
  if (!confirm(escapeTerminalText(action.toUpperCase() + " patch " + r.request_id + " for " + r.workspace_id + (r.worktree_id ? " / " + r.worktree_id : "") + "?" + (fromInbox ? " The diff has not been reviewed." : "")))) return;
  if (uncertain.has(r.request_id) || (fromInbox && !canQuickReject(r))) return;
  const epoch = sessionEpoch, version = detailVersion;
  selectedPending = false; uncertain.set(r.request_id, {workspace_id:r.workspace_id, worktree_id:r.worktree_id}); renderUnknown(); renderList(); detail.querySelectorAll("button").forEach(b => { b.disabled = true; });
  try { const attempt_id = crypto.randomUUID(); const receipt = await request("/patch/" + encodeURIComponent(r.request_id) + "/" + action, {method:"POST", headers, body:JSON.stringify({attempt_id})}); if (!active || epoch !== sessionEpoch) return; if (!validDetail(receipt, r.request_id) || receipt.kind !== "patch" || receipt.workspace_id !== r.workspace_id || receipt.worktree_id !== r.worktree_id || receipt.status !== (action === "approve" ? "applied" : "rejected")) throw new Error("Invalid receipt."); uncertain.delete(r.request_id); renderUnknown(); actionNotice = "Patch " + r.request_id + ": " + receipt.status + "."; if (version === detailVersion && detailOpen) history.back(); }
  catch { if (!active || epoch !== sessionEpoch) return; if (version === detailVersion) detail.append(text("p", "Outcome unknown — checking the same request.")); try { const receipt = await request("/inbox/" + encodeURIComponent(r.request_id) + "?receipt=true"); if (!active || epoch !== sessionEpoch) return; if (!validDetail(receipt, r.request_id) || receipt.kind !== "patch" || receipt.workspace_id !== r.workspace_id || receipt.worktree_id !== r.worktree_id) throw new Error("Invalid receipt."); if (receipt.status !== "pending") { uncertain.delete(r.request_id); renderUnknown(); } if (version === detailVersion) detail.append(text("p", "Observed: " + receipt.status)); } catch { if (epoch === sessionEpoch && version === detailVersion) detail.append(text("p", "Receipt unavailable.")); } }
  if (active && epoch === sessionEpoch) void refresh();
}
el("pair-form").addEventListener("submit", async e => { e.preventDefault(); error.textContent = ""; try { await request("/session/pair", {method:"POST", headers, body:JSON.stringify({code:el("code").value})}); el("code").value = ""; const session = await request("/session"); canAct = session.patch_actions === true; showSession(true); void refresh(); } catch (e) { error.textContent = e.message; } });
logout.addEventListener("click", async () => { try { await request("/session/logout", {method:"POST", headers}); showSession(false); } catch (e) { error.textContent = e.message; } });
el("refresh").addEventListener("click", refresh);
document.addEventListener("visibilitychange", () => { if (document.hidden) { clearTimeout(timer); controller?.abort(); } else if (active) void refresh(); });
async function checkSession() { error.textContent = ""; el("retry").hidden = true; try { const session = await request("/session"); canAct = session.patch_actions === true; showSession(true); void refresh(); } catch (e) { showSession(false); if (e.message !== "Session expired or pairing failed.") { pair.hidden = true; error.textContent = "Service unavailable."; el("retry").hidden = false; } } }
el("retry").addEventListener("click", checkSession);
void checkSession();`;
