import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const MAX_LINE_BYTES = 4 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
type Pending = { resolve: (result: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };
export type AppServerNotification = { method: string; params: unknown };

/** A timeout or transport failure never establishes whether a request executed. */
export class AppServerUncertainError extends Error {
  constructor() { super("App Server response unavailable; execution outcome is uncertain."); }
}

/** One local stdio transport. Callers own process lifetime and recovery policy. */
export class AppServer {
  private readonly pending = new Map<number, Pending>();
  private readonly decoder = new StringDecoder("utf8");
  private buffer = "";
  private nextId = 1;
  private closed = false;

  constructor(private readonly child: ChildProcessWithoutNullStreams, private readonly onNotification: (event: AppServerNotification) => void = () => {}, private readonly onClose: () => void = () => {}) {
    child.stdout.on("data", (data: Buffer) => this.consume(data));
    child.stdout.on("error", () => this.fail());
    child.stdin.on("error", () => this.fail());
    child.stderr.resume();
    child.stderr.on("error", () => this.fail());
    child.on("error", () => this.fail());
    child.on("exit", () => this.fail());
  }

  static launch(onNotification?: (event: AppServerNotification) => void, onClose?: () => void): AppServer {
    const env: NodeJS.ProcessEnv = {};
    for (const key of ["PATH", "HOME", "CODEX_HOME", "CODEX_SQLITE_HOME", "LANG", "LC_ALL", "TMPDIR"]) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    const child = spawn("codex", ["app-server", "--listen", "stdio://"], { shell: false, env, stdio: ["pipe", "pipe", "pipe"] });
    return new AppServer(child, onNotification, onClose);
  }

  async initialize(timeoutMs = REQUEST_TIMEOUT_MS): Promise<void> {
    await this.request("initialize", { clientInfo: { name: "chat-to-codex", version: "0.2.0" } }, timeoutMs);
    this.write({ method: "initialized", params: {} });
  }

  request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new AppServerUncertainError());
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new AppServerUncertainError());
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.write({ id, method, params }); }
      catch { this.fail(); }
    });
  }

  close(): void { this.fail(); }

  private write(value: unknown): void {
    if (this.closed) throw new AppServerUncertainError();
    this.child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  private consume(data: Buffer): void {
    if (this.closed) return;
    this.buffer += this.decoder.write(data);
    for (;;) {
      const newline = this.buffer.indexOf("\n");
      if (newline < 0) break;
      const line = this.buffer.slice(0, newline);
      this.buffer = this.buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > MAX_LINE_BYTES) return this.fail();
      try { this.receive(JSON.parse(line)); } catch { return this.fail(); }
    }
    if (Buffer.byteLength(this.buffer) > MAX_LINE_BYTES) this.fail();
  }

  private receive(value: unknown): void {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid response.");
    const message = value as Record<string, unknown>;
    if (typeof message.method === "string") {
      if (typeof message.id === "string" || typeof message.id === "number") {
        this.write({ id: message.id, error: { code: -32000, message: "Approval unavailable." } });
      } else {
        try { this.onNotification({ method: message.method, params: message.params }); } catch { /* observer cannot stop transport */ }
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const pending = this.pending.get(message.id);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pending.delete(message.id);
    if (message.error !== undefined) pending.reject(new Error("App Server rejected the request."));
    else if (Object.hasOwn(message, "result")) pending.resolve(message.result);
    else pending.reject(new AppServerUncertainError());
  }

  private fail(): void {
    if (this.closed) return;
    this.closed = true;
    for (const pending of this.pending.values()) { clearTimeout(pending.timer); pending.reject(new AppServerUncertainError()); }
    this.pending.clear();
    this.child.stdin.destroy();
    this.child.stdout.destroy();
    this.child.stderr.destroy();
    this.child.kill();
    try { this.onClose(); } catch { /* close notification is advisory */ }
  }
}
