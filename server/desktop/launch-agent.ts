import { execFile } from "node:child_process";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { launcherPaths } from "./launcher.ts";

/**
 * PA-18: a per-user macOS LaunchAgent that runs the launcher at login and
 * starts it again when it crashes (exit code != 0). A clean quit (exit 0)
 * stays quit until the next login. The agent never opens a browser.
 *
 *   install   [--label L] [--dir D] [--no-load]
 *   uninstall [--label L] [--dir D]
 *   print     [--label L]
 * Tests pass a temporary label and folder; the defaults are
 * com.monitorbot.launcher in ~/Library/LaunchAgents.
 */

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
export const DEFAULT_LABEL = "com.monitorbot.launcher";

export interface AgentOptions { label: string; dir: string; home: string; node: string; repo: string; path: string; uid: number }

export function agentOptions(input: { label?: string; dir?: string; env?: NodeJS.ProcessEnv } = {}): AgentOptions {
  const env = input.env ?? process.env;
  const label = input.label ?? DEFAULT_LABEL;
  if (!/^[A-Za-z0-9][A-Za-z0-9.-]{0,99}$/.test(label)) throw new Error("label may only use letters, digits, dots and dashes");
  const dir = resolve(input.dir ?? join(homedir(), "Library", "LaunchAgents"));
  if (!isAbsolute(dir)) throw new Error("dir must be absolute");
  const uid = process.getuid?.() ?? 0;
  // launchd starts with a bare PATH; keep node's folder and Homebrew's for pg_ctl.
  const path = [dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"].join(":");
  return { label, dir, home: launcherPaths(env).home, node: process.execPath, repo: REPO, path, uid };
}

export const plistPath = (o: Pick<AgentOptions, "dir" | "label">) => join(o.dir, `${o.label}.plist`);

const xml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export function plist(o: AgentOptions): string {
  const args = [o.node, `--env-file-if-exists=${join(o.repo, ".env")}`, "--experimental-strip-types", join(o.repo, "server", "desktop", "launcher.ts"), "start"];
  const env: Record<string, string> = { MONITOR_HOME: o.home, MONITOR_OPEN_BROWSER: "0", MONITOR_LAUNCH_AGENT: "1", PATH: o.path };
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map(a => `    <string>${xml(a)}</string>`).join("\n")}
  </array>
  <key>WorkingDirectory</key><string>${xml(o.repo)}</string>
  <key>EnvironmentVariables</key>
  <dict>
${Object.entries(env).map(([k, v]) => `    <key>${xml(k)}</key><string>${xml(v)}</string>`).join("\n")}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key>
  <dict>
    <key>SuccessfulExit</key><false/>
  </dict>
  <key>ThrottleInterval</key><integer>10</integer>
  <key>ProcessType</key><string>Interactive</string>
  <key>StandardOutPath</key><string>${xml(join(o.home, "logs", "launcher.log"))}</string>
  <key>StandardErrorPath</key><string>${xml(join(o.home, "logs", "launcher.log"))}</string>
</dict>
</plist>
`;
}

export type Launchctl = (args: string[]) => Promise<{ ok: boolean; output: string }>;
const execFileAsync = promisify(execFile);
export const launchctl: Launchctl = args => execFileAsync("launchctl", args).then(
  r => ({ ok: true, output: r.stdout + r.stderr }),
  (e: { stdout?: string; stderr?: string; message: string }) => ({ ok: false, output: (e.stdout ?? "") + (e.stderr ?? e.message) }));

export async function installAgent(o: AgentOptions, options: { load?: boolean; run?: Launchctl } = {}) {
  const run = options.run ?? launchctl;
  await mkdir(o.dir, { recursive: true });
  await mkdir(join(o.home, "logs"), { recursive: true, mode: 0o700 });
  const file = plistPath(o);
  await writeFile(file, plist(o), { mode: 0o644 });
  if (options.load === false) return { file, loaded: false };
  // Replace a loaded copy so a reinstall picks up the new file.
  await run(["bootout", `gui/${o.uid}/${o.label}`]);
  const loaded = await run(["bootstrap", `gui/${o.uid}`, file]);
  if (!loaded.ok) throw new Error(`launchctl bootstrap failed: ${loaded.output.trim().slice(0, 300)}`);
  return { file, loaded: true };
}

/** Unload (if loaded) and delete the plist. Safe to run twice. */
export async function uninstallAgent(o: AgentOptions, options: { run?: Launchctl } = {}) {
  const run = options.run ?? launchctl;
  const out = await run(["bootout", `gui/${o.uid}/${o.label}`]);
  await rm(plistPath(o), { force: true });
  return { file: plistPath(o), wasLoaded: out.ok };
}

function flag(args: string[], name: string) {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [command, ...rest] = process.argv.slice(2);
  const o = agentOptions({ ...(flag(rest, "--label") ? { label: flag(rest, "--label")! } : {}), ...(flag(rest, "--dir") ? { dir: flag(rest, "--dir")! } : {}) });
  const run = command === "install" ? installAgent(o, { load: !rest.includes("--no-load") })
    : command === "uninstall" ? uninstallAgent(o)
      : command === "print" ? Promise.resolve(plist(o))
        : Promise.reject(new Error("usage: launch-agent.ts install|uninstall|print [--label L] [--dir D] [--no-load]"));
  run.then(r => process.stdout.write((typeof r === "string" ? r : JSON.stringify(r)) + "\n"),
    e => { process.stderr.write(`${(e as Error).message}\n`); process.exitCode = 1; });
}
