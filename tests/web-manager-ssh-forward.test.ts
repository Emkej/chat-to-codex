import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));
import { startWebForward } from "../src/web-manager/ssh-forward.js";

class FakeSsh extends EventEmitter {
  pid = 123;
  stdin = new PassThrough();
  stderr = new PassThrough();
  exitCode: number | null = null;
  signalCode: string | null = null;
  kill = vi.fn((signal: string) => {
    this.signalCode = signal;
    queueMicrotask(() => this.emit("exit", null, signal));
    return true;
  });
}
const options = { target: "webforward@100.64.0.9", remotePort: 34582, identityFile: "/private/c2c-key" };
afterEach(() => { spawn.mockReset(); vi.useRealTimers(); });

describe("broker-owned private SSH forward", () => {
  it("requires the exact forwarding confirmation and closes without a loss callback", async () => {
    const child = new FakeSsh(), lost = vi.fn();
    spawn.mockReturnValue(child);
    const pending = startWebForward(options, 34579, lost);
    expect(spawn).toHaveBeenCalledOnce();
    expect(spawn.mock.calls[0][1]).toContain("127.0.0.1:34582:127.0.0.1:34579");
    expect(spawn.mock.calls[0][1]).toContain("exec cat >/dev/null");
    child.stderr.write("debug1: remote forward success for: listen 127.0.0.1:34582, ");
    child.stderr.write("connect 127.0.0.1:34579\n");
    const forward = await pending;
    await forward.stop();
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
    expect(lost).not.toHaveBeenCalled();
  });

  it("reports a lost established connection and never retries", async () => {
    const child = new FakeSsh(), lost = vi.fn();
    spawn.mockReturnValue(child);
    const pending = startWebForward(options, 34579, lost);
    child.stderr.write("debug1: remote forward success for: listen 127.0.0.1:34582, connect 127.0.0.1:34579\n");
    await pending;
    child.emit("exit", 255, null);
    expect(lost).toHaveBeenCalledOnce();
    expect(spawn).toHaveBeenCalledOnce();
  });

  it("escalates a stuck child and reports failure if it cannot be reaped", async () => {
    vi.useFakeTimers();
    const child = new FakeSsh();
    child.kill = vi.fn(() => true);
    spawn.mockReturnValue(child);
    const pending = startWebForward(options, 34579, vi.fn());
    child.stderr.write("debug1: remote forward success for: listen 127.0.0.1:34582, connect 127.0.0.1:34579\n");
    const forward = await pending;
    const stopped = expect(forward.stop()).rejects.toThrow("did not stop");
    await vi.advanceTimersByTimeAsync(2_000);
    expect(child.kill).toHaveBeenCalledWith("SIGKILL");
    await vi.advanceTimersByTimeAsync(2_000);
    await stopped;
  });

  it("fails closed on early exit, timeout, and unsafe configuration", async () => {
    const child = new FakeSsh();
    spawn.mockReturnValue(child);
    const pending = startWebForward(options, 34579, vi.fn());
    child.emit("exit", 255, null);
    await expect(pending).rejects.toThrow("could not be established");
    vi.useFakeTimers();
    const hung = new FakeSsh();
    spawn.mockReturnValue(hung);
    const timed = startWebForward(options, 34579, vi.fn());
    const check = expect(timed).rejects.toThrow("could not be established");
    await vi.advanceTimersByTimeAsync(15_000);
    await check;
    expect(hung.kill).toHaveBeenCalledWith("SIGTERM");
    await expect(startWebForward({ ...options, target: "-oProxyCommand=bad" }, 34579, vi.fn())).rejects.toThrow("Invalid");
  });
});
