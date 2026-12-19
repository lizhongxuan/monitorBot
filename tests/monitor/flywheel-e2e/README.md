# 数据飞轮真链路验收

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

当前脚本不启用无隔离回退，也不替主人同意授权。OpenCode 禁用命令行、外部目录、网页请求和搜索。模型中继拒绝非文本消息和附件，安装路径先去掉。请只用虚构数据，不要把生产会话或用户文件接入这套环境。早期归档中的无隔离批准记录只描述当时的环境。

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

按组复测时每组都启动独立实例。输出目录用新建的私有目录，避免混入前次的记录。

```sh
umask 077
export OMB_SOURCE="$HOME/Desktop/bot-project/OpenMausBot" FLYA_MODEL=deepseek-flash
base=$(mktemp -d /tmp/flywheel-check.XXXXXXXX)
runner=tests/monitor/flywheel-e2e/run.mjs
node --env-file=.env "$runner" "$base/selection" TSV,GROUP,S1b
node --env-file=.env "$runner" "$base/standard" S1a
node --env-file=.env "$runner" "$base/snapshot" S1c,S6
node --env-file=.env "$runner" "$base/colloquial" Pa2
node --env-file=.env "$runner" "$base/context" Pb,PbFull,GroupAsk
node --env-file=.env "$runner" "$base/ahead" GroupAhead,GroupAsk
node --env-file=.env "$runner" "$base/repair" S2,S3
node --env-file=.env "$runner" "$base/revision" S4a,S4b
node --env-file=.env "$runner" "$base/multiple" S5,S7
node --env-file=.env "$runner" "$base/repeated" S8,S8tsv
node --env-file=.env "$runner" "$base/late" S9a,S9b
node --env-file=.env "$runner" "$base/learning" L13
FLYA_LEARNING=0 node --env-file=.env "$runner" "$base/off" L4
node --env-file=.env "$runner" "$base/candidate" S2,PROMOTE,REPLAY
node tests/monitor/flywheel-e2e/verify.mjs "$base"/*
```

- TSV 保留末行空列，GROUP 验证各组不同规则。Pa2 用口语表达完整规则。PbFull 指回旧表并给出完整新规则。Pb 省略分组，沿用同表有依据的分组，新规则独立核对。GroupAhead 先指定分组，后贴表。GroupAsk 新表缺分组，先问且不派单，刷新后回答，再换取值方向。A5 与另一客户的订单相同，用来检出多加的分组列。这些用例校验冻结条件、逐行差异和实际收到的文件。旧 boundary 单独保留原判定。
- L13 检查返工、跨任务带入、作废和之后的命中。L4 只在关闭学习时运行。
- PROMOTE 在 S2 的测试库里通过配置处理器提出只改说明的候选。真实 worker 冻结清单、试跑、决定是否启用。测试从本机回退接口恢复先前版本。REPLAY 将已验证的虚构等价表重新从主会话交办，独立核对下载文件。
- 每次结束生成 `evidence.json`、`shots/`、`relay.jsonl`、`results/` 和停机记录 `pids.txt`。本机启动日志可能含临时凭据，不归档、不外发。`reconcile-matured.md` 是把截止时间推后 8 天的计算，不代表已经观察了 8 天。
- 脚本遇到执行异常、验收断言失败、页面错误或缺少真实补全会以非零状态结束。`FLYA_ROUTE_ONLY=1` 只用于排查路由，不算验收。离线校验器适用于本版字段齐全的证据。

正确答案用 `expected.mjs` 从原始表格独立重算，不调 `server/monitor/managed-bots/selection.ts`。

`node tests/monitor/flywheel-e2e/summarize.mjs <输出目录>...` 出证据表；`node tests/monitor/flywheel-e2e/keep-record.mjs <输出目录> <名字>` 把一次运行（令牌已遮掉）留到 `record-20261218/<名字>`。

## 退款审批监控与文件交付

单独运行 `scripts/follow-business.mjs`。沿用上面的本地 OpenMausBot、测试中继和浏览器配置，要求本机能使用 macOS 命令沙箱。每个场景会调用真实模型，使用独立数据库和工作区。只在监控自己的任务目录中原子替换合成订单 `refund.json`，不使用生产订单，也不向主会话上传文件。脚本只读查询数据库，不插入任务、验收、检查或提醒，不快进时钟。

```sh
umask 077
npm run build
export OMB_SOURCE="$HOME/Desktop/bot-project/OpenMausBot" FLYA_MODEL=deepseek-flash
base=$(mktemp -d /tmp/moni-business.XXXXXXXX)
node --env-file=.env scripts/follow-business.mjs "$base/deadline"
node --env-file=.env scripts/follow-business.mjs "$base/late" --late
node --env-file=.env scripts/follow-business.mjs "$base/reuse" --reuse
```

- 默认场景中，由子 Bot 编写检查脚本和建议。监控每分钟运行，先撤销审批，再恢复，重启 Worker 后把退款金额改成超过实付，再次恢复。核对两次异常、两次恢复、原提醒的影响说明、展示回执和实际到期。检查时段不应增加模型请求。两份文件都从主会话点击下载，核对工作区、独立验收和下载内容的 SHA-256。
- `--late` 用测试栈的代理暂缓展示子 Bot 的完成回执。草稿写完后恢复订单，等定时复验通过再放行回执。任务应暂停，草稿保留，不能发布交付卡或启动自动返工。
- `--reuse` 先启用独立检查，另发一条消息交代演示。取消演示后，原检查继续，恢复仍有提醒。

只有进程成功退出且输出 `PASS` 才算跑完。每个输出目录保存 `business.json` 和实际下载的文件。中途失败也会留下部分记录。日志、模型调用记录、测试库和文件仅供本机核对，不要提交或外发。

## 跑完以后

每次运行在 `pids.txt` 末尾写一行 `kept stopped cluster /tmp/flya-XXXXXX/pg (database flya_e2e_test)`。集群已经停了，里面只有这次运行的合成数据。确认后由主人删掉对应的 `/tmp/flya-XXXXXX` 目录。
