import { describe, expect, it } from "vitest";
import { OutputTail } from "../src/command-requests/output.js";

describe("command output snapshots", () => {
  it("preserves independent bounded tails and terminal output across reads", () => {
    const stdout = new OutputTail(5), stderr = new OutputTail(5);
    stdout.append(Buffer.from("123456"));
    stderr.append(Buffer.from("err"));
    expect(stdout.snapshot()).toEqual({ text: "23456", truncated: true, responseTruncated: false });
    expect(stdout.snapshot()).toEqual({ text: "23456", truncated: true, responseTruncated: false });
    expect(stderr.snapshot()).toEqual({ text: "err", truncated: false, responseTruncated: false });
    expect(stdout.take()).toBe("23456");
    expect(stderr.take()).toBe("err");
    expect(stdout.truncated).toBe(true);
    expect(stderr.truncated).toBe(false);
  });

  it("keeps decoded snapshots within the byte cap at UTF-8 boundaries", () => {
    const tail = new OutputTail(5);
    tail.append(Buffer.from("a🙂λ"));
    const snapshot = tail.snapshot();
    expect(Buffer.byteLength(snapshot.text)).toBeLessThanOrEqual(5);
    expect(snapshot.truncated).toBe(true);
    expect(tail.take()).toBe(snapshot.text);
  });
});
