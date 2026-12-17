# 本地验证记录

## 2026-12-17 当前 release d4a94d9 状态

本节写当前状态。下面各节按时间保留当次结果，其中的测试数、页面名和"未做"都以当时版本为准。本节对照了代码、`package.json` 和本机工作目录 `reports/` 下的验证报告，测试数是 2026-12-17 在 feat/docs-sync（= release d4a94d9 加文档改动）上的实跑结果。

- **页面名对照**　旧记录里的「处理台」现为顶部导航「异常」（`web/monitor/src/Navigation.tsx:71`），其中「待处理 / 全部事件」现为「没处理的 / 全部异常」（`Navigation.tsx:6`），地址仍是 `#desk/todo`、`#desk/events`。监控页「需求邮箱」现为「监控需求」（`Navigation.tsx:5`）。规则命中预览的 UNKNOWN 计数现标「判不了」（`App.tsx:1072`）。要本人处理的事项统一叫「等你决定」。
- **迁移**　`migrations/` 共 55 个迁移，编号 001–074，最新为 071_lessons、072_triage_proxy、073_settings、074_roles_gaps。未用的编号：029、034、038、039、043、044、046、047、049–059。已发布迁移的 sha 冻结在 `migrations/released.sha256`。
- **测试数**　`npm test` 93 个文件、1025 项通过、4 跳过（测试库 `monitor_docs_test`@55433）；`npx tsc --noEmit`、`npm run build` 通过（只有主包体积提示）；`npm run e2e:workbench` 11 个脚本、15 行 PASS；`npm run e2e:smoke`（fixture server + worker 在 4381）通过，判定 `RISK`、`notification: DELIVERED`、跨租户 0。机器忙时 `npm test` 全量会有几项因 5 秒超时失败（起子进程、跑 git 的用例），单独重跑即过，属环境问题。

| 命令（`package.json`） | 运行内容 | 备注 |
| --- | --- | --- |
| `npm run typecheck`、`npm run build` | `tsc --noEmit`；build 另跑 `vite build` 写 `dist/web` | |
| `npm test` | vitest 默认匹配的全部 `*.test.ts(x)`（在 `server/` 与 `web/monitor/src/`），排除 `.worktrees/`（`vite.config.ts:12`） | 数据库测试要 `MONITOR_TEST_DATABASE_URL` 指向回环地址、库名以 `_test` 结尾的库 |
| `npm run e2e:workbench` | 依次跑 `tests/monitor/` 下 11 个浏览器脚本：personal、connection、reuse-goals、pages、first-use、assistant、task-control、token-detail、ledger、roles、settings（均为 `*-workbench.mjs`） | 记录里按 `NODE_ENV=test` 运行；用 Playwright 与本机 Chrome，自建并清理独立 schema |
| `npm run e2e:memory` | `tests/monitor/memory-workbench.mjs` | |
| `npm run e2e:smoke` | `tests/monitor/e2e-smoke.mjs` | 要先起 API（默认 `127.0.0.1:4170`），只接受回环地址 |
| `npm run load:smoke` | `tests/monitor/load/runner.mjs` | `MONITOR_LOAD_MODE` 为 `read-only`（默认）或 `mixed`，只接受回环地址 |
| `npm run e2e:openmausbot-smoke` | `tests/monitor/openmausbot-worker-smoke.mjs`，自起 API、Worker 和合成 Bot | 用 `.env` 的库。R4（2026-12-15）报告写明没跑、按"每条都调 Bot"的断言可能要改；之后的报告里没找到运行记录 |
| `npm run e2e:openmausbot-real-needs-data` | `tests/monitor/openmausbot-real-needs-data.mjs` | 连真实本机 OpenMausBot，合成数据 |
| `npm run db:migrate`、`npm run db:app-role` | 迁移；建应用连库角色 | |
| `npm run desktop:start / stop / status / agent:install / uninstall` | 本机启动器 `server/desktop/launcher.ts`、`launch-agent.ts` | |

不在 npm 脚本里、要手动运行的：`tests/monitor/task-control-live-workbench.mjs`（对运行中的个人模式实例和真执行端）、`tests/monitor/kiro-model-live.ts`（真 kiro-cli，耗 Kiro 额度）。`tests/monitor/source-poll-worker-child.ts` 是游标恢复测试用的子进程。

**最近的验证报告**（本机 `reports/`，不在仓库）：`monitorbot-tool-final-retest-2026-12-16.md`（release 02ad25b）、`monitorbot-tool-realbase-verify-2026-12-16.md`（69a95e0）、`monitorbot-tool-realbase-retest2-2026-12-17.md`（0be5f54）、`monitorbot-roles-impl-review-2026-12-16.md` 与 `monitorbot-roles-impl-rereview-2026-12-17.md`（feat/d8-d10，已合入）。真底座两份用的是从源码起的隔离 OpenMausBot、真 kiro-cli 和返回 usage 的假 OpenAI，没碰用户的 28799/28800 实例。

**仍未在真实外部系统验证**

- 真飞书：渠道插件 `server/monitor/channels.ts`（换 tenant_access_token、发 im/v1/messages）只有替身测试，复核报告写明没跑真飞书。
- 真 GitHub：GitHub 走通用插件来源 `plugin://`（`server/monitor/adapters/source/plugin.ts`，安装流程在 `server/monitor/setting-asks.ts`），未对真实 GitHub 联调。
- 真 OpenMausBot 底座：工具网关、研判、token 预算在上述隔离底座测过；主 Bot 与子 Bot 职责 D1–D10 没上真底座（提交 38f9c5a）。`e2e:openmausbot-smoke` 见上表。
- sandbox-exec 实跑（本机嵌套沙箱不可用）、真 launchd 注册与崩溃重启、Linux。
- 企业 IdP、真实业务数据源、生产容量与 SLO。

**旧记录里写"未做"、现在已有代码的**（只看了代码和测试文件，未重跑）：工作台暂停、继续、修改和确认卡片的按钮（`web/monitor/src/TaskControls.tsx`、`tests/monitor/task-control-workbench.mjs`）；受管子 Bot（`migrations/025_managed_bots.sql`、`server/routes/monitor/managed-bots.ts`）；首页 Bot 自由对话（`migrations/015_chat.sql`、`server/routes/monitor/chat.ts`）；飞书渠道和非 `fixture://` 来源（本机文件、本机 git、插件 HTTP，`server/monitor/adapters/source/factory.ts:48`、`:55`）。

## 个人助理底座实测（PA-04）

2026-12-15 13:38–13:58（上海）。OpenMausBot 0.1.198，从源码起的隔离实例（端口 38799，数据目录在沙箱内），用户自己的 28799 实例未调用。请求头与 MonitorBot `native()` 相同（本机 Origin，无凭证）。模型约 35 次调用，均为合成文本。复现脚本和逐条日志不在仓库内，保存在本机工作目录 `reports/pa04-sandbox/`。

标记：**已实测** 是本次在隔离实例上发请求看到的结果；**源码推断** 只读了 OpenMausBot 源码，没有实际触发。

| 问题 | 请求 | 响应 | 结论 | 依据 |
| --- | --- | --- | --- | --- |
| 自建线程能否用 job-stop 停 | `POST threads/:t/job/:id/stop`，id 试了顶层节点、用户消息 id、sendId | 404 `no such hand-off in this conversation` | 只认本线程转交出去的节点，MonitorBot 自建线程停不了 | 已实测 |
| 只停一条线程 | `POST bots/:id/interrupt {threadId}` | 200 `{ok:true}`；1.5 秒内该线程 idle，出现 `stopped: You stopped this.` 活动行；同 Bot 另两条线程照常写完 | 单任务暂停用它 | 已实测 |
| interrupt 回执 | 同上连发两次 | 两次都是 `{ok:true}` | 回执不可靠，要看 `stopped:` 行和 job 状态；带 `turnId` 才会判 already-stopped | 已实测；turnId 一项为源码推断 |
| 按 Bot 停 | `POST /api/turns/stop {botIds:[…]}` | 200 `{stopped:2}`，该 Bot 两条线程都停，别的 Bot 不受影响 | 会停掉同 Bot 全部线程，不能用于单任务暂停 | 已实测 |
| 主 Bot 派出的任务 | `POST threads/<主线程>/job/<节点>/stop` | 200 `{outcome:"stopped"}`，再发 `already-ended` | 唯一有明确 outcome 的停止方式 | 已实测 |
| 停止后同线程继续 | `POST bots/:id/messages {threadId}` | 202，回复能引用已停的上下文；工作区文件停时 4 行，继续后补到 10 行 | 上游允许同线程继续，产物保留 | 已实测 |
| 停止时未落库的流式文字 | 第一段落库前停止 | 线程只有 `stopped` 行，没有部分正文 | 产物只认文件和已落库消息 | 已实测 |
| 运行中再发一条 | 运行中的线程再 `POST messages` | 202 `{steered:true}`，并进当前回合 | 改需求要先停再发，不能直接往运行中线程追加 | 已实测 |
| 同 Bot 并行 | 3 线程同时发 | 三条真实重叠；`maxConcurrentPerBot` 默认 16 | 一任务一线程可行 | 已实测；上限公式为源码推断 |
| 超出线程上限 | 上限设 2，发第 3 条 | 202 `{ok:true,queued:true}`，排队期间 `job.state` 为 running 但 `conversation.busy=false` | 不能只看 job.state 判断在跑 | 已实测 |
| `bot.busy` | 读 `GET bots` | 任一线程在跑就是 true | 原 `native-run.ts` 见 busy 判 FAILED 会把并行降成串行（PA-01 已改为看线程级 busy） | 已实测 |
| 服务端建受限子 Bot | `POST bots`，带 `toolScope`、`cwd` 或 `approvalMode:"full"` | 201，原样保存 | 上游能存；拦住它的是 MonitorBot `projectBot` 校验（PA-05 要对受管表放宽） | 已实测 |
| 主 Bot 的 `create_bot` | Chief of Staff 线程里调用 | 能建，但是 `full`、无 toolScope、无 cwd，每轮 ≤4 | 子 Bot 由服务端创建，主 Bot 只给参数 | 已实测；参数表和 429 上限为源码推断 |
| 绕过主 Bot 直发子 Bot | 本机 Origin `POST bots/<子Bot>/messages` | 202；`hidden:true` 拦不住；外域 Origin 403；浏览器式请求 401；暂停 Bot 后 409 `bot_held` | 上游没有"只许主 Bot 派活"，拦截放在 MonitorBot API 层（PA-01 已拒绝 `nativeBot`） | 已实测 |
| 权限卡片（OpenCode `ask`） | 在 cwd 内外写文件 | 都没出卡片，文件都写成了 | "默认只限一个文件夹"不能靠上游 ask，PA-02b 要自己配权限或换引擎 | 已实测 |
| 限流 | — | `BOT_API_RATE_LIMIT` 10 次/60 秒只在 Bot API key 入口 | MonitorBot 走本机 `/api`，不受这条限制 | 源码推断 |

未测：kiro/codex/claude 引擎的权限卡片、Bot API key 入口的 429、`DELETE bots` 回收、用户实例的默认访问级别、22 线程并发（PA-20）。

## 个人助理任务与工作台集成（R2）

2026-12-15（上海），release 合入 `feat/pa01`（PA-01、PA-02a）与 `feat/pa03`（PA-03），并接线。只用合成数据和测试内的假 OpenMausBot，**没有对真实 OpenMausBot 联调**。

- **接口**　任务受理、变更集、命令（暂停、继续、修改）、确认卡片回应、会话列表、主会话、助手名见 [http-api](http-api.md#个人助理任务与会话)。所有接口对未知顶层字段返回 400。
- **接线**　服务端自我介绍和对话回复都用 `GET /assistant` 存的名字（默认 moni），不再用绑定 Bot 的原名。前端改名只调 `PATCH /assistant`，失败就报错，不再存本机冒充已保存；本机只缓存服务端返回的名字用于首屏。没有主会话时前端调 `POST /sessions/main` 创建，不再把最近一条旧对话当主会话。所有子会话只读，要改回主会话说。
- **自动化**　`npm run typecheck`；`npm test` 45 个文件、425 项通过；`NODE_ENV=test npm run e2e:workbench` 6 组通过；`e2e:smoke`（`MONITOR_E2E_OPERATION_TIMEOUT_MS=60000`）和 `load:smoke` 对本机 server+worker 通过。默认 10 秒超时的 `e2e:smoke` 仍会因作业排队超时，与基线相同。测试库 `monitor_int_test`（127.0.0.1:55433）。
- **合成上游已验证、真实底座未联调**　暂停只停目标线程并以 `stopped:` 行确认、超时转待核对、继续同子会话尝试号 +1、修改先停旧版本、崩溃后按 sendId 核对再补发、上游排队 `queued:true`、确认卡片一次性。
- **未做**　工作台还没有暂停、继续、修改和确认卡片的按钮（接口已有）；PA-02b 范围授权；受管子 Bot（PA-05）；独立验收器。

## 个人助理第 4 轮集成（R4）

2026-12-15（上海），release 依次 `--no-ff` 合入 `feat/r3gaps`（线 D，迁移 028）、`feat/pa08`（026）、`feat/pa-mon-b1`（030–033）、`feat/pa-mon-b2`（035–037）、`feat/pa18`（027），并接线。029、034 未使用。

- **全新库**　`monitor_r4int_fresh_test`（127.0.0.1:55433，用户 monitor_test）从 001 一次应用 35 个迁移。新表都开了并强制 RLS。注意：`monitor_test` 是超级用户，带 BYPASSRLS，RLS 在测试库上不生效，隔离靠查询里的用户条件。
- **自动化**　`npx tsc --noEmit` 通过；`npm test` 60 个文件，555 项通过，2 项跳过（真 launchd、sandbox-exec 实跑）；`NODE_ENV=test npm run e2e:workbench` 11 组通过；`npm run e2e:memory` 通过；`e2e:smoke`（60 秒超时，fixture 模式 server+worker 在 4192）4 秒通过，`notification: DELIVERED`；`load:smoke` 100/100，`acceptancePassed=true`。没读 `.env`，没连 28799/28800。
- **集成时修的问题**　① PA-08 的 `POST /memory/decisions` 和偏好写入只要 CSRF，本机脚本能伪造"本人决定"凑满三次再拿到代办；现在个人模式下记忆写入要本机浏览器 cookie。规则、采集器审批和 B1 组合切换（改告警标准）同样要 cookie。② PA-18 启动器打开的是不带口令的地址，线 D 之后确认全被拒；现在启动器从 server 标准输出（管道）取启动链接，只在内存里，日志里口令写成 `<已隐藏>`；再次启动通过 SIGUSR1 让在运行的启动器重开同一链接。③ 027 测试假设 027 是最后一个迁移。
- **接线**　PA-08：超预算返工卡（"再返工一次 / 按现状结束"）出现前先对任务文件夹写入调 `evaluate()`，再调 `delegationFor`；本人回答时调 `recordDecision`（事项 = 任务修订）；同一修订最多代办一次。主会话发给主 Bot 的消息后面附偏好，"你记得什么"本机直接答。执行端自己的问答卡片无法映射成动作，不代办。PA-18：启动核对读 B2 的提醒状态（已生成/已展示/已读/未知/中断）。B2→任务：`tasks.ts` 导出 `linkTaskMonitor`、`taskForEvent`（PA-16 建修复任务从这里开始）；任务建监控的自动关联还没有入口。
- **只在合成来源或模拟上游测过**　PA-08（真实库，0 次模型调用）、PA-09 至 PA-15（`fixture://` 合成来源）、PA-12 模型循环、PA-18 启动器（替身上游、替身 launchctl）。
- **真底座**　线 D 在合并前的分支代码上测过 PA-02（kiro-cli 范围内代答、越界交本人）、PA-03（确认、拒绝、暂停/继续接真后端）、PA-05（并发首建、退化被拒、临时权限收回、闲置回收、纠正后的全新任务）。合并后没有再跑真底座。
- **未验证**　sandbox-exec 实跑（会话本身在沙箱里，`sandbox_apply: Operation not permitted`）：沙箱不可用时测试和构建要一次授权，`test_report`/`exit_code` 验收判不通过。真 launchd 注册和崩溃重启。迁移中磁盘写满。`e2e:openmausbot-smoke`（B2 改了"每条都调 Bot"，断言可能要改）。

## 个人电脑模式

2026-12-15 · [首次使用截图](images/pc-local.png) · [操作手册](MonitorBot用户使用手册.md) · [回归脚本](../tests/monitor/personal-workbench.mjs)

- 生产构建使用空的 PostgreSQL 测试空间和新 Chrome 浏览器。直接进入对话，无登录 Cookie、角色和退出入口。接口拒绝外部来源及缺少校验值的写请求。
- 接入本机模拟助手服务，创建资料助手、写作助手。带检索词的公开页面读取由助手自动继续一次，重启后恢复置顶记录。撤下助手服务后，仍能在原会话获得本机告警查询结果。没有调用真实模型。
- 本机 4276 服务和后台任务使用原数据切换。无登录记录的浏览器打开时可见两个原助手，刷新前后均恢复资料助手的 9 条消息。保留原来一条待处理请求，未替用户提交。
- `npm run build`、388 项自动化测试、`npm run e2e:workbench` 五组浏览器回归通过。离线稿单独验证了保存文件的模拟确认和拒绝。未实现云账号、跨设备同步或多人隔离。旧测试记录中的角色和登录入口仅代表当时版本。


## 对话内确认

2026-12-15 02:44（北京时间） · [资料助手实际卡片](images/chat-action.png) · [使用手册](MonitorBot用户使用手册.md) · [接口](http-api.md)

- **真实会话**　访问本机 4276 的资料助手，在原来的“帮我看下今天有什么AI新闻”下看到了网页读取卡片。工具传入 `url`、`mode` 和 `searchPhrase`，超出原本仅含网址与可选模式的自动读取范围。保留逐次确认，无需离开页面。刷新仍可见、未代用户选择，未验证这条真实请求的最终新闻内容。
- **隔离回归**　测试服务复现等你决定、一次允许、补充回答、拒绝、自动返回同一会话。替换参数后旧决定失效。两个并发决定只有一个能发送。失效卡片和丢失回执不重放。兼容只有状态的受限接口，此时仅跟踪，不代批。工具和回答均使用本地模拟服务。
- **页面与交互稿**　706、375、320 像素宽度下卡片无横向溢出。离线交互稿中同一句提问可走通刷新恢复、允许和拒绝。构建、42 个测试文件的 387 项测试、四组工作台回归通过。

## 助手身份和审批提示

2026-12-15 02:30（北京时间） · [资料助手审批提示](images/named-bot-approval.png)

本地 4276 页面回读资料助手会话的 5 条回复，三处自我介绍和工具确认均使用资料助手Bot，未见旧平台身份说明。设置页和离线交互稿同步验证。保留用户原话、原始存储和审批状态。没有批准或重新提交等你决定的操作。类型检查、构建、384 项测试与四组工作台浏览器回归通过。

## 对话顶部精简

2026-12-15 · [706 像素宽度实测](images/chat-header-706.png)。工作台和交互稿均已去掉助手箭头与顶部会话标题，历史列表保留名称。375、706、1440 像素实测无横向溢出，点击助手名仍可打开设置。类型检查、构建、页面及会话浏览器回归通过。

## 置顶会话与监控需求

2026-12-15 02:21（北京时间） · [历史列表与需求登记](images/pin-notice.png) · [告警与恢复通知](images/pin-events.png)

- 在本机 4276 验证首次显示 10 条、点击更多显示 20 条、刷新恢复置顶会话和监控需求入口。演示库仅应用 022 迁移和默认置顶，业务测试使用独立库。离线交互稿验证发版故事登记、切换置顶和刷新恢复。
- [服务端回归](../server/routes/monitor/chat.test.ts)验证跨用户拒绝置顶、单一置顶、换绑保留旧通知、缺源和缺字段归并述求、补齐后创建与复用草稿。在隔离库审核并启用测试规则，输入合成发版 R17 的两条用户故事，S1 未完成、S2 已完成。重复处理后仅 S1 生成一条通知。未接入真实发版系统，未向外部发送消息。
- 类型检查、构建、41 个测试文件共 382 项测试及四组工作台浏览器测试通过。[分页和会话恢复](../tests/monitor/reuse-goals-workbench.mjs) · [实际采集与告警恢复](../tests/monitor/first-use-workbench.mjs)

## 助手设置排版

2026-12-15 02:01（北京时间） · [截图相同宽度 813px](images/native-assistant-813.png) · [手机 390px](images/native-assistant-390.png) · [窄屏 320px](images/native-assistant-320.png)

- 工作区助手 `web/monitor/src/NativeBots.tsx` 与样式 `native-bots.css`（这两个文件已在提交 b047352 删除，助手设置现在是 [BotSettings.tsx](../web/monitor/src/BotSettings.tsx)）按列对齐名称、服务商、模型和操作。仅缩短显示名称，保留原始服务商和模型标识作为悬停提示。同步[交互稿](../design/monitorbot-design.html)。
- 本地演示验证新建、编辑和返回列表，未提交配置修改。三种宽度均无横向溢出。另用模拟数据检查超长名称、模型和待绑定助手，卡片等高。构建和四组浏览器回归通过，[自动检查](../tests/monitor/reuse-goals-workbench.mjs)包含列对齐和切换后恢复对话。

## 对话 Markdown 排版

2026-12-15 01:56（北京时间） · [本地页面](http://127.0.0.1:4276/#chat/main) · [对照截图 850px](images/markdown-850.png) · [手机 390px](images/markdown-390.png) · [桌面 1440px](images/markdown-1440.png)

- [渲染组件](../web/monitor/src/MarkdownReply.tsx)和[排版](../web/monitor/src/markdown-reply.css)仅用于 Bot 回复。正文从 15px 调到 14px，行内代码 13px。用户输入、引用和复制沿用原文。离线交互稿同步公开 CLI 查询示例。
- 在本机读取已有历史消息，三个宽度均显示「查询结果」「来源依据」标题、列表、字段换行和代码，消息区没有横向溢出。没有重新请求模型。代码块和宽表格可在块内横向滚动。
- 构建、380 项测试、四组浏览器流程均通过。[新增测试](../web/monitor/src/MarkdownReply.test.tsx)覆盖 GFM 表格、嵌套列表、引用、链接标点、代码及禁止回复自动加载远程图片。

## 对话工具与会话恢复

2026-12-15 01:51（北京时间） · [本机页面](http://127.0.0.1:4276/#chat/main) · [桌面 1440](images/native-tools-desktop.png) · [窄窗 813](images/native-plus.png) · [手机 390](images/native-tools-mobile.png) · [接口示例](http-api.md#对话连接监控与健康明细)

- 本机演示工作区实测打开资料助手、从历史选较早一条、切到写作助手再返回、主动新建和刷新。恢复选择的旧会话，文字草稿隔离。写作助手在该工作区没有历史，另用两组已有历史的合成数据验证双向切换和刷新。上次选择仅保存在当前标签页，未保存选择时按助手读取最近更新的对话。
- 「＋」仅含附加文件、做到完成、Show and tell。用内存文本验证选择和移除，用模拟视频流验证单帧预览与自动停止。没有共享真实屏幕或外发文件。离线交互稿验证了工具菜单、模拟目标、切换和返回，截图使用占位示例。
- 对照本机 OpenMausBot 0.1.198 的消息、附件与目标卡逻辑。隔离库及模拟上游验证搜索问题保持原助手、原文、原线程，旧独立搜索配置不再分流。另验证目标归属、执行中和完成、附件引用、重复请求与访问控制。本轮没有向真实模型发送新问题或文件，未验证实际联网质量。
- `npm run build`、`npm test`（40 个文件，377 项）和 `npm run e2e:workbench`（四组）通过。测试库已清理。主要改动在 `web/monitor/src/ChatWorkspace.tsx`、`composer-tools.ts`、`NativeBots.tsx`、`server/routes/monitor/chat.ts`、`native-run.ts` 与[交互稿](../design/monitorbot-design.html)。

## 处理台精简

处理台现名「异常」，「全部事件」现为「全部异常」，见文首对照。

2026-12-15 01:34（上海时间）核对本机 [处理台](http://127.0.0.1:4276/#desk/todo) 及[离线交互稿](../design/monitorbot-design.html)。桌面、手机为本机演示数据。处置写入使用隔离测试库，未操作用户的工单，未向生产环境发布。

- [桌面](images/desk-overview.png) · [手机](images/desk-mobile.png) · [处置弹窗](images/desk-action.png) · [展开原始证据](images/desk-evidence.png) · [离线稿](images/desk-design.png)
- [对话](images/workspace-chat.png) · [监控](images/workspace-monitors.png) · [系统健康](images/workspace-health.png)

### 交互与接口

- `App.tsx`、`WorkViews.tsx`、`EventEvidence.ts`、`incident.css` 统一处理台和对话证据抽屉。左栏保留完整标题搜索。详情只引用本次研判关联的记录，首次展示至多 3 条。历史合并连续、结论与原因和规则版本相同的研判，保留每次时间及证据数。人工操作或通知会分开两段。处理记录与证据每次多显示 5 条，数量以接口实际返回为准，证据接口上限仍为 100 条。
- `server/routes/monitor/events.ts` 的 `GET /api/monitor/events` 无新增请求参数。返回片段 `{"items":[{"ticketStatus":"IN_PROGRESS","awaitingRecheck":true}]}`。仅有工单查看权限且已报告恢复、工单未关闭时标识为真。其他用户不通过该字段获知恢复报告。
- `POST /api/monitor/events/:id/actions` 保留原有权限与版本校验。示例请求 `{"requestId":"desk-demo-0001","action":"recheck","reason":"核对报告恢复后的连接记录"}`。说明记录核对意图，服务端另附实际判断。仅 `outcome` 为 `PASS` 才按恢复关闭。
- `ChatWorkspace.tsx`、`BotTasks.tsx`、`HealthPage.tsx` 和 `workbench.css` 调整搜索入口、行高、信息顺序。离线稿沿用预设样本，可在事件信息选择复评样本。实际页面使用服务端结果。

### 结果

- `npm run build` 通过。`npm test` 40 个测试文件、377 项通过。`npm run e2e:workbench` 四组通过，含六种视口下的主次页面、只读权限、对话草稿、任务、采集与复评。
- 独立浏览器脚本在 320、375、390、720、761、813、944、1112、1344、1600 像素宽度切换三个详情页签，展开记录，未见横向溢出。原始证据从 5 条加载至 10 条。
- 隔离用例从对话抽屉记录处置、报告恢复、无新证据复评保留工单。加入模拟成功连接后从 375 像素宽处理台直接复评，显示关单提示、待处理清空，在全部事件核对通知回执。离线稿单独验证缺证保留、通过关单、监控筛选及手机详情。

## 任务列表与步骤原文

2026-12-15，上海时间。本机 4276 接入已授权的隔离 OpenMausBot。此次验证读取已有任务，未重新调用 AI 或执行其中的命令。

- 实际列表共 94 条，首次显示最新 10 条，点「更多」后为 20 条。搜索 registry.npmjs.org 匹配 2 条，详情分别读取 6 步和 21 步，检查了完整 URL、授权状态、工具输入输出和截断提示。两条均可回到发起消息，对话中没有重复过程控件。
- 设计稿离线验证共 13 条，从 10 条追加至 13 条。合成浏览器用例验证 35 条按 10、20、30、35 递增，末页隐藏「更多」，无重复。工具原文按纯文本显示，未授权子任务不可见。详见[任务接口](http-api.md#只读任务请求示例)。
- `npm run build`、40 个文件共 376 项测试和 `NODE_ENV=test npm run e2e:workbench` 全部通过。未设置 NODE_ENV 的首次浏览器运行被模拟采集器的环境检查拒绝，之后在隔离测试库按 test 环境重跑通过。

## 原生助手默认启用全部工具

2026-12-15（上海时间），本机隔离演示工作台 4276 与 OpenMausBot 28799。此项取代下文早期仅限资料助手的 Kiro 授权方案。

- 实际网页新建表单可选 Kiro、Codex、OpenCode 和 OpenAI 兼容服务。已移除网页开关。[813 像素](images/native-all-tools.png) · [390 像素](images/native-all-tools-mobile.png)。离线设计稿新建 Kiro 助手再编辑，模型保留为 agent-default。
- 在网页分别保存资料助手和写作助手，两次均返回 200。向底座读回两者的配置，均无自定义工具白名单，电脑环境自动，访客浏览器开启，审批为 `ask`、`autoApprove=false`。没有连接新账号或逐项运行外部工具。
- 构建通过，40 个测试文件共 375 项通过，六种宽度的工作台回归通过。模拟底座覆盖新建和编辑、历史配置升级、保留自定义提示词和 MCP、终端待审批以及权限校验。[接口说明](http-api.md)

## Bot 设置精简

2026-12-15 本机 4276。已删除发送方式及下方控件，保留顶栏使用指南。网页验证 Enter 触发提交（测试请求在浏览器侧拦截），Shift + Enter 换行。已确认设置链接指向本机 OpenMausBot 的 `/?connect=ai`，刷新可用模型重新获取 `/api/monitor/chats/bots` 并返回成功。未操作密钥或登录。构建及六种宽度的工作台页面回归通过。[813 像素](images/bot-settings-813.png) · [390 像素](images/bot-settings-390.png)

## Kiro 工具权限修复

2026-12-15 00:52（上海）核对本机 4276 工作台，OpenMausBot 0.1.198 隔离实例。只调整 MonitorBot 和经用户明确授权的本机「资料助手」。未修改底座源码或其他助手的权限。

- **根因**　00:24 的线程 `eb97c699-017b-4a57-b42b-57aafcecfe83` 在 51 毫秒内报 `provider_error`。任务结果明确给出 `Kiro: native tool selection is not supported by this engine`。旧配置只列了三个访客浏览器工具，Kiro 在提交给模型前拒绝了该组合。
- **对照源码**　[引擎能力表](/Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/shared/tool-scope-support.ts)、[工具设置](/Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/src/components/bot-settings/ToolSelectionCard.tsx)、[ACP 发送校验](/Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/server/drivers/acp/core.ts)及 [Kiro 审批模式](/Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/server/drivers/acp/kiro.ts)。Kiro 只能限制外接工具，原生工具需整体保留。MonitorBot 依据明确授权保存配置并在发送前核对，旧白名单已自动修复并回读，`ask`、访客浏览器仍有效。其他助手、新建助手均不能继承该授权。未向命令或写入授予自动审批。
- **原句复测**　00:34 查询公开 CLI 用法时自动修复了工具配置。联调中处理了 Kiro 通用审批卡和网页调用的不同命名，一次公开搜索手动核对后单次放行。00:43 再次开新会话，网页 19.665 秒收到答复，长任务完成。这次明确沿用历史信息，没有重新联网。[原句截图](images/native-kiro-fresh.png)
- **实时读取**　00:43 另一轮核验成功读到 npm 元数据。底座对反复调用页面读取工具作出提醒，人工核对该次公开 README 后仅放行一次。[多步查询](images/native-kiro-verified.png)。00:49 另开线程 `7eac4121-e3d8-4df2-a891-eecd80940394`，指定读取公开 npm registry 的 name、bin、version。Kiro 通过 Fetch URL 成功读取，网页 38.82 秒显示包名、命令、版本 `0.1.10` 及来源。此轮全程无人干预。没有安装或执行该 CLI。[自动检索与步骤](images/native-kiro-auto.png)
- **回归**　构建通过，40 个测试文件共 372 项通过。实测历史失败保留并注明 Kiro 工具限制，工作台仅资料助手可选 Kiro，离线设计稿同步。已验证命令与写入不自动审批、跨请求不授权、非指定助手不可用及同轮无参数读页。[权限设置](images/native-kiro-settings.png) · [配置与接口](http-api.md#对话连接监控与健康明细)
- **边界**　Kiro 原生工具可能读取本机文件。仅本机隔离演示超级管理员开放。离开当前对话后，需回到原会话继续刷新审批。原对话保留历史失败记录，不自动重发。

## 多 Bot 与原生对话实测

2026-12-15（上海时间）。本机隔离环境，使用一条查找公开 CLI 的自然语言请求，未指定网站、工具或搜索关键词。此前受限对话在 2–4 秒内直接回复，未调用检索工具。新路径由所选原生助手判断是否检索。以下三次均新开对话，无安装、登录、文件发送或企业数据访问。

| 入口 | 执行情况 | 答案和来源 |
| --- | --- | --- |
| OpenMausBot 原生 API，00:10:33 | 35.340 秒，3 次调用中 2 次成功 | 读到 npm registry 元数据，返回包名、命令、版本 0.1.10 和用法，但引用的 npm 展示页未成功打开 |
| MonitorBot 网页 4276，00:11:49 | 35.043 秒，5 次调用中 4 次成功 | 包名、命令、版本一致，给出用法及两条本轮成功打开的 registry 链接 |
| OpenMausBot 桌面端，MausBot，Kiro default | 新会话手动输入原句，答复自述沿用昨天的查询结果 | 包名和命令一致，给出安装及帮助命令。未据此确认本轮联网，也未计入耗时对照 |

前两行复用同一专用「资料助手」、`deepseek-flash`、相同指令和访客浏览器授权，分别经原生任务与消息接口、实际网页输入框提交。耗时按底座用户消息到终态答复计算，单次样本无法判断稳定速度差。两端均未打开 www.npmjs.com 的包页面，改由 registry.npmjs.org 读取。网页返回了最新版和包元数据两条路径。这里只核对本次回执，不保证后续包版本。桌面连接另一实例，未更改其配置。

- **复核定位**　原生线程 `1e0c907e-9527-48e2-bdb6-820191749be7`，网页线程 `782912b8-48ac-4bd4-8ff6-1d2bfb8bf5c3`，网页会话 `edc15eb8-e25c-4d3d-8d2f-3538bbbcb225`。在[本机工作台](http://127.0.0.1:4276/#chat/main)的长任务搜索“cli”，按时间区分试验轮次。
- **过程核对**　早期试跑有一次读取工具参数错误导致拒绝。已补充通用工具使用说明，保留拒绝或失败记录，未经成功打开的链接标记未核验。最终网页运行展开 13 条步骤，刷新后仍为 13 条，长任务可返回并高亮发起消息。已验证切换助手草稿隔离、创建和编辑助手、390px 窄屏无横向溢出，离线设计稿可切换助手并演示查询。
- **回归**　`npm run build` 通过，`npm test` 39 个文件、366 项通过，`npm run e2e:workbench` 4 组通过。自动化使用本地测试库和合成数据，与上面的真实模型联调分开。
- **范围**　仅本机隔离演示超级管理员。当前会话打开时约每 1.2 秒回查，离开后待授权的网页调用可能暂停，重新打开原会话继续。仅按策略放行单次访客浏览器读取操作。未开放生产多用户、终端、文件、外部 MCP 或自定义 Skills。密钥管理入口指向本机底座，新浏览器可能需配对。
- [桌面回答](images/native-answer.png) · [展开步骤](images/native-desktop.png) · [窄屏回答](images/native-narrow-answer.png) · [窄屏步骤](images/native-mobile.png) · [助手配置](images/native-config.png) · [接口示例](http-api.md#对话连接监控与健康明细) · [设计稿](../design/monitorbot-design.html)

## 既有工作台验证

验证时间：2026-12-14（Asia/Shanghai）

项目自动化验证使用合成身份/数据和本机 PostgreSQL 18.7；大多数依赖通过 loopback/mock 隔离。另有真实模型联调：本机隔离 OpenMausBot 调用 DeepSeek，只处理合成对话、规则、采集器和事件。未连接企业身份源、真实业务数据或外部通知，未启用 Acts as me，仅向 DeepSeek 提交合成文本用于推理；未向外发送项目文件、源码、日志、截图或真实业务数据。OpenMausBot 源码目录只读。

## 只读任务与原对话

2026-12-14 23:13（上海），[本地工作台](http://127.0.0.1:4276/#chat/main) 使用已配置的本机 OpenMausBot 0.1.198 免登录服务。只对底座执行 GET，不使用账号、Bot Key 或发消息接口。工作台使用本地演示超级管理员。未连接生产环境。

- 实测 80 条列表记录均能打开，含 62 条线程中的 77 次运行与 3 条线程活动。10 条找到明确的本地发起消息。其余记录无可确认的原对话关联，未生成猜测链接。数量为本次快照。
- 在长任务搜索 `f3e157e2`。19:38:53 的公开网页检索由底座报告已完成，返回 9 条步骤，其中工具成功 3 次。二次读取顺序和 ID 一致。另抽取同一线程的 `0a081a76` 和 `6e420030`，每次各 2 条，不共享步骤。全部可读运行也按线程检查，无重复步骤 ID。
- 隔离合成数据验证已派发、执行中、需要用户处理、完成、子任务失败、未记录结果、跨节点游标、越权、上游不可用、长目标分页、计划和实际开始时间。合成测试中还在原消息后追加 26 轮，确认可以翻到旧页并定位。主子任务异常及计划回执使用合成场景，不代表真实环境存在相应故障。
- `npm run typecheck`、`npm run build`、`npm test`（39 个文件，361 项）和 `npm run e2e:workbench`（4 组）通过。浏览器截图来自实际 React 页面和隔离合成任务。[桌面 1360 × 960](images/tasks-desktop.png) · [窄屏 375 × 812](images/tasks-narrow.png) · [请求和响应](http-api.md#只读任务请求示例)。
- 入口与数据归属见 `server/routes/monitor/bot-tasks.ts`、`task-model.ts`、`task-receipts.ts`，展示与定位见 `web/monitor/src/BotTasks.tsx`、`ChatWorkspace.tsx`。测试见 `server/routes/monitor/task-model.test.ts`、`tests/monitor/reuse-goals-workbench.mjs`。

### 直接对话误报模型错误

2026-12-14 23:30（上海）在 4276 复核。用户提供的“你会写代码吗？”在同一轮先写入最终答复，5 毫秒后协调记录以 `failed / provider_error` 结束。`result` 为 `The coordinated turn was interrupted`，与底座 `server/index.ts` 的 `settleDirectFollowup` 默认中断文本一致。原映射只读了失败枚举，误报模型异常。没有修改上游或重发请求。

- MonitorBot 对这类中断单独核对请求与终态消息。已确认的单轮答复显示“已回复”，详情保留协调中断提示。真实错误、重试、子任务、工具流程和归属不明的记录不会被提升为回复成功。
- 本机 81 条列表与详情逐条一致，11 条能定位原消息。原 68 条误报均确认有对应的成功终态，步骤均为“收到请求 → 已返回结果”。另外 4 条已完成、5 条已取消、1 条需要用户处理、3 条状态未知均保持原状。
- 本地合成回归覆盖同线程两轮一成一败、跨页关联、重复消息、缺少终态、失败子任务和权限限制。构建、类型检查、363 项测试与 4 组浏览器测试通过。

## 对话登记监控需求

2026-12-14 23:42（上海）。本机 4276 已加载新版工作台，构建产物含需求跳转和追问，已移除需求邮箱新建按钮和登记表单。使用本地隔离库和合成身份验证写入，没有向现用项目登记测试需求。

- 明确指令直接入库。只说“添加监控需求”先追问，回复条件后写入原话并返回需求链接。浏览器模拟提交成功后丢失响应，重发沿用原消息编号，邮箱仅新增一项。点链接按需求编号精确定位，显示需求名称。登记未自动触发试跑，手动试跑与失败重试均通过。
- 问法、否定、取消、无效日期、只读模式和无权限均未新建需求。普通对话、模拟连接提醒与只读任务回归通过。`npm run build`、`npm run typecheck`、365 项自动化测试及 4 组 Chrome 浏览器测试通过。[对话接口](http-api.md) · [浏览器测试](../tests/monitor/pages-workbench.mjs)

## 页面逐项核对

2026-12-14（上海）在本机 4276 核对实际工作台。已打开的旧标签页仍保留旧控件，刷新后另发现窄屏下仍有时钟和加号。按标注截图和 HTML 交互稿源码逐项修正，未做逐像素比对。

23:22 使用本地合成数据复测对话侧栏。320、375、713、768、1112、1320 像素下检查历史栏左对齐、任务按钮右对齐和入口去重。另在 895 像素下收起任务栏、搜索历史并打开已有对话，核对消息内容与任务栏折叠状态。

| 页面 | 核对结果 |
| --- | --- |
| Bot 对话 | 左栏仅显示历史对话和搜索，收起任务栏后在标题最右侧展开，手机从右上角打开长任务。新对话与 Bot 设置在输入框的“＋”中。 |
| 处理台 · 待处理、全部事件（现为「异常 · 没处理的、全部异常」） | 保留事件列表、判断依据与底部处置操作。进入处理台后收起刚收到的告警提示。 |
| 监控 · 监控列表、需求邮箱（现为「监控需求」）、AI 述求箱、能力目录 | 切换标签不再重复显示大标题，搜索、筛选与操作就近放在列表上方。 |
| 系统健康 · 运行概览、通知回执、操作记录 | 近 24 小时统计与当前积压分开显示，回执与操作记录按权限分页。 |

本地浏览器回归覆盖以上 10 个视图，宽度为 320、375、713、768、1112、1320 像素。交互测试使用隔离数据库与合成数据，未验证生产通知送达。

## 设计稿与工作台同步

2026-12-14（上海） · 本机 4276 端口使用实际 React 构建。四个主入口共用顶部导航。处理台、监控和系统健康去掉重复标题栏，监控与健康采用横向标签。对话页右栏只读展示助手任务。操作记录按权限过滤。离线稿中的示例数据和故障演练未接入运行服务。

- `npm run typecheck`、`npm test`（38 个文件、352 项）、`npm run build`、`npm run e2e:workbench`（4 组）通过。浏览器在 320、375、768、1320 像素宽度检查主次页面、筛选和导航，另核对 320 至 1440 像素的对话页宽度。
- 浏览器仅在本地拦截事件列表响应，模拟新增一条告警插到首位。刷新后原事件仍选中，未提交的复评依据保留。未提交处置操作。
- 本地隔离库验证了试跑、审核、启用、定时采集、收到告警、查看依据、恢复复评、已关闭事件问 Bot、核对通知回执。只读身份不能查询操作记录。未使用企业账号、真实业务数据或外部通知渠道。

## 只读长任务

2026-12-14 22:10（上海） · 本机 Chrome 使用演示超级管理员访问 4276。右侧只有长任务，桌面右栏与 390 像素窄屏列表均显示 65 条。逐条点击打开 65 个详情，核对编号、处理过程与工具记录。对话助手 9 条、监控助手 46 条、搜索助手 10 条。10 条有工具执行，共 30 次。停止 5 次和重启恢复 1 次单列在时间线。其余记录不推测工具调用。数量是本次快照。

- 本机只读接口仅查询已配置助手。未使用 OpenMausBot 账号或代理身份。旧目标任务提交路由在启用只读接入时返回 404。离线 HTML 在 1536 与 390 像素下均可查看示例详情。
- `npm run typecheck`、`npm test`（38 个文件、352 项）、`npm run build` 和 `npm run e2e:workbench` 均通过。隔离回归覆盖工具成功与失败、空工具记录、加载更早记录、越权拒绝、敏感正文过滤、手机返回和草稿保留，也覆盖普通对话、定时采集、告警与恢复复评。未用真实企业身份或外部通知验收。

## 首次使用全流程

2026-12-14 21:44（上海） · 在单独的本地 PostgreSQL 测试库启动服务端和 Worker，用 Chrome 从空白演示管理员身份操作。普通写作联调使用已配置的模型。监控对象为两名模拟用户，通知限站内。没有写入日常演示库的监控或工单。

| 操作 | 实际结果 |
| --- | --- |
| 自我介绍、周会开场白、查未关闭告警 | 介绍明确个人对话和企业监控能力。普通消息有模型回复，初次查询为零，未开监控。 |
| 询问连接明细 | 旧版误返回告警。修复后 demo-user-01 当时共 39 次，最近 5 条含成功与失败。demo-user-02 按今日失败筛选，当时 8 条，分别标注定时采集和示例操作。 |
| 试跑、批准规则、批准采集方式、验证启用 | 第一条指定 demo-user-01，第二条从下拉框选 demo-user-02。两条 v1 各自运行，条件都是 5 分钟内连续 3 次失败。再次输入相同条件显示已有记录，取消未改变旧规则。 |
| 切换对话后收告警 | 第一轮发现角标不会自动更新。修复后第二轮生成示例告警，切到新对话仍出现提示和数字。追问与证据抽屉均为 21:12:02、21:14:02、21:16:02。 |
| 跟进、报告恢复、复评、回查 | 无新连接时复评保持打开。模拟成功连接后两单均复评通过。站内告警和恢复原因分开显示。已关闭查询从错误的 0 条修复为 2 条，追问第二条可回看原失败时间 21:04:37、21:06:37、21:08:37。 |
| 继续运行 | 第一条于 21:09 恢复，21:13 后仍按 5 分钟周期采集。21:33 后台依据 21:28、21:29、21:30 的连续失败再次告警。本次核对累计 14 轮完成，2 轮已排队，2 条已关闭、1 条未关闭，5 条站内通知已送达。 |

`npm run typecheck`、`npm test`（38 文件、352 项）、`npm run build`、`npm run e2e:workbench`（四组 Chrome 脚本）均通过。新增[首次使用回归](../tests/monitor/first-use-workbench.mjs)在独立 schema 中调用真实采集、研判和通知处理函数，覆盖重复检查完成后的按钮可见性、跨对话提醒、复评和已关闭告警。上表中的定时运行另由常驻 Worker 实测。已清理临时库。本地 4276 演示服务和 Worker 已更新，`/readyz` 返回 200，重新登录后持续监控和告警页可打开。

上述结果不代替首次使用者独立体验，也未验证企业身份、真实数据源、外部消息或生产稳定性。

## 工作台全页回归

2026-12-14 19:58（上海） · 本地 `release` · 合成身份及本机 PostgreSQL。验证对象为实际工作台，旧版离线稿保留为早期示例。本轮未连接企业身份、业务数据和外部通知，未重新请求真实模型。

- **功能**　[运行总览](images/user-guide/monitor-overview.png)和健康页只保留关键指标，36 项指标分组可查。事件和通知可筛选，列表与对话共用[证据及处置](images/user-guide/alert-action.png)。演示站实查总览、证据、静默时长、告警筛选、异常通知、健康和返回对话，未提交处置。`/readyz` 返回 `ready`。一个模拟数据源时效待确认，界面保留提示。
- **回归**　`npm run typecheck`、`npm test`（38 个文件，350/350）、`NODE_ENV=production npm run build`、`npm run e2e:workbench` 三组通过。测试使用独立本机测试库，浏览器在临时 schema 内执行写入，登录前会话接口预期返回 401。
- **覆盖**　[页面脚本](../tests/monitor/pages-workbench.mjs)核对登录与退出、对话、监控项、总览、需求、能力、健康、事件、通知。1320、768、375、320 px 均无整页横向滚动。验证子路径、浏览器后退与刷新、弹窗焦点、临时断线、空白和反向日期、重试幂等、并发重复试跑拦截、失败后刷新重试、筛选清除与只读权限。
- **关键路径**　[连接监控](../tests/monitor/connection-workbench.mjs)验证审核顺序、双击、刷新、切版失败保留原版本和权限撤销。[对话任务](../tests/monitor/reuse-goals-workbench.mjs)验证采集器复用、工具菜单、待授权、任务找回、停止及回到原对话。真实通知送达、生产并发、首次使用者独立体验仍需另验。

## 网页搜索与助手身份

2026-12-14 19:39（上海）｜本地 `release`，仅开发模拟登录。取代下节的固定新闻订阅实现。未登录 OpenMausBot 个人账号，未启用 Acts as me，未修改其源码或原助手权限。保留原对话和监控 Bot 的服务凭证。

- **实机**　安装 agent-browser 0.45.0 和 Chrome for Testing 153.0.8010.47，安装器核对包大小与 SHA-256。独立搜索 Bot 只配临时浏览器，逐次核准公开 HTTPS 打开和当前页读取、快照。重载本地服务后，原先等待输入的合成测试“为什么连接失败？”由底座自动恢复，未代答。未用企业文件或真实业务数据。
- **页面复现**　在本机工作台用合成超级管理员新建对话。“请问你是谁呀？”只出现 MonitorBot。“你能搜索今天有什么新闻吗？”得到 `READY`、三条带时间的标题和可点击的中国新闻网滚动页链接。另从“＋ → 网页搜索”输入“查一下 TypeScript 官方网站的介绍，给出官网链接”，得到 `READY` 和 `www.typescriptlang.org` 链接。网站由搜索 Bot 自选。页面验证只核对回复和实际浏览来源，未独立核实报道事实。
- **失败与隔离**　只填搜索前缀时发送禁用，搜索 `localhost` 返回 400 并保留草稿。调试中遇到外站证书错误及超时，未绕过证书校验。来源不可核对时不展示生成的新闻。[检索适配器测试](../server/monitor/adapters/openmausbot/search.test.ts)覆盖权限变化、站点限制、来源不符和单次授权。[对话集成测试](../server/routes/monitor/chat.test.ts)覆盖重试去重、原对话续问、旧身份展示和翻译不误拦。搜索不自动带入聊天上下文，查询词会交给模型并可能发往公开网站。
- **回归**　独立 PostgreSQL 测试库运行 `npm run typecheck`、`npm test`，37 个文件 **336/336 项**通过。`npm run build`、`npm run e2e:workbench` 均通过，包含输入框焦点、菜单、身份介绍和链接渲染。Vite 提示主包约 630 kB。部署约束见[接口说明](http-api.md#对话连接监控与健康明细)。

## 对话和事件页体验修复

2026-12-14 19:17（上海）｜本地 `release`。`npm run typecheck`、`npm run build`、`npm test` 通过，独立 PostgreSQL 测试库 **37 个文件，332/332 项**。`npm run e2e:workbench` 两组 Chrome 脚本通过。Vite 有主包体积提示。

- **输入和菜单**　聚焦时 textarea 无 outline 和边框，外框颜色不变。实测“＋”只显示目标任务、查今日新闻、查当前告警。示例只填入，已有草稿不被覆盖。侧栏和待处理仍可找持续监控。
- **回复**　[浏览器回归](../tests/monitor/reuse-goals-workbench.mjs)验证普通消息 1 次提交、1 次自动查询，回复出现后等待提示消失，期间输入保留。底座等待授权时提示用户去确认，无自动代批。
- **历史新闻验证**　当时曾用两家公开订阅各查得 5 条标题。该实现已移除，当前行为见[网页搜索与助手身份](#网页搜索与助手身份)。
- **事件**　[抽屉实图](images/user-guide/event-summary.png)只显示最近一次研判关联的 3 条失败记录，历史 6 条在详情中展开。375px 下抽屉和内容均宽 375px。已有恢复报告时直接显示复评。管理员与只读身份对照测试通过，隐藏内部处置记录。

## 三轮验收与复现

2026-12-14 18:33（上海）｜本地 `release`。使用专用 PostgreSQL 测试库、合成身份和模拟来源。演示库新增 019、020 两项迁移，第二次运行返回新增 0、已有 20。`npm run typecheck`、`npm run build` 和 `npm test` 通过，共 **35 个测试文件，324/324 项**。Vite 主包 627.72 kB，gzip 177.97 kB，仍有体积提示。

| 范围 | 验证结果 |
| --- | --- |
| [T06 复用与切版](../server/routes/monitor/collector-reuse.test.ts) | 14 项专项通过。同源有多个候选时绑定所选版本。实跑 Worker，两条规则共享第一批，切换后的第二批仅关联目标规则 v2。回退不改另一规则及历史事件。暂停、授权变化、范围不匹配、来源或映射变化、空数据、过期和字段异常均未误切换。 |
| [T11 对话与目标任务](../server/routes/monitor/chat.test.ts) | 16 项通过，含重复并发只提交一次、原会话与目标分离、跨身份及项目拒绝、配置变化、丢失响应、提交中停止与迟到回执。原生授权后的恢复仅用受控 Bot 验证。 |
| [浏览器分审](../tests/monitor/connection-workbench.mjs)及[复用与目标](../tests/monitor/reuse-goals-workbench.mjs) | 两组 Chrome 脚本通过。复用理由空白拦截，刷新恢复。审核中另一会话将采集器从 v1 升到 v2，旧提交返回 409，重新选择后显示 90 秒新周期且不带旧理由。暂停后启用 409，恢复并重验 200，采集器仍只有一个。375px 下普通草稿未传给模型，待处理数量与列表一致。刷新找回后本地停止，再查原线程仅 1 POST、1 GET，收到结果仍显示本地已停止，返回原对话，监控需求为 0。 |
| T14 混合负载 | 30.026 秒，100 个只读身份完成 3018/3018 轮，6036 次 GET。只读流程 P50/P95/P99 为 97/129/147 ms。两个合成 Bot 均参与，12 个任务全部收敛，未知 0。健康采样 91 次无失败，排队峰值 1。未设置生产阈值。 |

**真实模型核对**　本机 OpenMausBot 对合成文本返回 DONE。首轮 `d0afdb9a-f51a-4b9c-8e65-f58dcd0304c6` 算对 4 分钟内 3 次失败，却错误推断所有滑动窗口都包含这 3 次。补充窗口起止与次数要求并在详情标明模型分析仅作参考。复测 `b4acee73-ad54-4718-860a-0f264e0b8186` 使用同样三条记录，左开右闭，(09:00, 09:05] 为 3 次，(09:02, 09:07] 为 2 次，两项判断正确。[实际详情](images/user-guide/goal-check.png)。核验不生成监控、告警或工单。该样例不代表准确率，也未触发真实原生审批。

**复现**　按[二轮环境准备](#二轮验收与复现)运行四条命令。`npm run e2e:workbench` 当时串行运行两组脚本，现为 11 个，见文首。混合负载使用另一个空的回环测试库，令 `DATABASE_URL` 与 `MONITOR_TEST_DATABASE_URL` 均指向该库，使用合成身份与合成 Bot。

```sh
MONITOR_LOAD_BOT_COUNT=2 MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_VIEWER_INTERVAL_MS=1000 \
MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=300 MONITOR_LOAD_TASKS=12 MONITOR_LOAD_TASK_INTERVAL_MS=2600 \
MONITOR_LOAD_OPERATION_TIMEOUT_MS=20000 MONITOR_LOAD_WORKER_POLL_MS=150 npm run e2e:openmausbot-smoke
```

## 二轮验收与复现

2026-12-14 18:18（上海）｜本地 `release`。本轮只用回环测试库、合成身份与构造记录。上一轮的临时示例库从 17 项升级至 18 项迁移，重跑新增 0 项，原 v1 和工单可读。`npm run typecheck`、`npm run build` 通过，Vite 主包约 613 kB（gzip 174 kB）仍有体积提示。`npm test` 在 PostgreSQL 测试库跑完 33 个文件，300/300 通过。

| 验收 | 输入和观察 | 结论 |
| --- | --- | --- |
| [T08、T13 采集器正反例](../server/monitor/connection-pipeline.test.ts) | 超级管理员创建、分审并启用，替换模拟适配器 readPage 的合成输入，每页 2 条。走实际 pollCollector、任务领取、判定、完成、站内通知和 PostgreSQL。 | 新增 17/17。三次连续失败、边界 5 分钟和跨页乱序命中，只有一张工单和一条通知，关联 A-001 至 A-003 与运行版本。6 分钟、中途成功、跨用户、重投、末次成功未命中。缺段、冲突、同刻顺序不明和过期为 UNKNOWN。 |
| 补齐与迟到 | 初测发现显式缺段被永远判为不完整。现仅用同一请求、同一发生时间和相同结果的后到完整记录补齐。 | 原工单追加 RISK 或 PASS，迟到矛盾改为 UNKNOWN。不增发首条通知，补齐 PASS 不代替人工报告后的恢复复评。单独重启与回执证据见[上一轮](#工作台与连接监控回归)。 |
| [T06、T11 分审及重验](../server/routes/monitor/connections.test.ts) | 通用审批路径拒绝操作配对版本；专用入口反向审核，过期批次重复验证、缺请求编号、切换有效样本、旧页面及撤权并发提交。 | 旧请求和未授权提交均未切版。失效样本产生可回查的失败原因，只有服务端重新读取成功才启用。 |
| [浏览器回归](../tests/monitor/connection-workbench.mjs) | 实际 Chrome、编译后的 React、独立 API 和数据库。手册原句 Enter 发送、缺条件中途查数、审批双击、跨入口继续、退回草稿隔离和刷新、同条件查看、撤权后确认暂停、切换查看者。 | 通过。定位并修复选择框把 375px 页面撑至 531px 的问题。320/375/768/1280px 页面宽度检查通过。另有[模拟失败实图](images/user-guide/verification-retry.png)。 |
| [对话和长任务](../server/routes/monitor/chat.test.ts) | 12 项集成测试。按原顺序连续追问、证据过期、无来源、无记录、跨项目、撤权、等待授权后查询与回查、状态筛选跨页。 | 只读查询不发模型请求。未授权编号与不存在编号对外统一提示。状态筛选先于分页，未确认提交不归入已结束。 |
| T14 本地双合成 Bot | 沿用下节 30 秒配置，100 个只读身份，实际 30037ms。 | 查询 3019/3019 轮，6038 次 GET，用户流程 P50/P95/P99 78/182/233ms。12/12 项收敛，两个 Bot 均使用，每项 1 POST，0 未知。92 次健康采样无失败，队列峰值 1。无生产阈值。 |

**浏览器切版实测**　v1 验证批次 `bfe689d1-788b-41db-ade2-156d7986017c`。v2 首批过期，在对话及处理台重试均保留 `85924f65-1ec1-4314-85c3-99d64791bf4c`。改选缺失关联键后新失败批次 `9ef7a1a4-a9a6-49fc-a605-5cf8f75ff153`，仍运行 v1。按当前来源重新读取后 `3f021ad7-c020-48d5-a8e7-df39221f06ef` 成功，v2 生效。

**真实底座与只读核对**　通过本机 OpenMausBot 对话助手向已配置的模型发出合成问题“为什么连接失败？”。会话 `b7596b77-067e-4262-bed9-004b97722400` 返回 WAITING_APPROVAL，未代为批准，不能记作该问题已答复。修复等待时阻塞本地查询的问题后，重开同一会话，“不要监控，只查未关闭的告警”和“第一条为什么告警？”均引用 `5916b279-ccc2-419e-961a-00eae785b563`，原对话仍待授权。另打开预置 RUNNING 记录 `9c951cf2-39ef-4c3f-82a8-5a211977fa22` 和 Worker 已结束任务 `a3314206-e77e-4d17-94e4-b575b0d3ffec`。为排除后台轮询干扰，取数前停止该测试库 Worker。查询前后需求、规则、采集器、来源记录、事件、通知、操作、作业均为 `0/1/1/8/1/1/9/13`。历史对话和访问审计正常记录。原生审批后的完成路径仅用受控 Bot 验证，未向底座发送文件。

**复现**　`MONITOR_TEST_DATABASE_URL` 指向回环地址、库名以 `_test` 结尾的专用 PostgreSQL 18 测试库。浏览器脚本自动创建并清理独立 schema，使用本机 Chrome 与 Playwright。若项目外安装 Playwright，可设置 `PLAYWRIGHT_MODULE` 为模块的绝对路径。脚本不读取模型凭证，不依赖线上服务。

```sh
npm run typecheck
npm run build
npm test
npm run e2e:workbench
```

**待验**　首次用户无引导体验、真实身份与业务源授权、外部通道送达及生产负载。模拟首批样本开关仅在本地 fixture 开放。

## 工作台与连接监控回归

2026-12-14 18:02（上海），本地 `release`。Node 26.13.0、PostgreSQL 18.7、全新隔离库迁移 17 项。以下 ID 是当次临时库的核对记录，重跑会生成新 ID。

| 范围 | 操作与结果 |
| --- | --- |
| 工程 | `npm run typecheck`、`npm run build` 通过。`npm test` 含 PostgreSQL 集成，31 个文件、268 项通过，无跳过。Vite 提示主 JS 约 605 kB，gzip 约 172 kB。 |
| 对话 | 本机 OpenMausBot + DeepSeek。原研判 Bot 限制结构化请求，因此单独配置受限对话 Bot。用虚构代号做两轮追问，第二次能复述首轮代号。会话 `198b5e63-fc53-4696-ae60-9a6c4459bff1` 随后查未结告警、追问第一条、查长任务，分别返回 4、1、5 个引用。三次只读查询走本地服务。另以 [集成测试](../server/routes/monitor/chat.test.ts) 验证权限、幂等、等待状态及业务表无副作用。 |
| 工作台 | Chrome 桌面、375px 窄屏，核对草稿找回、角色、待处理、任务和故障入口。桌面用手册原句实走试跑、分审、验证、示例告警、报告恢复与复评。[工作台截图](images/user-guide/workbench.png) 与离线稿分开。 |
| 切版 | [Worker 测试](../server/monitor/runtime-versions.test.ts) 从 source_events 联查 monitor_events 及两类版本。`1-approved-rule`、`2-stale-cutover`、`3-success` 实际依次为 1/1、1/1、2/2，事件关联采集快照全部相同。另测来源失效拒绝切版、恢复后验证、暂停、并发、回退与旧任务迟到。 |
| 采集续跑 | 发现同一周期升级时，旧键含采集器版本，造成同一事件误报内容冲突。修正为来源与事件 ID，保留旧键兼容及内容校验。[同周期切版回归](../server/routes/monitor/connections.test.ts) 先复现失败，修正后首轮 5 条、同批新版 0 条新增、下一周期 5 条新增。两个原失败采集器补测均读取 5 条并产生下一轮调度。 |
| 时间与恢复 | [连接样本](../server/monitor/connection.test.ts) 覆盖恰好 5 分钟、超窗、中途成功、重复、跨用户、乱序、缺段和冲突。模拟发生时间改用数据库事务时钟，解决毫秒偏差导致的未来事件，演练批次与随机记录隔离。恢复无新证据不关闭，仍有风险继续跟进，成功才结案。[回执测试](../server/monitor/notification-contract.test.ts) 用模拟通道核对提交未知后只查原回执。 |

**一次实际告警链路**　`demo-user-01` 在 17:45:59、17:47:39、17:49:19 连接失败，均为合成记录。投递只写源事件，由常驻 Worker 生成 1 张工单和 3 条证据。17:49:22 新成功记录支持复评，工单 `RESOLVED`，风险与恢复站内通知均为 `DELIVERED`。

- 来源 `e9d1323a-256f-4f64-8204-8f3fefb381bc`，验证批次 `61c4c86d-a474-43a3-80b5-2568b506642d`，首条操作 `80e2182e-aaf3-4905-bb33-66603b3ecdf4`。
- 规则版本 `bd6a3109-8d81-412e-993f-84b5c5a24cc1`，采集版本 `8e3074c2-e382-4084-a5f1-a9e5236f9bb2`，事件 `bbcfb0ae-ef2d-4a7e-8db5-8f6880c6ef51`，工单 `1386ffbe-893b-4a40-a766-9ab2ac1a3920`。
- 失败请求 `c980d1ea-c787-4068-bb07-c965e6a8bf34` 加后缀 `-1/-2/-3`，成功请求 `0c7dac67-043e-4396-a45a-bd16484ff82a-1`。通知 `a8a03feb-6d0d-4067-9e15-f7b9bde815ef` 与 `b07d6c63-abc1-4097-b755-441c4e73d42a`。

**重启续算实测**　独立演示库用 API 新建并分审启用 `demo-user-02`。在来源入库层依次写入 `restart-drill-1214-1/2`，两项运行结果为 PASS，工单和通知均为 0。停止常驻 Worker 并启动新进程，以原采集器版本投递 `restart-drill-1214-3` 两次，首次 inserted=true，重放 false。第三项 Worker 结果 RISK，事件 `a05fbf0f-fd89-474b-a9b3-2e8ea103616f`。按来源引用联查 evidence、notifications，1 个事件、1 张工单、3 条证据、1 条 DELIVERED 通知。此项验证进程切换后重建窗口，未模拟数据库断电。

**混合负载复验**　使用独立回环测试库和合成 Bot。普通冒烟通过。双 Bot 初次将 12 个任务间隔设为 1700ms，未覆盖 30 秒，时长检查拒绝。保留原断言改用 2600ms，首次通过 3100/3100 轮。切版修复后全链路重跑 30033ms，100 个只读身份 3025/3025 轮、6050 次 GET，用户流程 P50/P95/P99 为 73/100/118ms。两个 Bot 均参与，12/12 任务收敛，每个任务仅一次 POST，未知 0，任务观测 P50/P95/P99 为 218/323/323ms。92 次健康采样无失败，排队峰值 1。真实生产容量和延迟门槛仍待业务负载验证。

```sh
MONITOR_LOAD_BOT_COUNT=2 MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_VIEWER_INTERVAL_MS=1000 \
MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=300 MONITOR_LOAD_TASKS=12 MONITOR_LOAD_TASK_INTERVAL_MS=2600 \
MONITOR_LOAD_OPERATION_TIMEOUT_MS=20000 MONITOR_LOAD_WORKER_POLL_MS=150 npm run e2e:openmausbot-smoke
```

**未验范围**　真实身份源、企业数据与外部送达、首次使用者无引导测试、生产 SLO、多业务域和全量交互矩阵。完整分期见 [实施 TODO](MonitorBot实施任务todo清单文档.md)。

## 环境

- Node.js `v26.13.0`；PostgreSQL `18.7`；项目分支 `release` 跟踪 `origin/release`。本轮代码仅本地提交，不推送。
- 项目 `.env` 为本地忽略文件，权限 `0600`，含 MonitorBot 本机 URL、Bot ID/API key 等连接配置；DeepSeek 模型凭证保存在 OpenMausBot 隔离数据目录的应用配置中。两侧凭证均不写入版本库或验证文档，也不在日志回显。
- OpenMausBot 本机源码部署版本 0.1.198，由 com.openmausbot.serve LaunchAgent 运行；专用数据目录与默认用户目录隔离，并创建 MonitorBot 专用 Bot。OpenMausBot 官方 API 定向测试仍使用独立临时 fixture。

## 已完成验证

> 本节是 2026-12-14 的记录：当时 `npm test` 为 23 个测试文件、213 项通过（见本轮增补）。当前全量结果见文首「2026-12-17 当前 release d4a94d9 状态」。下方标为“历史全量测试快照”的计数只保留当时结果；专项测试计数只表示对应专项。

| 验证 | 结果 |
| --- | --- |
| OpenMausBot 官方隔离 API 定向测试（独立 fixture，不计入项目套件） | `pnpm exec vitest run server/bot-api.e2e.test.ts server/bot-api.test.ts`：2 个测试文件、26 项通过。覆盖正常回复、thread 查询/续聊、禁用/错误 key、限流、审批及受限执行；该官方 fixture 本身没有 Unix socket、多 Bot 持续容量及进程重启隔离测量。 |
| MonitorBot Bot API 私有 Unix socket | `server/monitor/adapters/openmausbot/client.test.ts` 和 `server/config.test.ts` 定向共 25 项通过，覆盖 socket POST/GET、Bearer 认证、无重定向、配置互斥及路径边界。`npm run e2e:openmausbot-smoke` 的第一段常驻 Worker 流程使用临时 Unix socket mock 完成需求/规则/事件处理，后续 HTTP mock 场景继续覆盖审批、补查、恢复与模拟用户闭环。实际 OpenMausBot socket 路径、文件权限及容器挂载未验收。 |
| 项目测试套件（2026-12-14 全量快照） | 截至 2026-12-14，`npm test`：23 个测试文件、213 项通过（本机 loopback PostgreSQL 18.7 disposable 项目库，经 `.env` 的 `DATABASE_URL` 连接）。覆盖超级管理员与只读用户权限、组织/项目等权轮转及 12:1 积压下的无饥饿调度、并发来源事件容量拒绝与事务回滚、前端 API 超时/取消/错误处理、规则字段类型与数值比较、Bot 联合规则/采集器草稿合同、来源刷新周期到证据过期时间的推导、新鲜度健康状态，以及采集轮询审计成功率、最近一次来源轮询失败/恢复、凭证拒绝/脱敏/恢复、Bot 明确 502 故障与成功后恢复、排队等待、Bot 限流策略配置、受影响规则健康指标；新增模拟用户来源单测和 Worker 入库集成验证、OIDC Worker scope 解析测试、超级管理员权限路由及 Unix socket 配置/HTTP 传输测试、管理员规则预览 RISK/PASS/UNKNOWN 与只读副作用断言、能力目录筛选与状态校验，以及超过 100 条无关规则时的精确规则匹配回归；原有租户 RLS、幂等、租约恢复、来源游标、通知和证据生命周期测试均通过。 |
| 本机真实 OpenMausBot + DeepSeek E2E（仅合成数据） | 临时 PostgreSQL 18 上由 MonitorBot API/Worker 真实调用本机 OpenMausBot 0.1.198 专用 Bot。模型生成的规则/采集器联合配置分别写为 PENDING_REVIEW 版本；合成事件结果为 RISK、UNKNOWN、UNKNOWN，RISK 事件有证据、工单及已送达站内通知，严重级别与模型返回一致。UNKNOWN 样例包含模型草稿中未明确通过的检查，按当前判定规则继续保留 UNKNOWN。Viewer 可读授权证据，写入返回 403，跨范围能力/健康查询为 0；登出返回 204，随后匿名请求返回 401。该次通过验证实际 Bot/API/模型调用和待审配置落库，不证明模型准确率、真实数据源或生产容量。临时 API/Worker 与 PostgreSQL 已清理，常驻 OpenMausBot 服务保留。 |
| T07 本机真实多字段 `needs_data` E2E（仅合成数据） | 隔离 PostgreSQL 18.7 上的本地 API/Worker 实际调用本机 OpenMausBot 0.1.198 与配置模型。合成已批准规则要求 `supplementalNote` 和 `approvalState` 同时满足；Worker 从已批准 fixture 采集器仅返回这两个获准字段，脚本核对持久化 `supportingEvidence` 无额外字段、补查轮数与补充证据数一致且不超过 2。结果为 `dataRound=1`、一份合并字段的补充证据、总证据 2 份、`RISK`、工单已创建、`validation=accepted`。真实模型选择在一轮合并两个字段；尝试要求顺序两轮时仍返回合并请求，因此不记为双轮验收。临时 API/Worker 和数据库均已清理。精确双轮、需审批续查和故障恢复仍只有 mock 证据，不代表真实来源或生产效果。 |
| T14 合成单/双 Bot Worker 对照（非生产容量验收） | 在两份独立临时 PostgreSQL 数据库中使用相同参数：100 个合成 viewer 各跑 1 轮、20 个监控任务、提交间隔 50ms（λ≈20/s）、Worker 轮询 50ms、每次合成 Bot 回复延迟 150ms。N=1：20/20 完成、20 次 Bot POST、操作观测耗时 P50/P95=1,646/2,886ms、混合运行 3,868ms；N=2：两个不同 Bot ID 均收到任务，20/20 完成、20 次 Bot POST、P50/P95=821/1,034ms、混合运行 1,991ms。两组均为 0 失败/UNKNOWN。该结果说明在本机 mock 延迟和本次小样本下增加 Worker/Bot 可缩短队列等待；样本短、延迟人工设定、测试阈值未配置，不代表真实 Bot、稳定吞吐、线性扩容或生产容量。复现可分别设置 `MONITOR_LOAD_BOT_COUNT=1` 和 `2`，并用 `MONITOR_LOAD_REQUIRE_ALL_BOTS=true` 验证每个 mock 实例实际收到请求。 |
| T04/T08 本地模拟用户数据源 | 新增 `SimulatedUserSourceAdapter`，用 `fixture://simulated-user/<用户标识>` 生成每周期 5 条随机活动；按 `scope.userId` 隔离，带 `synthetic: true`、稳定事件 ID 和可跨重启续采的分页游标。4 项单测通过；PostgreSQL 18 Worker 集成核验批准/启用采集器每轮读取 5 条、同采集窗口再次轮询只读不重复入库，`source_events` 和评估任务进入现有持久化链路。仅 development/test 可启用；没有访问网络或真实账号。 |
| T04 能力目录筛选 | `GET /api/monitor/capabilities` 接收 `domain`、`objectType`、`tag`、`status` 精确筛选，标签按数组成员匹配，公开状态 `AVAILABLE` 映射至存储态 `ACTIVE`；组织/项目范围与 Viewer 脱敏规则不变。Skill 同引用更新正文会保留未显式修改的目录元数据。路由集成验证筛选命中/无匹配、非法状态返回 400 和跨组织不可见；内置浏览器用合成目录验证标签筛选只显示 Skill、不可用状态显示空结果、清除恢复两条记录。定向 2 个测试文件/12 项通过；全量 22 个文件/209 项、typecheck、build、diff check 通过。真实企业权限模型和业务数据源仍未验收。 |
| T04/T08/T09/T10 模拟用户端到端闭环 | `tests/monitor/openmausbot-worker-smoke.mjs` 通过实际管理员 API 创建模拟用户能力、采集器和已批准规则，随后启动常驻 Worker；5 条随机活动共触发 6 次合成 Bot mock POST（其中 1 次模拟上游 429；健康 API 记录限流队列/审计，持久重试后操作 DONE），生成 5 个 `RISK` 事件、判定、证据、工单和 `DELIVERED` 站内通知，5 个评估任务均为 `DONE`。API 核对管理员和只读用户都能读取这 5 条事件，且只读用户可读取证据。内置浏览器查看管理员事件证据详情及通知记录，再以只读身份确认事件列表有“查看证据”、没有处置写入按钮。规则、Bot 和通知均为本地合成实现，不代表真实 AI、OpenMausBot 或企业通知接入。 |
| T10 管理员处置与待发送通知静默 | PostgreSQL 路由集成覆盖确认/静默/恢复时事件与工单状态同步；静默事务将关联的 `PENDING` 站内通知改为 `SILENCED`，事件详情保留该状态，随后调用 Worker 投递函数返回 `SILENCED` 且未调用 adapter。已开始的 `SENDING` 发送不声称可撤回。专项两文件 11 项通过；本轮全量测试 21 个文件/202 项、类型检查和构建通过。仅验证本地站内通知。 |
| T10 可配置站内恢复通知 | 规则版本 `notificationPolicy.recoveryNotification` 默认关闭。PostgreSQL 集成覆盖关闭时不通知、开启后由确定性规则和 Bot PASS 关闭活动工单时创建 `PENDING` 的 `RECOVERY` 通知，并由本地 `deliverNotification`/in-app adapter 持久化为 `DELIVERED`；首次 PASS 无活动工单不通知，重复处理仍只有一条。策略单测 1/1、规则集成文件 7/7、完整 `npm test` 23 个文件/211 项、`npm run typecheck` 和 `npm run build` 通过。内置浏览器在一次性隔离 PostgreSQL 完成勾选、保存 v2 待审核版本、刷新并重新打开确认设置保持；随后停止服务并删除临时数据库和环境文件。真实 IM 与真实送达未涉及。 |
| T10 风险恢复通知页面最终态 | 一次性隔离 PostgreSQL 中通过实际 `evaluateSourceEvent` 产生风险→PASS 恢复，并调用 `deliverNotification` 得到 `DELIVERED`。内置浏览器以合成超级管理员查看通知记录：恢复通知显示“已恢复：release-ui-recovery-demo”、判断理由、证据时间和“已送达”，风险通知仍为“待发送”。结束后停止 loopback 测试 API 并删除临时数据库与环境文件。仅证明本地站内通知的状态和页面呈现，不代表外部通道。 |
| 类型与生产前端构建 | `npm run build`（包含 `tsc --noEmit`）通过；Vite 构建成功，生成本地 `dist/web`。 |
| 全流程及 OpenMausBot Worker loopback 集成 | 本轮干净临时 PostgreSQL 上 `npm run e2e:openmausbot-smoke` 通过，脚本在 loopback 启动本地 API、Worker 和合成 Bot。E2E 确认工具型能力和无适配器来源不会关闭缺口；无效 inputContract/参数、任意 collector 根字段被拒绝；必填参数缺失时复检保持 `OPEN`，有效但非空参数因 fixture 适配器不消费而不能启用（409）。同一对象/范围/窗口/风险口径的需求，会按业务域和期望时效拆分缺口；三组变化样例各自形成独立缺口。需求/复检、人工澄清留痕与自动复试、规则/采集器审核、事件 `RISK / PASS / UNKNOWN`、证据/工单/站内通知、权限隔离均通过；澄清重放返回原 operation，缺口未补齐继续保持打开，Viewer 写入返回 `403`。Bot 流程共 **14 次 POST（含 2 次联合规则/采集器配置草稿）和 5 次主流程 thread GET**，覆盖 `202 working` 续查、事件和配置草稿 `202 needs_approval` 后的延迟续查及审批完成、坏 JSON 保留 UNKNOWN、丢回执保持 `SUBMIT_UNKNOWN`。新增待处理期间规则版本变化和来源能力撤权场景：新规则获批、或来源能力标记为 `UNAVAILABLE` 后，迟到 Bot 回答均返回 `UNKNOWN`，verdict 均不引用证据（0 个 evidence ID）。联合草稿合同为 `monitor.request-config-draft.v1`，服务端校验 outputContract 的授权字段/类型、inputContract 参数及采集周期；fixture 参数必须为空。规则与采集器版本在同一事务中分别落为 `DRAFT/PENDING_REVIEW`，重复试跑向原规则和采集器追加新待审版本，旧的已批准版本保持 ACTIVE。需要审批的 thread 采用持久检查任务和递增轮询，审批后以原 thread 取回结果；不重发原 POST。needs_data 回合严格绑定事件数据源/对象，读取已批准 fixture collector 的授权字段，持久化补充证据并在同一 thread 连续补查两轮；每轮分别保存证据，最终提示含原始及两轮补充证据，`verdict.evidence_ids` 引用三份记录，操作完成为 `VALIDATED`。强杀正在等待 Bot 回执的 Worker、将提交记为陈旧并重启后，恢复为 `SUBMIT_UNKNOWN`，事件仍为 `UNKNOWN`，观察期内无重发；合成 API key 未进入 prompt。该脚本使用规则型 mock，不是实际 OpenMausBot 实例，也没有真实 AI 调用。 |
| 本地监控闭环和引用权限 | `npm run e2e:openmausbot-smoke` 内的服务 E2E 通过：需求/缺口复检、规则与采集器独立审核和启用、事件判定、证据/工单/通知以及组织隔离均通过；未登记 Skill 版本写入返回 `422`，管理员等授权角色可查询登记的 Skill 引用，只读用户看不到 Skill 引用、通知策略和凭证引用。单独运行 `npm run e2e:smoke` 前需先启动 API；本轮未把 API 未启动时的单命令连接拒绝记作产品失败。 |
| T07 版本化 Skill 指引 | 能力目录创建/更新 Skill 正文时按稳定引用递增能力版本；规则版本创建时固化 `skillRef`、能力 ID/版本、SHA-256 和正文。更新能力目录不会改写已有规则版本快照。Worker 只向 OpenMausBot 传入绑定到批准规则版本的快照，并将 Skill 明确标为不可信参考文本；不能覆盖规则、权限、证据与输出合同。正文上限 4,000 字，单次提示中 Skill 总量上限 6,000 字，超限关联规则会增加 `UNKNOWN` 项，缺少指引不会被当作 `PASS`。审核界面可展开快照；Viewer 无法读取正文和引用。PostgreSQL 集成、目录 API、提示合同和权限测试通过。本机真实 OpenMausBot + DeepSeek 合成 E2E 创建 Skill v1 并绑定规则，完成一次授权 `needs_data` 补查，最终 `RISK`、2 份证据、1 张工单；操作计划中的正文、能力版本和 SHA-256 与登记快照一致。此专项 E2E 不代表真实企业数据或模型准确率。 |
| T14 本机混合负载样例 | `MONITOR_LOAD_DURATION_MS=30000 npm run e2e:openmausbot-smoke`：100 个唯一 viewer 每秒执行一轮事件列表及证据详情，30 秒内每人 30 轮；3,000/3,000 工作流成功、6,000 次 GET、0 失败。4 个合成监控任务按 7,500ms 间隔提交，λ≈0.13/s；来源事件 k=1/任务；单 Bot N=1、Bot POST k=1/任务；4/4 operations DONE，0 未知/未结束。来源事件提交延迟 P50/P95/P99 为 10/392/392ms；operation 从提交到轮询观察终态的耗时为 647/892/892ms（200ms 轮询间隔）。viewer 延迟 P50/P95/P99 为 440/512/556ms，max 571ms；viewer API 吞吐 200/s；3,004 个混合工作流约 100.1/s。压测脚本进程 RSS 起始/峰值/结束为 50,795,272/145,717,696/128,235,320 bytes，进程 CPU 约 8.7% 单核、0.87% 宿主归一值；宿主 load average 2.84/3.53/5.49，10 核。CPU/RSS 不含 API、Worker 或 PostgreSQL；业务负载比例和阈值未确认，故只作为本机合成测量，不能代表生产容量。另以容量上限 1 并发提交两事件验证一项接受、一项 429、拒绝事务无部分业务记录，完成后可用原 requestId 重试；12:1 队列压力集成验证轻载组织在第二调度轮获得任务。 |
| T14 最新 30 秒普通验收 | 2026-12-13 在临时 PostgreSQL 上运行 `MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`，结果 `acceptancePassed:true`，测试后删除数据库。100 个合成 viewer 完成 3,000/3,000 工作流和 6,000 GET，0 失败；4/4 监控任务 DONE，λ≈0.13/s、N=1、Bot POST 1 次/任务。健康采样 87 次/0 失败，队列峰值3、运行任务峰值1、活跃操作峰值1、Bot 限流0。来源提交延迟 P50/P95/P99=9/86/86ms；操作终态观测=216/552/552ms；viewer=82/109/138ms、最大148ms；混合工作流约100.1/s。负载脚本 RSS 起始/峰值/结束=49,910,560/126,891,928/125,990,688 bytes，CPU约4.2%单核、0.42%宿主归一值；宿主负载均值2.94/3.10/3.56（10核）。资源不含 API、Worker、PostgreSQL；业务阈值未设。 |
| T14 最新全栈资源采样（本机合成） | 2026-12-14，临时 PostgreSQL 18.7，`MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`：100 个身份并行只读，30,017ms 内完成 3,002/3,002 工作流、6,004 GET、0 失败；4/4 监控任务 DONE，λ≈0.13/s、N=1、Bot POST=4。Viewer 延迟 P50/P95/P99=89/117/124ms、最大133ms；来源提交=13/75/75ms；operation 终态观测=433/646/646ms；87 次健康采样无失败，队列峰值4。额外采样 API RSS 峰值163.6MiB、Worker 117.8MiB、E2E harness 83.2MiB、load runner 151.2MiB、PostgreSQL 容器147.2MiB；PostgreSQL `docker stats` CPU 快照峰值30.57%。内存值为各进程在73.5秒完整 E2E 生命周期内独立采样峰值，不能相加。压测 runner 自身 CPU 为1,528ms/30.0s，即5.1%单核、0.51% 10核宿主；宿主 load average=5.84/4.58/4.31。macOS `ps %CPU` 是进程生命周期平均值，未用作 API/Worker 窗口峰值；容量阈值未配置。仅合成 mock 样本，不代表生产容量。 |
| T14 高频压力观察（非验收） | 2026-12-13 在临时 PostgreSQL 上运行 `MONITOR_LOAD_OBSERVATION_ONLY=true MONITOR_LOAD_DURATION_MS=10000 MONITOR_LOAD_TASKS=50 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`，测试后删除数据库。100 个合成 viewer 完成 1,001/1,001 工作流、2,002 GET、0 失败；50/50 来源事件入队，10 秒 λ=5/s、N=1，0 次来源提交失败；逐任务 10 秒观察截止时 7 DONE、43 UNSETTLED，Bot POST 7 次。来源提交延迟 P50/P95/P99=6/56/66ms；已完成操作=263/618/618ms。健康采样 77 次/0 失败，队列峰值45、运行任务峰值1、活跃操作峰值43、Bot 限流等待峰值43；负载脚本 CPU约4.1%单核、RSS峰值133,347,032 bytes。结果为 `acceptancePassed:false`。本项目 Worker 默认对每个 Bot 使用每60秒10次的本地限流策略（可配置，非 OpenMausBot 官方配额）；该样例展示了默认保护策略下的限流和积压，未验证持续吞吐或业务时限。第一次相同测试曾在本机测试库留下43个限流队列，已按唯一 run ID 仅关闭这些合成 jobs/operations，防止以后启动 Worker 处理残留样本。 |
| T14 可配置限流下的 5/s 合成验收 | 2026-12-13 在临时 PostgreSQL 上设置 `MONITOR_BOT_API_RATE_LIMIT=500`、`MONITOR_BOT_API_RATE_WINDOW_MS=60000` 后运行 10 秒/50 任务样例，测试后删除数据库。50/50 来源事件接受并完成、Bot POST 50 次、未知/未结束/失败均为0，约10.2秒结束；来源提交 P50/P95/P99=7/57/72ms，操作观测=413/672/704ms。39 次健康采样无失败，队列峰值5、运行任务峰值1、活跃操作峰值3、限流0。100 个合成 viewer 完成 1,039/1,039 工作流和 2,078 GET、0 失败。该配置只是本项目压测参数，不代表真实服务配额或业务目标，结果不能外推为生产容量。 |
| T05/T06 数据能力、澄清和连接器参数边界 | `connector-parameters.test.ts` 17/17；全量 E2E 确认只有精确对象和完整授权范围、ACTIVE `DATA_SOURCE`、受支持 `fixture://` 适配器且合同参数可满足，数据能力才会解除缺口。新增人工澄清：保留答复人/时间/前序描述，追加进需求上下文并自动按新版本复试；幂等重放复用原 operation，缺口未补齐仍 OPEN，Viewer 写入被拒。内置浏览器核对 Viewer 可展开查看提交人/时间而没有答复表单，超级管理员在待澄清需求中可看到答复输入框。仅有 TOOL/未支持来源保持 `OPEN`；结构化范围中只差部门字段仍保持 `OPEN`，范围完全一致后才 `RESOLVED`；未登记参数与恶意/无效合同被拒绝，未知值不回显。符合安全子集但含非空参数的采集器可作为草稿和待审核版本保存，批准启用时由于 fixture 适配器不消费这些参数而返回 `409 CONNECTOR_PARAMETERS_UNSUPPORTED`。未连接真实来源，E2E 不证明真实来源读取成功。 |
| T10 通知内容、授权详情与状态呈现 | API 返回通知对象类型/业务引用、级别、理由、证据时间和关联事件详情可用状态；`SENDING` 显示待发送，`FAILED / UNKNOWN / SILENCED` 保持不同状态。E2E 验证同项目 viewer 可读授权事件详情，其他组织的通知列表为空且事件详情为 404。内置浏览器核对通知页字段和“查看授权详情”抽屉。没有接入真实 IM、按用户单独授权或升级/静默/恢复时限策略。 |
| T11 首期普通用户只读范围 | 用户确认首期普通用户只读查看事件/证据。API E2E 验证 viewer 可读授权事件与证据，事件处置 POST 返回 `403`，跨组织详情返回 `404`；需求写入 `403`，退出 `204` 后匿名 session 为 `401`。内置浏览器以 viewer 登录，能读事件列表和证据详情；配置页的审核、暂停、创建版本按钮禁用。OIDC 登录已通过合成 Provider 的浏览器验证；企业权限映射和生产用户接入仍待真实 IdP 验收。 |
| T03 超级管理员范围和只读边界 | PostgreSQL 路由集成覆盖超管创建能力、提交/读取需求、创建并分别审核/启用采集器和规则、处置事件；审计保留 `super_admin`，Viewer 写入返回 `403`，另一组织数据不可见。新增通用 OIDC 授权码 + PKCE：签名 ID Token 验证 issuer/audience，校验 state、nonce 与 PKCE；subject 白名单映射 `super_admin`，其他有效身份默认为 `viewer`，已撤销成员不自动恢复；审计不保存 token 或原始 subject。Worker scope 专项测试覆盖 fixture 范围、显式 OIDC 单工作区和缺失配置拒绝（3/3）。历史全量测试快照：19 个测试文件/182 项通过；当前全量结果见文首。内置浏览器经合成 Provider 分别登录超级管理员与只读用户并退出。企业 IdP、真实账号/角色映射、凭证服务和生产配置尚未验证，部门隔离仍未建模。 |
| T12 健康指标可读性和组织隔离 | API 将健康数据按当前组织/项目汇总；来源新鲜度按 ACTIVE 数据源登记的 `refresh_seconds` 计算。近 24 小时采集轮询成功率从带租户范围的 `collector.poll` 审计结果统计，不把 job 成功完成误当来源读取成功；当前故障看每个采集器的最近一次结果，不受 24 小时统计窗口清除。PostgreSQL 故障恢复集成模拟第二页断连，确认 warning 与 `SOURCE_UNAVAILABLE`、已提交分页游标保留；恢复后续采读，当前故障提示清除，24 小时历史失败数/成功率仍准确。store 测试覆盖 25 小时前仍未恢复的失败，内置浏览器确认当前故障数为 1、近 24 小时轮询为 0 且告警持续；跨项目计数为 0。新增常驻 Worker loopback 恢复验收：mock Bot 对 1 条活动先返回 HTTP 429，健康 API 观测到 1 个 `botRateLimitedJobs` 与 1 次 `botRateLimitEvents24h`，重试任务持久排队，操作最终为 DONE；其余 4 条一次完成。最新 `npm test` 20 个文件/190 项、`npm run build` 和 `npm run e2e:openmausbot-smoke` 均通过。PostgreSQL 集成测试确认明确的 `SOURCE_CREDENTIAL_INVALID` 会显示 INVALID 与健康告警，审计错误文本经过脱敏，后续成功轮询清除当前故障；未探测凭证仍为 UNKNOWN。常驻 Worker E2E 模拟 OpenMausBot 返回 HTTP 502，健康 API 显示 `BOT_BOT_FAILED`/`UNAVAILABLE`；明确失败的操作保持 FAILED 且不会自动重发，需由操作员按授权恢复流程处置；同 Bot 后续成功调用清除不可用计数，连接状态回到 UNKNOWN，不把单次历史成功当健康探测。真实源/凭证/Bot 连通性探测、业务等待阈值和企业故障恢复仍未验收。 |
| T04/T08 来源分页、推送鉴权与持久游标恢复 | SourceAdapter 单测 12/12；PostgreSQL 18 采集集成 3/3；来源推送端点 6/6。机器推送凭证从独立环境变量载入，服务端按 source ID、组织/项目、登记的 `credentialRef` 和对象类型校验；无效/缺失 token、引用不匹配及非回环 HTTP 均被拒绝。允许列表代理可传递 HTTPS 协议，未授权地址伪造 `X-Forwarded-Proto` 仍被拒绝；来源身份写入审计；请求重放和同一 sourceEventId 重复投递不会重复建任务。游标恢复测试用 27 条样本：第一页提交 25 条后强杀持有任务租约的子进程，确认 25 条事件/评估任务与 RUNNING 租约已持久化；租约到期后第二子进程重新领取（attempts=2），只读取剩余 2 条并完成任务，最终各 27 条，游标清空、错误清除。调用了生产 `claimJobs` / `completeJob` 仓储操作，但未启动常驻 Worker 主循环；没有连接真实来源、验证实际源凭证、补收语义或新鲜度规则。 |
| T09 证据校验与事件/工单生命周期 | PostgreSQL 集成验证同业务对象的持续风险合并、重复处理幂等、PASS 恢复关闭工单、后续风险重新开事件/工单；事件保留 3 个来源关联、证据与判定记录。已登记 `refresh_seconds` 现在同时生成普通事件与 Bot 源证据的 `stale_at`，集成断言核对期限等于刷新周期；过期证据面对 Bot PASS 回执被降为 UNKNOWN、无效证据不引用，RISK 与 UNKNOWN 子项同时保留且整体为 RISK。新增 Worker loopback 竞态验收：Bot 等待期间批准新规则版本或将来源能力设为 `UNAVAILABLE`，迟到回复均为 `UNKNOWN` 且 verdict 不引用证据；具体流程见上一行。历史全量测试快照：18 个文件、175 项通过；当前全量结果见文首。真实来源的观测时间语义、未设置刷新周期的策略、真实凭证服务撤销语义、真实模型、人工升级及生产通知/工单策略仍未验收。 |
| T13 规则场景回放与适配器替换 | 安全规则评估器单测 21/21；PostgreSQL 集成回放六类合成发版样本及三个 invoice 样本，invoice 逾期/已付款/状态缺失分别得到 RISK/PASS/UNKNOWN；逐条核对事件、verdict、批准规则版本和证据快照。替代通知 adapter 将同一合成 RISK 样本送达后，数据库中的回执、通知→工单→事件→verdict→证据关系保持一致。2026-12-14 新增管理员规则预览 API 与工作台按钮；管理员浏览器以三条本地合成来源事件确认 RISK/PASS/UNKNOWN 各 1 条，接口返回 `sideEffects:false`，PostgreSQL 核对来源/事件/通知/任务数量未变化，Viewer 返回 403；另用 501 条合成来源验证只试算 500 条、标记 `truncated`，最多返回 25 条引用。只读试算最多覆盖近 24 小时，不返回原始 payload，潜在告警数不扣除去重/静默。当时全量测试 22 个文件/208 项通过，构建通过。尚无已标注历史业务样本、真实模型精度数据、告警频率业务阈值、真实来源/通知通道替换验收。 |
| T14 本地操作和恢复说明 | README 记录 API、前端、Worker 和数据库的本机启动方式、纯只读/混合负载条件、合成角色操作范围、证据核对、异常提示与清理步骤；HTTP API 文档说明 PostgreSQL 持久分页游标、新会话/进程强杀后续采及来源事件过载合同。100 个不同 viewer 与 4 个获批配置下的 30 秒合成混合负载已并行回放；项目容量拒绝与小规模跨组织无饥饿场景已通过数据库集成验证。持续高频压力、目标资源、生产公平性和容量阈值仍未验收。 |
| 通知状态和崩溃恢复合同 | 通知合同 PostgreSQL 测试 8/8 通过：发送前写入 `SENDING` 与尝试次数；已送达/失败/未知不会因本地重启而自动重发；陈旧 `SENDING` 归为 `UNKNOWN`，迟到结果不能改写未知。只有本地 in-app adapter 接入，未验证外部 IM 的真实回执。 |
| 健康 API 与浏览器工作台 | 健康响应和通知映射测试通过；健康 API 将排队、过期租约、失败操作等报告为可解释事项，按登记刷新周期计算来源新鲜度，连接性和凭证未探测时保持 `UNKNOWN`。内置浏览器以合成管理员完成需求试跑、规则/采集器分别审核和启用、事件详情查看、人工处置保存后刷新核对；API E2E 覆盖缺口复检、需求澄清、无权写入和租户隔离。 |
| 配置暂停、版本回滚与新版本编辑 | 内置浏览器用合成数据完成 v2 暂停、回滚并启用 v1、再次暂停、重新启用已批准运行版本；每一步刷新后由服务端状态确认，最终显示运行版本 `v1` 且状态运行中。随后编辑规则和采集器：差异预览分别显示定义、Skill 引用、通知策略、凭证引用和采集周期变化；无效通知策略 JSON 会阻止提交。仅使用已登记 Skill 引用的规则版本可保存；新规则和采集器版本均保存为 `PENDING_REVIEW`，重载后可读回配置快照，当前运行版本仍为已批准 v2。版本差异工具单测 4/4 通过，`npm run build`、全套 `npm test` 和 `npm run e2e:smoke` 通过。数据只在本机一次性 PostgreSQL 容器中，最终停止并清理。 |
| OpenMausBot 许可 | 核心仓库许可为 Apache-2.0；`enterprise/` 是单独许可目录。本项目当前没有依赖该目录。 |
| T12 Bot 明确失败后的人工恢复 | `npm run e2e:openmausbot-smoke` 通过常驻 Worker 和 loopback Bot mock 验证：同一对象首次返回 HTTP 502，健康 API 显示 `UNAVAILABLE`；只读用户调用重试返回 `403`、未确认返回 `400`、过期版本返回 `409`；管理员明确确认后对同一 operation 仅新增一次 POST，操作完成为 `DONE`，重复 requestId 返回原 `202`，健康页清除当前不可用项。`SUBMIT_UNKNOWN` 调用重试返回 `409 BOT_RETRY_NOT_ELIGIBLE`。`npm test` 20 个文件/190 项、`npm run typecheck`、`npm run build` 和本次 E2E 均通过。 |

### 2026-12-14 最新验证增补

- OpenMausBot 本机源码部署与真实 API 联调：在 /Users/zhongxuan_li/Desktop/bot-project/OpenMausBot 以 Node.js 26.13.0 执行 pnpm build 通过（Vite 有 CSS pseudo-element、循环分包和大 chunk 警告），以独立数据目录启动 macOS LaunchAgent com.openmausbot.serve。OpenMausBot 0.1.198 主服务和 Bot API 分别只监听 127.0.0.1:28799、127.0.0.1:28800；launchctl 报告 running，GET /api/health 返回 200、static:true，首页返回 HTML 200。MonitorBot 专用 Bot 已接入 DeepSeek，Acts as me 未启用；项目连接凭证仅在本机忽略文件/隔离配置中。未修改 OpenMausBot 源码或默认 ~/.openmausbot 数据。
- `npm test`：22 个测试文件、209 项通过；`npm run typecheck`、`npm run build` 通过。`npm run e2e:smoke` 在本地 PostgreSQL、API 和 Worker 均启动后通过；本轮 `npm run e2e:openmausbot-smoke` 也通过，Worker 首段经 Unix socket mock 完成研判流程。
- 规则命中预览的内置浏览器验收：以本机合成超级管理员进入规则审核页，点击“预览命中”，页面显示风险 1、未命中 1、UNKNOWN 1（该标签现为「判不了」）、潜在告警 1；展开样本可见三种结论。路由集成同时验证 Viewer 返回 403 且预览前后来源事件、监控事件、通知和任务计数不变。潜在告警只是已存样本试算值，不是预测或实际送达频率。
- 模拟用户采集器快速入口：管理员在能力目录输入用户 ID 和采集周期，服务端幂等地创建仅 development/test 可用的用户隔离来源能力及待审采集器草稿，并在同一事务写入审计。创建后必须独立批准和启用。浏览器完成创建、批准、启用；临时 PostgreSQL 查询确认 scope 仅含 `demo-codex-20261214`，采集器为 ACTIVE，来源收到 65 条活动事件。API 集成测试覆盖创建、请求幂等重放、sourceRef/scope/cadence 持久化及 Viewer 拒绝。`npm test -- server/routes/monitor/super-admin.test.ts server/monitor/adapters/source/simulated-user.test.ts` 2 个测试文件/6 项、`npm run typecheck` 和 `npm run build` 通过。数据全为本机合成数据，临时数据库已停止；没有接入真实用户目录或业务来源。
- OpenMausBot 服务端复核：LaunchAgent `com.openmausbot.serve` 仍从 `/Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/server/openmausbot.ts` 直接启动版本 `0.1.198`，运行态为 `running`，`GET http://127.0.0.1:28799/api/health` 返回 HTTP 200；监听仅限 loopback，数据目录为 `~/Library/Application Support/OpenMausBot-MonitorBot`。未重启服务、改动源码或触碰已有会话数据。
- MonitorBot T10 时间窗静默：管理员选择 1–10080 分钟（默认 60）；截止时间、静默前工单和事件状态及独立到期任务均持久化。恢复或新一轮静默会使旧任务失效；到期处理恢复原状态，并在最新结论仍为 RISK/UNKNOWN 时持久化一条站内提醒。PostgreSQL 超级管理员集成测试实际执行计时静默路由、到期任务处理与通知创建，断言恢复到 ACKNOWLEDGED、新提醒 PENDING、到期任务 DONE。内置浏览器确认事件操作表单默认值和时长边界提示；详情接口返回 `silencedUntil`。完整 `pnpm test` 23 个测试文件/211 项、`pnpm run typecheck`、`pnpm run build`、`git diff --check` 通过。测试临时改写的截止时间仅用于加速到期场景；本地 API 已停止，OpenMausBot 服务保持运行。
- MonitorBot T12 定时任务健康分类：`queuedJobs` 只统计已到期可执行任务，`scheduledJobs` 单列未来执行任务；等待时长和积压告警使用可执行队列。健康单测和 PostgreSQL store 集成通过，覆盖可执行任务与未来 Bot 限流任务的分类。全量 `pnpm test` 23 个文件/212 项通过。
- 能力目录筛选：在隔离 PostgreSQL `127.0.0.1:55434/monitorbot_test` 上验证 API 精确筛选/状态边界和 UI 流程。浏览器以合成超级管理员按 `skill` 标签筛到单条 Skill；切换不可用状态显示“没有匹配的能力”；清除恢复两条合成记录。超级管理员路由与 API 单测 2 个文件/12 项，全量 `npm test` 22 个文件/209 项，`npm run typecheck`、`npm run build`、`git diff --check` 通过。临时 MonitorBot API/Vite 和测试数据库已停止；真实来源与企业权限仍未接入。
- `npm run e2e:openmausbot-smoke`：loopback API、常驻 Worker 与合成 Bot mock 全链路通过，Bot mock 总计 15 次 POST（含配置草稿与健康用例）；模拟来源专属 6 次 POST，其中一次 429 持久排队后恢复。5 条目标用户事件各产生 1 条 RISK 监控事件、verdict、证据、工单和已送达站内通知；5/5 评估任务 DONE。API 核对了管理员与只读用户的可见范围。测试同时启用另一条同为 `user_activity`、但绑定不同 capability 的批准规则；目标事件只按自身 capability 的规则评估，未发生跨来源规则匹配。
- 新增 migration 009，为 source event 保存接收时 `capability_version`。来源凭证引用在 Bot 请求等待期间变化（能力仍 ACTIVE）时，迟到 verdict 为 UNKNOWN、evidence ID 为 0；规则版本变化和来源设为 UNAVAILABLE 两项竞态也保持 UNKNOWN 且不引用证据。跨 capability 规则隔离由 PostgreSQL integration 和 Bot Worker E2E 覆盖。
- 最新 30 秒混合负载命令：`MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`，`acceptancePassed:true`。100 个 viewer 各 30 轮，3,000/3,000 工作流成功、6,000 GET、0 失败；4/4 监控任务 DONE，λ≈0.13/s、N=1、每任务 1 次 Bot POST。健康采样 85 次、0 失败，队列峰值 14、运行任务峰值 1、活跃操作峰值 1、Bot 限流 0。viewer P50/P95/P99=125/148/154ms、最大 158ms；来源提交=17/102/102ms；操作终态观测=343/530/530ms。混合工作流约 100.1/s、viewer API 约 200 GET/s。压测脚本 RSS 起始/峰值/结束=49,517,224/122,171,536/106,311,056 bytes，CPU 约 6.4% 单核、0.64% 宿主归一值；宿主负载 3.67/3.00/3.10（10 核）。这些资源数据不包含 API、Worker 或 PostgreSQL；未设置生产阈值，不能外推生产容量。
- 验证未外发文件或真实业务数据。真实企业 IdP、业务源/凭证、外部通知与容量 SLO 仍未接入或确认。

- T05 查询完整性：需求同组查找、能力完整 scope 匹配、缺口复检和需求详情关联均改为数据库精确查询；没有可用的精确匹配能力时试跑只创建/更新缺口，结果为 `GAPS`，规则与采集器目录不增加无绑定草稿。`npm run e2e:openmausbot-smoke` 中的 API smoke 验证了需求/澄清/复检及无草稿边界。真实业务来源和业务口径仍未接入。
- T09 规则查找：研判只查询当前 capability、objectType 及 ACTIVE/已批准版本的规则。PostgreSQL 回归先插入 120 条无关草稿，再处理目标来源事件，仍得到 `RISK`；避免旧实现只扫描前 100 条而漏掉目标规则。受影响的 Gap、Rule、Collector 和关联 Request 详情路由也使用精确筛选；无效 UUID 在数据库查询前返回空结果。
- 本轮验证：全量 `npm test` 23 个文件/213 项通过；针对性 Store 与规则评估测试 2 个文件/23 项通过；`npm run typecheck`、`npm run build`、`git diff --check` 通过。`npm run e2e:openmausbot-smoke` 使用 loopback mock Bot 和项目 `.env` PostgreSQL，通过完整 `e2e:smoke`；100 个只读身份各完成 1 轮（100/100 工作流、200 次读取），4/4 监控任务完成，模拟用户 5/5 风险事件均有证据、工单与已送达站内通知，总计 15 次 mock Bot POST。该次不是 30 秒容量验收。
- 单独运行 `npm run e2e:smoke` 曾在 10 秒内观察到一项 operation 仍为 `QUEUED`；当时数据库存在先前的 `collector.poll` 工作，但无法确认它是根因。该单独运行不作为通过证据；同一 smoke 脚本随后在 `npm run e2e:openmausbot-smoke` 的 mock Worker 场景中通过。共享本地预览库的旧任务会影响独立 smoke 的可重复性，后续独立验收应使用干净的 loopback PostgreSQL。

## 明确限制和未验证项

- Worker 已通过真实配置调用 OpenMausBot/DeepSeek，POST 前持久化 SUBMITTING，并执行严格 JSON 合同解析、每 Bot 全局滚动窗口限流及中断恢复；monitor.request-config-draft.v1 与单轮 needs_data 补查均有真实模型合成 E2E，needs_data 双轮取证、需审批续查和 thread 故障恢复仍由 loopback mock 验证。联合配置草稿绑定当前项目获准的 fixture 能力、outputContract 字段/类型和 inputContract；规则、采集器分别写入待审核版本，并在同一事务保存；同一需求复试会为原规则和采集器追加待审版本，绝不自动批准/启用。需要审批的 thread 可续查。
- MonitorBot 的 per-Bot API 保护默认值为 10 次/60 秒，现可用 `MONITOR_BOT_API_RATE_LIMIT`（1–10,000）和 `MONITOR_BOT_API_RATE_WINDOW_MS`（1,000–3,600,000）配置。它是本项目运行策略，不是已核实的 OpenMausBot 官方配额；真实连接前需按获准 Bot 配额设置。配置单测覆盖默认、合法覆盖和非法范围。
- 此前曾单独用 DeepSeek 对合成规则样例做两次合同检查；本轮完成两次真实 MonitorBot → OpenMausBot → DeepSeek 的合成数据 E2E，分别验证研判/配置草稿及单轮 needs_data 补查。请求只包含合成配置/事件，没有发送项目文件、源码、日志或真实业务数据。MonitorBot Bot API 凭证保存在权限受限的忽略文件，模型凭证保存在 OpenMausBot 隔离配置；该单次结果只能证明集成调用与合同落库，不代表模型准确率或生产效果。
- T08 已实现合成来源的 PostgreSQL 持久分页游标和来源专属 Bearer 推送认证；每页事件、评估任务与游标同事务，机器凭证限定租户/来源并匹配能力的 `credentialRef`，非回环请求要求 HTTPS。模拟页错误、新数据库会话及轮询 OS 子进程强杀后，均能从已提交游标继续；进程恢复集成通过生产 `claimJobs` / `completeJob` 仓储操作验证到期租约重领，但没有启动常驻 Worker 主循环。未配置真实来源凭证，也未验证源端超时、补收语义和数据新鲜度；当时轮询适配器对非 `fixture://` 来源返回 UNKNOWN。（2026-12-17 注：现已有本机文件、本机 git 和插件 HTTP 来源，`server/monitor/adapters/source/factory.ts:48`、`:55`；其余未登记的来源报 `SOURCE_NOT_READY`，`:60`。真实 GitHub 等插件来源未联调。）
- T09 合成能力配置了 `refresh_seconds` 时，普通事件证据和 Bot 研判源证据会自动生成 `stale_at`；缺少刷新周期时仍无法判定长期有效性。真实来源的观测时间语义尚未确认，规则版本变化、来源撤权与 capability/credentialRef 轮换竞态已通过本机 E2E；真实凭证服务撤销语义仍待验。
- T10 当时仅接入本地站内通知适配器（2026-12-17 注：现已有飞书渠道插件 `server/monitor/channels.ts:78`、`:232`，只有替身测试，真飞书未联调）；规则可显式启用风险恢复通知，默认关闭，且只在 `PASS` 关闭活动工单时创建。管理员可设置事件级时间窗静默，到期恢复原状态，风险仍在时创建一条新提醒。升级策略、按用户通知权限、外部通道和真实送达回执尚未接入或验收。已开始的 `SENDING` 外部投递无法由本地状态变更撤回。
- T12 健康接口按组织/项目汇总来源新鲜度和已持久化任务状态；近 24 小时采集成功率依据 `collector.poll` 审计结果。最近一次失败会形成待关注项，超过 24 小时仍保持到后续成功轮询，24 小时历史失败指标单独滚动统计。真实企业数据源连通性、推送凭证有效性、Bot 健康探测和业务等待阈值仍未实现或验证，不能据此判定企业连接健康。
- 当时生产启动要求有效 OIDC 配置、HTTPS 回调、会话密钥及工作区 ID（2026-12-17 注：现在不配 OIDC、也不开 `LOCAL_FIXTURE_AUTH` 时按个人电脑模式启动，只许绑回环地址，`server/config.ts:237`、`:245-246`；配了 OIDC 时 issuer 和回调仍要 HTTPS，`:185-192`）；只验证过本地合成 Provider，未对接真实企业 IdP，不能视为已完成生产身份接入。企业凭证服务、真实数据源/通知、健康故障模拟及目标环境的持续混合并发也未验收。来源事件已有按项目的未完成任务容量上限，超限返回 429；拒绝路径仅用合成并发样本验证。跨组织轮转在小规模积压测试通过，仍需用生产租户注册表、工作负载和业务 SLO 复验。
- 最新普通验收（2026-12-14）为临时 PostgreSQL 上的 30 秒 soak：100 个 viewer 各 30 轮、6,000 GET、3,000/3,000 viewer 流程成功；4 个监控任务分布在窗口内，λ≈0.13/s，4/4 DONE，单 Bot `N=1`、每任务 1 次 POST；85 次健康采样无失败、队列峰值14；viewer 延迟 P50/P95/P99 为 125/148/154ms。另一个 10 秒高频观察以 λ=5/s 接收 50 项，其中 7 完成、43 未收敛，显示 Bot 限流积压；该观察未通过验收。持续高频排空、多 Bot 扩展、业务阈值和目标部署容量仍未验证。
- 将本项目限流调为 500 次/60 秒的隔离 mock 回放以 λ=5/s 完成 50/50，排空约10.2秒；默认 10 次/60秒样例则仅 7/50 完成。前者仅证明本地保护值可配置和 mock 队列能处理该负载，不能证明真实 OpenMausBot 配额、真实模型吞吐或生产容量。持续高频目标、多 Bot 扩展和业务时限仍未确认。

- T11 持久需求对话时间线：迁移 `013_request_conversations.sql` 新建按组织/项目隔离的消息表并回填已有需求与澄清；需求创建、补充答复和试跑状态/结果在数据库中持久关联，包含需求版本、operation ID，以及可用的 Bot ID、OpenMausBot thread 和规则/采集器草稿版本。工作台可从需求项展开查看用户消息、流程状态和助手试跑摘要。浏览器确认时间线实际呈现；`super-admin.test.ts` 2/2；全量 `pnpm test` 23 个文件/212 项；`pnpm typecheck`、`pnpm build`、`git diff --check` 通过。`pnpm e2e:openmausbot-smoke` 通过，其中验证了用户澄清、试跑结论、审批续查后的 `READY` 状态，以及 Bot/thread 和草稿链接；套件的 100 个 Viewer/4 个监控任务是一次性合成检查，不能作为容量验收。T11 当时部分实现：对话只是监控需求/试跑的持久时间线，不提供首页 Bot 自由聊天或跨轮复用主线程（2026-12-17 注：现已有首页对话和主会话，`migrations/015_chat.sql`、`server/routes/monitor/chat.ts`）；真实 IdP/企业数据接入仍待验证。

## 可复现命令

`npm run e2e:openmausbot-smoke` 会自启动 loopback API、Worker 和合成 Bot，并跑完整 E2E 与只读负载样例。若单独复现其它检查，在启动本地 PostgreSQL、执行迁移后运行：

```sh
npm test
npm run typecheck
npm run build
npm run e2e:smoke
npm run load:smoke
```

`load:smoke` 默认为只读；混合负载可在本地已有 ACTIVE 规则及对应数据能力、API 和 Worker 时运行 `MONITOR_LOAD_MODE=mixed npm run load:smoke`。集成命令会自动使用单个合成 Bot 测量，并由脚本记录 Bot POST 次数；独立运行时除非已知 Bot 数，否则 N 报为未知。

停止本地服务后再停止 PostgreSQL 容器。自动化脚本会拒绝非 loopback 地址；只对隔离 fixture 执行。浏览器回归 `npm run e2e:workbench`、`npm run e2e:memory` 及其余脚本见文首。

### T06 分步审核界面（2026-12-14）

- 审核页默认规则优先，可在“审核详情”切换成采集方式优先；队列按类型、对象、名称排序。审核意见、退回错误和规则预览以类型/配置 ID/当前版本为键，提交仍调用对应类型、ID 和 `expectedVersion`。
- 每次只开放队列第一项。成功提交后，下一项需点击“继续审核下一项”才可提交；退回未填写原因时由页面阻止提交。规则说明要求复用时记录已核验采集器 ID、版本和原因，并继续独立审批规则。
- 内置浏览器在本机合成超级管理员会话中验证默认顺序、反向切换、单项审批、下一项锁定/解锁和退回原因必填。为检查提交后的锁定状态，批准了一条合成规则 v1；本地开发 fixture 数据由 28 项待审变为 27 项，未调用 OpenMausBot 或发送外部数据。
- `npm test` 23 个测试文件/213 项通过；`npm run typecheck`、`npm run build`、`git diff --check` 通过。T06 仍未完成：审核页尚未读取试跑消息中的规则/采集器 ID 与版本来呈现复用关联，也未要求退回修改后重新试跑；真实业务来源未接入。
