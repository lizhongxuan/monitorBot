# 本地验证记录

验证时间：2026-12-14（Asia/Shanghai）

所有本项目验证均使用 loopback、合成身份/数据和本机 PostgreSQL 18.7 容器。OpenMausBot 源码目录只读；其官方测试使用临时 fixture。未连接企业身份源、真实数据或通知通道，未启用 `Acts as me`，未向外发送文件、日志、截图或样本。

## 环境

- Node.js `v26.13.0`；PostgreSQL `18.7`；项目分支 `release`。仓库配置了 `origin`，但本地 `release` 无 upstream，本轮未推送。
- 项目 `.env` 为本地忽略文件，权限 `0600`；没有写入 DeepSeek key、OpenMausBot key 或其他真实凭证。
- OpenMausBot 隔离 fixture 版本 `0.1.198`；只创建 `Fixture Starter` 合成 Bot，测试结束后已停止临时 fixture。

## 已完成验证

> 当前全量基线：截至 2026-12-14，项目 `npm test` 为 **21 个测试文件、198 项通过**（见下表“项目测试套件”）。下方功能记录中标为“历史全量测试快照”的计数仅保留当时结果，不代表当前全量总数；专项测试计数只表示对应专项。

| 验证 | 结果 |
| --- | --- |
| OpenMausBot 官方隔离 API 定向测试（独立 fixture，不计入项目套件） | `pnpm exec vitest run server/bot-api.e2e.test.ts server/bot-api.test.ts`：2 个测试文件、26 项通过。覆盖正常回复、thread 查询/续聊、禁用/错误 key、限流、审批及受限执行；该官方 fixture 本身没有 Unix socket、多 Bot 持续容量及进程重启隔离测量。 |
| MonitorBot Bot API 私有 Unix socket | `server/monitor/adapters/openmausbot/client.test.ts` 和 `server/config.test.ts` 定向共 25 项通过，覆盖 socket POST/GET、Bearer 认证、无重定向、配置互斥及路径边界。`npm run e2e:openmausbot-smoke` 的第一段常驻 Worker 流程使用临时 Unix socket mock 完成需求/规则/事件处理，后续 HTTP mock 场景继续覆盖审批、补查、恢复与模拟用户闭环。实际 OpenMausBot socket 路径、文件权限及容器挂载未验收。 |
| 项目测试套件（当前最新全量结果） | 截至 2026-12-14，`npm test`：21 个测试文件、198 项通过（本机 PostgreSQL 18 容器）。覆盖超级管理员与只读用户权限、组织/项目等权轮转及 12:1 积压下的无饥饿调度、并发来源事件容量拒绝与事务回滚、前端 API 超时/取消/错误处理、规则字段类型与数值比较、Bot 联合规则/采集器草稿合同、来源刷新周期到证据过期时间的推导、新鲜度健康状态，以及采集轮询审计成功率、最近一次来源轮询失败/恢复、凭证拒绝/脱敏/恢复、Bot 明确 502 故障与成功后恢复、排队等待、Bot 限流策略配置、受影响规则健康指标；新增模拟用户来源单测和 Worker 入库集成验证、OIDC Worker scope 解析测试、超级管理员权限路由及 Unix socket 配置/HTTP 传输测试；原有租户 RLS、幂等、租约恢复、来源游标、通知和证据生命周期测试均通过。 |
| T14 合成单/双 Bot Worker 对照（非生产容量验收） | 在两份独立临时 PostgreSQL 数据库中使用相同参数：100 个合成 viewer 各跑 1 轮、20 个监控任务、提交间隔 50ms（λ≈20/s）、Worker 轮询 50ms、每次合成 Bot 回复延迟 150ms。N=1：20/20 完成、20 次 Bot POST、操作观测耗时 P50/P95=1,646/2,886ms、混合运行 3,868ms；N=2：两个不同 Bot ID 均收到任务，20/20 完成、20 次 Bot POST、P50/P95=821/1,034ms、混合运行 1,991ms。两组均为 0 失败/UNKNOWN。该结果说明在本机 mock 延迟和本次小样本下增加 Worker/Bot 可缩短队列等待；样本短、延迟人工设定、测试阈值未配置，不代表真实 Bot、稳定吞吐、线性扩容或生产容量。复现可分别设置 `MONITOR_LOAD_BOT_COUNT=1` 和 `2`，并用 `MONITOR_LOAD_REQUIRE_ALL_BOTS=true` 验证每个 mock 实例实际收到请求。 |
| T04/T08 本地模拟用户数据源 | 新增 `SimulatedUserSourceAdapter`，用 `fixture://simulated-user/<用户标识>` 生成每周期 5 条随机活动；按 `scope.userId` 隔离，带 `synthetic: true`、稳定事件 ID 和可跨重启续采的分页游标。4 项单测通过；PostgreSQL 18 Worker 集成核验批准/启用采集器每轮读取 5 条、同采集窗口再次轮询只读不重复入库，`source_events` 和评估任务进入现有持久化链路。仅 development/test 可启用；没有访问网络或真实账号。 |
| T04/T08/T09/T10 模拟用户端到端闭环 | `tests/monitor/openmausbot-worker-smoke.mjs` 通过实际管理员 API 创建模拟用户能力、采集器和已批准规则，随后启动常驻 Worker；5 条随机活动共触发 6 次合成 Bot mock POST（其中 1 次模拟上游 429；健康 API 记录限流队列/审计，持久重试后操作 DONE），生成 5 个 `RISK` 事件、判定、证据、工单和 `DELIVERED` 站内通知，5 个评估任务均为 `DONE`。API 核对管理员和只读用户都能读取这 5 条事件，且只读用户可读取证据。内置浏览器查看管理员事件证据详情及通知记录，再以只读身份确认事件列表有“查看证据”、没有处置写入按钮。规则、Bot 和通知均为本地合成实现，不代表真实 AI、OpenMausBot 或企业通知接入。 |
| T10 管理员处置与待发送通知静默 | PostgreSQL 路由集成覆盖确认/静默/恢复时事件与工单状态同步；静默事务将关联的 `PENDING` 站内通知改为 `SILENCED`，事件详情保留该状态，随后调用 Worker 投递函数返回 `SILENCED` 且未调用 adapter。已开始的 `SENDING` 发送不声称可撤回。专项两文件 11 项通过；本轮全量测试 21 个文件/198 项、类型检查和构建通过。仅验证本地站内通知。 |
| 类型与生产前端构建 | `npm run build`（包含 `tsc --noEmit`）通过；Vite 构建成功，生成本地 `dist/web`。 |
| 全流程及 OpenMausBot Worker loopback 集成 | 本轮干净临时 PostgreSQL 上 `npm run e2e:openmausbot-smoke` 通过，脚本在 loopback 启动本地 API、Worker 和合成 Bot。E2E 确认工具型能力和无适配器来源不会关闭缺口；无效 inputContract/参数、任意 collector 根字段被拒绝；必填参数缺失时复检保持 `OPEN`，有效但非空参数因 fixture 适配器不消费而不能启用（409）。同一对象/范围/窗口/风险口径的需求，会按业务域和期望时效拆分缺口；三组变化样例各自形成独立缺口。需求/复检、人工澄清留痕与自动复试、规则/采集器审核、事件 `RISK / PASS / UNKNOWN`、证据/工单/站内通知、权限隔离均通过；澄清重放返回原 operation，缺口未补齐继续保持打开，Viewer 写入返回 `403`。Bot 流程共 **14 次 POST（含 2 次联合规则/采集器配置草稿）和 5 次主流程 thread GET**，覆盖 `202 working` 续查、事件和配置草稿 `202 needs_approval` 后的延迟续查及审批完成、坏 JSON 保留 UNKNOWN、丢回执保持 `SUBMIT_UNKNOWN`。新增待处理期间规则版本变化和来源能力撤权场景：新规则获批、或来源能力标记为 `UNAVAILABLE` 后，迟到 Bot 回答均返回 `UNKNOWN`，verdict 均不引用证据（0 个 evidence ID）。联合草稿合同为 `monitor.request-config-draft.v1`，服务端校验 outputContract 的授权字段/类型、inputContract 参数及采集周期；fixture 参数必须为空。规则与采集器版本在同一事务中分别落为 `DRAFT/PENDING_REVIEW`，重复试跑向原规则和采集器追加新待审版本，旧的已批准版本保持 ACTIVE。需要审批的 thread 采用持久检查任务和递增轮询，审批后以原 thread 取回结果；不重发原 POST。needs_data 回合严格绑定事件数据源/对象，读取已批准 fixture collector 的授权字段，持久化补充证据并在同一 thread 连续补查两轮；每轮分别保存证据，最终提示含原始及两轮补充证据，`verdict.evidence_ids` 引用三份记录，操作完成为 `VALIDATED`。强杀正在等待 Bot 回执的 Worker、将提交记为陈旧并重启后，恢复为 `SUBMIT_UNKNOWN`，事件仍为 `UNKNOWN`，观察期内无重发；合成 API key 未进入 prompt。该脚本使用规则型 mock，不是实际 OpenMausBot 实例，也没有真实 AI 调用。 |
| 本地监控闭环和引用权限 | `npm run e2e:openmausbot-smoke` 内的服务 E2E 通过：需求/缺口复检、规则与采集器独立审核和启用、事件判定、证据/工单/通知以及组织隔离均通过；未登记 Skill 版本写入返回 `422`，管理员等授权角色可查询登记的 Skill 引用，只读用户看不到 Skill 引用、通知策略和凭证引用。单独运行 `npm run e2e:smoke` 前需先启动 API；本轮未把 API 未启动时的单命令连接拒绝记作产品失败。 |
| T14 本机混合负载样例 | `MONITOR_LOAD_DURATION_MS=30000 npm run e2e:openmausbot-smoke`：100 个唯一 viewer 每秒执行一轮事件列表及证据详情，30 秒内每人 30 轮；3,000/3,000 工作流成功、6,000 次 GET、0 失败。4 个合成监控任务按 7,500ms 间隔提交，λ≈0.13/s；来源事件 k=1/任务；单 Bot N=1、Bot POST k=1/任务；4/4 operations DONE，0 未知/未结束。来源事件提交延迟 P50/P95/P99 为 10/392/392ms；operation 从提交到轮询观察终态的耗时为 647/892/892ms（200ms 轮询间隔）。viewer 延迟 P50/P95/P99 为 440/512/556ms，max 571ms；viewer API 吞吐 200/s；3,004 个混合工作流约 100.1/s。压测脚本进程 RSS 起始/峰值/结束为 50,795,272/145,717,696/128,235,320 bytes，进程 CPU 约 8.7% 单核、0.87% 宿主归一值；宿主 load average 2.84/3.53/5.49，10 核。CPU/RSS 不含 API、Worker 或 PostgreSQL；业务负载比例和阈值未确认，故只作为本机合成测量，不能代表生产容量。另以容量上限 1 并发提交两事件验证一项接受、一项 429、拒绝事务无部分业务记录，完成后可用原 requestId 重试；12:1 队列压力集成验证轻载组织在第二调度轮获得任务。 |
| T14 最新 30 秒普通验收 | 2026-12-13 在临时 PostgreSQL 上运行 `MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`，结果 `acceptancePassed:true`，测试后删除数据库。100 个合成 viewer 完成 3,000/3,000 工作流和 6,000 GET，0 失败；4/4 监控任务 DONE，λ≈0.13/s、N=1、Bot POST 1 次/任务。健康采样 87 次/0 失败，队列峰值3、运行任务峰值1、活跃操作峰值1、Bot 限流0。来源提交延迟 P50/P95/P99=9/86/86ms；操作终态观测=216/552/552ms；viewer=82/109/138ms、最大148ms；混合工作流约100.1/s。负载脚本 RSS 起始/峰值/结束=49,910,560/126,891,928/125,990,688 bytes，CPU约4.2%单核、0.42%宿主归一值；宿主负载均值2.94/3.10/3.56（10核）。资源不含 API、Worker、PostgreSQL；业务阈值未设。 |
| T14 高频压力观察（非验收） | 2026-12-13 在临时 PostgreSQL 上运行 `MONITOR_LOAD_OBSERVATION_ONLY=true MONITOR_LOAD_DURATION_MS=10000 MONITOR_LOAD_TASKS=50 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`，测试后删除数据库。100 个合成 viewer 完成 1,001/1,001 工作流、2,002 GET、0 失败；50/50 来源事件入队，10 秒 λ=5/s、N=1，0 次来源提交失败；逐任务 10 秒观察截止时 7 DONE、43 UNSETTLED，Bot POST 7 次。来源提交延迟 P50/P95/P99=6/56/66ms；已完成操作=263/618/618ms。健康采样 77 次/0 失败，队列峰值45、运行任务峰值1、活跃操作峰值43、Bot 限流等待峰值43；负载脚本 CPU约4.1%单核、RSS峰值133,347,032 bytes。结果为 `acceptancePassed:false`。本项目 Worker 默认对每个 Bot 使用每60秒10次的本地限流策略（可配置，非 OpenMausBot 官方配额）；该样例展示了默认保护策略下的限流和积压，未验证持续吞吐或业务时限。第一次相同测试曾在本机测试库留下43个限流队列，已按唯一 run ID 仅关闭这些合成 jobs/operations，防止以后启动 Worker 处理残留样本。 |
| T14 可配置限流下的 5/s 合成验收 | 2026-12-13 在临时 PostgreSQL 上设置 `MONITOR_BOT_API_RATE_LIMIT=500`、`MONITOR_BOT_API_RATE_WINDOW_MS=60000` 后运行 10 秒/50 任务样例，测试后删除数据库。50/50 来源事件接受并完成、Bot POST 50 次、未知/未结束/失败均为0，约10.2秒结束；来源提交 P50/P95/P99=7/57/72ms，操作观测=413/672/704ms。39 次健康采样无失败，队列峰值5、运行任务峰值1、活跃操作峰值3、限流0。100 个合成 viewer 完成 1,039/1,039 工作流和 2,078 GET、0 失败。该配置只是本项目压测参数，不代表真实服务配额或业务目标，结果不能外推为生产容量。 |
| T05/T06 数据能力、澄清和连接器参数边界 | `connector-parameters.test.ts` 17/17；全量 E2E 确认只有精确对象和完整授权范围、ACTIVE `DATA_SOURCE`、受支持 `fixture://` 适配器且合同参数可满足，数据能力才会解除缺口。新增人工澄清：保留答复人/时间/前序描述，追加进需求上下文并自动按新版本复试；幂等重放复用原 operation，缺口未补齐仍 OPEN，Viewer 写入被拒。内置浏览器核对 Viewer 可展开查看提交人/时间而没有答复表单，超级管理员在待澄清需求中可看到答复输入框。仅有 TOOL/未支持来源保持 `OPEN`；结构化范围中只差部门字段仍保持 `OPEN`，范围完全一致后才 `RESOLVED`；未登记参数与恶意/无效合同被拒绝，未知值不回显。符合安全子集但含非空参数的采集器可作为草稿和待审核版本保存，批准启用时由于 fixture 适配器不消费这些参数而返回 `409 CONNECTOR_PARAMETERS_UNSUPPORTED`。未连接真实来源，E2E 不证明真实来源读取成功。 |
| T10 通知内容、授权详情与状态呈现 | API 返回通知对象类型/业务引用、级别、理由、证据时间和关联事件详情可用状态；`SENDING` 显示待发送，`FAILED / UNKNOWN / SILENCED` 保持不同状态。E2E 验证同项目 viewer 可读授权事件详情，其他组织的通知列表为空且事件详情为 404。内置浏览器核对通知页字段和“查看授权详情”抽屉。没有接入真实 IM、按用户单独授权或升级/静默/恢复时限策略。 |
| T11 首期普通用户只读范围 | 用户确认首期普通用户只读查看事件/证据。API E2E 验证 viewer 可读授权事件与证据，事件处置 POST 返回 `403`，跨组织详情返回 `404`；需求写入 `403`，退出 `204` 后匿名 session 为 `401`。内置浏览器以 viewer 登录，能读事件列表和证据详情；配置页的审核、暂停、创建版本按钮禁用。OIDC 登录已通过合成 Provider 的浏览器验证；企业权限映射和生产用户接入仍待真实 IdP 验收。 |
| T03 超级管理员范围和只读边界 | PostgreSQL 路由集成覆盖超管创建能力、提交/读取需求、创建并分别审核/启用采集器和规则、处置事件；审计保留 `super_admin`，Viewer 写入返回 `403`，另一组织数据不可见。新增通用 OIDC 授权码 + PKCE：签名 ID Token 验证 issuer/audience，校验 state、nonce 与 PKCE；subject 白名单映射 `super_admin`，其他有效身份默认为 `viewer`，已撤销成员不自动恢复；审计不保存 token 或原始 subject。Worker scope 专项测试覆盖 fixture 范围、显式 OIDC 单工作区和缺失配置拒绝（3/3）。历史全量测试快照：19 个测试文件/182 项通过；当前最新全量结果见本表上方。内置浏览器经合成 Provider 分别登录超级管理员与只读用户并退出。企业 IdP、真实账号/角色映射、凭证服务和生产配置尚未验证，部门隔离仍未建模。 |
| T12 健康指标可读性和组织隔离 | API 将健康数据按当前组织/项目汇总；来源新鲜度按 ACTIVE 数据源登记的 `refresh_seconds` 计算。近 24 小时采集轮询成功率从带租户范围的 `collector.poll` 审计结果统计，不把 job 成功完成误当来源读取成功；当前故障看每个采集器的最近一次结果，不受 24 小时统计窗口清除。PostgreSQL 故障恢复集成模拟第二页断连，确认 warning 与 `SOURCE_UNAVAILABLE`、已提交分页游标保留；恢复后续采读，当前故障提示清除，24 小时历史失败数/成功率仍准确。store 测试覆盖 25 小时前仍未恢复的失败，内置浏览器确认当前故障数为 1、近 24 小时轮询为 0 且告警持续；跨项目计数为 0。新增常驻 Worker loopback 恢复验收：mock Bot 对 1 条活动先返回 HTTP 429，健康 API 观测到 1 个 `botRateLimitedJobs` 与 1 次 `botRateLimitEvents24h`，重试任务持久排队，操作最终为 DONE；其余 4 条一次完成。最新 `npm test` 20 个文件/190 项、`npm run build` 和 `npm run e2e:openmausbot-smoke` 均通过。PostgreSQL 集成测试确认明确的 `SOURCE_CREDENTIAL_INVALID` 会显示 INVALID 与健康告警，审计错误文本经过脱敏，后续成功轮询清除当前故障；未探测凭证仍为 UNKNOWN。常驻 Worker E2E 模拟 OpenMausBot 返回 HTTP 502，健康 API 显示 `BOT_BOT_FAILED`/`UNAVAILABLE`；明确失败的操作保持 FAILED 且不会自动重发，需由操作员按授权恢复流程处置；同 Bot 后续成功调用清除不可用计数，连接状态回到 UNKNOWN，不把单次历史成功当健康探测。真实源/凭证/Bot 连通性探测、业务等待阈值和企业故障恢复仍未验收。 |
| T04/T08 来源分页、推送鉴权与持久游标恢复 | SourceAdapter 单测 12/12；PostgreSQL 18 采集集成 3/3；来源推送端点 6/6。机器推送凭证从独立环境变量载入，服务端按 source ID、组织/项目、登记的 `credentialRef` 和对象类型校验；无效/缺失 token、引用不匹配及非回环 HTTP 均被拒绝。允许列表代理可传递 HTTPS 协议，未授权地址伪造 `X-Forwarded-Proto` 仍被拒绝；来源身份写入审计；请求重放和同一 sourceEventId 重复投递不会重复建任务。游标恢复测试用 27 条样本：第一页提交 25 条后强杀持有任务租约的子进程，确认 25 条事件/评估任务与 RUNNING 租约已持久化；租约到期后第二子进程重新领取（attempts=2），只读取剩余 2 条并完成任务，最终各 27 条，游标清空、错误清除。调用了生产 `claimJobs` / `completeJob` 仓储操作，但未启动常驻 Worker 主循环；没有连接真实来源、验证实际源凭证、补收语义或新鲜度规则。 |
| T09 证据校验与事件/工单生命周期 | PostgreSQL 集成验证同业务对象的持续风险合并、重复处理幂等、PASS 恢复关闭工单、后续风险重新开事件/工单；事件保留 3 个来源关联、证据与判定记录。已登记 `refresh_seconds` 现在同时生成普通事件与 Bot 源证据的 `stale_at`，集成断言核对期限等于刷新周期；过期证据面对 Bot PASS 回执被降为 UNKNOWN、无效证据不引用，RISK 与 UNKNOWN 子项同时保留且整体为 RISK。新增 Worker loopback 竞态验收：Bot 等待期间批准新规则版本或将来源能力设为 `UNAVAILABLE`，迟到回复均为 `UNKNOWN` 且 verdict 不引用证据；具体流程见上一行。历史全量测试快照：18 个文件、175 项通过；当前最新全量结果见上表。真实来源的观测时间语义、未设置刷新周期的策略、真实凭证服务撤销语义、真实模型、人工升级及生产通知/工单策略仍未验收。 |
| T13 规则场景回放与适配器替换 | 安全规则评估器单测 21/21；PostgreSQL 集成回放六类合成发版样本及三个 invoice 样本，invoice 逾期/已付款/状态缺失分别得到 RISK/PASS/UNKNOWN；逐条核对事件、verdict、批准规则版本和证据快照。替代通知 adapter 将同一合成 RISK 样本送达后，数据库中的回执、通知→工单→事件→verdict→证据关系保持一致。历史全量测试快照：14 个文件、101 项通过。尚无已标注历史业务样本、真实模型精度数据、告警频率阈值、真实来源/通知通道替换验收。 |
| T14 本地操作和恢复说明 | README 记录 API、前端、Worker 和数据库的本机启动方式、纯只读/混合负载条件、合成角色操作范围、证据核对、异常提示与清理步骤；HTTP API 文档说明 PostgreSQL 持久分页游标、新会话/进程强杀后续采及来源事件过载合同。100 个不同 viewer 与 4 个获批配置下的 30 秒合成混合负载已并行回放；项目容量拒绝与小规模跨组织无饥饿场景已通过数据库集成验证。持续高频压力、目标资源、生产公平性和容量阈值仍未验收。 |
| 通知状态和崩溃恢复合同 | 通知合同 PostgreSQL 测试 8/8 通过：发送前写入 `SENDING` 与尝试次数；已送达/失败/未知不会因本地重启而自动重发；陈旧 `SENDING` 归为 `UNKNOWN`，迟到结果不能改写未知。只有本地 in-app adapter 接入，未验证外部 IM 的真实回执。 |
| 健康 API 与浏览器工作台 | 健康响应和通知映射测试通过；健康 API 将排队、过期租约、失败操作等报告为可解释事项，按登记刷新周期计算来源新鲜度，连接性和凭证未探测时保持 `UNKNOWN`。内置浏览器以合成管理员完成需求试跑、规则/采集器分别审核和启用、事件详情查看、人工处置保存后刷新核对；API E2E 覆盖缺口复检、需求澄清、无权写入和租户隔离。 |
| 配置暂停、版本回滚与新版本编辑 | 内置浏览器用合成数据完成 v2 暂停、回滚并启用 v1、再次暂停、重新启用已批准运行版本；每一步刷新后由服务端状态确认，最终显示运行版本 `v1` 且状态运行中。随后编辑规则和采集器：差异预览分别显示定义、Skill 引用、通知策略、凭证引用和采集周期变化；无效通知策略 JSON 会阻止提交。仅使用已登记 Skill 引用的规则版本可保存；新规则和采集器版本均保存为 `PENDING_REVIEW`，重载后可读回配置快照，当前运行版本仍为已批准 v2。版本差异工具单测 4/4 通过，`npm run build`、全套 `npm test` 和 `npm run e2e:smoke` 通过。数据只在本机一次性 PostgreSQL 容器中，最终停止并清理。 |
| OpenMausBot 许可 | 核心仓库许可为 Apache-2.0；`enterprise/` 是单独许可目录。本项目当前没有依赖该目录。 |
| T12 Bot 明确失败后的人工恢复 | `npm run e2e:openmausbot-smoke` 通过常驻 Worker 和 loopback Bot mock 验证：同一对象首次返回 HTTP 502，健康 API 显示 `UNAVAILABLE`；只读用户调用重试返回 `403`、未确认返回 `400`、过期版本返回 `409`；管理员明确确认后对同一 operation 仅新增一次 POST，操作完成为 `DONE`，重复 requestId 返回原 `202`，健康页清除当前不可用项。`SUBMIT_UNKNOWN` 调用重试返回 `409 BOT_RETRY_NOT_ELIGIBLE`。`npm test` 20 个文件/190 项、`npm run typecheck`、`npm run build` 和本次 E2E 均通过。 |

### 2026-12-14 最新验证增补

- `npm test`：21 个测试文件、198 项通过；`npm run typecheck`、`npm run build` 通过。`npm run e2e:smoke` 在本地 PostgreSQL、API 和 Worker 均启动后通过；本轮 `npm run e2e:openmausbot-smoke` 也通过，Worker 首段经 Unix socket mock 完成研判流程。
- 模拟用户采集器快速入口：管理员在能力目录输入用户 ID 和采集周期，服务端幂等地创建仅 development/test 可用的用户隔离来源能力及待审采集器草稿，并在同一事务写入审计。创建后必须独立批准和启用。浏览器完成创建、批准、启用；临时 PostgreSQL 查询确认 scope 仅含 `demo-codex-20261214`，采集器为 ACTIVE，来源收到 65 条活动事件。API 集成测试覆盖创建、请求幂等重放、sourceRef/scope/cadence 持久化及 Viewer 拒绝。`npm test -- server/routes/monitor/super-admin.test.ts server/monitor/adapters/source/simulated-user.test.ts` 2 个测试文件/6 项、`npm run typecheck` 和 `npm run build` 通过。数据全为本机合成数据，临时数据库已停止；没有接入真实用户目录或业务来源。
- `npm run e2e:openmausbot-smoke`：loopback API、常驻 Worker 与合成 Bot mock 全链路通过，Bot mock 总计 15 次 POST（含配置草稿与健康用例）；模拟来源专属 6 次 POST，其中一次 429 持久排队后恢复。5 条目标用户事件各产生 1 条 RISK 监控事件、verdict、证据、工单和已送达站内通知；5/5 评估任务 DONE。API 核对了管理员与只读用户的可见范围。测试同时启用另一条同为 `user_activity`、但绑定不同 capability 的批准规则；目标事件只按自身 capability 的规则评估，未发生跨来源规则匹配。
- 新增 migration 009，为 source event 保存接收时 `capability_version`。来源凭证引用在 Bot 请求等待期间变化（能力仍 ACTIVE）时，迟到 verdict 为 UNKNOWN、evidence ID 为 0；规则版本变化和来源设为 UNAVAILABLE 两项竞态也保持 UNKNOWN 且不引用证据。跨 capability 规则隔离由 PostgreSQL integration 和 Bot Worker E2E 覆盖。
- 最新 30 秒混合负载命令：`MONITOR_LOAD_DURATION_MS=30000 MONITOR_LOAD_HEALTH_SAMPLE_INTERVAL_MS=250 npm run e2e:openmausbot-smoke`，`acceptancePassed:true`。100 个 viewer 各 30 轮，3,000/3,000 工作流成功、6,000 GET、0 失败；4/4 监控任务 DONE，λ≈0.13/s、N=1、每任务 1 次 Bot POST。健康采样 85 次、0 失败，队列峰值 14、运行任务峰值 1、活跃操作峰值 1、Bot 限流 0。viewer P50/P95/P99=125/148/154ms、最大 158ms；来源提交=17/102/102ms；操作终态观测=343/530/530ms。混合工作流约 100.1/s、viewer API 约 200 GET/s。压测脚本 RSS 起始/峰值/结束=49,517,224/122,171,536/106,311,056 bytes，CPU 约 6.4% 单核、0.64% 宿主归一值；宿主负载 3.67/3.00/3.10（10 核）。这些资源数据不包含 API、Worker 或 PostgreSQL；未设置生产阈值，不能外推生产容量。
- 本地合成运行无外发文件或真实业务数据。真实企业 IdP、业务源/凭证、OpenMausBot 实例凭证、外部通知与容量 SLO 仍未接入或确认。

## 明确限制和未验证项

- Worker 已支持通过完整配置调用 OpenMausBot，POST 前持久化 `SUBMITTING`，并执行严格 JSON 合同解析、每 Bot 全局滚动窗口限流及中断恢复；`needs_data` 与 `monitor.request-config-draft.v1` 当前只由 loopback mock 验证。联合配置草稿绑定当前项目获准的 fixture 能力、outputContract 字段/类型和 inputContract；规则、采集器分别写入待审核版本，并在同一事务保存；同一需求复试会为原规则和采集器追加待审版本，绝不自动批准/启用。需要审批的 thread 可续查。Worker 已增加 PostgreSQL 持久等权组织轮转及组织内项目轮转，4 项数据库测试覆盖等权、并发分配、重启后续轮及仅在选中 RLS scope 领取任务。当前候选 scope 仍来自本地合成 fixture；尚未接入可信租户注册表、生产组织权重/配额或业务 SLO，因此不代表生产公平性验收。真实 OpenMausBot Bot ID/API key 未配置，不能声称真实 Bot 实例接入或真实 AI 研判完成。
- MonitorBot 的 per-Bot API 保护默认值为 10 次/60 秒，现可用 `MONITOR_BOT_API_RATE_LIMIT`（1–10,000）和 `MONITOR_BOT_API_RATE_WINDOW_MS`（1,000–3,600,000）配置。它是本项目运行策略，不是已核实的 OpenMausBot 官方配额；真实连接前需按获准 Bot 配额设置。配置单测覆盖默认、合法覆盖和非法范围。
- 用户授权使用 DeepSeek key 对合成规则样例做过两次模型合同检查：首次输出不符合约束并被本地解析器拒绝，按具体 JSON 示例收紧后第二次通过。未发送项目文件、源码、日志或业务数据，key 未写入文件、日志或提交。该检查不是 MonitorBot/OpenMausBot 集成调用；E2E 判断仍由合成规则样本和 loopback mock 生成，不能用于模型准确率结论。
- T08 已实现合成来源的 PostgreSQL 持久分页游标和来源专属 Bearer 推送认证；每页事件、评估任务与游标同事务，机器凭证限定租户/来源并匹配能力的 `credentialRef`，非回环请求要求 HTTPS。模拟页错误、新数据库会话及轮询 OS 子进程强杀后，均能从已提交游标继续；进程恢复集成通过生产 `claimJobs` / `completeJob` 仓储操作验证到期租约重领，但没有启动常驻 Worker 主循环。未配置真实来源凭证，也未验证源端超时、补收语义和数据新鲜度；轮询适配器对非 `fixture://` 来源仍返回 UNKNOWN。
- T09 合成能力配置了 `refresh_seconds` 时，普通事件证据和 Bot 研判源证据会自动生成 `stale_at`；缺少刷新周期时仍无法判定长期有效性。真实来源的观测时间语义尚未确认，规则版本变化、来源撤权与 capability/credentialRef 轮换竞态已通过本机 E2E；真实凭证服务撤销语义仍待验。
- T10 当前只有本地站内通知适配器。管理员手工静默会阻止尚未开始投递的站内通知；时间窗静默、升级策略、按用户通知权限、外部通道和真实送达回执尚未接入或验收。已开始的 `SENDING` 外部投递无法由本地状态变更撤回。
- T12 健康接口按组织/项目汇总来源新鲜度和已持久化任务状态；近 24 小时采集成功率依据 `collector.poll` 审计结果。最近一次失败会形成待关注项，超过 24 小时仍保持到后续成功轮询，24 小时历史失败指标单独滚动统计。真实企业数据源连通性、推送凭证有效性、Bot 健康探测和业务等待阈值仍未实现或验证，不能据此判定企业连接健康。
- 生产启动现在要求有效 OIDC 配置、HTTPS 回调、会话密钥及工作区 ID；只验证过本地合成 Provider，未对接真实企业 IdP，不能视为已完成生产身份接入。企业凭证服务、真实数据源/通知、健康故障模拟及目标环境的持续混合并发也未验收。来源事件已有按项目的未完成任务容量上限，超限返回 429；拒绝路径仅用合成并发样本验证。跨组织轮转在小规模积压测试通过，仍需用生产租户注册表、工作负载和业务 SLO 复验。
- 最新普通验收（2026-12-14）为临时 PostgreSQL 上的 30 秒 soak：100 个 viewer 各 30 轮、6,000 GET、3,000/3,000 viewer 流程成功；4 个监控任务分布在窗口内，λ≈0.13/s，4/4 DONE，单 Bot `N=1`、每任务 1 次 POST；85 次健康采样无失败、队列峰值14；viewer 延迟 P50/P95/P99 为 125/148/154ms。另一个 10 秒高频观察以 λ=5/s 接收 50 项，其中 7 完成、43 未收敛，显示 Bot 限流积压；该观察未通过验收。持续高频排空、多 Bot 扩展、业务阈值和目标部署容量仍未验证。
- 将本项目限流调为 500 次/60 秒的隔离 mock 回放以 λ=5/s 完成 50/50，排空约10.2秒；默认 10 次/60秒样例则仅 7/50 完成。前者仅证明本地保护值可配置和 mock 队列能处理该负载，不能证明真实 OpenMausBot 配额、真实模型吞吐或生产容量。持续高频目标、多 Bot 扩展和业务时限仍未确认。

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

停止本地服务后再停止 PostgreSQL 容器。自动化脚本会拒绝非 loopback 地址；只对隔离 fixture 执行。
