import { existsSync, mkdirSync, mkdtempSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { spawnSync } from "node:child_process";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { trial } from "./trial.mjs";

process.umask(0o077);
const base = resolve(import.meta.dirname, "../../.growth-local");
const args = process.argv.slice(2);
async function main() {
  if (args.length && !["--replay", "--seed", "--help"].includes(args[0]))
    throw Error("不支持的参数。使用 npm run growth -- --help 查看用法");
  if (args[0] === "--help") {
    console.log(
      "npm run growth  使用真实模型运行合成任务，会消耗 Token\nnpm run growth -- --replay [目录]  仅在本机复核\nnpm run growth -- --seed <试验种子>  复跑同一批题，会消耗 Token",
    );
    return;
  }
  if (args.length > 2) throw Error("参数过多");
  let out;
  if (args[0] === "--replay") {
    const { latest } = await import("./report.mjs");
    out = args[1] ? resolve(args[1]) : latest(base);
  } else {
    const seed = args.length ? args[1] : randomBytes(8).toString("hex");
    if (!seed || !/^[-a-zA-Z0-9_]{1,48}$/.test(seed)) throw Error("种子只用短英文、数字、下划线或连字符");
    if (!process.env.DEEPSEEK_API_KEY)
      throw Error("未检测到 DEEPSEEK_API_KEY，可用 npm run growth -- --replay 复核已有记录");
    process.env.OMB_SOURCE ||=
      [join(homedir(), "Desktop/bot-project/OpenMausBot"), resolve(import.meta.dirname, "../../../OpenMausBot")].find(
        (p) => existsSync(join(p, "server/index.ts")),
      ) || "";
    if (!process.env.OMB_SOURCE || !existsSync(join(process.env.OMB_SOURCE, "server/index.ts")))
      throw Error("请在 .env 中配置 OMB_SOURCE 指向本机 OpenMausBot 源码目录");
    mkdirSync(base, { recursive: true });
    out = mkdtempSync(join(base, new Date().toISOString().replaceAll(":", "-") + "-"));
    console.log("开始真实模型对照 · 仅用虚构文字 · 24 道合表，12 道连续情境\n本机记录 " + out);
    await trial(out, seed);
  }
  const { report } = await import("./report.mjs");
  const { text, valid, path } = report(out);
  console.log(text);
  if (process.platform === "darwin" && process.env.MONI_GROWTH_OPEN === "1") {
    if (spawnSync("/usr/bin/open", [path]).status !== 0) console.warn("请从上方路径打开本机报告。");
  }
  if (!valid) process.exitCode = 1;
}
main().catch((e) => {
  console.error(
    "评测未完成，已保留已有记录。",
    String(e.message)
      .replaceAll(process.env.DEEPSEEK_API_KEY || "\0", "***")
      .slice(0, 500),
  );
  process.exitCode = 1;
});
