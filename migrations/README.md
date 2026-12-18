# 迁移规矩

- 已发布（合进 release）的迁移文件一个字节都不改。修复一律写进新编号的文件。
- 原因：`server/monitor/store/migrations.ts` 对已应用的文件比 sha256，不一致就拒绝启动（`UPGRADE_FAILED`）。R6 评审 P0-1：改了 028，跑过旧 028 的库全部起不来。
- `released.sha256` 记着已发布文件的 sha256，`server/monitor/store/migrations-frozen.test.ts` 会比对。新文件合进 release 时把它的一行加进去；已有的行不许改。
- 反例：为了"顺手修一下"去改旧文件里的 UPDATE、约束或注释。注释也算，改一个空格 sha256 就变。
- 2026-12-15 的处理：用户决定跑过旧 028 的本机库直接删除重建，不做旧校验和兼容。
- 2026-12-18 R2c（飞轮第 4 版合 release）：带进 086–090。B 线原来的 085_goal_reported_items 改号为 089，因为整合线已占 086–088；090 是交付快照。085 没占：主工作区有一个未提交的 085_task_chat_results.sql。`migrations.ts` 按文件名补跑缺的文件，所以 085 晚到也会在已跑过 090 的库上补跑，它不能依赖 086–090。
- 直接提交到 release 的新迁移（比如 085），同一个提交里就把它的 sha256 行追加到 `released.sha256` 末尾（只追加，不排序、不改旧行）；分支上的新迁移在合进 release 的那次提交里加。漏了这一行，冻结测试会报“没登记的文件排在已发布文件前面”。2026-12-18 R3：085_task_chat_results.sql 由 release `457baa7` 提交时没加这一行，合进 `feat/flywheel-e2e` 时补在末尾（`f34b349f…`）；分支自己的 091_result_choice.sql 合进 release 时加。
- 2026-12-18 第 4 轮：release `d70ac74` 提交了 `086_task_file_inputs.sql`，和分支的 `086_flywheel_guard.sql` 撞号。分支自己的 086–091 顺延为 087–092（087_flywheel_guard、088_task_sources、089_flywheel_integrate、090_goal_reported_items、091_delivery_snapshots、092_result_choice）。文件内容一个字节没改，`released.sha256` 里只改了这五行的文件名，sha 不变；release 已有的行没动，`086_task_file_inputs.sql` 照上一条补在末尾。改了名的文件里的注释仍写着旧号（改注释会改 sha），以文件名为准。092_result_choice.sql 合进 release 时加一行。分支没合进过 release，所以按 release 跑的库里没有这几个旧号的记录。
