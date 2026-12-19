# 数据飞轮真链路验收 · 2026-12-19

**范围**　`release@6c5b391` 加本地改动。Chrome 主会话 → MonitorBot 服务端和 worker → 独立 OpenMausBot 0.1.198 → DeepSeek Flash → 独立验收 → 本机交付和只读对账。用例分组运行，每组使用独立的 PostgreSQL 18、Bot 数据目录和工作目录。只向模型提供虚构测试文本，文件、截图与日志均留在本机。没有修改 OpenMausBot 源码或日常实例。

## 首次验收记录

归档 13 组运行，23 种场景，共 24 条场景记录、329 次模型补全。逐组离线复核通过。受理后缺结果关联、执行结束缺验收、版本启用缺试验依据三类缺口均为 0。每行链接指向本机实测数据。不同组的任务号从头计数。S2 在两个隔离实例各一次，统计场景时只算一种。错误注入、扣住回执和替换文件是受控操作，其余执行和验收走真实服务。文件用例从主会话交付接口下载，比对 SHA-256，并用独立程序重算行标。

| 用例及证据 | 实际结果 |
|---|---|
| [S1a](../../tests/monitor/flywheel-e2e/record-20261219/standard/evidence.json)、[S1b、TSV、GROUP](../../tests/monitor/flywheel-e2e/record-20261219/formats/evidence.json) | 空会话、有上文、末行末列为空、分组使用不同规则均通过。跨时区并列、保留行和待核对行与独立重算一致。 |
| [S1c、S6](../../tests/monitor/flywheel-e2e/record-20261219/snapshot/evidence.json) | 简单表首稿正确。另一次在验收后替换文件，页面提示已变化，保存的副本与通过验收的哈希一致。明确选用当前文件后，按钮消失，打开的正是新文件。该文件不计入验收成功。 |
| [Pa2、PbFull](../../tests/monitor/flywheel-e2e/record-20261219/context/evidence.json) | 口语表达完整规则可核对。指回同一张表并明确新分组和比较列时，新建一份，不沿用旧规则。 |
| [Pb 修复前的缺少分组用例](../../tests/monitor/flywheel-e2e/record-20261219/boundary/evidence.json) | 仅验收来源、独立交付与未逐行核对提示。模型写了 selected 和 missing，行标恰好相符，但未满足严格的 keep、review、ask 格式。保留 actualDiff，不计为逐行通过。 |
| [S2、S3](../../tests/monitor/flywheel-e2e/record-20261219/repair/evidence.json) | 格式正确、行标错误的首稿被拦截，第一次返工修好，主会话无额外往返。连续三次注入错误时保留产物，停在一次追加预算确认，未代答。 |
| [S4a、S4b](../../tests/monitor/flywheel-e2e/record-20261219/revision/evidence.json)、[S9a、S9b](../../tests/monitor/flywheel-e2e/record-20261219/late/evidence.json) | 整表重贴、口头换列、旧版停止回执迟到、旧版完成回执迟到都交付第 2 版。两种迟到路径的旧版结果提醒均为 0。 |
| [S5、S7](../../tests/monitor/flywheel-e2e/record-20261219/multi/evidence.json) | 暂停并接手一件后，另一件照常通过。两件一起交付后只改第二件，合计两次归并，最终报告保留第 1 件的第 1 版与第 2 件的第 2 版。 |
| [S8、S8tsv](../../tests/monitor/flywheel-e2e/record-20261219/repeated/evidence.json) | 在办和办完后重复发原文都没有重复创建。明确另做一份才新建。普通表和末列为空的 TSV，第二份都有逐行检查，下载、验收、独立重算一致。 |
| [L13](../../tests/monitor/flywheel-e2e/record-20261219/learningFinal/evidence.json)、[L4](../../tests/monitor/flywheel-e2e/record-20261219/protected/evidence.json) | A、C 注入错误后各返工一次，B、D 首稿通过，四份交付逐一比对。B 只带检查模板，无 A 的行标和返工原文。作废后 C 再犯仍记录，D 未继承。关闭学习后仍能修好，新增教训和命中均为 0。 |
| [S2、PROMOTE、REPLAY](../../tests/monitor/flywheel-e2e/record-20261219/chain/evidence.json) | 在隔离库中通过配置处理器提出仅修改说明的候选。worker 冻结清单，原例禁止重放，使用本地生成的虚构等价样本。试跑与样本均通过，v1 → v2 → v1，启用序号 1 → 2 → 3。回退走本机接口。再次生成未重复入库，从主会话重新交办等价表并独立核对。 |

## 缺少分组时的补充验收

本轮单独归档，保留上面 Pb 的原始失败差异。两组共 73 次模型补全、9 件交付，逐行差异为 0，验收快照与交付文件逐字节一致。两组只读对账的三类缺口均为 0。仍用 Chrome 从主会话输入虚构表格，在隔离环境运行真实 OpenMausBot 0.1.198 与 DeepSeek Flash。只传测试文本，文件留在本机。

- [先说分组再贴表](../../tests/monitor/flywheel-e2e/record-20261219-grouping/ahead/evidence.json)时，用户先要求按订单分组。收到表后直接执行，只创建一件任务，保留 B2、B3，B4 进入核对。
- [同一会话连续换表](../../tests/monitor/flywheel-e2e/record-20261219-grouping/context/evidence.json)时，Pb 沿用原表的客户分组，比较列从更新时间改为下单时间，另交付一份。PbFull 给全条件时也独立交付。复核时对比冻结的逐行检查和需求来源，避免把旧任务标题里的比较列当成新规则。
- [分组不明先提问](../../tests/monitor/flywheel-e2e/record-20261219-grouping/context/shots/GroupAsk-question.png)时，新表同时有客户和订单。刷新后仍能看到问题，回答前创建 0 件任务。回答“按订单”后只创建 1 件，保留 A2、A3。再改为取最早，继续按订单分组，保留 A1、A3。两次都把末列为空的 A4 放入核对。

复跑中，模型一度把用户选择的单列扩成两列。服务端拒绝了这次派单，但只反馈“校验失败”，第二次仍然多选。现在重试会指出回答中没有选择的列，要求同步修正分组、标题和回执。测试表新增跨客户的同订单行 A5，时间在 A1 和 A2 之间。如果错误地按客户与订单联合分组，就会多保留 A5。离线复核重新打开验收快照与交付文件，逐个核对文件哈希和行标。

构建和类型检查通过，Vite 仍有大于 500 kB 的分块提示。全量 Vitest 133 个文件，1,850 项通过，按配置跳过 1 项 LaunchAgent 系统测试。飞轮评价 52 项通过。前次 24 条记录通过各自的历史校验，未将原来的 Pb 追记为逐行通过。

## 发现和修复

- 交付清单遗漏只有服务端选行检查的文件。统一了会话、下载与文件列表识别的验收类型。
- 子 Bot 曾把错选和漏选改反。返工现在先读实际文件，按行指明移出或加入的集合，写回后重读。
- macOS 的临时目录别名导致沙箱拒绝读取冻结脚本。使用真实路径配置只读范围，写入仍被拒绝。没有开启无隔离回退。
- 模型曾把另做一份当成编辑原件，也曾生成没有原检查的副本。现在模型区分原始表、同一成果修订和独立成果。按原规则重做时，服务端核对同一成员、会话、版本、原话和冻结检查。仅支持能从一条用户原话独立重建的选行任务。不能把已交付文件或历史摘要直接当成原始要求。
- 最初对账误报两条缺测，分别要求候选重放原件和回退版本补跑后来才产生的样本。现按冻结摘要及必测清单核对，替代样本缺失或摘要不符仍报缺口。没有冻结记录的旧版本保留原判定。

## 如何复核

按[运行说明](../../tests/monitor/flywheel-e2e/README.md)分组复测。仅复查已归档的记录可在仓库根目录运行以下命令。

```sh
node tests/monitor/flywheel-e2e/verify.mjs tests/monitor/flywheel-e2e/record-20261219{,-grouping}/*/
```

[候选对账](../../tests/monitor/flywheel-e2e/record-20261219/chain/reconcile.md)使用实际停机前的截止时间。各目录下的 `reconcile-matured.md` 仅把截止时间推后 8 天用于检查计算。真实观察期尚未过去，不能据此断言长期复发率下降。并发候选竞争、异常摘要与缺测阻断另由本地测试覆盖。没有向日常环境启用新版本。
