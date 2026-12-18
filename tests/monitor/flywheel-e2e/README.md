# 飞轮第 1 步 · 真链路交办到交付

从主会话的真输入框交办，经 MonitorBot → 自己起的 OpenMausBot → DeepSeek，一直跑到主会话收到结果。只用编的合成表格，不上传文件。

## 链路怎么搭（stack.mjs）

| 部件 | 怎么隔离 |
|---|---|
| PostgreSQL 18 | 私有集群（`initdb` 到 `/tmp/flya-*/pg`），库 `flya_e2e_test`。不碰 55433、57663。跑完停集群、删掉临时目录里集群以外的东西；集群目录（连同测试库）留着，由主人删（见下文「跑完以后」） |
| OpenMausBot | 源码只读，自己的 `HOME`、`OMB_DATA_DIR`、端口。只留 `openaiCompat`（主 Bot 用）和 `opencodeGo`（子 Bot 用，OpenCode 的 `opencode.json` 只开 `flya` 一个提供方）。其他引擎在这个私有实例里隐藏 |
| 模型 | 测试程序里的中继带上 `DEEPSEEK_API_KEY` 转给 api.deepseek.com。OpenMausBot 和 OpenCode 只拿到一次性令牌。中继只记哈希、补全 id、用量，不记原文 |
| 读取代理 | MonitorBot 经一个本机代理访问 OpenMausBot（`MONITOR_TASKS_BASE_URL` 指向它），平时原样转发。S9b 用它冻结 MonitorBot 对一个线程的读取 |
| MonitorBot | `server/main.ts` 和 `server/worker.ts` 两个进程，个人模式，自己的 `HOME`、`MONITOR_HOME`、`MONITOR_WORKSPACE_ROOT`、`PORT`，以受限角色 `monitor_app` 连库 |
| 浏览器 | Playwright + Chrome，用服务打印的本机链接打开，主会话里打字、点「发送」 |

两处只因为这台机器的测试环境：

- 测试程序本身在沙箱里，`sandbox-exec` 套不进去，所以设了 `MONITOR_SANDBOX_FALLBACK=unisolated`。每条命令检查会出一张「在没有沙箱隔离的情况下运行验收用的检查命令」卡，run.mjs 只同意这一种卡（以主人身份从页面点），每次都记在 `env-approvals.json`。用户自己的电脑上沙箱能用，不会出这张卡。
- 子 Bot 只给 `deepseek-flash`：`deepseek-v4-pro` 在 r02 里一次带工具的回合 170 秒没回。

## 场景（scenarios.mjs）

S1a、S1b、S1c、S2、S3、S4a、S4b、S5、S6、S7、S8、S9a、S9b。注入方式：

- 「注入」（S2、S3）：这一轮的发送落库后冻结 MonitorBot 对该线程的读取；子 Bot 在上游做完后，把 `result.json` 换成一份格式对、行错的答案，再解冻，于是验收读到的一定是注入的字节，子 Bot 已经做完也不会去改回来。每轮只换一次。（r15a 之前是在 CHECKING 那一刻换，检查变快后窗口比轮询还短，S3 没换上。）
- S6：首次 PASSED 之后把交付文件换掉。
- S9a（中继扣住）：第 1 版子 Bot 写出 `result.json` 后，它的下一次模型调用被中继扣住；在任务页点「修改」改到第 2 版，第 2 版落库 15 秒后才放行。旧回执是停止回执。
- S9b（冻结读取）：第 1 版子 Bot 写出 `result.json` 后，冻结 MonitorBot 对这个线程的读取（之后的消息不给看、作业和线程一直显示在忙）；等第 1 版在上游真的完成，再在任务页「修改」，15 秒后解冻。旧回执是晚到的完成回执。

## 怎么跑

```sh
cd <worktree>
npx vite build
OMB_SOURCE=$HOME/Desktop/bot-project/OpenMausBot FLYA_MODEL=deepseek-flash \
  node --env-file=<主工作区>/.env tests/monitor/flywheel-e2e/run.mjs /tmp/flya-out S1a,S1b,S2,S6,S3
```

产出：`evidence.json`（每个场景一行证据链）、`shots/`（主会话截图）、`relay.jsonl`（每次模型调用的补全 id 和用量）、`env-approvals.json`、`logs/`、`pids.txt`（起过哪些进程、何时全部停掉、留下的集群目录）。

正确答案用 `expected.mjs` 从原始表格独立重算，不调 `server/monitor/managed-bots/selection.ts`。

`node tests/monitor/flywheel-e2e/summarize.mjs <输出目录>...` 出证据表；`node tests/monitor/flywheel-e2e/keep-record.mjs <输出目录> <名字>` 把一次运行（令牌已遮掉）留到 `record-20261218/<名字>`。

## 跑完以后

代理不能删数据库，所以每次运行在 `pids.txt` 末尾写一行 `kept stopped cluster /tmp/flya-XXXXXX/pg (database flya_e2e_test)`。集群已经停了，里面只有这次运行的合成数据。确认后由主人删掉对应的 `/tmp/flya-XXXXXX` 目录。
