# 本地验证记录

验证时间：2026-12-13（Asia/Shanghai）

所有本项目验证均使用 loopback、合成身份/数据和本机 PostgreSQL 18.7 容器。OpenMausBot 源码目录只读；其官方测试使用临时 fixture。未连接企业身份源、真实数据或通知通道，未启用 `Acts as me`，未向外发送文件、日志、截图或样本。

## 环境

- Node.js `v26.13.0`；PostgreSQL `18.7`；项目分支 `release`，没有 Git remote。
- 项目 `.env` 为本地忽略文件，权限 `0600`；没有写入 DeepSeek key、OpenMausBot key 或其他真实凭证。
- OpenMausBot 隔离 fixture 版本 `0.1.198`；只创建 `Fixture Starter` 合成 Bot，测试结束后已停止临时 fixture。

## 已完成验证

| 验证 | 结果 |
| --- | --- |
| OpenMausBot 官方隔离 API 测试 | `pnpm exec vitest run server/bot-api.e2e.test.ts server/bot-api.test.ts`：2 个测试文件、26 项通过。覆盖正常回复、thread 查询/续聊、禁用/错误 key、限流、审批及受限执行。私有 Unix socket、持续多 Bot 容量、进程重启隔离未测。 |
| 项目测试套件 | 本轮 `MONITOR_TEST_DATABASE_URL=... npm test`：15 个测试文件、132 项通过（使用本机 PostgreSQL 18.7）。覆盖 RLS、幂等、租约和提交恢复、Bot 限流/严格 verdict 与 needs_data 合同、通知中断状态与响应状态映射、健康响应和明确未知状态、安全规则解释器、来源 fixture/单对象读取/推送鉴权/PostgreSQL 游标及进程恢复、配置差异边界、Skill 登记范围、响应字段脱敏、T09 事件/证据生命周期、T13 发票域/替代通知适配器，以及连接器参数安全子集 17 项专项测试。 |
| 类型与生产前端构建 | `npm run build`（包含 `tsc --noEmit`）通过；Vite 构建成功，生成本地 `dist/web`。 |
| 全流程及 OpenMausBot Worker loopback 集成 | 本轮 `DATABASE_URL=... npm run e2e:openmausbot-smoke` 通过，脚本在 loopback 启动本地 API、Worker 和合成 Bot。E2E 确认工具型能力和无适配器来源不会关闭缺口；无效 inputContract/参数、任意 collector 根字段被拒绝；必填参数缺失时复检保持 `OPEN`，有效但非空参数因 fixture 适配器不消费而不能启用（409）。需求/复检、规则/采集器审核、事件 `RISK / PASS / UNKNOWN`、证据/工单/站内通知、权限隔离均通过。Bot 流程实际产生 10 次 POST 和 1 次 thread GET，覆盖 `202 working`、`202 needs_approval`、坏 JSON 保留 UNKNOWN、丢回执保持 `SUBMIT_UNKNOWN`。新增 needs_data 回合：严格绑定事件数据源/对象，读取已批准 fixture collector 的授权字段，持久化补充证据并在同一 thread 连续补查两轮；每轮分别保存证据，最终提示含原始及两轮补充证据，`verdict.evidence_ids` 引用三份记录，操作完成为 `VALIDATED`。强杀正在等待 Bot 回执的 Worker、将提交记为陈旧并重启后，恢复为 `SUBMIT_UNKNOWN`，事件仍为 `UNKNOWN`，观察期内无重发；合成 API key 未进入 prompt。该脚本使用规则型 mock，不是实际 OpenMausBot 实例，也没有真实 AI 调用。 |
| 本地监控闭环和引用权限 | `npm run e2e:openmausbot-smoke` 内的服务 E2E 通过：需求/缺口复检、规则与采集器独立审核和启用、事件判定、证据/工单/通知以及组织隔离均通过；未登记 Skill 版本写入返回 `422`，管理员等授权角色可查询登记的 Skill 引用，只读用户看不到 Skill 引用、通知策略和凭证引用。单独运行 `npm run e2e:smoke` 前需先启动 API；本轮未把 API 未启动时的单命令连接拒绝记作产品失败。 |
| 100 人本机负载样例 | 最新 E2E：100 个合成 viewer 同时读取请求列表，100/100 成功；约 1,549.4 reads/s，P50 55 ms、P95/P99 62 ms，CPU 10 核，测试进程 RSS 从 12,683,112 bytes 增至 50,287,152 bytes。仅为短时只读 burst，阈值未定，不代表持续并发、Bot 混合负载或生产容量通过。 |
| T05/T06 数据能力和连接器参数边界 | `connector-parameters.test.ts` 17/17；全量 E2E 确认只有精确对象和完整授权范围、ACTIVE `DATA_SOURCE`、受支持 `fixture://` 适配器且合同参数可满足，数据能力才会解除缺口。仅有 TOOL/未支持来源保持 `OPEN`；结构化范围中只差部门字段仍保持 `OPEN`，范围完全一致后才 `RESOLVED`；未登记参数与恶意/无效合同被拒绝，未知值不回显。符合安全子集但含非空参数的采集器可作为草稿和待审核版本保存，批准启用时由于 fixture 适配器不消费这些参数而返回 `409 CONNECTOR_PARAMETERS_UNSUPPORTED`。未连接真实来源，E2E 不证明真实来源读取成功。 |
| T10 通知内容、授权详情与状态呈现 | API 返回通知对象类型/业务引用、级别、理由、证据时间和关联事件详情可用状态；`SENDING` 显示待发送，`FAILED / UNKNOWN / SILENCED` 保持不同状态。E2E 验证同项目 viewer 可读授权事件详情，其他组织的通知列表为空且事件详情为 404。内置浏览器核对通知页字段和“查看授权详情”抽屉。没有接入真实 IM、按用户单独授权或升级/静默/恢复时限策略。 |
| T11 工作台退出和只读权限 | 增加退出控件，E2E 验证登出 `204`，随后匿名 session 请求为 `401`。内置浏览器以 viewer 登录，事件页仅有查看入口，规则/采集器的暂停和新版本按钮禁用；viewer API 写请求为 `403`。普通用户操作矩阵、OIDC 页面和剩余业务页权限仍待确认。 |
| T12 健康指标可读性和组织隔离 | API 将后台队列、失败、通知、工单、缺口等按当前组织/项目汇总；健康响应对未探测的数据源/凭证和未配置阈值的新鲜度明确返回 `UNKNOWN` 并附说明，不推断正常。单测覆盖失败任务/操作/通知及未知来源状态；E2E 确认跨组织计数为 0，且返回四类未探测状态。内置浏览器核对中文指标“数据源连接 / 凭证有效性 / 数据新鲜度”及对应未知提示。真实源过期、凭证失效、Bot 探测、恢复流转和排队阈值仍未配置或验证。 |
| T04/T08 来源分页、推送鉴权与持久游标恢复 | SourceAdapter 单测 12/12；PostgreSQL 18 采集集成 3/3；来源推送端点 6/6。机器推送凭证从独立环境变量载入，服务端按 source ID、组织/项目、登记的 `credentialRef` 和对象类型校验；无效/缺失 token、引用不匹配及非回环 HTTP 均被拒绝。允许列表代理可传递 HTTPS 协议，未授权地址伪造 `X-Forwarded-Proto` 仍被拒绝；来源身份写入审计；请求重放和同一 sourceEventId 重复投递不会重复建任务。游标恢复测试用 27 条样本：第一页提交 25 条后强杀持有任务租约的子进程，确认 25 条事件/评估任务与 RUNNING 租约已持久化；租约到期后第二子进程重新领取（attempts=2），只读取剩余 2 条并完成任务，最终各 27 条，游标清空、错误清除。调用了生产 `claimJobs` / `completeJob` 仓储操作，但未启动常驻 Worker 主循环；没有连接真实来源、验证实际源凭证、补收语义或新鲜度规则。 |
| T09 证据校验与事件/工单生命周期 | PostgreSQL 集成验证同业务对象的持续风险合并、重复处理幂等、PASS 恢复关闭工单、后续风险重新开事件/工单；事件保留 3 个来源关联、证据与判定记录。过期证据面对 Bot PASS 回执被降为 UNKNOWN、无效证据不引用，RISK 与 UNKNOWN 子项同时保留且整体为 RISK。全量 `npm test` 13 个文件、88 项通过；类型检查、构建和 loopback E2E 通过。真实源的时效策略、真实模型、授权撤回竞态、人工升级及生产通知/工单策略仍未验收。 |
| T13 规则场景回放与适配器替换 | 安全规则评估器单测 21/21；PostgreSQL 集成回放六类合成发版样本及三个 invoice 样本，invoice 逾期/已付款/状态缺失分别得到 RISK/PASS/UNKNOWN；逐条核对事件、verdict、批准规则版本和证据快照。替代通知 adapter 将同一合成 RISK 样本送达后，数据库中的回执、通知→工单→事件→verdict→证据关系保持一致。全量 `npm test` 14 个文件、101 项通过。尚无已标注历史业务样本、真实模型精度数据、告警频率阈值、真实来源/通知通道替换验收。 |
| T14 本地操作和恢复说明 | README 记录 API、前端、Worker 和数据库的本机启动方式，列出合成角色的当前操作范围、事件/证据核对顺序、会话与 Worker/Bot/通知异常提示和清理步骤；HTTP API 文档说明 PostgreSQL 持久分页游标，并标明新数据库会话及进程强杀后重新领取任务续采已验证。测试没有启动常驻 Worker 主循环。普通用户业务动作、混合负载、时长和容量阈值未确认，不能据此宣称企业操作验收或持续容量通过。 |
| 通知状态和崩溃恢复合同 | 通知合同 PostgreSQL 测试 8/8 通过：发送前写入 `SENDING` 与尝试次数；已送达/失败/未知不会因本地重启而自动重发；陈旧 `SENDING` 归为 `UNKNOWN`，迟到结果不能改写未知。只有本地 in-app adapter 接入，未验证外部 IM 的真实回执。 |
| 健康 API 与浏览器工作台 | 健康响应和通知映射测试 8/8 通过；健康 API 将排队、过期租约、失败操作等报告为可解释事项，Bot/数据源/凭证/新鲜度未探测项明确保持 `UNKNOWN`。内置浏览器以合成管理员完成需求试跑、规则/采集器分别审核和启用、事件详情查看、人工处置保存后刷新核对；健康页显示中文指标和未探测/无阈值说明。API E2E 另覆盖缺口复检、无权写入和租户隔离。 |
| 配置暂停、版本回滚与新版本编辑 | 内置浏览器用合成数据完成 v2 暂停、回滚并启用 v1、再次暂停、重新启用已批准运行版本；每一步刷新后由服务端状态确认，最终显示运行版本 `v1` 且状态运行中。随后编辑规则和采集器：差异预览分别显示定义、Skill 引用、通知策略、凭证引用和采集周期变化；无效通知策略 JSON 会阻止提交。仅使用已登记 Skill 引用的规则版本可保存；新规则和采集器版本均保存为 `PENDING_REVIEW`，重载后可读回配置快照，当前运行版本仍为已批准 v2。版本差异工具单测 4/4 通过，`npm run build`、全套 `npm test` 和 `npm run e2e:smoke` 通过。数据只在本机一次性 PostgreSQL 容器中，最终停止并清理。 |
| OpenMausBot 许可 | 核心仓库许可为 Apache-2.0；`enterprise/` 是单独许可目录。本项目当前没有依赖该目录。 |

## 明确限制和未验证项

- Worker 已支持通过完整配置调用 OpenMausBot，POST 前持久化 `SUBMITTING`，并执行严格 JSON 合同解析、每 Bot 全局滚动窗口限流及中断恢复；新增的 `needs_data` 读取目前只连本地 fixture，且必须有当前获批能力与采集器。`draft` 合同尚未接入，按组织公平排队也未实现。本轮只连接 loopback mock；真实 OpenMausBot Bot ID/API key 未配置，不能声称真实 Bot 实例接入或真实 AI 研判完成。
- 未发起真实模型调用；E2E 的判断由合成规则样本和 mock Bot 生成，不能用于模型准确率结论。用户提供的 DeepSeek key 未写入文件、日志或提交。
- T08 已实现合成来源的 PostgreSQL 持久分页游标和来源专属 Bearer 推送认证；每页事件、评估任务与游标同事务，机器凭证限定租户/来源并匹配能力的 `credentialRef`，非回环请求要求 HTTPS。模拟页错误、新数据库会话及轮询 OS 子进程强杀后，均能从已提交游标继续；进程恢复集成通过生产 `claimJobs` / `completeJob` 仓储操作验证到期租约重领，但没有启动常驻 Worker 主循环。未配置真实来源凭证，也未验证源端超时、补收语义和数据新鲜度；轮询适配器对非 `fixture://` 来源仍返回 UNKNOWN。
- T09 当前来源适配器尚未提供可配置的证据 `stale_at` 推导规则，因此时效校验已实现但自动过期时间策略未接入真实源；版本并发变化与授权撤回的竞态仍需进一步验证。
- T10 当前只有本地站内通知适配器。外部通道、按用户的通知权限和管理员配置的升级/静默/恢复/时限策略尚未接入；真实送达率和通道回执未验证。
- T12 健康接口当前只汇总可从数据库状态直接计算的项目级指标；没有真实数据源新鲜度规则、凭证探测、Bot 健康探测或业务等待阈值，不能据此判断企业连接健康。
- 生产启动仍被禁用；OIDC、企业凭证服务、普通用户操作映射、真实数据源/通知、健康故障模拟、持续混合并发、过载保护和跨组织公平性未验收。
- 100 人测量只代表本机一轮 GET 读请求；业务负载、持续时长、错误率/延迟阈值、目标部署容量和真实 Bot 限流参数待确认。

## 可复现命令

`npm run e2e:openmausbot-smoke` 会自启动 loopback API、Worker 和合成 Bot，并跑完整 E2E 与只读负载样例。若单独复现其它检查，在启动本地 PostgreSQL、执行迁移后运行：

```sh
npm test
npm run typecheck
npm run build
npm run e2e:smoke
npm run load:smoke
```

停止本地服务后再停止 PostgreSQL 容器。自动化脚本会拒绝非 loopback 地址；只对隔离 fixture 执行。
