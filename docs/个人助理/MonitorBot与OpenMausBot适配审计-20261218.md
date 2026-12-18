# MonitorBot 与 OpenMausBot 适配审计

2026-12-18 · 本机工作区 457baa7 及未提交改动 · OpenMausBot 0.1.198 · Node 26.13.0

> 本文保留改动前的诊断。修复结果及实测范围见[实施记录](MonitorBot个人助理实施任务TODO.md#2026-12-18--openmausbot-适配复测)。

**最值得先修的是接收回执和上下文边界。** 已收下的消息可能被当成归属不明，已经分开的规划线程仍可能读到其他任务的历史。它们都出现在模型决定如何回答之前。给模型补充更多提示词无法保证解决这两类问题。

## 范围与证据

核对了本机两份源码，重点走查提交、规划、任务刷新、上下文、授权与澄清、停止、流式输出、搜索证据。旧监控研判的 Bot API 与本机原生 API 分开检查。没有改业务逻辑、日常配置或底座源码。未对每个模型驱动、第三方插件和监控规则做端到端测试。

- **隔离实测**用真实 OpenMausBot、MonitorBot 的规划 Bot 建立和收发代码、本地可控模型响应。通过回环接口观察实际输入和输出，没有调用云端模型。测试控制时序，不评价模型的语义判断。
- **已有记录**只读核对一条搜索步骤，只记录长度与来源数。没有保存个人对话、原始搜索结果或密钥。
- **函数对照**调用真实的上游协议函数和本项目映射函数。涉及生产时序的部分单列为风险，没有对在跑的任务发停止指令。

## 1. 已收下的请求被判成归属不明　优先修复

**隔离实测。** 同一规划 Bot 开两个线程，先让第一条开始流式回复，再提交第二条。把临时实例的 Bot 并发上限设成 1，第二条得到 `queued: true`，尚无消息 ID。底座报告 `job.state=running`、`conversation.queued=1`，消息列表中还没有对应的 `sendId`。MonitorBot 此时返回 `SUBMIT_UNKNOWN` 和「无法确认当前消息的归属」。脚本放行第一条并继续轮询后，两条分别得到正确的 `READY` 结果，没有重发。

- 底座 `server/index.ts` 的排队回执包含 `queueId`。本项目 [native-run.ts](../../server/routes/monitor/native-run.ts#L477) 只保留排队标志。[结算逻辑](../../server/routes/monitor/native-run.ts#L650) 仅给公开查询 45 秒等待，普通规划请求直接走归属检查。
- [并发消息路由](../../server/routes/monitor/concurrent-messages.ts#L552) 只有 `WORKING` 继续等待，其他非成功值会结束这次判断。[任务刷新](../../server/monitor/task-runner.ts#L441) 将此状态映射为 `UNKNOWN`。主聊天另有重新核对路径，不能把脚本最终成功当作所有入口都能自动恢复，也不能据此认定历史上每次第二条报错都是这个原因。

**建议**保存 Bot、线程、发送标识和排队回执，区分已接收、待执行、执行中和结果未知。等待时核对同一条回执，出现用户消息后绑定请求 ID。队列数量只能辅助判断，不能代替归属校验。回执丢失或超时时先查同一发送标识，禁止盲目重发。

**验收**覆盖排队超过 45 秒、服务重启、等待中取消和同一消息重复投递。每条请求最多执行一次，不提前结束语义判断，也不锁输入框。

## 2. 新规划线程仍带入其他任务的内容　优先修复

**隔离实测。** 两条只含不同测试标记的消息发往不同线程。第二条没有由 MonitorBot 显式附上第一条。检查模型服务收到的实际输入，得到以下结果。

| 临时实例条件 | 自动召回片段 | 最近工作摘要 | 包含第一条标记 | 包含第一条回复 |
| --- | --- | --- | --- | --- |
| 1 个 Bot 执行位，默认设置 | 有 | 有 | 是 | 是 |
| 1 个执行位，Bot 记忆关闭 | 无 | 有 | 是 | 是 |
| 1 个执行位，全局自动召回关闭 | 无 | 有 | 是 | 是 |
| 2 个执行位，第一条仍在回复时组装第二条输入 | 有 | 无 | 是 | 否 |

[规划 Bot 标识](../../server/monitor/managed-bots/planner.ts#L15) 由主 Bot 决定，[路由](../../server/routes/monitor/concurrent-messages.ts#L538) 为每次判断开新线程，但复用同一个规划 Bot。底座 `server/index.ts` 中 `autoRecallPrompt` 和 `recentWorkPrompt` 分开注入。`server/recent-work.ts` 会汇入其他对话最近两天的标题与回复摘要。历史被标注为过去的记录，但模型依然能读到。

这证明同一规划 Bot 的线程间存在额外上下文，尚未证明模型实际改错了任务、结果发错会话或出现跨用户访问。`memoryEnabled` 是底座开关，和 MonitorBot 的偏好管理不是同一功能。

**建议**主对话保留有意提供的上下文。规划、复核和独立验收使用有明确隔离保证的执行方式，仅提供当前会话和允许比较的候选任务。先验证无历史接口能否满足工具限制和身份要求，否则使用按作用域隔离并回收的 Bot。不要全局关闭个人记忆，也不要只靠提示词要求忽略其他线程。

**验收**在无关线程放入唯一标记，同时覆盖先后执行、并发执行和关闭记忆。直接检查模型输入中不含未指定标记，再用真实模型验证两项并行任务和定向补充要求。

## 3. Bot 接受并发，模型请求仍可能串行

**隔离实测。** 将 Bot 上限改为 2，第二条立即有消息 ID，队列数为 0，状态为 `WORKING`。第一条释放前，本地模型服务只收到第一条。释放后第二条才到达。底座 `server/drivers/openai-chat.ts` 调用 `localServerTurn`，`server/drivers/local-server-queue.ts` 对本地服务按地址默认只开一个执行位。这解释了为何界面可输入、两个线程都在运行，模型仍可能依次处理。这一结论仅限本次本地 OpenAI 兼容驱动，不能外推到云端、Kiro 或所有模型。

**建议**区分消息已接收、Bot 已开始、模型开始输出。按当前驱动能力展示进度，确认模型服务能承受多请求后再考虑提高并发。保持日常配置不变。

## 4. 停止指令有机会落在下一轮　优先防护

**函数对照与时序风险。** 底座 `server/person-stops.ts` 的 `stopReachesLiveTurn` 对当前轮为 B、指定旧轮 A 的请求返回假，省略轮次时返回真。[聊天接管](../../server/routes/monitor/chat.ts#L724) 和 [超时处理](../../server/routes/monitor/chat.ts#L878) 只传线程。[任务中断](../../server/monitor/task-runner.ts#L738) 尝试从最近 100 条消息找轮次，没找到时仍可能按线程发出；判断回执时，时间范围内其他轮次的停止记录也可能参与判断。

影响成立需要同一线程在检查与中断之间换轮，或查不到准确轮次。本次没有在用户任务上复现误停。

**建议与验收**首次拿到上游轮次即持久化，停止时绑定线程、请求和上游轮次，不能用本地发送 ID 代替。排队中单独取消对应队列项。找不到目标时先对账。覆盖 A 刚完成、B 刚启动、A 的停止指令迟到，要求 B 持续执行，保留 A 已有结果。

## 5. 多题澄清没有可回答的入口

**函数对照。** 底座 `packages/phone-protocol/src/ask-question.ts` 支持最多 6 题和多选。用其解析器生成单题和双题数据，构造相同版本的卡片交给 [currentAction](../../server/routes/monitor/native-run.ts#L142)，单题得到 `question`，双题得到空值。遇到这样的待答卡，[结算逻辑](../../server/routes/monitor/native-run.ts#L682) 可能返回 `WAITING_APPROVAL` 且没有可回答的操作，用户看到的是「暂时无法核对待处理操作」。没有观察到自动授予权限。

**建议与验收**将问题名、各自选项、多选要求、自由回答及请求标识一起保存。按同一个上游请求收齐答案后再提交，刷新后还能继续。未知类型明确提示暂不支持，不能转成允许按钮。普通消息另行核对底座 `answer: "never"` 选项，避免检查后新出现的卡把普通聊天当作答复。后者为代码风险，未实测触发。

## 6. 原生接口丢失错误原因，入口间处理不一致

**隔离实测及代码核对。** 用无效的合成发送标识向同一临时服务发请求，底座明确返回 HTTP 400，[native](../../server/routes/monitor/native-bots.ts#L31) 映射成 502。除 409 外，权限不足、请求过大、限流与底座错误均被合并。[提交处理](../../server/routes/monitor/native-run.ts#L477) 启用 `failOnRefusal` 时将 409 和 502 作为确定拒绝，未启用时越过发送点的异常又可能返回 `WORKING`。这使明确拒绝的请求也可能进入轮询，部分不确定结果又可能被提示重发。

**建议与验收**保留原始状态码、可公开错误类型和重试时间，禁止把原始错误体直接展示给用户。按接口区分明确拒绝、已接受、回执不明。分别验证 400、403、409、413、429、服务端故障与提交后断连。未知结果先核对原请求，不重复创建任务。

## 7. 搜索详情把列表预览当成了工具结果

**已有记录。** 在此前标注的一个网页搜索步骤上，使用相同来源解析器做只读对照。

| 读取路径 | 字符数 | 能恢复标题与链接的来源数 |
| --- | ---: | ---: |
| 消息列表的工具预览 | 1,000 | 2 |
| 指定消息的工具详情，保留截断语义 | 6,022 | 9 |

底座 `server/host/message-pages.ts` 对列表预览裁剪，`server/routes/threads.ts` 另有 `GET /api/threads/:threadId/messages/:id/tool`。本项目 [stepIo](../../server/routes/monitor/tasks.ts#L41) 找到列表行便返回，[ioView](../../server/routes/monitor/tasks.ts#L27) 还有第二次长度限制。[前端解析](../../web/monitor/src/work-sources.ts#L3) 对不完整 JSON 只在提供裁剪信息时尝试恢复。工具详情本身也有截断，9 条指可读取的来源，并不代表读完 9 篇原文。这个差异发生在详情展示，不能据此推断生成回答时只看了 2 条。

**建议与验收**仅在打开该步骤时，服务端确认用户、任务、线程和消息归属后按需取工具详情。先在有上限的缓冲区解析并脱敏，再按字段限制展示长度。对缺失或畸形数据回退至预览，禁止拼接残缺链接。无需恢复已删除的调用记录面板。用长响应、半截 URL 和跨任务访问做回归。

## 8. 实时输出与后台并发是两种能力

**实测及代码核对。** 第一条完成前确实收到了流式内容。[ChatStreams](../../server/routes/monitor/chat-stream.ts#L33) 对每个轮次订阅底座事件，并按线程、Bot、请求及轮次过滤，最多同时维护 20 路。[聊天响应](../../server/routes/monitor/chat.ts#L231) 和 [聊天界面](../../web/monitor/src/ChatWorkspace.tsx#L473) 每个会话只暴露一个 `liveTurn`，目标模式和带文件的轮次不走该实时展示路径。后台两项工作并存时，不能据此保证页面可以同时看到两条逐字更新。没有发现本次测试的最终回答相互覆盖。

**建议与验收**按消息标识分别绑定实时进度和最终回执。同一会话两条逆序完成、切换子会话、重连、带文件等情况下，核对最终记录不丢失、不串行覆盖。展示并发与底座执行容量分开验收。

## 实施顺序

1. 先统一原生提交、队列、核对、停止及错误处理。共用同一套回执类型和状态转换，避免各入口按照错误文案猜状态。
2. 隔离规划和验收上下文，补多题澄清。在真实模型上复测连续新任务、指定前一个任务追加要求、跨会话隔离。
3. 修复工具详情和多路进度。把底座版本、驱动及接口能力列入升级回归，无法确认支持时保留保守行为。

保留两种接入方式各自的语义。[监控 Bot API 客户端](../../server/monitor/adapters/openmausbot/client.ts) 已区分工作中、需审核、忙碌和限流。底座 `server/bot-api-host.ts` 到达并发上限时可以返回 409，而原生提交可以接受并排队。两者不应套用同一个 HTTP 成功或失败判断。受限规划工具的驱动名单此次与底座 `shared/tool-scope-support.ts` 一致，不建议放宽授权来消除适配报错。

## 本地复测

在 MonitorBot 根目录执行。需已安装依赖的本地 OpenMausBot 源码目录。脚本使用随机端口和临时数据目录，不加载日常模型密钥。四组实验分别启动独立进程，结束后清理。它是一份诊断工具，退出成功表示实验完成和两条最终结果分别正确；中间状态、输入标记与协议映射仍需核对。

```sh
export OMB_SOURCE="$HOME/Desktop/bot-project/OpenMausBot"
node --experimental-strip-types scripts/openmausbot-contract.mjs
node --experimental-strip-types scripts/openmausbot-contract.mjs --no-memory
node --experimental-strip-types scripts/openmausbot-contract.mjs --no-recall
node --experimental-strip-types scripts/openmausbot-contract.mjs --two-threads
node node_modules/vitest/vitest.mjs run --root . server/routes/monitor/native-run.test.ts server/routes/monitor/chat-stream.test.ts server/monitor/adapters/openmausbot/client.test.ts web/monitor/src/work-sources.test.ts
npm run typecheck
```

四组实验均完成，4 个相关测试文件共 50 项通过，类型检查通过。脚本不接入日常数据库，搜索详情对照单独只读完成。未勾选功能实施 TODO。
