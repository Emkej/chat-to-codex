#!/usr/bin/env node
const args = process.argv.slice(2);

if (args.some((arg) => arg === "--profile" || arg.startsWith("--profile="))) {
  console.error("c2ct always uses the test profile; omit --profile.");
  process.exitCode = 2;
} else {
  for (const name of Object.keys(process.env)) {
    if (name.toUpperCase() === "C2C_STATE_DIR" || name.toUpperCase() === "C2C_PROFILE") {
      delete process.env[name];
    }
  }
  process.env.C2C_PROFILE = "test";
  process.argv.splice(2, 0, "--profile", "test");
  await import(new URL("./c2c.js", import.meta.url).href);
}
