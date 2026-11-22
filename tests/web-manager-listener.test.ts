import express from "express";
import { describe, expect, it } from "vitest";
import { closeWebManager, listenWebManager } from "../src/web-manager/listener.js";

describe("web manager listener", () => {
  it("binds to loopback, rejects a conflicting listener, and closes", async () => {
    const server = await listenWebManager(express(), 0);
    const address = server.address() as { address: string; port: number };
    expect(address.address).toBe("127.0.0.1");
    await expect(listenWebManager(express(), address.port)).rejects.toMatchObject({ code: "EADDRINUSE" });
    await closeWebManager(server);
    expect(server.listening).toBe(false);
    const replacement = await listenWebManager(express(), address.port);
    await closeWebManager(replacement);
  });
});
