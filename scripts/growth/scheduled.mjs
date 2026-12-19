// Only the local server starts this child. It never receives the daily database credentials.
import { trial } from "./trial.mjs";
import { sample } from "./sample.mjs";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import assert from "node:assert/strict";

process.umask(0o077);
const [out, seed] = process.argv.slice(2);
assert(process.send && out && seed);
const pending = new Map();
process.on("message", ({ id, allowed }) => pending.get(id)?.(allowed === true));
process.once("disconnect", () => {
  for (const done of pending.values()) done(false);
  process.emit("SIGTERM");
});
const permit = () =>
  new Promise((resolve) => {
    if (!process.connected) return resolve(false);
    const id = randomUUID();
    const timer = setTimeout(() => finish(false), 15000);
    function finish(allowed) {
      clearTimeout(timer);
      pending.delete(id);
      resolve(allowed);
    }
    pending.set(id, finish);
    process.send({ id }, (e) => {
      if (e) finish(false);
    });
  });
try {
  await trial(out, seed, 3, permit);
  writeFileSync(join(out, "verified.json"), JSON.stringify(sample(out)), { flag: "wx", mode: 0o600 });
} finally {
  if (process.connected) process.disconnect();
}
