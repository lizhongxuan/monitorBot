// Test fixture (tools.test.ts, design A9): a separate process that starts one outside-effect tool call, does its
// effect (one line in a file), says so, and then hangs until it is killed with SIGKILL. Not part of the app.
import { appendFileSync } from "node:fs";
import { Pool } from "pg";
import { MonitorDatabase } from "../store/database.ts";
import { callTool } from "./gateway.ts";
import { HANDLERS } from "./handlers.ts";

const [url, schema, token, file] = process.argv.slice(2) as [string, string, string, string];
const database = new MonitorDatabase(new Pool({ connectionString: url, options: "-c search_path=" + schema, max: 2 }));
const handlers = { ...HANDLERS, collector_generate: async () => {
  appendFileSync(file, "x\n");
  process.stdout.write("EFFECT\n");
  await new Promise(() => undefined);
  return { text: "never" };
} };
void callTool(database, { secret: "s", handlers, learning: true }, token, "moni_call", { name: "collector_generate", arguments: { name: "crash", definition: { a: 1 } } });
