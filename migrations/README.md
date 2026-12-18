# 迁移规矩

- 已发布（合进 release）的迁移文件一个字节都不改。修复一律写进新编号的文件。
- 原因：`server/monitor/store/migrations.ts` 对已应用的文件比 sha256，不一致就拒绝启动（`UPGRADE_FAILED`）。R6 评审 P0-1：改了 028，跑过旧 028 的库全部起不来。
- `released.sha256` 记着已发布文件的 sha256，`server/monitor/store/migrations-frozen.test.ts` 会比对。新文件合进 release 时把它的一行加进去；已有的行不许改。
- 反例：为了"顺手修一下"去改旧文件里的 UPDATE、约束或注释。注释也算，改一个空格 sha256 就变。
- 2026-12-15 的处理：用户决定跑过旧 028 的本机库直接删除重建，不做旧校验和兼容。
- 2026-12-18 R2c（飞轮第 4 版合 release）：带进 086–090。B 线原来的 085_goal_reported_items 改号为 089，因为整合线已占 086–088；090 是交付快照。085 没占：主工作区有一个未提交的 085_task_chat_results.sql。`migrations.ts` 按文件名补跑缺的文件，所以 085 晚到也会在已跑过 090 的库上补跑，它不能依赖 086–090。
