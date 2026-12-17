# MonitorBot 实施任务 TODO

**2026-12-14 · 首次使用验收**｜[用户使用手册](MonitorBot用户使用手册.md) · [交互稿](../design/monitorbot-design.html) · [主对话的精简规则](MonitorBot设计方案-落地补充.md#312-主对话的精简规则)。先验“普通提问 → 查已有告警 → 追问依据 → 看任务详情”，确认全程不新增监控。再验“保留原监控 → 新建并试跑 → 分项审核 → 验证并启用 → 生成示例告警 → 保存跟进”。HTML 演示和当前工作台分别验收，不能用演示结果勾选工程完成。

## 本轮交付

- [x] 2026-12-15 · [个人电脑模式](verification.md#个人电脑模式) 默认免登录，使用本机记录、多个助手和工具。云服务账号与多用户隔离留到服务器阶段。
- 2026-12-15 之后的个人助理、主 Bot 与子 Bot 职责（D1–D10）、工具网关、设置与渠道插件等交付记在 [个人助理实施任务 TODO](个人助理/MonitorBot个人助理实施任务TODO.md)。本清单只保留原工作台 T01–T14，2026-12-17 按 release d4a94d9 代码核对过一次。

<details><summary>历次实施记录，旧身份方案不再作为个人版验收要求</summary>


- [x] 2026-12-14 · [只读任务与原对话](verification.md#只读任务与原对话) 按运行找回任务，查看主子任务、合并时间线、长目标、计划回执并定位原消息。

- [x] 2026-12-14 · [页面逐项核对](verification.md#页面逐项核对) 清空对话标题右侧，统一异常、监控和系统健康的列表与详情，覆盖 10 个视图、6 种窗口宽度。

2026-12-14 · [设计稿与工作台同步](verification.md#设计稿与工作台同步)

- [x] 实际工作台改为四个主入口（Bot 对话、异常、监控、系统健康）。异常分栏（没处理的、全部异常），监控列表按需管理，系统健康汇总回执与管理员操作记录。移除重复标题和按钮，保留对话草稿与只读长任务。

2026-12-14 · [只读长任务](verification.md#只读长任务)

- [x] 对话右栏只展示已配置助手的任务。移除重复入口和手动发起功能。已逐条打开 65 条本机记录，核对时间线和 30 次工具执行。离线稿保留只读示例。

2026-12-14 · [首次使用全流程](verification.md#首次使用全流程) · 本地浏览器实操

- [x] T06、T11　普通聊天、模拟连接明细和告警查询各自返回对应结果。试跑前可选用户，运行后可核对定时采集，切换对话后仍可收到告警。
- [x] T09、T10　报告恢复后无新依据时保持打开，成功连接复评通过才关闭。原告警、恢复通知和已关闭告警可分别核对。
- [x] T13　完成 AI 首次使用流程自测并加入 Chrome 回归。两条模拟监控独立运行。首次使用者独立计时及真实企业验收仍待开展。

2026-12-14 · [工作台全页回归](verification.md#工作台全页回归) · [运行总览](docs/images/user-guide/monitor-overview.png) · [手机处置](docs/images/user-guide/alert-action.png)

- [x] T11、T13　工作台改为对话、监控和告警三个入口。登录、八个主视图、对话工具、历史和任务详情、审核、表单及证据抽屉按使用频率重排。保留权限和版本验证。
- [x] T03、T06、T09　校验空白和时间范围，防止重复试跑，失败后允许重新试跑。审核和消息草稿按身份隔离。告警按状态筛选，处置统一到证据抽屉。
- [x] T11、T13　38 个文件 350 项测试、类型检查、生产构建、三组 Chrome 回归通过。未替代 T13 首次使用者独立体验和生产验收。

### 前序交付

2026-12-14｜本地 `release`｜[验证记录与复现命令](verification.md#网页搜索与助手身份) · [工作台截图](docs/images/user-guide/workbench.png) · [接口合同](http-api.md#对话连接监控与健康明细)。本轮勾选限定在下述范围。下方早期记录保留，当前结论以本节为准。

- [x] T11、T13　“＋”只保留目标任务、网页搜索、查当前告警。输入框取消蓝色焦点框，回复自动显示，普通身份提问直接介绍 MonitorBot。
- [x] T11、T13　本机独立 Bot 通过临时浏览器自主选站，无固定新闻源、个人登录或 Acts as me。已验证新闻查询、官网检索和来源链接。37 个文件 336 项测试和两组 Chrome 回归通过。仅本地模拟环境验收。
- [x] T09、T11、T13　[事件证据](docs/images/user-guide/event-summary.png)首屏突出结论、时间和最近三条关联依据。内部处置和通知详情不再返回给只读用户。[前一轮验证](verification.md#对话和事件页体验修复)保留历史结果。

**上一轮验收** · [验证详情](verification.md#三轮验收与复现)

- [x] T06、T13　通用规则可明确选择一项已运行的模拟采集器，批准时固定采集器版本、授权版本与复用原因。首批校验失败保留原运行版。Worker 实测两条规则共享、单条切版再回退，旧事件及另一条规则的绑定不变。
- [x] T11、T13　从 **＋ → 目标任务** 单次核验，待授权可找回，本地停止后可回查原线程。真实模型核对两个 5 分钟窗口，分别命中 3 次和 2 次。[任务详情实图](docs/images/user-guide/goal-check.png) · [界面回归](../tests/monitor/reuse-goals-workbench.mjs)
- [x] T11–T14　35 个文件 324 项测试、类型检查、构建和两组 Chrome 脚本通过。100 个只读身份 30 秒完成 3018/3018 轮查询，两个合成 Bot 处理 12/12 个任务。迁移从 18 升到 20，重跑无新增。

**前两轮已验证**

- [x] T01、T11　普通聊天通过本机 OpenMausBot + DeepSeek 做同线程追问。查告警、追问依据及找回已有任务走授权查询，无需发起监控。viewer 仅查看授权事件和证据。
- [x] T04–T06　合成管理员设置 `demo-user-01/02` 提醒。澄清、试跑、按对象防误合并、分别审核、验证首批后切版。来源不可用时保留原运行版，三次 Worker 投递实际为 v1/v1 → v1/v1 → v2/v2。
- [x] T08–T10　受限于开发和测试的连接模拟器每 300 秒采集。确认同周期切版无重复且下轮继续采集。手册案例由 Worker 判定，1 张工单、3 条失败证据，报告恢复后以新成功记录复评，2 条站内通知送达。
- [x] T06、T11　对话和异常页共享分审、批次和运行状态。验证失败可换入口重试，过期、缺请求编号均保留 v1，重新采集通过后切至 v2。撤权后提交被拒绝。[失败恢复实图](docs/images/user-guide/verification-retry.png)
- [x] T08、T13　17 项实际采集器处理链路测试覆盖设计第 3.4 节的正反例、重放、迟到补齐及矛盾记录。模拟适配器按每页两条提供测试输入，数据库、判断、工单及站内通知走实际逻辑。
- [x] T11、T13　原应用待授权时仍能在同一会话本地查数。打开运行中与已结束任务、查告警和追问原因前后，8 类业务表记录数不变。真实底座对本轮首问返回待授权，未代批。授权后的恢复用受控 Bot 验证。
- [x] T11–T14　33 个测试文件共 300 项通过，类型检查、构建和独立浏览器脚本通过。100 个只读身份 30 秒完成 3019/3019 轮查询，双合成 Bot 12/12 个后台任务完成。

**仍待验证**

- [ ] 首期剩余　首次用户无引导试用、通用关联配置的完整交互矩阵及真实底座审批后的原线程续查。（未勾：没有真人首次试用记录，也没有真实底座审批后原线程续查的报告。）
- [ ] 企业验收　接真实 IdP、获授权的业务样本和通知测试通道，按业务约定负载与指标验收。计划、附件、跨 Bot 协作和部门隔离按后续分期安排。（未开发：个人版阶段不做，留到服务器阶段；附件和子 Bot 协作已在个人助理阶段做了本机版。）

## 首期交付与分期

**2026-12-14 评审决策**　首期默认沿用 OpenMausBot 对话，支持只读查询和查看长任务。管理员明确要求持续提醒后，从对话建立一条连接失败监控，采集器提供逐次记录，系统自动触发告警，管理员能查明原因、记录处置和核实恢复。以[设计方案](MonitorBot设计方案-落地补充.md#34-首个可复核场景)中的输入和结果验收。下文勾选项仅代表各自注明的验证范围。

| 先后 | 交付结果 | 关联任务 |
| --- | --- | --- |
| 1 | 直接聊天、查授权数据和长任务详情，全程不创建监控 | T01、T11、T13 |
| 2 | 已授权模拟用户、独立采集器、连续失败判断和逐条证据。相同条件换用户不会误合并 | T03–T05、T08、T09 |
| 3 | 两个入口共享分审和验证状态。验证前旧版继续运行，切换后新旧工单可分别追溯 | T06、T11 |
| 4 | 自动告警、人工跟进、系统复评、回执核对。长任务可找回，故障可按原操作恢复 | T07、T09–T12 |
| 5 | 用同组正反例做工作台和 Worker 回归，再独立验证真实授权、业务样本和并发容量 | T13、T14 |
| 后续 | 计划调度、附件托管、多 Bot 协作、模型管理和部门级隔离。当前 HTML 保留预览（2026-12-17：附件、子 Bot 委派和模型设置已在个人助理阶段做了本机版；计划调度和部门级隔离未开发） | T03、T07、T11 |

首期采用单工作区超级管理员和授权只读用户。保留原定发版、第二业务域和至少 100 个普通用户并发的最终验收。**原型按钮可以生成示例告警，工程验收必须由采集事件自动触发。**

## 已有工程证据


2026-12-14 本机部署与真实联调：OpenMausBot `0.1.198` 从本机源码构建并由 macOS LaunchAgent `com.openmausbot.serve` 常驻运行，主服务只监听 `127.0.0.1:28799`，Bot API 只监听 `127.0.0.1:28800`；独立数据位于 `~/Library/Application Support/OpenMausBot-MonitorBot`，健康接口和首页均返回 HTTP 200。已配置专用 MonitorBot Bot 与 DeepSeek 模型（未启用 `Acts as me`）；本项目忽略文件 `.env` 以 `0600` 保存本机连接配置和凭证。MonitorBot API/Worker 在隔离 PostgreSQL 上通过真实 OpenMausBot + DeepSeek 合成数据 E2E：联合规则/采集器配置分别保存为 `PENDING_REVIEW`；一个事件得到 `RISK`、证据、工单和已送达站内通知，另两个样例因模型草稿中的条件未明确通过而保留 `UNKNOWN`；只读用户可读授权证据，写入被拒绝（403），跨范围数据未泄露。仅将合成配置/事件提交给 DeepSeek 推理，未发送项目文件、源码、日志或真实业务数据；单次合成验证不代表模型准确率、真实企业数据接入或生产容量。真实 Bot API 身份与调用已验证，实际 Unix socket 挂载权限、多 Bot 持续吞吐和资源隔离仍待验证。

2026-12-14｜状态：部分实现；T02 已完成；T03 首期确定单公司工作区超级管理员全权限、普通用户只读、部门隔离后续；通用 OIDC 授权码 + PKCE 已在合成 Provider 上验证，真实企业 IdP 待接入；T04 合成来源分页/去重及持久游标已集成，并新增仅限 development/test 的随机模拟用户来源；T05 已验证严格范围试跑、缺口复检、人工澄清留痕与自动复试；T06 联合规则/采集器草稿已由本机真实模型生成并保存为待审版本，合同和隔离另有 loopback 验证，真实来源待接；T07 已实现 Skill 正文能力版本和规则版本不可变快照（PostgreSQL/API/提示/UI 与本机真实 Bot Skill needs_data E2E 均通过）；verdict 和单轮 needs_data 补查已有真实 Bot 合成 E2E，双轮补查、恢复、审批续查及轮转仍有 loopback 证据；T08 已验证来源凭证鉴权、重复推送去重、进程强杀后的租约重领/分页续采和模拟用户采集入库；T09 按登记刷新周期设置证据过期时间，并验证规则/来源授权变化时迟到判定为 UNKNOWN 且不引用证据；T11 viewer 与超级管理员界面权限、统一 API 调用层已有验证；T12 健康页会持续显示最近一次失败，恢复成功后清除当前故障；明确的 SOURCE_CREDENTIAL_INVALID 会显示凭证无效告警，审计错误已脱敏，后续成功轮询清除告警，其他未探测凭证仍为 UNKNOWN；Bot 明确返回 HTTP 502 会显示 `BOT_BOT_FAILED`/`UNAVAILABLE`；失败操作不自动重发，新增管理员明确确认的人工重试 API，要求当前版本及活动来源；同 Bot 后续成功调用清除当前不可用项，健康状态回到 UNKNOWN；E2E 覆盖该状态链；25 小时前失败的浏览器合成样例仍告警，近 24 小时统计独立滚动；其他外部健康探测待真实接入；T13 已覆盖受限规则回放、管理员只读命中预览和浏览器展示，历史标注/真实频率阈值仍等你决定；本轮全量 `npm test` 22 个测试文件/208 项通过，`npm run typecheck` 与 `npm run build` 通过；预览专项含 PostgreSQL 管理员/Viewer/无副作用断言及内置浏览器；模拟来源专项单测 4 项和 PostgreSQL 轮询集成 4 项通过；OIDC 与健康故障提示均经合成数据浏览器验证；T14 增加 30 秒本机混合观察：100 个身份各完成 30 轮（6000 次 GET），4 个监控任务分布在窗口内且全部完成；新增按项目容量拒绝和 12:1 组织无饥饿样例验证。另在临时数据库测 50 个事件/10 秒：50 个均入队，7 个在观察期完成、43 个因 Bot API 限流未收敛；该结果明确标为观察而非验收通过。均为合成样例，不代表生产容量。真实企业接入和最终混合容量验收继续｜关联台账：CO-0011

2026-12-14 本轮完成：能力目录新增“快速创建模拟用户采集器”；管理员输入 userId 和采集周期，即可在同一事务中幂等创建 user-scoped 来源能力与待审采集器草稿，并记录审计。默认每 60 秒采集一次，每轮随机生成 5 条带 synthetic 标记的 user_activity；仅 development/test 可创建和运行，仍须批准并启用。针对 API 的 PostgreSQL 集成测试覆盖创建、幂等重放、范围/周期持久化及 Viewer 拒绝；本轮 UI 已创建、审批、启用测试采集器，数据库核对到该 userId 范围及 65 条来源事件。`npm test -- server/routes/monitor/super-admin.test.ts server/monitor/adapters/source/simulated-user.test.ts`（2 个测试文件、6 项）、`npm run typecheck`、`npm run build` 均通过。只证明本地合成数据链路，不代表真实用户目录、业务系统或企业数据源已接入。

2026-12-14 前一轮增补：Worker loopback E2E 覆盖两项迟到响应竞态：Bot 等待期间批准新规则版本，或将来源能力标记为 `UNAVAILABLE`；迟到响应均保持 `UNKNOWN`，verdict 不引用证据（0 个 evidence ID）。`npm run e2e:openmausbot-smoke` 通过，Bot mock 总计 14 次 POST；全量 Vitest 基线为 21 个测试文件/193 项，类型检查和构建记录见[验证记录](verification.md)。真实凭证服务撤销语义、真实服务接入和生产容量仍未完成。
2026-12-14 最新验证：新增迁移 009 保存来源事件接收时的 capability version；Bot 返回前核对当前版本，来源仍 ACTIVE 但 credentialRef 轮换时，迟到结论为 UNKNOWN 且 0 个 evidence ID。规则匹配同时限定 capabilityId 与 objectType，确定性评估和 Bot Worker 两条路径均覆盖；PostgreSQL 回归与常驻 Worker E2E 加入另一条同类型、不同 capability 的已批准规则，目标能力仍只产生 5 条事件。`npm test` 21 个文件/202 项、`npm run typecheck`、`npm run build`、`npm run e2e:smoke`（本地 API+Worker）及 `npm run e2e:openmausbot-smoke` 通过；Bot mock 合计 15 次 POST，其中模拟数据链路 6 次（1 次 429 后恢复），5/5 事件均完成 RISK、证据、工单和站内通知。30 秒混合验收：100 个 viewer 各 30 轮、6,000 GET、3,000/3,000 成功；4/4 监控任务完成，队列健康采样 85 次无失败。全部是本机合成验证，不证明真实企业接入或生产容量。

补充：Bot API 的本地保护限流可配置，默认仍为 10 次/60 秒；在临时合成回放中仅将本地策略调到 500 次/60 秒时，50 个事件以 λ=5/s 在约 10.2 秒内 50/50 完成、0 限流。该配置不是 OpenMausBot 官方配额或生产容量依据，T14 仍部分验证。

2026-12-13 早期函数级验证（后由下方常驻 Worker E2E 补充）：模拟用户采集数据已沿本地处理函数走到完整处置链路；5 条随机活动产生 5 个 `RISK` 事件、5 份判定/证据/工单和 5 条 `DELIVERED` 站内通知。`npm test` 20 个文件/187 项通过，`npm run build` 通过。该验证没有启动常驻 Worker 主循环、调用真实 OpenMausBot 或接入外部通知。

2026-12-13 最新增补：`tests/monitor/openmausbot-worker-smoke.mjs` 已通过 loopback API 与常驻 Worker 跑通模拟用户链路：5 条随机活动共触发 6 次合成 Bot mock POST（其中 1 次上游 429，排队重试后恢复），生成 5 个 `RISK` 事件、证据、工单和已送达站内通知，评估任务 5/5 完成；API 核对管理员和只读用户均可读事件及证据。内置浏览器查看管理员事件证据与通知记录，并以只读身份核对事件列表及只读操作边界。全量 `npm test` 20 个文件/187 项通过；`npm run build` 通过（最新构建主 JS 约 282 kB）。此为本地合成闭环，不是实际 OpenMausBot/AI/企业来源/外部通知验收。

依据：[用户提供的 Bot.md](../Bot.md) · [设计方案](MonitorBot设计方案-落地补充.md)。用户确认**新建独立项目、以 OpenMausBot 为底座**；重新设计的推荐技术栈为 TypeScript + Node.js 26 LTS + Fastify 5、React 19 + Vite 8、PostgreSQL 18。已在本目录初始化 Git `release` 分支并开始实施。状态只代表该项列出的证据，不代表真实企业接入、生产部署或最终容量验收。

## 范围和实施顺序

以原文的完整企业监控目标为范围：需求和能力核查 → 缺口复检 → 规则/采集器审核 → 数据采集与事件触发 → Bot 研判 → 告警和处置追踪；支持多用户、权限审计、健康页及至少 100 个普通用户并发。开发先用隔离数据和假服务跑通一条链，再对接获授权的真实数据；**100 人并发仍是最终目标，不因首轮使用假数据而视为已通过。**

本项目中的 TypeScript 监控 API、Worker、React 界面、PostgreSQL 存储、受限规则评估和 OpenMausBot HTTP 客户端已建立；API 与 Worker 是同一代码库的独立进程。Worker 在配置 HTTPS/loopback URL 或私有 Unix socket（二选一）、Bot ID 和 API key 后使用受限 Bot API 研判；本地 mock 已验证两种传输的提交/线程查询、审批、无效输出、丢回执及进程重启恢复。未配置 Bot 时，仅开发态 loopback fixture 使用确定性规则评估；生产模式仍禁用。身份源、真实数据源、外部通知和真实 OpenMausBot 凭证尚未配置。底座原样运行，不修改 Bot 内核；本轮不访问用户运行中的 Bot 工作区，不发送项目文件、源码、截图、日志或样本。

建议顺序：**T01–T04 确立底座、状态与能力 → T05、T07 形成需求与 Bot 接入 → T06、T08–T12 完成监控闭环 → T13–T14 验收。** 没有真实环境时可先做本地 fixture，不应将模拟结果写成真实接入。

| 修改位置（拟新增于新项目） | 内容 |
| --- | --- |
| `server/main.ts`、`server/worker.ts`、`migrations` | TypeScript API 和 Worker 入口、PostgreSQL 数据结构。 |
| `server/monitor/contracts`、`server/monitor/store` | 业务对象、状态、证据、幂等记录和持久化。 |
| `server/monitor/access`、`catalog`、`requests`、`gaps` | 身份与范围、能力目录、需求试跑与缺口复检。 |
| `server/monitor/config`、`collect`、`events` | 规则与采集器版本、采集、触发、工单与研判。 |
| `server/monitor/adapters`、`notifications`、`health` | OpenMausBot、数据源、通知适配及健康状态。 |
| `server/routes/monitor`、`web/monitor`、`tests/monitor` | 业务 API、自有工作台及对应隔离验证。 |

2026-12-17 按代码核对：`contracts`、`access`、`catalog`、`requests`、`gaps`、`config`、`collect`、`events`、`notifications`、`health` 没有建成子目录。对应代码在 `server/monitor/domain.ts`（业务对象）、`server/monitor/auth.ts` 与 `authorization.ts`（身份与权限）、`server/routes/monitor/` 下的 `catalog.ts`、`requests.ts`、`configurations.ts`、`events.ts`、`health.ts`，以及 `server/worker.ts`（采集、研判、通知投递）。`store`、`adapters/openmausbot`、`adapters/source` 按原计划建成。

## 接口及数据合同

以下 `/api/monitor` 路径均为**新项目新增**，不是 OpenMausBot 已有接口（2026-12-17 核对：除 `PATCH /api/monitor/capabilities/:id` 外均已在 `server/routes/monitor/` 实现）；前端调用本项目服务，不直接持有 OpenMausBot owner 密钥。实际命名可随项目约定调整，但输入、状态和验收要求必须保留。客户端不提交可信的用户身份或授权范围，服务端从已验证的会话取得。

通用约定：异步动作仅在已持久化后返回 `202` 和 `operationId`，用查询接口获得最终结果；入队容量不足时返回 `429` 或 `503` 及可重试信息；创建或触发动作携带 `requestId`，同组织、调用人和操作下同一请求重复返回原结果，相同 ID 不同内容返回 `409`；涉及版本的写操作带 `expectedVersion`，过期返回 `409`。无权限拒绝，目标不存在或不可见按统一策略返回；外部数据缺失、超时或无权限不得伪装为成功。

客户端调用层参考（只读）：OpenMausBot 的 [`src/state/api.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/src/state/api.ts>) 集中封装请求、超时/取消、响应解析和 HTTP 错误；[`src/lib/relay-server.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/src/lib/relay-server.ts>) 约束客户端到自身 `/api` 的请求，并在特定配对场景切换传输。MonitorBot 保留自己的同源 `/api/monitor` 合同和 [`web/monitor/src/api.ts`](../web/monitor/src/api.ts) 客户端层；后续页面接口沿用集中调用、类型约束及一致错误处理，按需要实现超时/取消。OpenMausBot 的 Cloud/Relay 专属逻辑不直接移植。Bot API 的 URL/回包参考 [`shared/bot-api.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/shared/bot-api.ts>)，实际调用仍由 MonitorBot 服务端 Worker 完成，Bot 密钥不进入浏览器。

| 接口 / 模块 | 输入 → 输出及权限、状态约束 | 归属 |
| --- | --- | --- |
| `POST/GET /api/monitor/requests`；`GET /api/monitor/requests/:id`；`POST /api/monitor/requests/:id/trials` | 新建需求含描述、业务对象、范围、时间窗口、期望风险/时效、来源和 `requestId`；返回需求 ID、原始记录和状态。试跑返回操作 ID，按授权身份和原范围查询目录、样本、字段、关联和时效；不可行或缺口分别说明。 | T05 服务；T11 页面。 |
| `GET /api/monitor/operations/:id` | 按权限查询 `QUEUED / RUNNING / SUBMITTING / WAITING_APPROVAL / SUBMIT_UNKNOWN / DONE / FAILED`、结果引用、失败原因和最近更新时间；结果未知或仍执行中不可显示完成。 | T02 提供存储和查询；T05–T10 写入状态；T11 查询。 |
| `GET/POST /api/monitor/capabilities`；`PATCH /api/monitor/capabilities/:id`（未开发：没有 PATCH 路由，同一 Skill 引用再次 `POST` 时递增版本） | 按业务域、对象、标签、范围和状态查询；登记数据接口、工具或 Skill 的来源、输入输出、范围、更新频率、版本、凭证引用和负责人。只有获准的管理员可变更，不能返回凭证明文。 | T04；T11。 |
| `GET /api/monitor/gaps`；`POST /api/monitor/gaps/:id/rechecks` | 返回缺项、原因、建议、关联需求/事件和证据；复检按原运行身份与原范围检查。失败保留待处理并附失败记录，通过才关闭缺口、重评关联项。 | T05；T11。 |
| `GET/POST /api/monitor/rules`；`POST /api/monitor/rules/:id/versions`；`POST /api/monitor/rules/:id/versions/:version/reviews`；`POST /api/monitor/rules/:id/actions` | 查询或新建规则草稿；变更创建新版本。返回版本、试跑和依赖；审核输入 `approve/reject`、意见及预期版本；动作支持启用、暂停、回退到仍可运行的已批准版本。新增约束见 T06。批准只更新审核记录，未完成授权及首批数据验证不得切换运行版本。 | T06；T11。 |
| `GET/POST /api/monitor/collectors`；`POST /api/monitor/collectors/:id/versions`；`POST /api/monitor/collectors/:id/versions/:version/reviews`；`POST /api/monitor/collectors/:id/actions` | 管理员可手工新建或编辑采集器草稿，变更创建新版本；查看来源、授权和试跑并分别审核、启停。获授权、已批准且通过首批验证的版本方可进入运行；版本冲突返回 `409`。 | T06、T08；T11。 |
| `POST /api/monitor/sources/:id/events` | 获授权来源推送 `sourceEventId`、对象、发生时间、版本/范围引用及数据引用；鉴别来源并按组织、来源与事件 ID 去重，事务提交后返回已接收的事件 ID。无稳定 ID 时先约定替代键；重复投递不能新增业务事件。 | T08；数据源调用方。 |
| `GET /api/monitor/events`、`GET /api/monitor/events/:id`；`POST /api/monitor/events/:id/actions` | 按范围查询事件、检查项、工单、证据和送达记录；管理员记录复核、处置、静默或恢复及原因。事件与规则、采集器和证据版本必须对应；未知证据不能记为通过。 | T09、T10；T11。 |
| `GET /api/monitor/health`；`GET /api/monitor/notifications` | 返回调用者有权查看的数据新鲜度、采集成功/失败、积压、Bot 处理错误、通知状态和受影响规则；通知区分待发送、已送达、失败与结果未知。 | T10、T12；T11。 |
| `BotAdapter.submit / inspect`（已实现：`server/monitor/adapters/openmausbot/client.ts`） | 调用 OpenMausBot 受限 `POST /hooks/api/bots/:botId/messages` 和 `GET .../messages?thread=...`；关联业务 ID 与返回的 `thread`。未取得 `thread` 且回执不明时保持未知、不盲目重发。取消能力未见该 API 合同支持，不能伪报停止。 | T01、T07；仅业务服务调用。 |
| `SourceAdapter.readPage / verify`（已实现：`server/monitor/adapters/source/contract.ts`）、`NotificationAdapter.send / status`（实现名为 `NotificationDeliveryAdapter.send / lookupReceipt`，在 `server/worker.ts`） | 采集返回样本、来源标识、下一游标和时间；通知输入稳定通知 ID 和最小摘要，返回送达、失败或未知。幂等能力与授权由实际适配器声明；不能保证结果时保留未知。 | T04、T08、T10。 |

核心数据关联：`Request → Gap / RuleVersion / CollectorVersion → Event → Ticket → Verdict / Evidence / Notification / Action`，每条记录带所属组织/项目范围；规则与采集器分别审核。事件固定触发时版本，重复投递关联原事件；新版本的判断不得覆盖旧版本证据。

**目标版本合同（T06，连接场景已实现成对切换，通用接口仍分项启用）**　分别返回草稿版本、已批准版本和运行版本。启用动作提交目标规则与采集器 ID、精确版本、预期原运行版本和 `requestId`。服务端取得真实批次并记录验证结果，拒绝使用客户端传来的有效性结论。成功记录生效组合与批次，过期、缺字段或授权失败保留旧版和失败原因，版本冲突返回 `409`。异步受理后由原 `operationId` 回查。同一请求重放返回原结果，新批次使用新请求 ID。

## 可执行任务

- [ ] **T01（部分验证；真实 Bot API 合成调用已验证）固定 OpenMausBot 基线并验证接入**
  - 修改：新项目 `server/monitor/adapters/openmausbot` 的接口设计与隔离 fixture；参考[Bot API 文档](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/docs/bot-api.md>)、`docs/verification/README.md` 和客户端接口层 [`src/state/api.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/src/state/api.ts>) / [`src/lib/relay-server.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/src/lib/relay-server.ts>)。由用户确定业务源码目录及实际底座版本；核对 [LICENSING.md](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/LICENSING.md>) 和 `enterprise/` 使用授权。只借鉴适用于本项目的请求封装与错误处理，不把 OpenMausBot Cloud/Relay 机制设为依赖。
  - 验收：OpenMausBot 官方临时 fixture 版本 `0.1.198`、健康状态及 `server/bot-api.e2e.test.ts` / `server/bot-api.test.ts` 的 26 项测试已通过；许可已确认核心 Apache-2.0、`enterprise/` 单独许可。MonitorBot 支持 HTTPS/loopback URL 或私有 Unix socket 两种互斥传输，均已由本地 mock 覆盖；Worker 经 Unix socket 的完整合成 E2E 通过。本机真实 Bot API 凭证及调用已通过合成 E2E 验证；实际 socket 挂载权限、多 Bot 持续吞吐及资源隔离尚未验证。未启用 `Acts as me`；详见[验证记录](verification.md)。
  - 2026-12-14 Unix socket 增补：新增 `OPENMAUSBOT_UNIX_SOCKET_PATH` 配置，路径要求绝对路径且不超过 103 字节，与 `OPENMAUSBOT_BASE_URL` 互斥；Worker 使用 Node 原生 HTTP over Unix socket 发送 Bearer key，拒绝重定向、不重试含糊 POST。客户端单测与配置测试合计 25 项通过；`npm run e2e:openmausbot-smoke` 先以 Unix socket 跑常驻 Worker 全流程，再以 loopback HTTP 覆盖后续线程/故障场景。实际 OpenMausBot 的 socket 文件权限和容器挂载尚未核验。
  - 2026-12-14 本机服务部署：从 `/Users/zhongxuan_li/Desktop/bot-project/OpenMausBot` 源码构建并启动 `0.1.198`；LaunchAgent `com.openmausbot.serve` 状态为 running，主服务和 webhook 分别只监听 `127.0.0.1:28799`、`127.0.0.1:28800`，独立数据目录 `~/Library/Application Support/OpenMausBot-MonitorBot`，`GET /api/health` 返回 200 且 `static:true`，首页返回 HTML 200。未改 OpenMausBot 源码，已配置专用 MonitorBot Bot 与 DeepSeek，并由本项目 API/Worker 完成真实合成数据 E2E；凭证只存在于本机忽略文件/隔离配置中。真实调用已验证，长期稳定性和生产容量仍待验证。源码构建有 Vite CSS、循环分包和大 chunk 警告。

- [x] **T02（完成）定义业务对象、状态和持久记录**
  - 修改：`server/monitor/contracts`、`store`、`migrations`；用 PostgreSQL 18 保存需求、规则版本、事件、工单、证据、通知、审核和任务队列。定义业务结论与任务状态、版本、稳定事件键及请求 ID；用 `FOR UPDATE SKIP LOCKED`、租约 token 和版本领取并保护任务。Node 数据库事务固定使用同一连接。
  - 验收：PostgreSQL 18.7 隔离实例通过 store 集成测试，覆盖租户 RLS、幂等重放/冲突、旧租约 token、防重复领取、事件/工单/证据/通知持久化和事务回滚；完整验证命令及结果见[验证记录](verification.md)。备份恢复、长时运行故障恢复仍归后续任务验收。

- [ ] **T03（部分完成：通用 OIDC 与单工作区 Worker scope 已本地验证，真实 IdP 待接入）接入身份、权限和审计**
  - 修改：`server/monitor/access`；首期按单公司工作区运行，超级管理员拥有当前系统全部管理、审核、处置和配置权限，普通用户只读；暂不设计部门级角色/隔离，保留现有 organization/project RLS 边界。对目录、采集、Bot 调用、规则审核、工单、证据和通知校验身份、范围及动作。按 OIDC 授权码与 PKCE 接入身份源，使用签名 HttpOnly Cookie、state/nonce、CSRF 防护；记录操作者和授权依据。当前用本地 fixture 验证通用协议，不配置真实 IdP 或企业凭证服务。
  - 验收：超级管理员可完成工作区内全部当前操作；普通用户仍只能读取授权事件/证据，不能写入；另一组织对象对超级管理员也保持不可见；审计保留 `super_admin` 身份、对象、动作、时间和结果且不含凭证明文。OIDC/企业凭证接入按真实提供方配置另验。
  - 本轮证据：loopback fixture 使用签名 Cookie、CSRF 和项目成员表派生角色；只读用户写请求返回 `403`，另一组织能力列表为空，撤销/无成员身份在每次 API 请求重新检查。新增通用 OIDC 授权码 + PKCE：验证签名 ID Token、issuer/audience、state、nonce、PKCE、短时签名 HttpOnly Cookie；配置 subject 白名单映射当前工作区超级管理员，其余有效账号默认 Viewer；只为配置的组织/项目 provision ACTIVE 成员且不恢复 REVOKED 成员；审计只记录 issuer 派生 subject 哈希，不记录 token 或原始 subject。合成 Provider 测试覆盖 state/nonce/PKCE、账号映射、审计和撤销成员；历史全量快照为 19 个文件/182 项。2026-12-13 增加 Worker scope 解析：fixture 模式只返回已知合成项目，非 fixture 模式只使用 OIDC 显式配置的单一 organization/project，未配置时拒绝启动；新专项测试 3/3 通过。超管路由集成扩展覆盖需求/能力读写、采集器与规则创建/审核/启停、事件处置，Viewer 写入拒绝、跨组织不可见和审计身份。当时全量 `npm test` 21 个文件/202 项通过，`npm run typecheck`、`npm run build` 与 loopback E2E 通过；内置浏览器曾用合成 Provider 分别登录超级管理员与只读用户并退出。OIDC/CSRF 的实际企业 IdP 验收、凭证服务、部门隔离和真实用户映射仍待接入；详见[验证记录](verification.md)。
  - 2026-12-17 现状：个人版默认本机模式，免登录、单人全权限（`server/monitor/auth.ts:121`，`server/config.ts:341`）。OIDC 登录路由仍保留（`server/routes/auth.ts:157`、`:183`），留到服务器阶段；真实企业 IdP 未接入，T03 保持部分完成。

- [ ] **T04（部分实现；本轮能力目录筛选已完成；模拟用户快速配置入口已完成）实现能力目录和数据适配**
  - [x] **连接记录输入**（本地）　开发和测试保留已有随机 `user_activity`。增加可重复的连接记录模式，每次提供来源、稳定事件 ID、用户、请求 ID、发生时间、成功或失败、完整性和游标。禁止从一条风险分或“当前离线”推算连续失败次数。能力目录支持按用户、来源和采集周期登记，提交后为待审版本，禁止自动启用。
  - 修改：`catalog`、`adapters/source`；登记业务域、对象、数据源、接口、权限、更新周期、Skill、输入输出、版本、负责人和凭证引用。实现一个隔离样本源的查询、分页/游标、样本验证和受限访问。
  - 验收：按业务域/标签及权限检索，确认运行身份能够读到指定范围的样本和字段；无权限、源不可用、字段缺失或过期均保留明确状态。样本源不能冒充真实企业数据。
  - 本轮证据：合成能力目录、范围匹配试跑、事件来源对象类型校验已接通。`SourceAdapter.verify/readPage` 内存 fixture 严格比对授权范围和新鲜度，支持有上限分页和稳定事件 ID；Worker 只读取登记为 `fixture://` 的来源，轮询 27 条样本后再次轮询不重复创建源事件或评估任务，缺失 `happenedAt` 保持 SQL `NULL`。采集游标已由 PostgreSQL 按每页持久化，并与源事件和评估任务同事务提交；本机集成已验证新会话和进程重启后续采。管理员仍可用已有会话入口推送事件，另新增来源机器凭证入口并在 T08 测试；本地验证没有连接真实源。新增 `fixture://simulated-user/<用户标识>` 适配器：按 `scope.userId` 严格隔离，每周期生成 5 条带 `synthetic: true` 的活动，事件 ID 和分页游标可跨轮询重试保持稳定；对象补查读取当前已授权事件的字段投影。适配器只允许 development/test；4 项适配器单测和 PostgreSQL Worker 轮询集成验证通过。企业数据源、真实授权读取、真实源游标语义和数据时效策略仍未完成。
  - 2026-12-14 快速入口验收：能力目录可由管理员输入模拟用户 ID/采集周期，创建用户范围能力及待审采集器；API 幂等和只读用户拒绝由 PostgreSQL 集成测试覆盖。浏览器完成创建、审批、启用，数据库核验测试用户范围且收到 65 条模拟事件。该入口不连接真实用户目录或企业数据源。
  - 2026-12-14 能力目录筛选：`GET /api/monitor/capabilities` 支持业务域、对象类型、精确标签和状态筛选；`AVAILABLE` 映射为存储态 `ACTIVE`，查询仍严格限制当前组织/项目，非法状态返回 400。Skill 同引用更新正文时保留原目录元数据。API/路由集成覆盖筛选、无匹配、错误状态及跨组织隔离；内置浏览器确认 `skill` 标签只显示对应条目、不可用状态显示无匹配、清除后恢复两条合成能力。定向测试 2 个文件/12 项、全量 `npm test` 22 个文件/209 项、`npm run typecheck`、`npm run build` 和 `git diff --check` 通过。真实企业源、真实授权矩阵和运行身份读取仍未验收，T04 保持部分实现。
  - 2026-12-17 现状：除 `fixture://` 外，已有本机只读来源 `local-file://`、`local-git://`（`server/monitor/adapters/source/local.ts:26-27`）和 `plugin://` 来源插件（http_poll，`server/monitor/adapters/source/plugin.ts`，表 `monitor_plugins` 见迁移 073）。上文“Worker 只读取 `fixture://`”是当时的状态。真实企业数据源和真 GitHub 来源未联调，T04 保持部分实现。

- [ ] **T05（进行中；需求合并键及管理员人工澄清已有本地证据，真实来源待接入）实现需求登记、试跑和缺口复检**
  - [x] **防止跨用户合并**（本地）　摘要明确用户 ID、授权来源、时间窗口、阈值与通知对象。只有同工作区、对象、来源、授权范围、判定和通知策略相同才合并。先建 01，再以相同条件输入 02，断言不合并、不修改 01、不复用 01 的采集器。未知用户或多对象歧义必须先澄清。
  - [x] **对话澄清**（本地）：只追问当前缺失的一项，已知条件不重复询问。确认前用一句话说明对象、触发条件和通知对象；同口径展示合并，口径不同让用户明确选择。无效输入不得覆盖原摘要或触发试跑。
  - [x] **区分新建、修改和合并**（本地）：同类不同条件并列说明“5 分钟内 3 次”和“10 分钟内 5 次”，默认突出“新建并试跑”，保留原记录。修改先核对差异及版本再确认。完全相同时，“查看原记录”不写入；“确认合并”只追加原话，不能新建或代为批准。
  - 修改：`requests`、`gaps` 及相关 API；保存所有原始需求，同目标、范围、窗口和口径的需求合并并保留引用，冲突请求管理员澄清。按能力目录、运行身份、样本和业务口径试跑；缺数据、字段、关联、权限、工具或 Skill 时合并同范围缺口并写明原因、影响、建议和证据。
  - 验收：同范围两条需求留下两条原始记录并归为一项；同一缺口只产生一条关联多项需求的述求。补齐后按原身份和范围复测，失败仍待处理且可看到原因；通过才关闭缺口并重评关联需求。责任人未知时显示等你决定。
  - 本轮证据：隔离 E2E 覆盖两条同范围原始需求、一个关联缺口、增加合成能力后复检并重评请求；再次试跑会为原草稿生成新版本。现统一要求能力对象类型和完整授权范围精确匹配，且能力必须是 ACTIVE 的 `DATA_SOURCE`、来源须由当前 `fixture://` 适配器支持、输入合同有效且必填参数齐全；只有 `TOOL` 或未支持的真实来源不会误关闭缺口。复检与首次试跑共用可用性判断，失败继续保持 `OPEN` 并把关联需求设为 `NEEDS_CLARIFICATION`。管理员人工澄清接口保留补充人、时间及前序描述，答复写入需求上下文并自动创建新版本复试；幂等重放返回原操作，缺口仍未补齐继续打开，Viewer 写入返回 `403`。E2E 验证 `TOOL` 与非 fixture 来源保持缺口打开，登记必填参数但未提供时复检不通过；结构化范围中仅部门字段不同、描述相同仍保持 `OPEN`，完整范围一致后才 `RESOLVED`。2026-12-13 修正缺口分组摘要：增加 `businessDomain` 与 `desiredLatency`；loopback E2E 验证只改变其中任一口径都会产生独立缺口，三组样例不再被错误合并。真实来源读取仍待接入。
  - 2026-12-14 查询完整性修正：Worker 对同组需求、完整授权范围内的 ACTIVE 数据能力、缺口及关联需求改用数据库精确筛选，不再先取固定 100/200 条再内存过滤；缺少匹配能力时只记录缺口并返回 `GAPS`，不会生成无绑定规则/采集器，规则与采集器目录数保持不变。常驻 Worker E2E 验证此边界通过。真实来源与企业业务口径仍待接入，T05 保持进行中。

- [ ] **T06（部分实现；真实模型已生成联合草稿并保存待审，真实来源待接）实现规则与采集器草拟、审核和启停**
  - [x] **优先处理运行版本提前变化的风险**（本地）　[审核写入](../server/monitor/store/repositories.ts)和 [Worker 选版](../server/worker.ts)已区分 `approved_version` 与 `running_version`。分别持久化草稿、审核通过、实际运行版本。Worker 按运行绑定取数和判断，禁止直接跟随最新批准版本。首次启用前无运行版，验证失败不能产生新执行任务。
  - [x] **精确复用和切版**（已登记的本地模拟来源，显式选择复用）　记录采集器 ID、版本、来源能力与授权版本、对象范围、凭证引用、字段映射、周期、时效和复用理由。启用时复核原绑定，已改变则回到试跑。按批准快照读取首批数据，成功后在同一事务切换规则及关联采集器的运行绑定。旧事件和其他使用同一采集器的规则不被改写。
  - [ ] **企业来源复用**（未开发：复用时带凭证或连接器参数仍直接拒绝，`server/routes/monitor/collector-reuse.ts:92-93`）　接真实来源、运行身份、凭证与字段转换，核对授权变更、历史版本重新审批及真实首批读取。当前按原字段映射，带凭证或额外参数时拒绝启用。
  - [x] **三次投递验收**（本地）　v1 运行时修改为 v2。在仅批准规则、分审完成但验证失败、验证成功三个时点分别投递不同事件，检查实际采用的版本依次为 v1、v1、v2。另测并发修改、重放、复用失效、暂停及回退。必须有 Worker 与数据库证据。
  - 修改：`config`；记录对象/范围、条件、时间窗口、数据时效、证据要求、关联 Skill、级别和通知策略；安全规则评估器支持布尔/字符串条件及有界数值阈值比较。采集器记录来源、字段映射、凭证引用和周期/订阅，支持超级管理员手工配置和 Bot 生成草稿；只允许使用已登记连接器及受校验参数，不执行 AI 生成代码。规则和采集器分别审核；重大范围、口径或绑定变更生成新版本并重新审核。
  - 验收：试跑通过产生规则草稿，缺采集器时同时产生采集器草稿。只批准一项时提示还缺哪一项；两项都通过或采集器复用已核验时才显示“验证并启用”。首批数据和依赖验证通过前保持原运行状态。退回、暂停和回退可追溯；旧版本审核与并发修改返回冲突。
  - [x] **分步审核（本地连接场景，跨规则复用另验）**：默认先审提醒规则，再审采集方式。允许从“审核详情”切换顺序；复用时说明原因，不能自动批准新规则。按类型、对象和版本单独提交，阻止连点误批下一项。退回必填原因，修改后重新试跑，审核结果不得跨版本沿用。
  - 2026-12-14 分步审核界面：规则优先/采集方式优先切换、按对象排序、每次只开放一条待审、提交后须确认再继续、意见和预览按类型/ID/版本隔离；退回空原因被页面拦截。内置浏览器使用合成超级管理员实审一条规则 v1，确认服务端状态由待审变为已批准，后续采集器按钮保持禁用，点击“继续审核下一项”后才启用。`npm test` 23 个文件/213 项、`npm run typecheck`、`npm run build` 和 `git diff --check` 通过。T06 仍部分实现：当前仅提示在审核意见中记录复用采集器 ID/版本及原因，尚未展示并校验规则与采集器的精确关联；退回修改后的重新试跑门槛也未实现。浏览器验证批准了一条本地合成规则，因此本地 fixture 库现有 27 项待审。
  - 本轮证据：规则/采集器版本分别审核，规则无匹配已启用采集器时返回 `409`；数据能力与采集器满足后允许启用，采集器启动时排入轮询任务。管理员暂停、选择已批准版本回滚并启用、暂停后重新启用当前运行版本已加入页面；内置浏览器对合成采集器验证 v2 暂停、回滚到 v1、再次暂停和重新启用 v1，刷新后仍显示运行版本 v1、状态运行中。新增配置版本编辑器，支持选择历史版本、编辑定义/级别/Skill 引用/通知策略或凭证引用/采集周期，查看限量 JSON 差异并保存为待审核版本；错误的通知策略 JSON 会阻止保存。仅接受当前项目已启用并登记的 Skill 引用；能力目录向管理员/操作员/审核员显示引用，只读用户不见引用、通知策略或凭证引用。内置浏览器以合成操作员分别修改规则和采集器，刷新后核对定义、引用、策略与周期已持久化；新版本为 `PENDING_REVIEW`，运行版本保持原批准 v2。E2E 验证未登记 Skill 返回 `422`。本轮新增 `inputContract` 安全子集校验（17 项专项测试）：仅接受类型、必填、属性、枚举、数组项及长度/数值边界等数据合同；拒绝 `pattern`、`$ref`、额外关键字、原型属性、越界结构和未知参数。采集器只可在 `definition.parameters` 传参，须绑定当前项目已登记能力并符合其合同；拒绝任意根字段（包括 `script`），错误响应不回显参数值。已批准版本启用时再次锁定并校验能力、来源、对象类型、样本和参数；只有 fixture 合成来源有适配器，非空参数虽可登记并审核，但因当前 fixture 读取器不消费这些参数而明确返回 `409 CONNECTOR_PARAMETERS_UNSUPPORTED`。本轮将 Bot 合同升级为 `monitor.request-config-draft.v1`：一次返回规则条件及采集周期/参数；服务端绑定当前需求、获准 fixture 能力、outputContract 字段类型和 inputContract，校验 10–86400 秒周期；fixture 只接受空参数。规则与采集器版本在同一事务中保存为 `PENDING_REVIEW`，任何一侧冲突整体回滚，不自动审核或启用。Loopback E2E 验证首次创建两类待审版本；再次试跑向原规则和采集器追加新待审版本，已批准旧版本继续运行。合同专项测试覆盖非法字段、可执行内容、凭证/样本字段、超界周期及不合规参数。规则评估器支持 `greater_than / greater_or_equal / less_than / less_or_equal`，仅允许有限数值与 `number/integer` 字段配对；类型不符或缺失保持 `UNKNOWN`，规则单测 34/34。全量 `npm test` 18 个文件/175 项、`npm run build` 与 loopback E2E 通过。只用本地合成 Bot mock，真实 Bot、真实来源授权和生产适用性尚未验收。

  - 2026-12-14 真实联调：使用隔离 PostgreSQL，由 MonitorBot API/Worker 调用本机 OpenMausBot `0.1.198` 专用 Bot 和 DeepSeek。模型返回的规则/采集器联合配置以独立 `PENDING_REVIEW` 版本持久化，不会自动批准或启用。模拟事件产生 `RISK`、证据、工单和站内通知；含未明确通过条件的样例保持 `UNKNOWN`。该样例验证调用链和合同落库，不代表规则准确率；真实业务来源及凭证服务仍待接。
- [ ] **T07（部分实现；真实 Bot 多字段单轮 `needs_data` 已验收，双轮、审批续查和恢复仍由 loopback 验证）适配 OpenMausBot 研判和受控取证**
  - 修改：`adapters/openmausbot`；通过受限 Bot API 提交监控服务已授权取得的证据和版本化 Skill 指引。Bot 按设计约定的 `draft / needs_data / verdict` JSON 返回，规则和采集器草稿按字段类型及条件类型校验后仅能待审核；数值阈值只能用于数值字段。补查由监控服务校验能力与权限后取数并续聊，关联业务 ID、Bot、thread、证据和版本；多 Worker 使用 PostgreSQL 持久化组织等权轮转、组织内项目轮转，每轮仅在选中 scope 的 RLS 事务领取一个任务，同时保留每 Bot 全局滚动窗口限流并限制轮次和预算；发送前持久化 `SUBMITTING` 与尝试 ID。Bot API 路径和回包类型参考 OpenMausBot [`shared/bot-api.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/shared/bot-api.ts>) 与官方 API 文档，调用实现留在服务端 Worker，不开放 owner 权限或假设 Bot API 可直接使用 MCP。
  - 验收：隔离服务覆盖正常、需要审批、忙、限流、失败和断线；收到 thread 后可查询；发送后崩溃或回执丢失且无法证明该次结果时保持提交未知并等待核对，不自动重发。多个 Worker 并发领取时总发送量遵守每个 Bot 的滚动窗口限制。验证补查越权被拒、非法 JSON 或必要证据超限时不冒充完整；模型生成代码或未审核配置不能执行，数据中的伪造指令不能扩大权限；结果可追溯且底座完成不自动通过业务验收。
  - 本轮证据：Worker 已接入 OpenMausBot HTTP 客户端；POST 前持久记录 `SUBMITTING` 和尝试 ID，按 Bot 全局滚动窗口限流，限制提交/查询次数，并严格校验 `monitor.verdict.v1`、规则结果和证据 ID。新增严格 `needs_data` 合同：只接受计划内的 capability/objectRef 和允许字段；每次取数重新核对当前组织/项目下 ACTIVE DATA_SOURCE、fixture 适配器、唯一已批准启用采集器、scope、输入参数合同和来源观测时间（`sourceObservedAt`，不以事件发生时间替代）新鲜度，拒绝凭证、非空未支持参数、缺失或歧义对象；观测时间缺失、歧义或过期时保持 `UNKNOWN`。投影结果按 outputContract 验证，连同能力/采集器版本和有效期作为新证据持久化，再通过原 thread 续聊。提交与补查最多 5 次，补查最多 2 轮；每轮续聊均通过数据库任务和现有 Bot 全局限流，不会因未知 POST 回执自动重发。新增 `monitor.request-config-draft.v1` 请求试跑合同，一次生成规则条件及采集器周期/参数；服务端绑定当前需求和 fixture 能力，复核请求指纹、能力版本、outputContract 字段/类型及 inputContract，固定规则名称/摘要/manual-review 策略，拒绝越权字段、凭证、样本或执行内容；规则与采集器版本在同一事务中独立进入待审状态，不自动启用，同一需求复试会追加下一版本。专项合同测试覆盖首次合法输出、字段/类型不匹配、额外键、代码/凭证/样本字段、周期上下界及参数合同。loopback mock 验证两类首版待审、重复试跑追加 v2 并保留已批准规则和采集器 v1 运行；事件与配置草稿均覆盖 `202 needs_approval`、延迟续查及审批后同 thread 完成。另有 `RISK / PASS / UNKNOWN`、`202 working` thread 查询、两轮 `needs_data` 续聊及三份证据引用、坏 JSON、丢回执及强杀 Worker 重启。2026-12-14 增加规则版本竞态：Bot 请求等待期间批准新规则版本，旧版本迟到结果仍可写入但被重核为 `UNKNOWN`，且该 verdict 的 evidence ID 数为 0；将来源能力设为 `UNAVAILABLE` 时，迟到判定也为 `UNKNOWN` 且不引用证据。当前 loopback E2E 共 15 次 Bot POST（含 2 次配置草稿）和 5 次主流程 thread GET。新增 PostgreSQL 调度状态：组织按等权轮转、组织内项目轮转，每轮只领取一项并继续在选中 scope 的 RLS 事务处理；fair-scheduler 数据库测试覆盖等权、12:1 积压无饥饿、并发、重启续轮和选中范围领取。Worker 候选 scope 目前仅来自合成 fixture，可信租户注册表和生产配额/SLO 尚未接入。规则数值比较只对授权 number/integer 字段开放。当时全量 `npm test` 21 个文件/202 项，`npm run typecheck`、`npm run build` 与 loopback E2E 通过；私有 Unix socket 传输另有 25 项专项测试和常驻 Worker E2E 验证。真实 OpenMausBot/DeepSeek 合成研判及单轮 needs_data 补查 E2E 已通过；双轮补查、需审批续查和恢复仍仅由 mock 验证，真实数据源及多 Bot 持续容量未验，因此 T07 保持部分实现。

  - 本轮增补：MonitorBot 的 per-Bot 滚动窗口限流已改为本地运行配置，默认 10 次/60 秒，可用 `MONITOR_BOT_API_RATE_LIMIT` 与 `MONITOR_BOT_API_RATE_WINDOW_MS` 覆盖并做边界校验；该值是本项目保护策略，不是 OpenMausBot 官方配额。配置默认值、有效覆盖及非法值已加入测试；按目标 API 配额调整前仍保守使用原默认值。

  - 2026-12-14 真实 Bot E2E：本机真实 OpenMausBot + DeepSeek 完成合成事件研判；Viewer 可读授权证据，写入返回 403，跨范围能力/健康数据为 0，登出后匿名请求返回 401。一个 RISK 及两个 UNKNOWN 与实际模型生成的当前草稿一致。此前需审批 thread、`needs_data` 双轮取证等复杂交互仍仅由 loopback mock 验证；该真实样例不覆盖生产数据、长期运行或容量。
  - 2026-12-14 真实 `needs_data` E2E：本机 OpenMausBot + DeepSeek 在合成事件上请求已授权的 `supplementalNote`；服务端核对来源/对象/已批准采集器和字段权限，持久化 1 份补充证据，并在原 thread 续聊。最终 `monitor.verdict.v1` 被接受为 `RISK`，事件引用原始及补充证据（共 2 份）并创建工单。该轮发现并修复了补查后未重算已批准规则结果的问题；`npm run e2e:openmausbot-real-needs-data` 复跑通过。仅覆盖单轮取证，不代表真实来源或生产容量。
  - 2026-12-14 双字段真实补查复验：合成规则分别要求 `supplementalNote` 和 `approvalState`。DeepSeek 将两个获准字段合并进同一 `needs_data` 请求；服务端仅从已批准 fixture 采集器返回授权投影并保存补充证据，原 thread 返回 `RISK`，事件共 2 份证据并创建工单。`node --check tests/monitor/openmausbot-real-needs-data.mjs` 与本机真实 E2E 通过。该次结果仍是单轮补查；精确两轮续查只由 loopback E2E 验证，T07 保持部分实现。
  - 2026-12-14 双字段合同复验：真实 OpenMausBot/DeepSeek E2E 脚本现检查持久化 `supportingEvidence`，要求 `supplementalNote`、`approvalState` 均已读取且没有额外字段，并核对补查轮数与补充证据数一致且不超过 2。PostgreSQL 18.7 临时库的真实 API/Worker 执行返回 `RISK`、`dataRound=1`、两字段合并在一份补充证据中、总证据 2 份、工单已创建、`validation=accepted`。另尝试用 Skill 指引要求分两轮，真实模型仍选择合并请求；因此只记为合法多字段单轮成功，不记作双轮验收。运行期间 API 仅监听 loopback；停止 API/Worker 并删除临时库和环境文件。T07 仍部分实现。
  - 2026-12-14 版本化 Skill 指引：管理员可通过能力目录创建/更新 Skill 正文（同一引用递增能力版本）；规则版本创建时保存 Skill 内容、能力版本和 SHA-256 快照，后续目录更新不替换旧规则版本。OpenMausBot 提示包含快照，并明确 Skill 是不可信参考文本、不能覆盖已批准检查、权限、证据和输出合同；输入限 4,000 字、单次发送限 6,000 字，超限会附加 UNKNOWN 项；缺少指引不会被模型当作 PASS。审核界面可展开查看快照；Viewer 看不到正文/引用。PostgreSQL 集成验证版本更新后旧快照不变，工作台路由验证创建、更新及只读脱敏，Worker 合同测试验证提示边界。另用本机真实 OpenMausBot + DeepSeek 合成 E2E：Skill v1 绑定已批准规则，完成一次 `needs_data` 补查，最终 `RISK`，2 份证据/1 张工单；操作计划中的 Skill 正文与 SHA-256 快照吻合。真实单轮联调通过；双轮、审批续查、恢复和多 Bot 持续容量仍需进一步验证，T07 保持部分实现。
- [ ] **T08（部分实现）采集、触发和恢复**
  - [x] **按连接发生时间累计**（本地合成范围）　按工作区、来源和用户分组，按 `attemptId` 去重，按 `happenedAt` 排序。成功重置，首末相差恰好 5 分钟纳入窗口。状态按规则运行版本隔离，跨页和重启保留有效记录。冲突、缺段或无法确定先后时给出判不了（UNKNOWN）及缺口。迟到补齐后按原范围复评，不能重复建单。
  - 修改：`collect`、`events`、来源入口；Worker 定时器默认每 60 秒检查到期采集，事件入口接收受认证的推送；使用 PostgreSQL 任务表、租约及唯一计划时间处理积压和补跑。按已确认业务键融合并保留来源、冲突和过期状态；数据、事件与游标同事务落地后再确认接收。
  - 验收：本地样本分别走周期采集与对方推送；同一事件重复投递关联同一事件和工单。对支持重试或游标补收的样本源，模拟源不可用、超时、进程重启及重复页面，恢复后不丢事件、不重复建单；来源无法补收时明确报告缺失风险；记录源事件、采集、触发、研判和送达时间。60 秒是检查周期，真实发现时延须实测。
  - 本轮证据：新增 `collector_poll_cursors` 持久游标表，按采集器版本、来源能力及来源/对象范围指纹隔离，并应用组织/项目 RLS。每个来源页、源事件、评估任务和游标在同一 PostgreSQL 事务提交；页读取失败保留此前游标并记录错误码。PostgreSQL 18 集成验证 27 条样本：第一页事务提交 25 条；模拟第二页断线后由新数据库会话恢复，只读剩余 2 条；进程级队列恢复测试使用正式的 `claimJobs` 领取采集任务，在第二页读取期间被 SIGKILL，租约到期后新进程重新领取（attempts=2），从持久游标读取剩余 2 条并完成任务，最终事件与评估任务各 27 条。新增来源事件机器认证：Bearer token 通过 `credentialRef` 与租户范围映射到运行环境变量，服务端检查启用的数据源类型/对象和凭证引用，非回环请求要求 HTTPS；`MONITOR_TRUSTED_PROXIES` 只信任显式配置的代理 IP/CIDR，验证 HTTPS 转发协议，并拒绝非信任地址伪造转发头；审计记录来源机器身份及凭证引用。六项端点集成测试覆盖无效/缺失 token、凭证引用不匹配、HTTP 外网拒绝、代理 HTTPS、伪造转发头、幂等重放和来源事件 ID 去重、无效时间拒绝。新增模拟用户适配器 integration：批准并启用采集器后 Worker 每轮生成/入库 5 条事件，同一采集窗口重复轮询只读不重复发任务；无真实用户或来源连接。全量验证结果见[验证记录](verification.md)。T08 仍未完成：没有真实源凭证、外部来源回填/超时语义或缺口风险上报；常驻 Worker 仅通过后续模拟用户 E2E 验证，尚未实测真实来源发现延迟。
  - 2026-12-13 增补：同一 PostgreSQL 集成测试在采集后运行现有评估和通知处理函数，5 条模拟活动全部生成 `RISK`，并分别核对 5 个事件、判定、证据、工单和已送达站内通知。此为处理函数级闭环验证；常驻 Worker、真实来源发现时延、Bot 研判及外部通知仍未验证。
  - 2026-12-13 最新验证：另由 loopback E2E 启动常驻 Worker，从 API 登记并启用模拟用户采集器和规则，5 条样本生成 5 个 `RISK` 事件；5 份判定、证据、工单及站内通知全部持久化，通知均为 `DELIVERED`，评估任务均 `DONE`。Bot 调用为合成 mock；真实来源、真实 Bot 与业务时效仍待接入。
  - 2026-12-14 快速入口验证：通过工作台创建并审批用户隔离模拟采集器后启用，常驻 Worker 向临时 PostgreSQL 写入 65 条 `source_events`；此验收只核对采集落库，不把未绑定本次采集器的规则处置链路计入结果。此前完整合成事件→评估→证据→工单→站内通知闭环证据仍见上方 2026-12-13 E2E 记录。

- [ ] **T09（进行中；规则/工单/证据状态已有本地实现，真实模型效果与业务升级策略待验）实现证据研判、工单与告警生命周期**
  - [x] **工单和运行版分开查**（本地）　工单保存规则及采集器快照、来源和逐次请求编号、时间、结果。按运行版本、用户、来源和风险类型查本版未结工单。v1 仍未关闭时启用 v2，本版主操作不跳 v1，旧记录仍能单独跟进。真实环境本版无告警时显示空态。
  - [x] **告警入口和记录复用**（本地）：在演示环境中，启用后可直接“生成示例告警”，明确标识模拟数据。已有同一版本、对象、风险的未解决告警时，优先打开原工单，重复触发不新增同一告警或回执。运行环境不得把示例告警混入真实事件与通知；“预览命中”仍只做试算。
  - 修改：`events`、`tickets`、`evidence`；按已批准规则和关联 Skill 执行检查，逐项输出 `PASS / RISK / UNKNOWN`、理由与证据；规则和证据能直接确认的风险可先通知，语义疑似风险转人工复核。按事件建立持久工单；关联可见的审阅、处置、静默、恢复和重发记录。未核实的结论保持判不了，超时/紧急异常按配置转人工。
  - 验收：同一事件同时有确认风险和未知子项时，两者均保留；证据缺失、失效、无权或版本不一致不能返回通过。对同一业务对象持续风险按规则合并，恢复后再发生可产生新事件；重启后关联关系可追查。
  - 本轮证据：新增组织/项目隔离的事件来源关联表，按对象类型、业务引用和批准规则版本合并持续风险。同对象两次风险及重复处理只保留一个事件/工单；PASS 关闭当前事件和工单；之后再次风险新开事件/工单。PostgreSQL 集成核对了 3 个来源关联、3 份证据/判定和一次恢复，新一轮风险保持 OPEN。Bot 判定落库前校验来源、对象、项目授权、捕获时间、内容哈希和当前批准规则版本；过期证据不会接受看似 PASS 的回复，而是写入 UNKNOWN、无效证据不进入引用列表并保留判不了的工单。新增对登记能力 `refresh_seconds` 的读取：普通规则证据和 Bot 研判源证据都按捕获时间生成 `stale_at`；集成断言验证期限等于配置周期，超过期限的 Bot PASS 仍转为 UNKNOWN。另验证同一回复中 RISK 与 UNKNOWN 子项都保留，整体仍为 RISK。规则版本与来源能力状态竞态已由 loopback Worker E2E 覆盖：Bot 等待期间批准新版本，或将来源能力设为 `UNAVAILABLE`，迟到答复均生成 `UNKNOWN` 且不引用证据。真实来源时效语义、未配置刷新周期策略、真实凭证服务撤销语义、真实模型、人工升级与生产级工单/通知策略尚无完整验收。
  - 2026-12-14 规则匹配查询修正：Worker 只从数据库读取当前对象类型、当前 capability 且处于 ACTIVE/已批准版本的规则，不再扫描列表前 100 条；新增 PostgreSQL 回归在 120 条无关规则存在时仍命中目标规则并产生 `RISK`。同时，相关详情/启停/复检使用精确 ID 或关联键查找并验证 UUID，避免列表上限漏掉目标项。真实模型准确性、来源时效和业务升级策略仍待验，T09 保持进行中。
  - 2026-12-13 增补：模拟用户采集集成中，已批准的 `riskScore >= 0` 测试规则对 5 条合成活动全部返回 `RISK`；核对了 5 个 `monitor_events`、verdict、evidence 和 tickets。规则为确定性测试规则，未评价真实模型准确率。
  - 2026-12-13 最新验证：常驻 Worker E2E 通过批准的 `synthetic === true` 规则处理这 5 条活动；管理员事件详情页可见 RISK 理由、关联证据、工单和已送达通知。该样本只验证本地事件生命周期，不证明真实风险识别效果。

  - 2026-12-14 验证：`npm run e2e:openmausbot-smoke` 覆盖 Bot 等待期间批准新规则版本，以及来源能力变为 `UNAVAILABLE` 两种变化。迟到回复对应 verdict 均为 `UNKNOWN`，evidence ID 数均为 0。本机合成来源状态验收通过；真实凭证服务撤销语义仍待验。

  - 2026-12-14 来源授权补充：`source_events.capability_version` 记录接收时授权版本；API 入库与采集器翻页期间锁定/复核能力版本，Bot 校验 verdict 所依赖证据时比较快照与当前配置。credentialRef 在待处理期间变化（能力状态保持 ACTIVE）时结论为 UNKNOWN、无证据引用。规则只对其自身 `capabilityId` 和对象类型匹配；集成测试及常驻 Worker E2E 用另一条已批准同类型规则验证不跨数据能力评估。
- [ ] **T10（部分实现）实现通知与送达回执**
  - [x] **区分人工报告、复评和送达**（本地）　人工报告恢复保留工单。按原规则复核新证据，`RISK / UNKNOWN` 继续跟进。仅 `PASS` 关闭活动工单，且开启策略时生成一条恢复通知。人工说明结案不触发。核对 `PENDING → UNKNOWN → DELIVERED` 的同一通知 ID，未知只查回执，已明确失败才可按通道能力重试。
  - 修改：`notifications`、`adapters/notification`；实现本地站内通知和可替换通道合同，管理员配置去重、升级、静默、恢复和时限。事件静默可选 1–10080 分钟（默认 60）；到期恢复原工单/事件状态，最新结论仍为 RISK/UNKNOWN 时重新创建站内提醒。先持久化通知意图，再发送并记录结果；企业 IM 等真实通道须在授权与技术条件明确后单独对接。
  - 验收：告警包括对象、级别、理由、证据时间及授权详情入口；无权限不能从通知读取明细。模拟成功、失败、超时结果未知及重启；支持幂等的通道同一通知不重复产生，无法确定外部通道结果时显示未知，不宣称已经送达。
  - 本轮证据：站内通知 outbox 在发送前持久化 `PENDING → SENDING` 和尝试次数，记录 `DELIVERED / FAILED / UNKNOWN`；超时/进程中断后将陈旧 `SENDING` 收敛为 `UNKNOWN`，不自动重发，晚到回调不能覆盖未知状态。新增通知详情接口字段：对象类型/引用、级别、理由、证据时间和授权事件详情入口；`SENDING` 以待发送显示，`FAILED / UNKNOWN / SILENCED` 状态不混淆。E2E 验证同项目 viewer 可读有权事件详情，其他组织的通知列表为空且事件详情返回 404；内置浏览器核对通知表格字段及详情抽屉。全套测试 `npm test` 13 个文件/90 项通过，类型检查、构建及 loopback E2E 通过。T10 仍部分实现：仅配置本地 in-app 通道；外部 IM、用户级通知授权及升级/静默/恢复/时限策略未接入或未获业务规则。
  - 2026-12-13 增补：同一模拟数据集的 5 条风险通知经现有 `deliverNotification` 和本地 in-app adapter 全部达到 `DELIVERED`，并通过数据库状态核对。外部通道及常驻 Worker 恢复路径未由本项验证。
  - 2026-12-13 最新验证：模拟用户常驻 Worker E2E 的 5 条站内通知均为 `DELIVERED`，浏览器通知记录及事件详情均显示送达；外部 IM 与真实回执仍未接入。
  - 2026-12-14 本轮验证：管理员确认、静默、恢复会同步事件与工单状态；静默事务将尚未开始投递的站内通知标为 `SILENCED`，详情保留该状态，Worker 后续领取时跳过，不调用投递器；已进入 `SENDING` 的外部发送不能撤回。API/数据库集成覆盖该状态链。`npm test` 21 个测试文件/202 项、`npm run typecheck`、`npm run build` 均通过。T10 仍部分实现：定时静默/升级策略、外部 IM、用户级通知授权及真实送达回执尚未接入或验收。
  - 2026-12-14 可配置恢复通知：规则版本 `notificationPolicy.recoveryNotification` 默认关闭；管理员可在版本编辑器勾选“风险恢复时发送站内通知”。只有 `PASS` 实际关闭活动工单时才创建 `RECOVERY` 站内通知；Bot 与确定性规则路径共用通知 outbox，按 verdict 和工单形成稳定去重键。未发生过风险的首次 `PASS` 不通知，重复处理不重复创建；恢复通知通过真实 `deliverNotification`/in-app adapter 从 `PENDING` 达到 `DELIVERED` 并记录本地回执。专项 PostgreSQL 集成覆盖开/关策略、两条判定路径、恢复、送达和重复处理；策略单测 1 项、规则集成文件 7 项，完整 `npm test` 23 个文件/211 项、`npm run typecheck` 与 `npm run build` 通过。内置浏览器在隔离 PostgreSQL 中完成勾选、保存 v2 待审核版本、刷新后重新打开确认仍勾选。T10 仍部分实现：仅本地站内恢复通知可配置；时间窗静默/升级、用户级通知授权、外部 IM 和真实送达回执尚未接入或验收。
  - 2026-12-14 浏览器最终态复验：一次性隔离 PostgreSQL 中用合成规则和风险→恢复事件调用实际 `evaluateSourceEvent`、`deliverNotification`，确认回执为 `DELIVERED`；内置浏览器登录合成超级管理员后，在“通知记录”页看到 `已恢复：release-ui-recovery-demo`、规则理由、证据时间和“已送达”，原风险通知仍显示“待发送”。测试 API 仅监听 `127.0.0.1:4174`；结束后停止服务、删除本轮临时数据库和环境文件。仅验证本地站内通知的页面呈现，不代表外部通道送达。T10 保持部分实现。
  - 2026-12-14 时间窗静默：管理员可选 1–10080 分钟（默认 60）；数据库持久化截止时间、原工单/事件状态和独立到期任务。Worker 到期后恢复状态；最新 verdict 为 RISK/UNKNOWN 时只创建一条新站内提醒，过期任务与恢复操作互相防重。PostgreSQL 路由/Worker 集成覆盖“已复核 → 静默 → 到期恢复”，并核对事件及工单恢复为 ACKNOWLEDGED、新提醒 PENDING、到期任务 DONE；页面表单展示默认时长及限制，详情显示截止时间。完整 `npm test` 23 个文件/211 项、`npm run typecheck`、`npm run build`、`git diff --check` 通过。临时 API 已停止。T10 仍部分实现：升级策略、按用户通知授权、外部 IM 和真实送达回执尚未接入或验收。
  - 2026-12-17 现状：已有渠道插件，飞书最先接入（`server/monitor/channels.ts`，`server/monitor/plugins.ts:22` 的 `feishu_tenant_token`，表 `monitor_plugins`、`monitor_channel_sends` 见迁移 073）。它把告警、等你决定的卡和一行告知抄送到渠道，安静时段跳过一行告知，不走上面的 `NotificationDeliveryAdapter`（该接口仍只配了站内通道，`server/worker.ts:2459`）。真飞书未联调，真实送达回执和升级策略仍未验收，T10 保持部分实现。

- [ ] **T11（部分实现；首期普通用户只读范围已验收）实现自有工作台**
  - **以下为主对话新增实施项，HTML 演示不等于工作台已交付。**
  - [x] **两个入口共用审核和验证状态**（本地合成范围）　对话和异常页每次只开放一项批准，支持调整顺序，批准首项后点“继续审核下一项”才开放下一项。退回草稿按身份、工作区、入口、Bot、会话、对象、版本和审核项保存。切换、刷新再打开能找回，不带入其他版本。
  - [x] **失败跨入口保留**（本地合成范围）　对话首批过期后，从异常页重新验证同一批次仍失败，返回对话后失败原因和原运行版不变。改选有效演示样本产生新批次，真实路径由服务端重新取证。这两条路径都不能默认变成成功。
  - [x] **配置与找回**（本地单 Bot 目标核验，配置版本为 Bot 绑定和核验指令摘要）　保留独立模拟采集器、采集器版本和 Skill 管理入口。首期长任务固定操作、Bot、会话及配置版本。切走、重连或审批等待时找回原任务，停止本地后仍保留原线程，不能伪报上游取消。
  - [ ] **后续分期**　计划保存版本、时区、暂停和漏跑策略，旧版变化阻止误跑。附件按用户和会话授权，明确保存期限、删除和跨会话引用。多 Bot 交接只传获准引用，模型切换记录配置版本。分别验证拒绝、撤权、重启和幂等，不能仅验入口。（未勾：附件、子 Bot 委派和模型设置已在个人助理阶段做了本机版，见 `server/monitor/delegation.ts`、`server/monitor/managed-bots/`、`server/routes/monitor/task-model.ts`；计划调度（版本、时区、漏跑策略）未开发；本项要求的拒绝、撤权、重启、幂等分项没有按本清单验收。）
  - [x] **默认普通对话**（本地）　沿用 OpenMausBot 的发送、历史和同线程追问。服务端按身份、项目、Bot、会话绑定 thread，普通聊天不依赖监控需求 ID。新会话不串上下文。工作中回查原线程，底座待授权回原应用处理。
  - [x] **对话查数据**（本地合成范围）　从已有服务读取获准的事件、证据和任务，答复带时间、范围、来源与详情入口。按编号和“第一条”追问都要重新核对授权。区分无数据、未接入、已过期、无权限。不得通过对话扩大只读范围。
  - [x] **首页与输入框**（本地）　无需选择模式。首页可直接输入，也可选择“交代一件事”“看看进度”“设个提醒”（`tests/monitor/assistant-workbench.mjs:110`）。详情栏默认展开，收起后记住（`web/monitor/src/ChatWorkspace.tsx:139`）。演示环境里“设个提醒”预填手册同一句连接失败示例，不自动发送、不覆盖草稿；使用指南入口已移除。仅在用户明确要求持续监控时询问条件，确认后才试跑。
  - [x] **目标任务找回**　目标与普通输入分开保存，待授权和提交未知纳入待处理。可从任务列表（“看看进度”）或本对话找回（发起入口现为“＋ → 做到完成”，详情标“目标核验”，`web/monitor/src/ChatWorkspace.tsx:1224`、`:1232`），按原线程回查，返回发起对话。真实模型结果只作参考，不创建监控或工单。
  - [ ] **指南与找回**（未开发：使用指南入口已移除，`tests/monitor/pages-workbench.mjs:121` 断言页面上没有“使用指南”；找回部分没有按本项全表验证）：指南按身份显示可用操作。能找回未发送或等你决定的练习、匹配的已有提醒、待审核项、风险和跨 Bot 长任务。近期对话、待办、持续监控、计划选择器和示例告警显示人能辨认的条件，实际跳转校验对象和版本。不得因标题相同或截断跳错记录。
  - [x] **对话工具**　“＋”仅提供当前对话内的操作（现为另开子会话、附加文件、做到完成、截屏说明，`web/monitor/src/ChatWorkspace.tsx:1216-1228`）。技能管理保留在监控的能力目录中。目标任务在独立线程核验，仅提交显式目标与固定指令。审批后续查和迟到回执已用受控 Bot 验证。
  - [ ] **消息与操作**：一条回复只突出一个问题或结论和一个主操作。模型、编号、原话、样本、配置、执行记录按需打开；重要变更、授权范围、风险未知项和失败原因直接显示。复制、引用、重新编辑放入消息菜单；“＋”仅提供对话内工具。附件已开放（“＋ → 附加文件 / 截屏说明”），计划仍按后续分期。（未勾：消息菜单的复制、引用、重新编辑已有，`web/monitor/src/ChatWorkspace.tsx:1208-1214`；“一条回复只突出一个主操作”没有逐项验收记录。）
  - [x] **原地审核**（本地合成范围）：接入 T05/T06 的确认、分审、退回、重试和启用；异常页与对话复用同一业务状态。退回原因与输入按身份、项目、Bot、会话和版本隔离。切换、刷新与重连不丢草稿；权限撤销或旧版本冲突时停止提交并说明原因。
  - [x] **验证失败时就地恢复**（本地合成范围）：说明哪项不合格、原监控是否受影响以及下一步。演示样本过期时在回复中直接提供样本选择和“重新验证并启用”；真实工作台只允许核验真实授权数据，服务异常先处理连接。第二次失败时仍不得自动启用。
  - [x] **待处理与长任务**（本地已登记的操作，等待授权指向原应用；界面现叫“任务”，不再有“长任务”按钮，`tests/monitor/pages-workbench.mjs:100`）：桌面和手机标题栏均可直接打开；持续监控单独列出。支持在对话中按任务编号或从列表打开详情，查看目标、步骤、等待原因、执行记录和结果证据。仅显示有依据的进度，打开不重跑。运行期间只显示简短进度，等待时突出当前追问，结束先给结论，证据和任务记录可展开。切走后可找回原任务；OpenMausBot 原生权限请求仅提示原应用处理和结果回查。
  - 修改：`web/monitor` 和路由客户端；使用 React 19 + TypeScript + Vite 8，构建产物由监控 API 服务提供。页面 API 统一经 `web/monitor/src/api.ts` 调用本服务 `/api/monitor`，采用类型化方法、同源 Cookie/CSRF、可选超时/取消和一致的响应错误处理；401 清除过期 CSRF token。实现参考 OpenMausBot [`src/state/api.ts`](</Users/zhongxuan_li/Desktop/bot-project/OpenMausBot/src/state/api.ts>)，不引入无关 Cloud/Relay 逻辑。提供监控需求、能力目录、AI 述求箱、规则/采集器分别审核（监控 → 监控列表）、异常（没处理的、全部异常）及处置、系统健康（运行概览、通知回执、操作记录）入口（`web/monitor/src/Navigation.tsx:4-8`）；超级管理员拥有当前工作区全部操作，普通用户只读查看授权范围事件与证据；Bot 凭证仅由服务端持有。
  - 验收：使用内置浏览器和隔离 fixture 走“登记两条同范围需求 → 试跑缺权限 → 述求复检 → 分别审核 → 事件判断 → 查看告警及处置证据”；检查页面 API 请求都经 `web/monitor/src/api.ts` 到本服务，权限拒绝/服务错误按客户端合同呈现，Bot API 凭证不出现在浏览器请求中；检查无权限页面与 API 均拒绝，刷新和重连后状态一致。
  - 本轮证据：React 工作台包含总览、需求/缺口、能力、规则/采集器、事件/工单、通知和健康页面；需求收件箱支持查看最近答复记录，待澄清需求可提交补充答复并自动复试，只读 Viewer 仅可查看。内置浏览器用隔离合成身份完成需求试跑、规则与采集器分别审核和启用、事件证据/工单/通知查看、处置记录保存后刷新核对；新增退出控件后确认会话清除并返回本地身份选择页。用户确认首期普通用户只读查看事件/证据；本轮内置浏览器以 viewer 查看授权事件列表和三条证据，事件详情无处置入口；配置页的审核、暂停、创建版本按钮均禁用，最新 Bot 草稿显示“待审核、批准前不会进入运行”。API E2E 核验 viewer 可读事件列表与授权证据、事件处置写入返回 `403`；需求写入 `403`、退出 `204` 且后续匿名 session `401`；同时覆盖缺口复检和租户隔离。超管路由测试验证当前项目全部操作权限、Viewer 写入拒绝、跨组织数据不可见和审计身份；浏览器以超管检查规则/采集器控件可用，再以 viewer 确认审核、暂停、创建版本按钮禁用并读取授权事件证据。API 客户端专项测试 7/7；OIDC 登录页已通过合成 Provider 浏览器验证，真实企业权限映射和生产用户接入仍待验收。

  - 2026-12-13 最新模拟链路验证：内置浏览器以超级管理员打开模拟用户 RISK 事件，查看证据详情、工单和已送达通知；切换只读用户后，可见相同授权事件及“查看证据”，没有处置写入操作。API E2E 进一步确认 Viewer 详情返回关联证据。仅覆盖本地合成身份和同一工作区，真实 IdP 与业务权限仍待接入。
  - 2026-12-14 持久对话时间线增补：新增 `monitor_request_messages`，按组织/项目启用 RLS，并回填旧需求描述与澄清；创建需求、提交补充答复时在同一事务保存用户消息，试跑操作更新单条流程状态消息，Worker 保存助手结论。消息关联需求版本、operation ID；Bot 草稿流程保存 Bot ID、thread、规则/采集器 ID 与版本。工作台需求项可展开查看用户、流程和助手消息。内置浏览器确认时间线及字段展示；PostgreSQL API 集成确认初始需求消息；常驻 Worker E2E 验证澄清与试跑结果关联、Bot 审批续查仍保留 `READY`、Bot ID/thread 与待审版本引用。`pnpm test` 23 个测试文件/212 项、`pnpm typecheck`、`pnpm build`、`pnpm e2e:openmausbot-smoke`、`git diff --check` 通过。仍属部分实现：主页面 Bot 对话入口、任意自由对话和跨轮复用底座会话未实现；本轮仅将现有需求/试跑流程组织为持久时间线。

- [ ] **T12（部分实现）实现监控健康和运行审计**
  - [x] **健康页按故障选择动作**（本地）　分列限流等待、到期积压、未来定时和凭证失效，展示影响对象、最近进展和恢复路径。刷新或解除限流后继续原试跑。明确失败按下方人工恢复合同核对再重提，提交未知仅回查。连接恢复不能一键清除未知项。
  - 修改：`health`、审计查询及对应页面；汇总采集成功率、最新数据时间、各组织积压、Bot 限流与排队时间、处理错误、受影响规则、告警送达和待恢复任务。按已有状态和回执计算，明确未知值；异常通知按实际授权范围配置。
  - 验收：模拟源过期、凭证失效、Bot 不可用、任务积压和送达失败；健康页指出实际故障及影响范围，任务保留并能在恢复后继续；不同组织不可查看对方健康或证据明细。
  - 本轮证据：健康 API 继续按当前组织/项目统计排队任务、过期租约、失败操作和通知；按 ACTIVE 数据源的 `refresh_seconds` 与最近来源事件时间计算新鲜、过期、未知来源数，缺刷新周期或无样本保持未知，过期来源产生明确告警。另新增近 24 小时采集轮询成功率、最近一次失败的采集器数、当前最久可执行任务等待秒数、Bot 限流事件/等待重试任务/下次重试时间，以及仍有未关闭事件的规则数。采集轮询成功率从带范围的 `collector.poll` 审计结果计算，不用“任务执行完成”替代“来源读取成功”；当前故障按每个采集器最近一次轮询结果计算，超过 24 小时仍保持到后续成功轮询，24 小时历史失败数仍独立滚动。PostgreSQL 集成测试核对轮询失败→游标恢复→轮询成功的计数与健康提示，并以 25 小时前的未恢复失败核对当前告警仍持续；store 测试核对采集指标、队列、限流、受影响规则和跨项目隔离；单测核对告警状态切换，内置浏览器确认近 24 小时为 0 次时仍显示 1 个最近失败采集器；常驻 Worker E2E 模拟上游 Bot 返回一次 429，健康 API 记录 1 个限流队列和 1 次限流审计，持久重试任务到期后完成，关联操作由 RUNNING/RETRY_QUEUED 转为 DONE。当时全量 `npm test` 20 个文件/190 项、`npm run build` 通过。明确的 SOURCE_CREDENTIAL_INVALID 轮询失败会让健康 API 显示 INVALID 和告警，错误文本在审计前脱敏；后续成功轮询清除当前凭证故障，未探测凭证继续保持 UNKNOWN。PostgreSQL 集成测试核对健康指标、告警恢复和合成密钥未落审计；常驻 Worker E2E 以合成 502 验证 Bot 不可用告警和同 Bot 成功调用后的恢复清除；明确失败操作仍为 FAILED 且不自动重发；管理员人工重试入口已新增并经 loopback E2E 验证，未知回执仍不可重试。真实源/凭证/Bot 连通性探测、持续等待阈值、真实源时钟和真实故障恢复仍待接入后验收。
  - 2026-12-13 增补：新增 `POST /api/monitor/operations/:id/retries` 管理员人工恢复入口。仅允许错误码 `BOT_BOT_FAILED`/`BOT_UNAVAILABLE` 的 `source.event.evaluate` 失败操作；必须确认重新提交、携带当前 `expectedVersion`，并要求来源事件与活动能力及已保存研判计划匹配。操作版本更新、Bot 提交任务和审计在同一事务内持久化；相同 `requestId` 幂等。loopback E2E 验证只读用户拒绝、缺少确认拒绝、过期版本冲突、一次明确重提后原 operation 完成、幂等重放不增加 POST，且 `SUBMIT_UNKNOWN` 仍不可重试；成功后健康页清除当前不可用项。T12 仍部分实现：真实来源/Bot 连通性探测和企业故障恢复待接入。

  - 2026-12-14 定时任务健康分类：`queuedJobs` 仅统计已到执行时间且等待领取的任务，`scheduledJobs` 单列未来执行任务，最长等待只按可执行任务计算。PostgreSQL store 集成使用一个可执行任务和一个未来限流任务核对分类及跨项目范围；健康视图单测确认未来任务不会产生队列积压告警。全量 `pnpm test` 23 个文件/212 项通过。

- [ ] **T13（部分验证）完成场景回放与可替换性验收**
  - [x] **重启续算和重投（实进程）**　模拟用户 02 前两次失败均为 PASS。重启 Worker 后第三次失败投递两遍，首次入库，重复被去重。数据库核对只有一张工单、三条证据和一条已送达站内通知。
  - [x] **首个场景工程验收**（本地合成范围）[17 项回归](../server/monitor/connection-pipeline.test.ts)　按[连续失败样例表](MonitorBot设计方案-落地补充.md#34-首个可复核场景)向已批准的同版采集器输入数据。三次失败在 5 分钟内只发一单，超过窗口、中间成功、跨用户、重投均不误报，缺段判不了。再测乱序、跨页、重启、版本切换及恢复通知。回传来源记录、操作 ID、版本、工单、证据和通知回执。已有 `riskScore >= 0` 测试只能证明原链路可运行。
  - [x] **2026-12-14 评审后 HTML 合成回归**　独立标签页验证跨用户不合并、分审与两端退回草稿、换入口后重复验证过期样本仍失败、换批次启用、逐条试算、历史告警分列、人工恢复与回执、采集器复用、Skill 升版、限流续跑、未知回查、明确失败确认重试和本地停止。抽查 375px 审核卡、320px 证据页。对原型判断函数用两种模拟来源做 324 组阈值、窗口和样例组合检查。仅覆盖浏览器交互和合成判断，不计入工作台或 Worker 完成。
  - [x] **使用手册与演示路径核对**：2026-12-14 按[用户使用手册](MonitorBot用户使用手册.md)在本地 Chrome 检查对话演示。桌面走通逐项回答、新建、分审、启用、模拟命中、查证据和保存跟进记录；375px 窄屏走通整句输入、过期样本纠正、启用及暂停恢复。手册配有四张演示截图。工作台部分按现有页面文字核对，未做新一轮工作台联调。
  - [x] **对话与只读回归**（本地合成范围）　依次提问“为什么连接失败？”“不要监控，只查未关闭的告警”“第一条为什么告警？”并打开运行中和已结束任务。核对原会话、来源与任务 ID，需求、规则、采集、通知和任务数均不变。再测撤权、空结果、跨项目拒绝、草稿中途查数和明确请求提醒。真实 OpenMausBot 联调和浏览器原型分开留证。
  - [ ] **首次使用者验证**（未勾：没有真人首次使用的计时和卡点记录）：按[交互验收表](MonitorBot设计方案-落地补充.md#交互验收用操作结果判断是否可用)末尾的任务，不先给操作路径；记录首次告警用时、是否误改旧规则、卡点与使用手册后的结果。再让用户切换对话并找回一项待答复的长任务。不能用自动化操作耗时代替用户用时。
  - [x] **交互稿与手册对照（2026-12-14）**：本地 Chrome 在 320、375、768、1024、1280、1440px 下按手册原句检查预填、发送、新建并试跑、两次审核、验证并启用、直接生成示例告警、保存跟进、刷新找回和保留旧规则。另测条件相同的查看与合并、逐轮追问、反向分审、退回重审、样本过期后重试、指南保护草稿、只读入口和跨 Bot 任务答复。四张截图已按新版刷新；不作为真人易用性、业务代码或企业环境验证。
  - [x] **工作台浏览器脚本**　`npm run e2e:workbench`（现串联 11 个浏览器脚本，`package.json:17`）覆盖手册输入、键盘、澄清中查数、反向分审、双击、双入口切换与草稿隔离、验证失败、同条件查看、撤权及四档宽度。
  - [ ] **工作台易用性回归**（显式复用的失败重试已测，剩余关联配置和交互全表）：按[交互验收表](MonitorBot设计方案-落地补充.md#交互验收用操作结果判断是否可用)分别验收完整输入与缺条件追问，覆盖冲突、复用、快速连点、键盘、刷新和权限变化。核对“运行总览”路径的“继续审核下一项”、关联配置与运行版本；演示专用按钮不能出现在真实业务路径。
  - [x] **发布前核对**（本地合成范围）：按钮、入口或状态变更时同步检查[手册](MonitorBot用户使用手册.md)、指南、截图、设计方案和本清单；用手册原句实走主路径，并校验图片及章节链接。
  - **原型检查（2026-12-14）**：本地 Chrome 在 320、390、768、1024、1280、1440px 宽度用合成数据走通上述新建、分审、退回、验证失败后重试及目标任务追问；另核对了同口径合并、旧示例与草稿恢复、反向审核、只读切换。工作台后续验证见本轮交付，首次使用者测试仍待完成。
  - 修改：`tests/monitor` 和本地验证说明；准备带已知结果的正常、风险、未知样例，至少包含“在应发范围内且已合并的提交不在本次候选版本”以及关联不明反例。预览规则命中和告警频率；模型确定后用经授权、已标注的历史样本记录模型/规则版本、误报漏报数、判不了比例与证据关联，评价阈值待业务确认；准备第二业务域的样本接口与 Skill、替换来源或通知适配器。
  - 验收：回放分别得到未发现该项风险、确认风险、判不了，并能核对同一版本证据；重复事件、部分证据缺失、失效与重启均正确。第二业务域沿用相同流程；替换一类来源或通知通道后，同样样本的结果和证据关联可复核。假模型及纯样本结果明确标记为模拟，未用真实候选模型验证时不能宣称模型准确。
  - 本轮证据：增加受限规则解释器，支持安全点路径、单条件、`allOf`、显式默认结果以及缺失/歧义证据标记；规则单测 21/21 通过。Worker/PostgreSQL 集成回放六种合成发版样本：范围内已合并但未进入候选为 RISK，已进入候选为 PASS，候选关联缺失/歧义为 UNKNOWN，范围外/未合并为 PASS。增加 invoice 第二业务域样本，逾期、已付款、状态缺失分别为 RISK/PASS/UNKNOWN；逐条核对事件、verdict、证据快照和已批准规则版本。增加替代通知 adapter 集成测试，确认同一风险样本送达后通知仍关联原工单、事件、verdict 和证据。重复轮询与通知状态已覆盖。最近一次全量 `npm test` 为 14 个文件/103 项通过；`npm run typecheck`、`npm run build` 及 loopback E2E 通过。仍缺经授权的历史标注样本、真实模型比较/准确率、告警频率业务阈值、真实来源/通知通道替换验收。
  - 2026-12-14 增补规则/潜在告警预览：新增管理员只读 `GET /api/monitor/rules/:id/preview?version=n` 和规则卡片入口；仅用同一能力近 24 小时已存事件，最多试算 500 条，最多展示 25 条样本引用，不返回原始 payload，不刷新来源、不创建事件或发送通知。截断时标记样本数为下界；潜在告警数不扣除去重/静默，不代表真实送达频率。PostgreSQL 路由集成以合成风险/通过/缺字段三条样本核对 RISK/PASS/UNKNOWN、Viewer 403 和来源/事件/通知/任务计数不变；另加 501 条超限样本验证只试算 500 条、结果标记截断并限制显示 25 条。内置浏览器实际点击后显示三个计数均为 1、样本 3/3 并展开查看结论。API 测试、全量 `npm test` 22 文件/208 项、`npm run build` 和 `git diff --check` 通过。T13 仍部分验证：没有经授权的历史标注样本、业务频率阈值，也没有真实来源/通知替换验收。

- [ ] **T14（部分验证；已扩展单/双合成 Bot Worker 对照）完成多用户并发和端到端验收**
  - 修改：`tests/monitor/load` 与使用说明；记录独立启动方法、权限配置、接入方式、审核及恢复操作、证据和故障排查。普通用户首期只读查看事件/证据已确认；仍需确定混合负载组合、测试时长、错误率/延迟阈值和目标环境容量；以至少 100 个普通用户并发为目标，管理员按普通用户计入。
  - 验收：隔离环境中让 100 个不同身份并发执行已确认的用户操作，并同时运行经批准的监控任务；模拟不同问题的高频触发，记录持续任务到达数 λ、每任务发送尝试数 k、Bot 数量 N，以及吞吐、P95/P99 延迟、Bot 排队与结果等待、错误率、积压及 CPU/内存；验证过载拒绝、不同组织的任务不会相互饿死、会话/数据/权限隔离和重启接续。比较单 Bot 与多 Bot 的实际吞吐及业务时限，不能假定线性扩容，按原文五项验收及真实获授权样本复测；角色、阈值、目标环境或真实数据未确定时，只能标为部分验证或阻塞。
  - 已有 30 秒回放证据：README 记录本地启动、恢复、纯只读/混合负载条件与合成角色边界；HTTP API 文档记录来源认证、PostgreSQL 游标续采和过载响应。`MONITOR_LOAD_DURATION_MS=30000 npm run e2e:openmausbot-smoke` 曾使用 100 个不同合成 viewer，每人每秒执行一次事件列表/证据详情查看，30 秒各完成 30 轮；共 3,000/3,000 工作流成功、6,000 次 API GET、0 失败。4 个获准规则下的合成监控事件以 7,500ms 间隔提交，任务到达率 λ≈0.13/s、来源事件 k=1 次/任务；合成 Bot N=1、Bot POST k=1 次/任务；4/4 operations 均为 DONE，0 未知/未结束。来源事件提交延迟 P50/P95/P99 为 10/392/392ms，operation 终态观测耗时为 647/892/892ms（每 200ms 轮询一次）；viewer 工作流 P50/P95/P99 为 440/512/556ms，最大 571ms；6,000 次 GET 吞吐 200/s，3,004 个混合工作流约 100.1/s。压测脚本进程 RSS 起始/峰值/结束为 50,795,272/145,717,696/128,235,320 bytes，进程 CPU 约 8.7% 单核、0.87% 宿主归一值；宿主负载均值为 2.84/3.53/5.49（10 核）。这些 CPU/RSS 数值不包含 API、Worker 或 PostgreSQL 进程；阈值未设置。新增 `MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT`（默认 1000）限制单项目未完成研判；容量设为 1 时并发推送两项事件，结果为一项 `202`、一项 `429 SOURCE_EVENT_CAPACITY_REACHED`，被拒项的 source_event/operation/job/idempotency 均回滚且留下拒绝审计；首项正常完成后原 requestId 重试成功。公平性集成新增 12:1 积压反例，忙碌组织领取第一项后，轻载组织在第二轮获得任务；每轮只 claim 一项并在所选组织 RLS 范围内执行。持续高频任务及过载期间长时间行为、真实多 Bot 扩展、目标部署容量和生产 SLO仍未测；本轮单/双合成 Bot 对照仅是短时 mock 观察，T14 保持部分验证。

  - 最新普通验收（2026-12-13，临时 PostgreSQL，完成后已删除）：`MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke` 通过，输出 `acceptancePassed:true`。100 个合成 viewer 完成 3,000/3,000 工作流、6,000 次 GET、0 失败；4/4 监控操作 DONE，λ≈0.13/s、N=1、Bot POST 1 次/任务。健康采样 87 次、0 失败，队列峰值3、运行任务峰值1、活跃操作峰值1、Bot 限流0。来源提交延迟 P50/P95/P99=9/86/86ms；操作观测耗时=216/552/552ms；viewer P50/P95/P99=82/109/138ms、最大148ms；合并工作流吞吐约100.1/s。负载脚本 RSS 起始/峰值/结束=49,910,560/126,891,928/125,990,688 bytes，CPU约4.2%单核、0.42%宿主归一值；宿主均值2.94/3.10/3.56（10核）。进程资源不含 API、Worker、PostgreSQL；阈值未配置。
  - 最新普通验收（2026-12-14，本机隔离 PostgreSQL 18.7）：`MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke` 输出 `acceptancePassed:true`。100 个合成 viewer 各完成 30 轮，3,000/3,000 工作流成功、6,000 GET、0 失败；4/4 监控任务 DONE，λ≈0.13/s，N=1、每任务 1 次 Bot POST；85 次健康采样无失败，队列峰值 14、运行任务峰值 1、活跃操作峰值 1、Bot 限流 0。viewer 延迟 P50/P95/P99=125/148/154ms、最大 158ms；来源提交=17/102/102ms；操作终态观测=343/530/530ms。混合吞吐约 100.1 工作流/s、200 GET/s。压测脚本进程 RSS 起始/峰值/结束=49,517,224/122,171,536/106,311,056 bytes，CPU 约 6.4% 单核、0.64% 宿主归一值；宿主负载 3.67/3.00/3.10（10 核）。RSS/CPU 不含 API、Worker 或数据库进程；阈值未配置，仍是合成样本。
  - 2026-12-14 全栈资源补充采样：同一 30 秒混合验收中，100 个身份完成 3,002 个只读工作流、6,004 GET，4/4 监控任务完成，0 失败；viewer P50/P95/P99=89/117/124ms。73.5 秒 E2E 生命周期内独立采样的 RSS 峰值：API 163.6MiB、Worker 117.8MiB、压测 harness 83.2MiB、load runner 151.2MiB、临时 PostgreSQL 容器 147.2MiB；PostgreSQL `docker stats` CPU 快照峰值 30.57%。压测 runner 自身 CPU 5.1% 单核（0.51% 10 核宿主），宿主负载 5.84/4.58/4.31。`ps %CPU` 对 API/Worker 只能反映生命周期平均值，不作为观测窗口峰值；RSS 为各进程独立峰值，不能相加。阈值未配置，仅合成 mock，不代表生产容量。

  - 高频观察（2026-12-13，独立临时 PostgreSQL，完成后已删除）：`MONITOR_LOAD_OBSERVATION_ONLY=true MONITOR_LOAD_DURATION_MS=10000 MONITOR_LOAD_TASKS=50 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`。100 个合成 viewer 在 10 秒内完成 1,001/1,001 工作流、2,002 次 GET、0 失败；50 个来源事件在 10 秒内全部接受，λ=5/s、N=1，0 次来源提交失败；10 秒逐任务观察截止时 7/50 DONE、43/50 UNSETTLED，Bot POST 7 次。来源提交延迟 P50/P95/P99=6/56/66ms；已完成操作观测延迟=263/618/618ms。77 次健康采样无失败，队列峰值45、运行任务峰值1、活跃操作峰值43、Bot 限流排队峰值43；负载脚本 CPU 约4.1%单核、峰值 RSS 133,347,032 bytes（不含 API、Worker、PostgreSQL）。输出 `acceptancePassed:false`；这验证了过载可观测性，未验证持续处理容量、业务时限或生产 SLO。

  - 可配置限流回放（2026-12-13，独立临时 PostgreSQL，完成后已删除）：配置 `MONITOR_BOT_API_RATE_LIMIT=500`、`MONITOR_BOT_API_RATE_WINDOW_MS=60000` 后，10 秒/50 事件混合样例以 λ=5/s 接收 50/50 并完成 50/50，Bot POST=50、未结束/未知/失败均为0；约 10.2 秒结束。39 次健康采样无失败，队列峰值5、运行任务峰值1、活跃操作峰值3、Bot 限流0。来源提交 P50/P95/P99=7/57/72ms；操作终态观测=413/672/704ms；viewer 完成 1,039/1,039 工作流、2,078 GET、0 失败。输出 `acceptancePassed:true`，但 500/60s 是本项目人为配置，未与真实 Bot 配额比对，只证明配置生效并让该 mock 负载通过；生产 SLO 仍未定义。

  - 2026-12-14 合成单/双 Bot Worker 对照：新增 `MONITOR_LOAD_BOT_COUNT`，E2E 会实际启动 N 个独立 Bot ID 的 Worker，并记录实际参与的 ID；另可设置合成回复延迟和 Worker 轮询周期。两份隔离临时 PostgreSQL 数据库用相同参数回放 20 项任务、λ≈20/s、mock 回复延迟 150ms：N=1 时 20/20 完成、Bot POST 20、操作 P50/P95=1,646/2,886ms、混合运行 3,868ms；N=2 时两个实例均实际收到任务，20/20 完成、Bot POST 20、P50/P95=821/1,034ms、混合运行 1,991ms。均无失败/UNKNOWN。仅为本机短时 mock 测量，不能证明真实 Bot 配额、持续吞吐、线性扩容或生产容量。

## 当前阻塞与等你决定

- 本地实现、合成样本闭环和真实 Bot/DeepSeek 合成联调已完成一轮；企业 IdP、首个真实数据源/授权、外部通知通道、混合负载比例及延迟/错误阈值尚未给定，相关真实接入和最终容量验收不能通过。用户已确认部门隔离后续设计；首期普通用户只读、超级管理员当前工作区全权限已落地验证。
- 项目位于本目录，开发在本地 Git release 分支；当前跟踪 origin/release，本轮未推送。本项目 Worker 已使用本机隔离 OpenMausBot/DeepSeek 对合成数据完成真实 E2E；OpenMausBot 源码只读。企业身份、真实业务数据源/凭证、外部通知及生产容量仍未接入。
- Worker 已支持 OpenMausBot 研判和受限规则草稿；本轮另以真实本机 OpenMausBot/DeepSeek 完成合成数据 E2E。此前单独的 DeepSeek 合同检查只使用合成规则样例；本次 E2E 也只输入合成配置与事件，没有发送项目文件、源码、日志或真实业务数据。MonitorBot Bot API 凭证保存在本机权限受限的忽略配置，DeepSeek 模型凭证保存在 OpenMausBot 隔离配置。该单次结果只能证明集成调用与合同落库，不代表模型准确率或生产效果。
- T14 早期单 Bot 30 秒普通验收（2026-12-14）：100 个 viewer 各 30 轮，6,000 GET、3,000/3,000 viewer 流程成功；4/4 监控任务完成，λ≈0.13/s、N=1、Bot POST 1 次/任务；85 次健康采样无失败，队列峰值 14；viewer P50/P95/P99=125/148/154ms。容量拒绝和 12:1 组织无饥饿由 PostgreSQL 集成覆盖。均为合成样本，资源数据不含 API/Worker/数据库进程；持续过载、多 Bot 和生产 SLO 未验收。
- T14 高频样例（独立临时数据库）：50/50 事件以 λ=5/s 入队，观察截止时 7 完成、43 未收敛，健康采样显示 Bot 限流排队峰值43；未将该观察标成通过。详见 T14 证据。
- 企业场景仍只用合成身份、数据和通知。未确认组织数据授权前，不连接真实企业数据或企业通知通道。个人版已加入本机文件/Git 来源、`plugin://` 来源插件和飞书通知渠道（`server/monitor/adapters/source/local.ts`、`plugin.ts`，`server/monitor/channels.ts`），真飞书和真 GitHub 未联调。
- OpenMausBot 核心为 Apache-2.0；`enterprise/` 采用独立企业许可，当前实现不依赖企业目录。项目名称、商标及部署使用边界仍需在发布前复核。
- 每项状态仅在对应验收证据完成后勾选；模拟结果须明确标记，缺真实环境/底座接入的任务保留为部分验证或阻塞。

</details>
