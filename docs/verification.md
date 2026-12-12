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
| 项目测试套件 | `npm test`：13 个测试文件、92 项通过（使用本机 PostgreSQL 18.7）。覆盖 RLS、幂等、租约和提交恢复、Bot 限流/严格 verdict、通知中断状态与响应状态映射、健康响应、安全规则解释器、来源 fixture 和 PostgreSQL 游标恢复、配置差异边界、Skill 登记范围、响应字段脱敏、T09 事件/证据生命周期及 T13 发票域/替代通知适配器集成。 |
| 类型与生产前端构建 | `npm run build`（包含 `tsc --noEmit`）通过；Vite 构建成功，生成本地 `dist/web`。 |
| 全流程及 OpenMausBot Worker loopback 集成 | `npm run e2e:openmausbot-smoke` 通过，脚本在 loopback 启动本地 API、Worker 和合成 Bot。既有业务 E2E 的需求/缺口复检、规则/采集器审核、事件 `RISK / PASS / UNKNOWN`、证据/工单/站内通知、权限隔离均通过；Bot 流程实际产生 7 次 POST 和 1 次 thread GET，验证 `202 working`、`202 needs_approval`、坏 JSON 保留 UNKNOWN、丢回执保持 `SUBMIT_UNKNOWN`。强杀正在等待 Bot 回执的 Worker、将提交记为陈旧并重启后，恢复为 `SUBMIT_UNKNOWN`，事件仍为 `UNKNOWN`，观察期内无重发；合成 API key 未进入 prompt。该脚本使用规则型 mock，不是实际 OpenMausBot 实例，也没有真实 AI 调用。 |
| 本地监控闭环和引用权限 | `npm run e2e:openmausbot-smoke` 内的服务 E2E 通过：需求/缺口复检、规则与采集器独立审核和启用、事件判定、证据/工单/通知以及组织隔离均通过；未登记 Skill 版本写入返回 `422`，管理员等授权角色可查询登记的 Skill 引用，只读用户看不到 Skill 引用、通知策略和凭证引用。单独运行 `npm run e2e:smoke` 前需先启动 API；本轮未把 API 未启动时的单命令连接拒绝记作产品失败。 |
| 100 人本机负载样例 | 最近一次 `npm run e2e:openmausbot-smoke`：100 个合成 viewer 并发读取请求列表，100/100 成功；约 1,278 reads/s，P50 65 ms、P95/P99 76 ms，CPU 10 核，测试进程 RSS 约从 12.1 MiB 增至 51.2 MiB。只测一次短时只读 burst；阈值未定，不代表持续并发、Bot 混合负载或生产容量通过。 |
| T10 通知内容、授权详情与状态呈现 | API 返回通知对象类型/业务引用、级别、理由、证据时间和关联事件详情可用状态；`SENDING` 显示待发送，`FAILED / UNKNOWN / SILENCED` 保持不同状态。E2E 验证同项目 viewer 可读授权事件详情，其他组织的通知列表为空且事件详情为 404。内置浏览器核对通知页字段和“查看授权详情”抽屉。没有接入真实 IM、按用户单独授权或升级/静默/恢复时限策略。 |
| T11 工作台退出和只读权限 | 增加退出控件，E2E 验证登出 `204`，随后匿名 session 请求为 `401`。内置浏览器以 viewer 登录，事件页仅有查看入口，规则/采集器的暂停和新版本按钮禁用；viewer API 写请求为 `403`。普通用户操作矩阵、OIDC 页面和剩余业务页权限仍待确认。 |
| T12 健康指标可读性和组织隔离 | API 将后台队列、失败、通知、工单、缺口等按当前组织/项目汇总；E2E 以另一个组织请求健康接口，来源事件、失败通知和未知通知计数均为 0。内置浏览器确认指标显示中文名称，并把未探测的 Bot 连接显示为“未知（未探测）”。来源过期、凭证失效、真实 Bot 连通性及排队阈值尚未配置或模拟。 |
| T04/T08 合成来源分页与持久游标恢复 | SourceAdapter 单测 7/7；PostgreSQL 18 集成 2/2。`fixture://` 27 条样本首次产生 27 条源事件/评估任务，重复轮询产生 0 条；缺失的 `happenedAt` 保持 SQL `NULL`。第二个采集器在首个 25 条页提交后模拟后续页断线；游标、事件和评估任务保持同事务，错误码被保留。使用新的数据库连接会话继续轮询，只读取剩余 2 条，最终仍为 27 条事件/评估任务，游标完成且错误清除。游标按组织/项目 RLS、采集器版本、能力和来源/对象/范围指纹隔离。该测试用 mock 断线与新数据库会话验证恢复，没有强杀采集 Worker 操作系统进程；外部来源授权、真实回填语义和数据新鲜度未验证。 |
| T09 证据校验与事件/工单生命周期 | PostgreSQL 集成验证同业务对象的持续风险合并、重复处理幂等、PASS 恢复关闭工单、后续风险重新开事件/工单；事件保留 3 个来源关联、证据与判定记录。过期证据面对 Bot PASS 回执被降为 UNKNOWN、无效证据不引用，RISK 与 UNKNOWN 子项同时保留且整体为 RISK。全量 `npm test` 13 个文件、88 项通过；类型检查、构建和 loopback E2E 通过。真实源的时效策略、真实模型、授权撤回竞态、人工升级及生产通知/工单策略仍未验收。 |
| T13 规则场景回放与适配器替换 | 安全规则评估器单测 21/21；PostgreSQL 集成回放六类合成发版样本及三个 invoice 样本，invoice 逾期/已付款/状态缺失分别得到 RISK/PASS/UNKNOWN；逐条核对事件、verdict、批准规则版本和证据快照。替代通知 adapter 将同一合成 RISK 样本送达后，数据库中的回执、通知→工单→事件→verdict→证据关系保持一致。全量 `npm test` 13 个文件、92 项通过。尚无已标注历史业务样本、真实模型精度数据、告警频率阈值、真实来源/通知通道替换验收。 |
| 通知状态和崩溃恢复合同 | 通知合同 PostgreSQL 测试 8/8 通过：发送前写入 `SENDING` 与尝试次数；已送达/失败/未知不会因本地重启而自动重发；陈旧 `SENDING` 归为 `UNKNOWN`，迟到结果不能改写未知。只有本地 in-app adapter 接入，未验证外部 IM 的真实回执。 |
| 健康 API 与浏览器工作台 | 新增健康响应测试 5/5 通过；健康 API 将排队、过期租约、失败操作等报告为可解释事项，Bot 连通性保持 `UNKNOWN`。内置浏览器以合成管理员完成需求试跑、规则/采集器分别审核和启用、事件详情查看、人工处置保存后刷新核对；空原因拒绝审核被阻止，通知页展示 `DELIVERED`，健康页显示队列与未知回执及阈值说明。API E2E 另覆盖缺口复检、无权写入和租户隔离。 |
| 配置暂停、版本回滚与新版本编辑 | 内置浏览器用合成数据完成 v2 暂停、回滚并启用 v1、再次暂停、重新启用已批准运行版本；每一步刷新后由服务端状态确认，最终显示运行版本 `v1` 且状态运行中。随后编辑规则和采集器：差异预览分别显示定义、Skill 引用、通知策略、凭证引用和采集周期变化；无效通知策略 JSON 会阻止提交。仅使用已登记 Skill 引用的规则版本可保存；新规则和采集器版本均保存为 `PENDING_REVIEW`，重载后可读回配置快照，当前运行版本仍为已批准 v2。版本差异工具单测 4/4 通过，`npm run build`、全套 `npm test` 和 `npm run e2e:smoke` 通过。数据只在本机一次性 PostgreSQL 容器中，最终停止并清理。 |
| OpenMausBot 许可 | 核心仓库许可为 Apache-2.0；`enterprise/` 是单独许可目录。本项目当前没有依赖该目录。 |

## 明确限制和未验证项

- Worker 已支持通过完整配置调用 OpenMausBot，POST 前持久化 `SUBMITTING`，并执行严格 JSON 合同解析、每 Bot 全局滚动窗口限流及中断恢复。本轮只连接 loopback mock；真实 OpenMausBot Bot ID/API key 未配置，不能声称真实 Bot 实例接入或真实 AI 研判完成。
- 未发起真实模型调用；E2E 的判断由合成规则样本和 mock Bot 生成，不能用于模型准确率结论。用户提供的 DeepSeek key 未写入文件、日志或提交。
- T08 已实现合成来源的 PostgreSQL 持久分页游标：每页源事件、评估任务与游标同事务，模拟页错误后可从已提交游标继续。采集 Worker 真正的 OS 强杀重启、超时和外部源补收语义仍未验收；真实来源暂未配置，非 `fixture://` 能力会返回 UNKNOWN。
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
