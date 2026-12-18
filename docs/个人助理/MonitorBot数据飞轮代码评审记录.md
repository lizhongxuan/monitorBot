# MonitorBot 数据飞轮代码评审记录

2026-12-18 · `release@5c8f18f` · [设计方案](./MonitorBot数据飞轮设计方案.md) · [本地复现脚本](../../tests/monitor/flywheel-review.mjs)

**最需要先修的是“谁说的、对哪一件事有效、凭什么可以沿用”。** 在同一个合成例子里，用户的新要求和上次返工的旧指令同时进了下一份简报。换一个执行模型也会遇到这份矛盾输入。以下判断针对基线实现，P0 表示放开跨任务复用或候选启用前应解决，P1 表示相关统计和策略投入使用前应解决。下文的现象和行号都按基线 `5c8f18f`。

**修复状态（2026-12-18，按 `da53101` 核对）。** 第 1、2、3、5、6 节和 P1 表的教训带入、连续未复发、成本和首次成功，第 1 轮分别在 `feat/flywheel-guard`（第 1、3、5、6 节和教训两行）、`feat/flywheel-provenance`（第 2 节）、`feat/flywheel-reconcile`（成本和首次成功）做成模块和用例，第 2 轮在 `feat/flywheel-integrate`（`da53101`）合并并接进执行器、任务发送和对账。当时的状态都是“已修，待真链路复跑”。R2c（`feat/flywheel-e2e`，合了整合、文档、路由三条线和 release `0c82440`）用真实 OpenMausBot 和 DeepSeek Flash 在个人模式主会话复跑过，结论写进各节的“修复”，证据目录是 `tests/monitor/flywheel-e2e/record-20261218/r19*`；没跑到的照写没跑到。每节末尾的“修复”和 P1 表里标“已修”的部分写了改在哪里，那里的行号按 `da53101`。第 4 节、上游收到消息、多项结果提醒由 R2c 填写。

## P0　先保护用户决定和交付结果

### 1. 上一次的返工书成了下一次的指令

**实测 `transfer`。** 构造一封符合当前四行要求的返工书，经 `parseImprovement → recordReworkLesson → managedMessage`，为另一个同能力任务组装简报。原文片段如下，三项均命中。脚本单独调用这些函数并传递返工文字，未经过模型、任务调度或消息发送。

| 进入简报的内容 | 应有作用域 |
|---|---|
| 使用更新时间 | 上一次的具体要求 |
| 这是最后一次 | 上一次的返工预算 |
| 按下单时间排序 | 此次的有效要求 |

[返工提示与解析](../../server/monitor/managed-bots/spec.ts) 第 726–754 行要求写具体动作，解析器接收文本。[执行器](../../server/monitor/managed-bots/runner.ts) 第 1734–1744 行把本次指令或配置调整原因传给教训记录，第 1152–1167 行按能力取回。另见第 393–395 行，版本试跑用的 `runMessage` 没走这套简报组装。

**验收**　同一失败配三项新任务，分别要求按另一列去重、去重但未给排序列、无需去重。三份简报都不能保留旧字段、旧路径、次数和授权。只允许第一项使用按当前条件填写的检查模板，第二项缺决定时才问，第三项不带。

**修复**（已修，真链路已复跑：L13，`tests/monitor/flywheel-e2e/record-20261218/r19e-S9-L13-S8-personal-mode`，B 简报的教训段里没有 A 的行标、文件夹和返工书，只有按 B 的需求填写的模板）　返工书不再进教训。[执行器](../../server/monitor/managed-bots/runner.ts)第 1727–1733 行在返工开始时调 `recordReworkLesson`，[教训](../../server/monitor/managed-bots/lessons.ts)第 337 行起从这次尝试已提交的验收失败项得出检查项（如 `v1:csv_header`、`v1:row_selection.keep`），返工书一个字都不读。新任务只带第 179 行起的审过的模板，由第 210 行的 `fitTemplates` 按本次需求填写：有选行检查时填本次的比较列，只用文字说去重时只加“没写清就停下说明”，不去重不带。[返工提示](../../server/monitor/managed-bots/spec.ts)第 790 行写明返工书只用于这一次；第 807–819 行的 `parseImprovement` 把写了“最后一次”、剩余次数、授权或本机路径的配置退回重写。用例 `flywheel-guard.test.ts` 的 transfer：一次失败配三件新任务，三份简报都没有旧字段、旧路径和“最后一次”。

### 2. 助手的提议能被标为“用户原话”

**实测 `provenance`。** 用户只说“整理报表”“导出文件”，蓝色表头仅由助手建议。模拟规划回复填入 `userWords` 后，`parsePlan` 生成带“用户原话”标签的简报。模拟代答引用相同片段，`parseAnswer` 返回“你交代任务时的原话”。复现的是两种来源误标。[执行器](../../server/monitor/managed-bots/runner.ts)第 1506–1528 行另有必须由本人确认的主题检查。此次未执行代答，未证明能绕过权限。

- [交办拼接](../../server/monitor/tasks.ts) 第 676–697、716 行混合对话并裁剪。[代答来源](../../server/monitor/proxy-answer.ts) 第 51–63 行只取开头 4,000 字。[解析](../../server/monitor/managed-bots/spec.ts) 第 440–459、619–627 行不能从扁平文本验证说话人。长历史末尾的去重条件和长需求末尾追加的 Excel 修订分别在两个步骤消失。
- [偏好查询](../../server/monitor/memory/preferences.ts) 第 31–35 行传业务项目“甲”可得项目 Excel 和通用 CSV。代答仅得到通用 CSV。[对话入口](../../server/routes/monitor/chat.ts) 第 287 行同样无业务项目参数。不能据此推断每次回答都选错。

**验收**　同一句话分别出自助手、用户否定句、已替代条件和用户当前明确要求。仅最后一项可作为该选择的正向依据。任务跨线程、历史超长、项目未知和项目切换均要核对。

**修复**（已修；真链路 `tests/monitor/flywheel-e2e/record-20261218/r19g-S5-S7-after-list-fix` 里每件任务的来源都登记了，主人原话记 requirement、之前的回合按说话人记 context、任务页修改记 `task_change`；代答真链路没跑到）　每版需求里每段话是谁说的，另存在 `monitor_task_sources`（迁移 087）。[来源登记](../../server/monitor/provenance.ts)第 81 行 `recordSources` 由主会话直拆、交办卡、忙时受理、并发路由（含多项拆分）、卡片回答、`task_reject`、“换个做法”、更正代答和 `POST /tasks` 调用；moni 说的记 `assistant`，引用快照和服务端模板记 `unknown`。第 251 行 `checkQuote` 按主人的整句核对，否定、条件和后一版的收回都算在内。[代答来源](../../server/monitor/proxy-answer.ts)第 61 行只取登记表里主人的话，不再截 4,000 字的混合需求；[执行器](../../server/monitor/managed-bots/runner.ts)第 1489–1491 行传入任务、版本和问题。规划时第 877、886 行把登记的话交给 `parsePlan`，[简报](../../server/monitor/managed-bots/spec.ts)第 500 行 `attributeWords` 只把核对过的主人整句放进“用户原话”，其余进“moni 的理解（不是用户原话）”；主人用“可以”确认过的 moni 提议能代答，但在简报里仍算 moni 的理解。[偏好](../../server/monitor/memory/preferences.ts)第 35 行按业务项目取，同主题的项目偏好盖过通用偏好；[对话入口](../../server/routes/monitor/chat.ts)第 401 行只在这句话点名唯一一个已知项目时带那个项目的偏好。决定只借同一项目的，未知项目一个不借。用例在 `provenance-repro.test.ts`（基线 15 条败 14）和 `provenance.test.ts`。

还没做到：被替代的条件只能抓字面上的收回（同一句加否定，或“改成、换成、不要、只要”且和原句有两个连续字相同）；项目名按字面匹配；moni 经工具转述的改动（`task_revise`）和经工具交办的任务（`task_dispatch`）不当依据，这类任务的子 Bot 提问都交主人。

### 3. 同文重写能恢复用户作废的教训

**实测 `ownerInvalidation / A-B-A`。** 工具写入 → 用户作废 → 可用列表为空 → 同文重写后重新可用，显示出现 2 次。另用自动返工入口，对相同失败模式依次写 A、B、重试 A，结果为 3 次且正文回到 A。另一测试成员读到 0 条，仅证明本例的读隔离。

[工具写入](../../server/monitor/tools/handlers.ts) 第 149–168、516–543 行按文本摘要冲突更新，清空作废信息。[自动写入](../../server/monitor/managed-bots/lessons.ts) 第 46–63 行按失败模式更新，保留作废状态，但只记最后一个 `hit_key`。两者的身份和冲突规则不同。

**验收**　所有入口尊重用户作废。跨路径对同一失败只计一次，独立失败可另计。交错重放结果为 2 次、保留 B，并发首次写同一命中只算一次。旧记录不能凭相似文本自动合并，缺少来源时退出自动选用。

**修复**（已修，真链路已复跑：L13 作废后 C 再犯只记命中事实，教训仍是作废，D 不带）　[工具写入](../../server/monitor/tools/handlers.ts)第 527 行和自动返工都走[教训](../../server/monitor/managed-bots/lessons.ts)第 276 行的 `recordHit`。命中事实先按唯一键插进 `monitor_lesson_hits`（迁移 086），插进才 `hits+1`，同一事务。同键再来不计数，同键不同内容记审计 `improvement.hit.conflict`、不覆盖。任何写入都不清作废，只有主人在撤回卡上撤回才放回。旧行标 `origin='legacy'`，不带入、不按数退役。用例 `flywheel-guard.test.ts`：ownerInvalidation 同文重写、服务端同项再失败、旧任务结束都不复活；A-B-A 得 2 次、停在 B；两个写同一事实同时到只计 1 次。

### 4. 旧文件能满足新一版的表头检查

**实测 `artifacts`。** 在合成文件中写入正确表头和错误来源值 `A,wrong`，将修改时间设为旧时间。直接 `verifyFrozen` 返回 `FAILED`，传入与历史检查同键的 `carried` 判定后返回 `PASSED`。测试手工构造保留集合，调用真实检查器，未模拟完整验收作业。

[执行器](../../server/monitor/managed-bots/runner.ts) 第 1247–1262 行收集所有早期修订的检查键。[验收器](../../server/monitor/managed-bots/acceptance.ts) 第 359–399 行允许保留文件越过新鲜度判断，表头本身无从证明行值正确。

**验收**　未变化的兄弟产物仍可复用。涉及的要求、输入、检查器或产物摘要改变时，重验依赖项。排序字段改了、表头没改，旧行必须被拦下。只有结构证据时如实标明内容未核对。

**修复**（已修，真链路已复跑）　[执行器](../../server/monitor/managed-bots/runner.ts) 的 `carriedFiles`：前一版的检查只在文件 sha256 等于当时通过的那份时才算已过，文件变了就重验（`managed.test.ts` 的 P0-04 用例）。[验收器](../../server/monitor/managed-bots/acceptance.ts) 的 `CheckResult` 记下判的文件和 sha256。告知前再核对一次，文件变了就写「验收后被改过」、不按完成交付，结果卡的「打开」取回通过的那份（`GET /tasks/:id/result-file`）；验收时和告知时的 sha256 记在迁移 090（交付快照），对账据此核对交付文件身份。真链路 S6（`tests/monitor/flywheel-e2e/record-20261218/r19b-S4-S6-S5-S7-before-list-fix`）：通过的是 cefe5015，告知前被换成 49c95569，结果没按完成告知，取回的副本 sha 与通过的相同。排序字段改了、表头没改的情形只有用例。

## P0　候选版本启用前要有固定证据

### 5. 迟到的旧候选能覆盖先通过的新候选

**预置数据库状态 `siblings / sameChecksDifferentCases`。** 给基于 v1 的 v2、v3 预置试跑通过，依次推进 v3、v2，活动版本从 1 到 3 再到 2。另给 v4 预置两条同检查摘要、不同输入的运行，旧例失败、新例通过，v4 得到 `passed`。这些结果验证了恢复路径的判定条件，未模拟两个真实 Worker 竞争。正常选中失败样本会拒绝候选。

[执行器](../../server/monitor/managed-bots/runner.ts) 第 320–338、424–468 行每次推进重新取同能力最近 200 条，按检查摘要最多保留 5 条，另加默认试跑。第 512–525 行锁住 Bot，未比较父版本和启用代次。若未更新行，外层也没有区分“试跑通过”和“切换生效”。第 1746–1761 行的版本号分配锁只保护创建阶段。

**验收**　v3 生效后 v2 必须过期。再回退到 v1 也不能让旧 v2 自动生效。中途入库同检查的新样本不能替换必测旧例。补真实并发、重复提交、权限撤回和崩溃恢复测试。日志区分已试跑、已启用、已过期。

**修复**（已修；真链路只有单个候选的冻结、试跑和启用，两个候选并发和回退后旧候选再到没跑到）　迁移 086 的触发器在候选插入时记下当时的在用版本和启用序号（`base_version / base_epoch`），在用版本一变序号就加一。[启用](../../server/monitor/managed-bots/activation.ts)第 415 行 `activate` 锁住 Bot 和候选，比对父版本、序号、冻结清单和权限有没有变大，全过才在同一事务里切换、退役旧版、过期其余候选、写审计，零行切换抛错。第 474 行 `rollbackTo` 回退也加序号，回退前生成的候选全部过期。[执行器](../../server/monitor/managed-bots/runner.ts)第 442 行改由 `activate` 切换，第 503 行回退改调 `rollbackTo`，旧的 `promote` 已删。审计分 `managed_bot.version.frozen`、`promoted`、`expired`、`held`、`gaps`。用例在 `activation.test.ts`：v3 先启用后 v2 立刻过期，回退到 v1 后 v2 仍不能启用，两个候选同时启用只成一个，同一候选重复回调只切一次，停用回收中不启用。

### 6. 能复制某个文件不等于样本完整或允许重用

**实测加静态检查 `artifacts`。** 工作区同时含一个小文件和一个 50 MiB 加 1 字节的稀疏文件。`snapshotInputs` 返回 true，目标只有 `out.csv`。[执行器](../../server/monitor/managed-bots/runner.ts) 第 343–368、998、1251、1325–1334 行分别涉及 2,000 文件及 50 MiB 上限、任务分配快照、目录存在性和失败样本写入。

样本可含处理过的任务描述、检查脚本和历史输入路径。第 435–449 行可把输入复制到试跑区，并通过上游发起回合。掩码不能证明样本已合成化。**此次未发送样本，也没有证据表明历史文件实际被上传。** 第 1437 行清理部分未达成样本，第 1862 行清理试跑目录。输入快照另有目录，不能由此推断一并删除，留存样本数也不能代表失败总数。

**验收**　默认不把历史任务拿去二次执行。模拟缺文件、超限、撤回和目录无归属。缺必要输入时结果为缺测且不得启用。清理后检查样本、快照和缓存均不可再用，用户原件保持不变。

**修复**（已修；真链路每次运行都冻结清单再启用首版，替换在用版本时的缺测分支没跑到）　[执行器](../../server/monitor/managed-bots/runner.ts)第 381 行起 `driveVersion` 改用[启用模块](../../server/monitor/managed-bots/activation.ts)第 242 行的 `freezeSuite`：首次调用冻结试跑加该能力全部样本，同检查不同输入分开，必测超过 12 例就挡，后入库的样本留给下一个候选，清单写入后触发器拒绝修改。历史样本默认不跑（样本表 `replay_use` 默认 `origin_only`），第 308 行把没跑的写进版本 `trial`（`NOT_RUN` 加原因），不写运行行、不占当天任务额度。第 338 行 `suiteVerdict` 只认每个必测例都有已提交的 PASSED。缺测时：替换在用版本的候选改成 `REJECTED` 并写 `held_at` 和逐例原因，旧版本继续服务，这一轮返工按在用版本再做一次（runner.ts 第 1754 行）；没有在用版本的首版启用，缺测写进版本原因。选行漏检由 [equivalent.ts](../../server/monitor/managed-bots/equivalent.ts) 造的虚构等价样本代测，验证通过才存。输入改用第 72 行 `snapshotInputsChecked` 写带清单的快照（`none / complete / missing / over_limit / unreadable / digest_mismatch`），第 130 行 `copyFrozenInputs` 复制前后都比摘要、只拷清单里的文件；旧的 `snapshotInputs`、`samplesFor`、`copyTreeInto` 已删。用例在 `activation.test.ts`、`equivalent.test.ts`，50 MiB 加 1 字节的文件现在得 `over_limit`。

还没做到：选行之外的样本（表头、文件内容检查等）没有任何路径会标成获准重跑，也没有主人确认或本地重建的入口，所以这类漏检在替换在用版本时一律缺测。等价样本复现的是同一失败项，不一定是同一原因。样本、快照和缓存的清理没有改。

## P1　这些数字不能直接用来选策略

| 指标与证据 | 当前观察 | 应补的检查 |
|---|---|---|
| 多项结果提醒 · `settlement` | 真实受理和修订，预置任务完成状态，再调用[结算](../../server/monitor/ledger/settle.ts)第 61–96 行。首版有 1 条。第二版在两次扫描间完成，仍为 1 条。第三版在进行中扫一次再完成，累计 2 条 | 快慢两种顺序各新增 1 条。重复扫不重复报。本例只核对合并提醒表，没有判断界面状态。只读对账（[reconcile.ts](../../server/monitor/flywheel/reconcile.ts)）现在能单列“受理了却没有结果关联”的缺口和最老等待，已在 `da53101` 整合。提醒本身（设计 P0-05）：**已修，真链路已复跑**。合并提醒按每件“任务、版本、状态”的集合判新一轮（`settle.ts`，迁移 089 `reported_items`）。S7（`tests/monitor/flywheel-e2e/record-20261218/r19g-S5-S7-after-list-fix`）两件合并报过一次后改其中一件，改完出第 2 条，再扫没有第 3 条，`reported_items` 里那件是第 2 版 |
| 教训带入 · `clipping` | [教训](../../server/monitor/managed-bots/lessons.ts)第 68–87、165–180 行。5 条各 200 字，查询标记带入 5 条，实际组装 200、200、191 字，末条截断 | 记录候选、实际组装、裁剪和消息确认，不能按页面排名算曝光。**已修，真链路已复跑**（L13、L4：首发记 `new`、返工记 `inherited`，B 带入 1 条填好的模板，学习关时带入 0）：`da53101` 上 lessons.ts 第 210 行 `fitTemplates` 整行放得下才放，不截断，自由文本一条都不带；[任务发送](../../server/monitor/task-runner.ts)第 296 行每次真实提交写一行 `monitor_context_deliveries`（迁移 088），记带入清单、线程模式和回执，第 406 行补回执；第 286 行发送前复查清单，教训作废、退役或改版就不发、重新组装 |
| 连续未复发 · `retirement` | 同文件第 90–106 行。固定最后命中时间，29 次通过、中间一次 A 失败未再写命中、再通过一次，返回 30。A 和 B 同时失败也给 A 累计 1 次 | 按可检测的检查项重置连续次数。正常返工可能另行刷新命中时间，本例只测纯函数。**已修**（真链路没跑到，要连续 30 件）：`da53101` 上 lessons.ts 第 387 行 `retireCount` 按检查项只数能查这一项的任务，每件一次，该项再失败（单独或和别项一起）就归零，来源任务不计，没有检查项不累计；同一场景现在得 1 和 0（`flywheel-guard.test.ts`、`lessons.test.ts` 数据库版） |
| 上游收到消息 · 模拟 HTTP | [原生调用](../../server/routes/monitor/native-run.ts)第 392–454、538–585 行。丢响应、排队、返回消息 ID 都是 `WORKING`。目标在第 11 页时只查 10 页 | 查不到保留未知。回退重发单列物理提交，不重复算任务或触发副作用。回退重发现在在 `monitor_context_deliveries` 记成同线程的一次新提交（原因 `level_fallback`，见教训带入一行）。查不到保留未知（设计 P0-08）：**已修**。只有读到线程第一条才算没发出，没读完记未知、不重发（`native-run.ts` `findSend`、`task-runner.ts`，`native-run.test.ts` 有用例）。真链路只见过相邻的情况（r16b：发送看不到 → UNKNOWN，不重发），翻过 10 页的情况只有单测 |
| 成本和首次成功 · 模拟与静态 | [用量读取](../../server/monitor/managed-bots/runner.ts)第 299–313 行，线程无匹配行得到两个零。[评价视图](../../migrations/071_lessons.sql)的任务数仅含通过过验收的任务。同一执行器第 1538–1544 行的代答续接增加尝试，[用户回答](../../server/monitor/ledger/ask.ts)第 65–74 行则修改需求版本 | 缺计量保留未知，区分累计与单次。分母从受理开始，按失败证据识别返工。**对账侧已修，真链路已复跑**（每次运行的对账都有用量一节，例如 r19a 执行与返工 10 次读数、5 个线程，规划 12 次无读数）：只读对账（`server/monitor/flywheel/`）的 [usage.ts](../../server/monitor/flywheel/usage.ts) 分实测、估算、未知三列，同一线程的累计读数按时间差分，0/0、跨日、读数倒退、思考强度回退、没有读数或线程都记未知；[reconcile.ts](../../server/monitor/flywheel/reconcile.ts) 一件交办是一个工作目标，返工、重启、换线程和纠正都不加分母，首稿按当前版本第一次验收算，之后每次尝试才是返工。执行器自己的用量读取没有改 |
| 异常误报 · 静态 | [细查](../../server/monitor/investigations.ts)第 95–116、151–158、198–210 行。同一规则版本集合可在 30 分钟内合并不同对象，追加事件时直接返回。一次 PASS 按源事件数增加 `false_positives` | 补两个对象结论相反的试验。分别验证证据覆盖和通知送达，未覆盖项不能沿用首项结论。漏报另从独立流水反查 |

## 怎样在本机复核

项目根目录、已安装项目依赖，使用 Node.js 26.13.0、PostgreSQL 16.15。普通用户运行，`initdb` 和 `pg_ctl` 需在 PATH 上。

```sh
node --check tests/monitor/flywheel-review.mjs
node tests/monitor/flywheel-review.mjs
```

脚本用私有临时目录和 Unix socket 启动一次性 PostgreSQL，不使用业务库。迁移和初始化后，业务查询切到 `monitor_app`，校验角色无超级用户和绕过行级安全的权限。数据均为合成，脚本替换进程内的 HTTP 调用，结束时停止临时实例并清理目录。**退出码 0 只表示诊断跑完。** 输出按上面的实验名核对，修复后应把目标断言纳入相应模块测试。

这个脚本只能在修复前的代码上跑。从 `da53101` 起它载入时就停，报 `runner.ts` 没有导出 `snapshotInputs`（已换成 `activation.ts` 的 `snapshotInputsChecked`）。第 1、2、3、5、6 节和教训两行的断言已写进模块测试（`flywheel-guard.test.ts`、`lessons.test.ts`、`activation.test.ts`、`equivalent.test.ts`、`provenance-repro.test.ts`、`provenance.test.ts`、`context-deliveries.test.ts`），修复后的复核命令见[设计方案第 8.4 节](./MonitorBot数据飞轮设计方案.md#84-怎样核对这份方案)。

本轮另用独立测试库运行现有 Vitest。初审 `d36eb85` 为 12 个文件、237 项通过。合入提示词更新后在 `5c8f18f` 复核，增加主 Bot 说明和工具测试，共 **14 个文件、256 项通过**。两次有重叠，不累加。覆盖受管执行、离线行为、规划、教训、账本与汇报、记忆、权限边界、职责、研判、规则优先、原生回合、主 Bot 说明和工具。未做全仓回归，未调用真实 OpenMausBot 或模型，未验证线上发生频率，未改实施 TODO。
