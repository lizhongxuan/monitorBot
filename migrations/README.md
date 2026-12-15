# 迁移规矩

- 已发布（合进 release）的迁移文件一个字节都不改。修复一律写进新编号的文件。
- 原因：`server/monitor/store/migrations.ts` 对已应用的文件比 sha256，不一致就拒绝启动（`UPGRADE_FAILED`）。R6 评审 P0-1：改了 028，跑过旧 028 的库全部起不来。
- `released.sha256` 记着已发布文件的 sha256，`server/monitor/store/migrations-frozen.test.ts` 会比对。新文件合进 release 时把它的一行加进去；已有的行不许改。
- 反例：为了"顺手修一下"去改旧文件里的 UPDATE、约束或注释。注释也算，改一个空格 sha256 就变。
- 2026-12-15 的处理：用户决定跑过旧 028 的本机库直接删除重建，不做旧校验和兼容。
