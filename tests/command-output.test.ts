import { describe, expect, it } from "vitest";
import { OutputTail, utf8Tail } from "../src/command-requests/output.js";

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
  it("detects changes and truncation against an immutable checkpoint", () => {
    const tail = new OutputTail(3);
    tail.append(Buffer.from("aaa"));
    const initial = tail.checkpoint();
    tail.append(Buffer.from("a"));
    expect(tail.changedSince(initial)).toBe(true); // truncation changed
    const full = tail.checkpoint();
    tail.append(Buffer.from("a"));
    expect(tail.changedSince(full)).toBe(false);
    tail.append(Buffer.from("b"));
    expect(tail.changedSince(full)).toBe(true);
    tail.append(Buffer.from("aaa"));
    expect(tail.changedSince(full)).toBe(false);
  });
  it("matches a simple byte-tail oracle through growth, wraps and oversized writes", () => {
    for (const cap of [0, 1, 5, 1025]) {
      const tail = new OutputTail(cap);
      let expected = Buffer.alloc(0), truncated = false, seed = 41;
      for (let i = 0; i < 300; i++) {
        seed = (seed * 1664525 + 1013904223) >>> 0;
        const chunk = Buffer.from('a🙂λZ'.repeat(seed % 19));
        truncated ||= expected.length + chunk.length > cap;
        expected = Buffer.concat([expected, chunk]).subarray(Math.max(0, expected.length + chunk.length - cap));
        tail.append(chunk);
        const decoded = utf8Tail(expected.toString('utf8'), cap);
        expect(tail.snapshot()).toEqual({text: decoded.text, truncated, responseTruncated: decoded.truncated});
      }
    }
  });
  it("keeps checkpoints independent across multiple wraps and reset", () => {
    const tail = new OutputTail(4);
    tail.append(Buffer.from('abcd'));
    const checkpoint = tail.checkpoint();
    tail.append(Buffer.from('ef')); tail.append(Buffer.from('gh'));
    expect(tail.snapshot().text).toBe('efgh');
    expect(tail.changedSince(checkpoint)).toBe(true);
    expect(tail.take()).toBe('efgh');
    tail.append(Buffer.from('xy'));
    expect(tail.snapshot().text).toBe('xy');
  });
});
