#!/usr/bin/env node
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import path from "node:path";

const here = path.dirname(fileURLToPath(import.meta.url));
const dist = path.join(here, "..", "dist", "cli", "index.js");

if (existsSync(dist)) {
  await import(pathToFileURL(dist).href);
} else {
  // Dev fallback stays in this process so terminal signals reach the CLI once.
  const entry = path.join(here, "..", "src", "cli", "index.ts");
  const { register } = await import("tsx/esm/api");
  register();
  await import(pathToFileURL(entry).href);
}
