// npm run package:mac — build from a fresh snapshot, never from the developer's dist/ or .env.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";

const scripts = import.meta.dirname;
const root = resolve(scripts, "../..");
const output = join(root, "release");
const cache = join(root, "tmp/mac-cache");
const resources = resolve(process.env.OMB_RESOURCES_PATH || "/Applications/OpenMausBot.app/Contents/Resources");
const identity = process.env.MONITOR_MAC_SIGN_IDENTITY?.trim() || "-";
const { version } = JSON.parse(readFileSync(join(root, "package.json")));
const name = `MonitorBot-${version}-arm64.dmg`;
const minimum = "13.5";
if (process.platform !== "darwin" || process.arch !== "arm64" || parseInt(process.versions.node) < 26)
  throw Error("请在 Apple 芯片的 Mac 上使用原生 Node.js 26 或更新版本构建。");
if (!existsSync(join(resources, "server/index.js")))
  throw Error("构建机需要安装 OpenMausBot，或设置 OMB_RESOURCES_PATH 指向其 Contents/Resources。");
if (!/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/.test(version)) throw Error("package.json 版本号无效");
const work = mkdtempSync(join(tmpdir(), "monitorbot-build-"));
const image = join(work, "image");
const bundle = join(image, "MonitorBot.app");
const contents = join(bundle, "Contents");
const bin = join(contents, "MacOS");
const res = join(contents, "Resources");
const app = join(res, "app");
const source = join(work, "source");
const engine = join(res, "engine");
const pg = join(res, "postgres");
const build = new Date().toISOString().replace(/\D/g, "").slice(0, 14);
const read = file => readFileSync(file, "utf8");
const run = (tool, args, options = {}) => execFileSync(tool, args, { cwd: work, stdio: "inherit", ...options });
const capture = (tool, args) => run(tool, args, { stdio: "pipe", encoding: "utf8" }).trim();
const remove = file => rmSync(file, { recursive: true, force: true });
const files = dir => readdirSync(dir, { recursive: true, withFileTypes: true }).filter(f => f.isFile()).map(f => join(f.parentPath, f.name));
const hash = (file, algorithm = "sha256", format = "hex") => createHash(algorithm).update(readFileSync(file)).digest(format);
function copy(from, to, filter = () => true) {
  mkdirSync(dirname(to), { recursive: true });
  cpSync(from, to, { recursive: true, filter(path) {
    if (!filter(path)) return false;
    if (lstatSync(path).isSymbolicLink()) throw Error("不能打包指向其他位置的链接 " + path);
    return true;
  } });
}

// Only public binary downloads. Pin both bytes and version, including on a cache hit.
function archive(url, algorithm, expected, format) {
  mkdirSync(cache, { recursive: true });
  const file = join(cache, basename(url));
  if (existsSync(file) && hash(file, algorithm, format) === expected) return file;
  console.log("下载并校验", basename(url));
  const partial = join(work, basename(url));
  run("/usr/bin/curl", ["-q", "--fail", "--location", "--proto", "=https", "--retry", "3",
    "--silent", "--show-error", "--max-time", "900", "-o", partial, url]);
  if (hash(partial, algorithm, format) !== expected) throw Error("运行时校验失败 " + basename(url));
  copy(partial, file);
  return file;
}

function dependencies() {
  const runtime = "node-v26.15.1-darwin-arm64";
  const node = archive(`https://nodejs.org/dist/v26.15.1/${runtime}.tar.gz`, "sha256",
    "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515", "hex");
  const postgres = archive("https://registry.npmjs.org/@embedded-postgres/darwin-arm64/-/darwin-arm64-18.7.0-beta.19.tgz", "sha512",
    "cUehAUPzwxweDYLrzYDvAQSV7Ie9+19RbT7m+jhOCQoykjjWFInPu0FB+58k/nlyQ8xIkjEzFg/OTMQg4wgRdw==", "base64");
  run("tar", ["-xzf", node, runtime + "/bin/node", runtime + "/LICENSE"]);
  copy(join(work, runtime, "bin/node"), join(bin, "node"));
  copy(join(work, runtime, "LICENSE"), join(res, "licenses/Node-LICENSE"));
  run("tar", ["-xzf", postgres, "package/native", "package/LICENSE.md"]);
  copy(join(work, "package/LICENSE.md"), join(res, "licenses/embedded-postgres-LICENSE.md"));
  copy(join(scripts, "PostgreSQL-COPYRIGHT"), join(res, "licenses/PostgreSQL-COPYRIGHT"));
  // Drop optional server languages linked to an unbundled EDB installation.
  copy(join(work, "package/native"), pg, p => !/pl(?:perl|python|tcl)/.test(basename(p)));
  for (const part of ["server", "ui", "skills", "licenses", "browser-engine"]) {
    copy(join(resources, part), join(engine, part), p => !["enterprise", ".DS_Store"].includes(basename(p)));
  }
  for (const item of ["ui/index.html", "licenses/OpenMausBot-LICENSE.txt", "licenses/OpenMausBot-NOTICE.txt"]) {
    if (!existsSync(join(engine, item))) throw Error("缺少 OpenMausBot 资源 " + item);
  }
  console.log("OpenMausBot", JSON.parse(read(join(engine, "server/package.json"))).version, "开源服务");
}

function project() {
  // Stage only sources and public assets. Even an old .env.production or VITE_* in the shell must stay out.
  for (const path of ["package.json", "package-lock.json", "tsconfig.json", "vite.config.ts", "design/third_party/OpenMausBot/LICENSE",
    "design/third_party/OpenMausBot/NOTICE", "server", "web/monitor", "migrations"]) {
    copy(join(root, path), join(source, path), p => !basename(p).startsWith(".") && basename(p) !== "node_modules");
  }
  const env = { HOME: process.env.HOME, PATH: process.env.PATH, TMPDIR: work, CI: "true", LANG: "en_US.UTF-8" };
  const ci = ["ci", "--ignore-scripts", "--prefer-offline", "--no-audit", "--no-fund"];
  const options = { cwd: source, env };
  run("npm", ci, options);
  run("npm", ["run", "build"], options);
  run("node", ["node_modules/vitest/vitest.mjs", "run", "--root", ".", "server/monitor/store/migrations-frozen.test.ts"], options);
  for (const item of ["package.json", "package-lock.json", "dist/web"]) copy(join(source, item), join(app, item));
  run("npm", [...ci, "--omit=dev"], { cwd: app, env });
  remove(join(app, "node_modules/.bin"));
  remove(join(app, "node_modules/.package-lock.json"));
  remove(join(app, "package-lock.json"));
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "monitorbot", type: "module", version }));
  // The Node service imports shared TypeScript contracts from web/monitor/src at runtime.
  for (const part of ["server", "web/monitor/src", "migrations"]) {
    for (const file of files(join(source, part))) {
      if (part === "migrations" ? /^\d{3,}_[a-z0-9_]+\.sql$/.test(basename(file))
        : file.endsWith(".ts") && !/\.(test|spec|d)\.ts$/.test(file)) copy(file, join(app, file.slice(source.length + 1)));
    }
  }
  copy(join(scripts, "runtime.mjs"), join(app, "runtime.mjs"));
}

function nativeApp() {
  const iconset = join(work, "MonitorBot.iconset");
  mkdirSync(iconset);
  run("xcrun", ["--sdk", "macosx", "swift", join(scripts, "Icon.swift"), iconset]);
  run("iconutil", ["--convert", "icns", iconset, "--output", join(res, "MonitorBot.icns")]);
  run("xcrun", ["--sdk", "macosx", "swiftc", "-O", "-target", "arm64-apple-macos" + minimum,
    join(scripts, "MonitorBot.swift"), "-o", join(bin, "MonitorBot")]);
  const plist = join(contents, "Info.plist");
  writeFileSync(plist, JSON.stringify({
    CFBundleIdentifier: "app.monitorbot.desktop", CFBundleDisplayName: "MonitorBot", CFBundleName: "MonitorBot",
    CFBundlePackageType: "APPL", CFBundleExecutable: "MonitorBot", CFBundleIconFile: "MonitorBot",
    CFBundleShortVersionString: version.split("-")[0], CFBundleVersion: build, CFBundleDevelopmentRegion: "zh_CN",
    LSMinimumSystemVersion: minimum, NSHighResolutionCapable: true, NSPrincipalClass: "NSApplication",
    NSAppTransportSecurity: { NSAllowsLocalNetworking: true },
    NSDocumentsFolderUsageDescription: "按你的要求处理文稿中的文件。",
    NSDesktopFolderUsageDescription: "按你的要求处理桌面上的文件。",
    NSDownloadsFolderUsageDescription: "按你的要求处理下载文件夹中的文件。",
    NSMicrophoneUsageDescription: "用于对话中的语音听写和实时语音会话。",
  }));
  run("plutil", ["-convert", "xml1", plist]);
}

function sign(path, jit = false) {
  run("codesign", ["--force", "--sign", identity, ...(identity === "-" ? ["--timestamp=none"] : ["--options", "runtime", "--timestamp"]),
    ...(jit ? ["--entitlements", join(scripts, "node.entitlements")] : []), path], { stdio: "pipe" });
}

function seal() {
  run("xattr", ["-cr", bundle]);
  const binaries = [];
  for (const file of files(bundle)) {
    if (/^(?:\.env(?:\..*)?|\.npmrc|session-secret|browser-session\.json|local\.json|PG_VERSION|.*\.(?:pem|key|p12|sqlite|db|log))$/i.test(basename(file)))
      throw Error("安装包内出现本机配置或私有文件 " + file);
    if (file.startsWith(bin + "/") || file.startsWith(pg + "/bin/") || /\.(node|dylib)$/.test(file)
        || ["agent-browser", "chrome-headless-shell"].includes(basename(file))) binaries.push(file);
  }
  for (const file of binaries) {
    const archs = capture("lipo", ["-archs", file]).split(/\s+/);
    if (!archs.includes("arm64")) throw Error("缺少 arm64 " + file);
    if (archs.length > 1) run("lipo", [file, "-thin", "arm64", "-output", file]);
    if (file !== join(bin, "MonitorBot")) sign(file, basename(file) === "node" || basename(file) === "chrome-headless-shell");
  }
  // otool -L also prints a dylib's own install name. Only loaded dependencies have to exist.
  const loads = run("otool", ["-l", ...binaries], { stdio: "pipe", encoding: "utf8", maxBuffer: 32 << 20 });
  for (const [, version] of loads.matchAll(/^\s*minos ([\d.]+)/gm)) {
    if (version.localeCompare(minimum, "en", { numeric: true }) > 0)
      throw Error("随包组件要求 macOS " + version + "，超出声明的最低版本 " + minimum);
  }
  for (const [, path] of loads.matchAll(/cmd LC_(?:LOAD|LOAD_WEAK|REEXPORT|LOAD_UPWARD)_DYLIB\s+cmdsize \d+\s+name (.+) \(offset/g)) {
    if (!/^(?:@(?:rpath|loader_path|executable_path)|\/usr\/lib|\/System\/Library)\//.test(path))
      throw Error("仍依赖构建机的动态库 " + path);
  }
  sign(bundle);
  run("codesign", ["--verify", "--strict", "--deep", bundle]);
}

try {
  console.log("1/4  构建当前源码", version, build);
  project();
  console.log("2/4  准备 Apple 芯片运行环境");
  dependencies();
  nativeApp();
  console.log("3/4  校验并签名", identity === "-" ? "（本地签名）" : "（指定证书）");
  seal();
  run(join(bin, "MonitorBot"), ["--verify-installation"], { timeout: 150000 });
  console.log("4/4  WebKit 主会话与模型设置通过，制作磁盘映像");
  symlinkSync("/Applications", join(image, "Applications"));
  const dmg = join(work, name);
  run("hdiutil", ["create", "-volname", "MonitorBot", "-srcfolder", image, "-format", "UDZO", "-fs", "HFS+", dmg]);
  if (identity !== "-") sign(dmg);
  run("hdiutil", ["verify", "-quiet", dmg]);
  mkdirSync(output, { recursive: true });
  // Only replace the old installer after the new one passes verification.
  renameSync(dmg, join(output, name));
  console.log(join(output, name), "\nSHA-256", hash(join(output, name)));
  console.log("仅在本机生成，未上传或公证。");
} finally {
  remove(work);
}
