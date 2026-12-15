# 企业监控 Bot

**第一次使用？** [用户使用手册](企业监控Bot用户使用手册.md) · [直接打开对话演示](design/monitorbot-design.html)

对话演示用浏览器打开即可，无需启动服务。使用[本地工作台](http://127.0.0.1:4276/)的用户请看[当前工作台操作](企业监控Bot用户使用手册.md#当前工作台)。下方的环境准备和命令面向开发者。

独立的内部监控服务项目。已实现本地隔离演示和通用 OIDC 登录路径；开发/测试可用 `fixture://simulated-user/<用户标识>` 周期生成随机合成活动，无需真实账号或网络。真实企业身份源、业务数据源、通知通道和生产验收尚未完成。

## 本地开发

- Node.js 26 LTS
- PostgreSQL 18
- 启动仅绑定本机端口的 PostgreSQL 测试实例：
  `docker run --rm --name monitorbot-pg18 -e POSTGRES_USER=monitor -e POSTGRES_PASSWORD=monitor -e POSTGRES_DB=monitorbot -p 127.0.0.1:55432:5432 postgres:18-alpine`
- 复制 `.env.example` 为本机 `.env`，填入本机数据库地址和随机会话密钥。不要提交 `.env`。
- `npm install`
- `npm run db:migrate`
- `npm run dev` 启动 API
- 另一终端运行 `npm run dev:web` 启动工作台
- 需要后台任务时再开一个终端运行 `npm run worker`
- `npm run build` 生成 `dist/web`；本地 `.env` 下可用 `npm run start` 预览该静态构建。生产启动要求配置完整的 OIDC、HTTPS 回调、会话密钥及工作区 ID；实际企业身份源仍需单独接入验收。
- 本地 PostgreSQL 已启动且 `.env` 配置完成后，`npm run e2e:openmausbot-smoke` 会自行在 loopback 启动 API、常驻 Worker 和合成 Bot，执行全流程 E2E、Bot 提交/恢复检查（含上游 429 的健康审计、排队重试和恢复）；也会把模拟用户来源从采集、Bot mock 研判跑到事件、证据、工单和站内通知，并验证管理员/只读用户的读取范围，以及 100 个只读用户与 4 个合成监控任务的并发样例。不需要先手工启动这些应用进程。
- 单独运行 `npm run e2e:smoke` 或 `npm run load:smoke` 时，需要先启动 loopback API；负载脚本默认只测只读工作流，不要求 Worker。设置 `MONITOR_LOAD_MODE=mixed` 时还需要 Worker、已启用规则和对应合成数据源；新数据库先运行 `npm run e2e:openmausbot-smoke` 创建所需样本。`MONITOR_LOAD_DURATION_MS` 默认 `0`，即每个 viewer 只跑一轮；设为 1–120000 后，每个身份会按 `MONITOR_LOAD_VIEWER_INTERVAL_MS`（默认 1000ms）重复查看事件和证据。混合模式下最多提交 100 个合成监控任务，默认按观察窗口均匀提交，间隔可由 `MONITOR_LOAD_TASK_INTERVAL_MS` 覆盖；`MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS` 可按间隔采样项目队列和运行任务指标。可用 `MONITOR_LOAD_DURATION_MS=30000 npm run e2e:openmausbot-smoke` 做 30 秒本机混合观察；集成 E2E 的 `MONITOR_LOAD_BOT_COUNT` 会实际启动对应数量的合成 Bot Worker（默认 1），并按实际收到 POST 的 Bot ID 报告实例使用数；如需确认每个实例都参与，可设置 `MONITOR_LOAD_REQUIRE_ALL_BOTS=true` 且让任务数不少于实例数。`MONITOR_LOAD_BOT_RESPONSE_DELAY_MS` 可给合成 Bot 回复增加 0–5000ms 延迟，`MONITOR_LOAD_WORKER_POLL_MS` 可将负载 Worker 轮询间隔设为 10–5000ms，以观察并行 Worker 的效果；这些数字只描述本机 mock，不代表真实 Bot 吞吐。高频测量可用 `MONITOR_LOAD_OBSERVATION_ONLY=true MONITOR_LOAD_DURATION_MS=10000 MONITOR_LOAD_TASKS=50 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`。观察模式会明确输出 `acceptancePassed:false`，允许任务在观测窗口后仍排队；请求错误、结果未知或健康采样失败仍会使命令失败。普通验收模式要求任务全部收敛。MonitorBot 本地 Bot API 保护策略默认每 Bot 60 秒 10 次调用，可通过 `MONITOR_BOT_API_RATE_LIMIT` 和 `MONITOR_BOT_API_RATE_WINDOW_MS` 调整；这只是本项目默认值，不代表 OpenMausBot 官方配额。所有负载脚本只支持 loopback 地址。
- `npm test` 可运行完整套件；PostgreSQL 集成测试只接受 loopback 的测试库。非 55432 端口需显式设置 `MONITOR_TEST_DATABASE_URL`，数据库名以 `_test` 或 `-test` 结尾。`npm run build` 进行类型检查和生产前端构建。

API 和 Worker 使用同一套 PostgreSQL 持久状态，可独立启动。Vite 开发服务只代理到 loopback API；生产构建由 API 静态托管。

## 本地演示流程

先在本机启动 API、Worker 和前端，选择超级管理员进入 **对话**。直接提问、查告警或打开任务列表。点 **设置提醒**，发送预填句，试跑、分别审核、验证并启用。点 **生成示例告警** 后由 Worker 判断三次连接记录。详见[当前工作台](企业监控Bot用户使用手册.md#当前工作台)和[验证记录](docs/verification.md#工作台全页回归)。

普通聊天默认使用已配置的 OpenMausBot。如果研判 Bot 只接受结构化消息，另配同服务的 `OPENMAUSBOT_CHAT_BOT_ID` 和 `OPENMAUSBOT_CHAT_API_KEY`，两者须同时设置。回环合成来源仅用于开发和测试。对话中的记录查询不依赖模型。

**对话工具**　切换助手恢复上次对话。直接提问即可，各原生助手由 OpenMausBot 按需使用网页工具。输入框的「＋」提供附加文件、做到完成、Show and tell。[使用说明](企业监控Bot用户使用手册.md#当前工作台) · [接口与配置](docs/http-api.md#对话连接监控与健康明细)

**浏览器回归**　构建后运行 `npm run e2e:workbench`。环境需提供 `MONITOR_TEST_DATABASE_URL`（本机、库名以 `_test` 结尾）、Chrome 和 Playwright。若使用外部安装的 Playwright，将 `PLAYWRIGHT_MODULE` 指向本机模块。脚本在独立 schema 中验证分审与重试、采集器复用、只读任务的权限和工具记录、告警处置，完成后清理。

通用需求入口仍可按以下步骤使用。

1. 先按上方步骤启动 PostgreSQL、API（`127.0.0.1:4170`）和 Worker；另一个终端运行 `npm run dev:web`，按 Vite 输出打开本地页面（默认 `http://127.0.0.1:5173`）。
2. 选择“合成超级管理员”进入演示。在“需求与缺口”登记需求并试跑，按提示补齐缺口。在“规则与采集器”分别核对待审版本；如出现“继续审核下一项”，确认上一项结果后再继续。管理员先确认对应采集器已启用，再启用规则。需要关联 Skill 时，在能力目录选择“Skill 指引”，登记稳定引用和正文；用同一引用更新会递增能力版本。规则版本会固定对应正文快照，审核员可在审核卡片展开核对。管理员也可在规则卡片点击“预览命中”，按近 24 小时已存事件试算规则版本；只读取最多 500 条样本，不刷新来源、不创建事件或发送通知，结果不扣除去重与静默。
3. 查看生成的事件与通知，打开事件详情核对结论、证据快照、来源和规则版本；用工作台的事件操作记录人工复核或处置。
4. 点击“退出”清除当前会话，再选择合成只读用户，确认查询可用、管理写入被拒绝；使用另一组织身份确认组织隔离。
5. 复现前述完整验证可直接运行 `npm run e2e:openmausbot-smoke`。该命令仅访问 loopback，使用合成身份、样本和 Bot mock。

需要持续生成用户活动样本时，可按[本地模拟用户连接说明](docs/http-api.md#本地模拟用户连接)登记 `fixture://simulated-user/<用户标识>` 能力并启用采集器。每周期生成 5 条合成活动，仅用于 development/test 环境；生产环境拒绝启用。

本地角色仅用于演示权限边界：

| 合成角色 | 当前允许的主要操作 |
| --- | --- |
| 超级管理员 | 在当前组织/项目内拥有全部已实现的管理、审核、配置和处置权限；不越过现有组织/项目隔离 |
| 管理员 | 管理能力、配置规则/采集器、审核版本及启停配置；可查看和处置项目数据 |
| 运营人员（处理员） | 登记/试跑需求、复检缺口、创建规则/采集器版本和记录事件处置；部分敏感引用可见 |
| 审核员 | 审核或退回规则/采集器版本，读取审核所需配置 |
| 只读用户 | 首期只读查看授权范围内的事件、证据和通知摘要；审核、处置及配置写入由服务端拒绝 |

OIDC 首期按一个配置工作区映射：超级管理员 subject 白名单映射为工作区 `super_admin`，其他新身份默认只读；保持组织/项目 RLS，部门隔离后续设计。此映射不代表企业部门或岗位权限矩阵。

## 本地恢复与排查

- 页面提示会话无法确认时，先确认 API 和 PostgreSQL 可达，再点“重试服务连接”；合成登录只在 loopback 且显式启用 `LOCAL_FIXTURE_AUTH` 时开放。
- 操作长期处于 `QUEUED` 时，确认 `npm run worker` 正在运行，并查看 API/Worker 输出及 `/readyz`。健康页出现“Bot 请求等待限流窗口”时，Worker 会保留任务并按 `Retry-After` 重试；数据库迁移使用 `npm run db:migrate`。
- Bot 操作显示 `SUBMIT_UNKNOWN` 时，表示提交或回执状态不能确认。先查看 operation、事件和证据记录；系统不会把未知改成成功，也不会自动重发含糊提交。
- Bot 明确返回不可用并将来源事件操作记为 `FAILED` 时，管理员确认来源仍有效后可调用 `POST /api/monitor/operations/:id/retries`，提交当前 `expectedVersion` 和 `confirmResubmission: true`；只读身份、其他失败原因和 `SUBMIT_UNKNOWN` 都不能重试。详见[HTTP API 合同](docs/http-api.md#bot-明确失败后的管理员人工重试)。
- 通知状态为 `UNKNOWN` 时不要按“已送达”处理。通知合同会避免对未知或终态结果自动重发；人工处理策略和外部回执仍待正式通道接入后确定。
- 本机验证结束后停止 API、Worker、Vite，再停止一次性数据库容器（例如 `docker stop monitorbot-pg18`）。测试脚本启动的临时 Bot mock 会由脚本自行清理。

## 重要边界

- 本地 fixture 仅使用合成用户、样本与通知。
- 来源事件入口支持来源专属 Bearer 凭证：租户范围和 `credentialRef` 在服务器端配置，密钥从独立环境变量载入；非回环来源必须使用 HTTPS。[配置合同与限制](docs/http-api.md#来源推送认证)。当前仅用合成凭证验证，没有连接真实来源或密钥管理服务。
- 来源事件入口按项目限制未完成研判数量，默认最多 1000 项；可用 `MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT` 调整。达到上限时返回 `429 SOURCE_EVENT_CAPACITY_REACHED` 与 `Retry-After: 5`，拒绝请求不会留下部分事件/任务记录，客户端可稍后用相同 requestId 重试。
- OpenMausBot 客户端已接入 Worker：可配置 HTTPS/loopback Bot URL，或只对 Worker 暴露的绝对 Unix socket 路径，再配合 Bot ID/API key 执行受限研判；两种传输互斥。loopback mock 验证 URL 与 Unix socket 提交/查线程、持久提交记录、限流、审批、坏 JSON、丢回执和 Worker 重启恢复。本机 OpenMausBot 0.1.198 与专用 DeepSeek Bot 已完成合成研判、配置草稿及单轮 `needs_data` 真实 E2E；草稿只进入待审状态，未启用 Acts as me。详见`docs/verification.md`。
- `npm run e2e:openmausbot-real-needs-data` 会在本地 API 和 Worker 均已启动且连接本机 OpenMausBot/DeepSeek 时，登记合成 Skill v1 和引用规则，测试获准字段的`needs_data`补查、版本快照、证据与工单落库。真实模型可以把多个获准字段合并为一轮或分开补查；脚本核对两个获准字段均被读取、证据数与补查轮数一致且不超过两轮。只用合成数据，不连接企业源。默认 Bot mock 回归仍用`npm run e2e:openmausbot-smoke`。
- OIDC 使用授权码 + PKCE、state/nonce、签名 HttpOnly Cookie 和 CSRF 校验。未配置 OIDC 时，生产配置拒绝启动；fixture 登录仅供 loopback 本地演示。
- AI 输出只能形成待审核草稿；不能生成或执行任意代码，也不能自行扩大数据权限。
- 事件、判断、证据、通知和操作状态都应保留来源与版本。外部回执未知时显示未知，不盲目重试。
- 未配置 Bot 凭证时，仅开发态 loopback fixture 使用确定性规则评估。本机 OpenMausBot Bot ID/API key 已保存在忽略的本地 `.env` 并通过合成数据 E2E；真实企业 OIDC、业务数据源/凭证和外部通知尚未接入。生产启动要求 OIDC 配置，部署前仍需使用实际 IdP 与数据库完成集成验收。

## 文档

- [重新设计方案](企业监控Bot设计方案-落地补充.md)
- [实施任务与验证状态](企业监控Bot实施任务todo清单文档.md)
- [本地 API 约定](docs/http-api.md)
- [隔离验证记录](docs/verification.md)
