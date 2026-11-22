import type { Express } from "express";
import type { Server } from "node:http";

/** Bind only to IPv4 loopback; the owner supplies and closes this listener. */
export async function listenWebManager(app: Express, port: number): Promise<Server> {
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid web manager port.");
  return new Promise((resolve, reject) => {
    const server = app.listen(port, "127.0.0.1");
    server.once("error", reject);
    server.once("listening", () => { server.removeListener("error", reject); resolve(server); });
  });
}

export async function closeWebManager(server: Server): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}
