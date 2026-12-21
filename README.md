# MonitorBot

**功能越来越强，界面越来越简单，用户越来越不用操心。** 每次改动都要能说清用户少做了什么。见[最高设计原则](AGENTS.md#最高设计原则)。

**目前可用的工作台**　面向个人电脑的 AI 助手。打开就能查本机记录、登记监控需求。接入模型后，你只和一个主 Bot（默认叫 moni）对话，它按任务创建并管理子 Bot，每个任务一个子会话。打开时回到主会话。只有未来使用云服务时才考虑 MonitorBot 账号。

[打开这台电脑上的工作台](http://127.0.0.1:4170/#chat/main)（默认端口 4170；`.env` 改过 `PORT` 时换成对应端口） · [使用手册](docs/MonitorBot用户使用手册.md) · [现有工作台交互稿](design/monitorbot-design.html)

## 看看 moni 有没有进步

[主会话](http://127.0.0.1:4170/#chat/main)顶部直接显示 moni 和上次相比的表现。点开看跟进写稿、合表各做对多少，也能暂停或恢复。个人工作台每周自动用同一组虚构任务评测一次，使用真实模型额度。关机期间到期的只补一次。首次完成后留作下次比较。[实测结果和方法](docs/个人助理/MonitorBot成长评测.md)

## 构建 macOS 安装包

在 Apple 芯片的 Mac 上准备好 Node.js 26、npm、Xcode 或可用的 Swift 命令行工具，以及 OpenMausBot。在项目根目录运行下面的命令。

```sh
npm run package:mac
```

输出 `release/MonitorBot-<package.json 版本号>-arm64.dmg`，面向 Apple M1 及更新芯片、macOS 13.5 及以上。每次从当前工作区重建，包括尚未提交的源码。应用内的构建号随时间更新。类型检查、迁移校验、签名检查、原生窗口启动和磁盘映像校验通过后，才替换同版本的上一个安装包。

- **构建机** 默认从 `/Applications/OpenMausBot.app/Contents/Resources` 读取开源服务、连接设置页面、浏览器组件、技能和许可文件，排除 `enterprise`。其他路径可设置 `OMB_RESOURCES_PATH`。首次构建会下载并校验独立 Node 和 PostgreSQL，缓存在 `tmp/mac-cache/`。项目依赖按锁文件在空目录安装，构建不载入项目的 `.env`，不连接开发库。
- **试用者** 打开 DMG，把 MonitorBot 拖到「应用程序」再启动。无需安装 Node、PostgreSQL 或 OpenMausBot。在「设置 → Bot 设置」选择已登录的本机工具，或点「模型连接设置」自行填写 API Key，再创建主 Bot。模型服务可能需要联网并使用个人额度。安装包不提供共享模型或密钥。
- **运行与数据** 关闭窗口后后台继续运行，点 Dock 图标回到主会话。用 ⌘Q 完全退出。安装版单独使用 `~/Library/Application Support/MonitorBot/desktop/`，在首次启动时建库，新增迁移前备份停机数据库，日志在该目录的 `logs/`。它不会自动导入开发目录的数据。更新前请先完全退出，替换应用即可。
- **验证安装包** 运行 `npm run test:mac`。脚本只读挂载 DMG，将应用复制到临时目录并卸载映像，再用隔离环境验证启动、会话、设置、重复打开、端口冲突、备份和退出恢复。不会调用模型或修改个人配置。
- **签名** 默认使用本地临时签名。可设置 `MONITOR_MAC_SIGN_IDENTITY` 指定本机 Developer ID Application 证书进行签名。脚本不上传安装包、不执行 Apple 公证。未经公证的下载副本可能被其他 Mac 拦截。

## 本地开发

[机制复盘](docs/个人助理/MonitorBot机制复盘.md)记录反复返工的原因和回归方法，也说明如何查看本机自动汇总的失败分布。

- Node.js 26 LTS
- PostgreSQL 18
- 启动仅绑定本机端口的 PostgreSQL 测试实例：
  `docker run --rm --name monitorbot-pg18 -e POSTGRES_USER=monitor -e POSTGRES_PASSWORD=monitor -e POSTGRES_DB=monitorbot -p 127.0.0.1:55432:5432 postgres:18-alpine`
- 复制 `.env.example` 为本机 `.env`，填入本机数据库地址：`MONITOR_MIGRATION_DATABASE_URL` 用表的所有者账号（上面容器里的 `monitor`），`DATABASE_URL` 用应用自己的角色 `monitor_app`。个人模式无需会话密钥。不要提交 `.env`。
- `npm install`
- `npm run db:migrate`（用 `MONITOR_MIGRATION_DATABASE_URL` 连库，不填时用 `DATABASE_URL`）
- `MONITOR_APP_DB_PASSWORD=<至少 16 位> npm run db:app-role` 建应用角色 `monitor_app`（不是超级用户、没有 BYPASSRLS），再把同一密码写进 `DATABASE_URL`。`.env.example` 设了 `MONITOR_REQUIRE_APP_ROLE=1`，应用连库角色能绕过 RLS 时拒绝启动。
- `npm run dev` 启动 API
- 另一终端运行 `npm run dev:web` 启动工作台
- 需要后台任务时再开一个终端运行 `npm run worker`
- `npm run build` 后运行 `npm start`，默认打开 [127.0.0.1:4170](http://127.0.0.1:4170/#chat/main)。前端由本机 API 托管，无需另开 Vite。
- `npm run build` 后也可用 `npm run desktop:start` 一条命令启动：检查磁盘、设了 `MONITOR_PG_DATA` 时顺带启动 PostgreSQL、跑迁移、起 API 和 Worker、等 `/readyz` 通过后打开浏览器。`npm run desktop:stop` / `desktop:status` 停止和查看；`desktop:agent:install` 装 macOS 登录自启；`desktop:uninstall` 停止并移除启动器状态和登录启动项，不删数据库。
- 本地 PostgreSQL 已启动且 `.env` 配置完成后，以 `LOCAL_FIXTURE_AUTH=true` 运行 `npm run e2e:openmausbot-smoke`（脚本用模拟身份登录，会向 `DATABASE_URL` 指向的库写入合成数据，建议用单独的库）。它会自行在 loopback 启动 API、常驻 Worker 和合成 Bot，执行全流程 E2E、Bot 提交/恢复检查（含上游 429 的健康审计、排队重试和恢复）；也会把模拟用户来源从采集、Bot mock 研判跑到异常、证据、工单和站内通知，并验证管理员/只读用户的读取范围，以及 100 个只读用户与 4 个合成监控任务的并发样例。不需要先手工启动这些应用进程。
- 单独运行 `npm run e2e:smoke` 或 `npm run load:smoke` 时，需要先以 `LOCAL_FIXTURE_AUTH=true` 启动 loopback API；负载脚本默认只测只读工作流，不要求 Worker。设置 `MONITOR_LOAD_MODE=mixed` 时还需要 Worker、已启用规则和对应合成数据源；新数据库先运行 `npm run e2e:openmausbot-smoke` 创建所需样本。`MONITOR_LOAD_DURATION_MS` 默认 `0`，即每个 viewer 只跑一轮；设为 1–120000 后，每个身份会按 `MONITOR_LOAD_VIEWER_INTERVAL_MS`（默认 1000ms）重复查看异常和证据。混合模式下最多提交 100 个合成监控任务，默认按观察窗口均匀提交，间隔可由 `MONITOR_LOAD_TASK_INTERVAL_MS` 覆盖；`MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS` 可按间隔采样项目队列和运行任务指标。可用 `MONITOR_LOAD_DURATION_MS=30000 npm run e2e:openmausbot-smoke` 做 30 秒本机混合观察；集成 E2E 的 `MONITOR_LOAD_BOT_COUNT` 会实际启动对应数量的合成 Bot Worker（默认 1），并按实际收到 POST 的 Bot ID 报告实例使用数；如需确认每个实例都参与，可设置 `MONITOR_LOAD_REQUIRE_ALL_BOTS=true` 且让任务数不少于实例数。`MONITOR_LOAD_BOT_RESPONSE_DELAY_MS` 可给合成 Bot 回复增加 0–5000ms 延迟，`MONITOR_LOAD_WORKER_POLL_MS` 可将负载 Worker 轮询间隔设为 10–5000ms，以观察并行 Worker 的效果；这些数字只描述本机 mock，不代表真实 Bot 吞吐。高频测量可用 `MONITOR_LOAD_OBSERVATION_ONLY=true MONITOR_LOAD_DURATION_MS=10000 MONITOR_LOAD_TASKS=50 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`。观察模式会明确输出 `acceptancePassed:false`，允许任务在观测窗口后仍排队；请求错误、结果未知或健康采样失败仍会使命令失败。普通验收模式要求任务全部收敛。MonitorBot 本地 Bot API 保护策略默认每 Bot 60 秒 10 次调用，可通过 `MONITOR_BOT_API_RATE_LIMIT` 和 `MONITOR_BOT_API_RATE_WINDOW_MS` 调整；这只是本项目默认值，不代表 OpenMausBot 官方配额。所有负载脚本只支持 loopback 地址。
- `npm test` 可运行完整套件；PostgreSQL 集成测试只接受 loopback 的测试库。非 55432 端口需显式设置 `MONITOR_TEST_DATABASE_URL`，数据库名以 `_test` 或 `-test` 结尾。`npm run build` 进行类型检查和生产前端构建。

API 和 Worker 使用同一套 PostgreSQL 持久状态，可独立启动。Vite 开发服务只代理到 loopback API；生产构建由 API 静态托管。

## 在个人电脑上使用

默认 `LOCAL_FIXTURE_AUTH=false`，不配置 OIDC，API 和 Worker 使用同一数据库。首次启动自动建立本机记录，不创建示例用户。服务只监听回环地址，不要通过代理或端口转发对外开放。请使用自己的电脑和系统账号，能在本机访问此服务的人也能看到本机记录。

- **从原来的演示环境继续使用**　在原数据库上给 API 和 Worker 同时设置 `MONITOR_LOCAL_PROFILE=previous-demo`。这只用于已有数据，沿用原助手、对话和提醒。新安装留空。
- **接入模型和工具**　将 `MONITOR_TASKS_BASE_URL` 设为已启动的本机助手服务地址（如 `http://127.0.0.1:端口`）。打开「设置 → Bot 设置」，选一个模型「创建主 Bot」，之后可改名、换模型和思考强度。设了这个地址后，子 Bot（`MONITOR_MANAGED_BOTS`，设 `0` 关闭）和 MonitorBot 工具网关（`MONITOR_TOOL_GATEWAY`，设 `0` 关闭）默认开启。使用云模型时，所选服务会接收相关内容，按需使用该服务的凭据。
- **网页与操作**　已连接的助手自行决定是否搜索和读取公开网页，核对为公开只读请求的自动放行。需要你同意的写入、命令等操作在主会话以「等你决定」卡片逐次处理。后台监控使用独立配置。
- **验证**　先 `npm run build`，再设好 `MONITOR_TEST_DATABASE_URL`（loopback，库名以 `_test` 或 `-test` 结尾）运行 `npm run e2e:workbench`，本机需有 Chrome（可用 `BROWSER_CHANNEL` 换）。共 11 组浏览器脚本：首组 personal 以个人模式跑生产构建；其余 connection、reuse-goals、pages、first-use、assistant、task-control、token-detail、ledger、roles、settings 用本地模拟身份（`localFixtureAuth`）各跑一组页面。记忆页另用 `npm run e2e:memory`，不在其中。

## 本地恢复与排查

- 想知道助手答应后有没有真的执行，在项目根目录运行 `npm run -s trace -- turn` 查看最近一轮对话。用 `npm run -s trace -- recent --issues` 找失败记录。支持按回复片段、任务、采集和通知链路排查，见[本机执行追踪](docs/执行追踪.md)。
- 页面暂时无法打开时，确认本地 API 和数据库正在运行。服务重启后刷新页面，即可重新获取本次运行的请求校验值。
- 操作长期处于 `QUEUED` 时，确认 `npm run worker` 正在运行，并查看 API/Worker 输出及 `/readyz`。健康页出现“助手调用限流”或“等待限流重试”时，Worker 会保留任务并按 `Retry-After` 重试；数据库迁移使用 `npm run db:migrate`。
- Bot 操作显示 `SUBMIT_UNKNOWN` 时，表示提交或回执状态不能确认。先查看 operation、异常和证据记录；系统不会把未知改成成功，也不会自动重发含糊提交。
- Bot 明确返回不可用并将来源事件操作记为 `FAILED` 时，确认来源仍有效后可调用 `POST /api/monitor/operations/:id/retries`，提交新的 `requestId`、当前 `expectedVersion` 和 `confirmResubmission: true`（系统健康页的问题列表里也有这个重试按钮）；其他失败原因和 `SUBMIT_UNKNOWN` 都不能重试。详见[HTTP API 合同](docs/http-api.md#bot-明确失败后的管理员人工重试)。
- 通知状态为 `UNKNOWN` 时不要按“已送达”处理。通知合同会避免对未知或终态结果自动重发。已有飞书通知渠道插件（跟主 Bot 说或在「我的设置 · 数据来源和通知渠道」里装，代码见 `server/monitor/channels.ts`），未和真实飞书联调；人工处理策略和外部回执仍待正式通道接入后确定。
- 本机验证结束后停止 API、Worker、Vite，再停止一次性数据库容器（例如 `docker stop monitorbot-pg18`）。测试脚本启动的临时 Bot mock 会由脚本自行清理。

## 重要边界

- 本地 fixture 仅使用合成用户、样本与通知。
- 来源事件入口支持来源专属 Bearer 凭证：数据范围和 `credentialRef` 在服务器端配置，密钥从独立环境变量载入；非回环来源必须使用 HTTPS。[配置合同与限制](docs/http-api.md#来源推送认证)。当前仅用合成凭证验证，没有连接真实来源或密钥管理服务。
- 来源事件入口按项目限制未完成研判数量，默认最多 1000 项；可用 `MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT` 调整。达到上限时返回 `429 SOURCE_EVENT_CAPACITY_REACHED` 与 `Retry-After: 5`，拒绝请求不会留下部分事件/任务记录，客户端可稍后用相同 requestId 重试。
- OpenMausBot 客户端已接入 Worker：可配置 HTTPS/loopback Bot URL，或只对 Worker 暴露的绝对 Unix socket 路径，再配合 Bot ID/API key 执行受限研判；两种传输互斥。loopback mock 验证 URL 与 Unix socket 提交/查线程、持久提交记录、限流、审批、坏 JSON、丢回执和 Worker 重启恢复。本机 OpenMausBot 0.1.198 与专用 DeepSeek Bot 已完成合成研判、配置草稿及单轮 `needs_data` 真实 E2E；草稿只进入待审状态，未启用 Acts as me。详见`docs/verification.md`。
- `npm run e2e:openmausbot-real-needs-data` 会在本地 API（`LOCAL_FIXTURE_AUTH=true`）和 Worker 均已启动且连接本机 OpenMausBot/DeepSeek 时，登记合成 Skill v1 和引用规则，测试获准字段的`needs_data`补查、版本快照、证据与工单落库。真实模型可以把多个获准字段合并为一轮或分开补查；脚本核对两个获准字段均被读取、证据数与补查轮数一致且不超过两轮。只用合成数据，不连接企业源。默认 Bot mock 回归仍用`npm run e2e:openmausbot-smoke`。
- 监控侧的 AI 输出（规则、采集器）只能形成待审核草稿，不能自行扩大数据权限。个人助理任务由子 Bot 在固定文件夹（`MONITOR_WORKSPACE_ROOT`，默认 `~/MonitorBot/workspace`，每个任务一个子文件夹）里读写和跑测试，出这个文件夹要你同意。
- 异常、判断、证据、通知和操作状态都应保留来源与版本。外部回执未知时显示未知，不盲目重试。
- 对话模型、后台研判和数据源分别接入。尚未连接的能力不会自动产生结果。

## 文档

### 个人助理 · CO-0011

[需求与设计评审](docs/个人助理/CO-0011-个人Agent客户端需求与设计评审.md) · [设计方案](docs/个人助理/MonitorBot个人助理设计方案.md) · [实施任务 TODO](docs/个人助理/MonitorBot个人助理实施任务TODO.md) · [设计稿（对话 · 任务）](design/monitorbot-design.html#tasks/all)

目标为一个主助手统筹多个任务，首期仅在本机交办、修改和暂停。原型沿用[原设计稿](design/monitorbot-design.html)，在主会话直接交代任务，需要单独对话时点会话栏「子会话」旁的「＋」，实际实现进度按个人助理清单单独验收。

### 现有工作台与工程记录

- [现有工作台设计方案](docs/MonitorBot设计方案-落地补充.md)
- [实施任务与验证状态](docs/MonitorBot实施任务todo清单文档.md)
- [本地 API 约定](docs/http-api.md)
- [隔离验证记录](docs/verification.md)
