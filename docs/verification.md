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
| 项目 PostgreSQL 存储测试 | `npm test`（加载本地 `.env`）：3 个测试文件、21 项通过。覆盖 RLS、幂等、租约过期后的旧 token、防重复领取、事件/工单/证据/通知持久化、审计及事务回滚。 |
| 类型与生产前端构建 | `npm run typecheck` 通过；`npm run build` 通过，生成本地 `dist/web`。 |
| 全流程隔离 E2E | `npm run e2e:smoke` 通过：两条同范围需求分别保留，共用一个缺口；补齐能力后复检、关联需求重评、复测产生配置新版本；规则/采集器分别审核，依赖未就绪时规则启用返回 `409`；随后合成源事件产生 `RISK / PASS / UNKNOWN`，风险/未知保留证据与工单，风险通知 `DELIVERED`；错误来源对象类型返回 `403`；只读写入返回 `403`，跨组织能力可见数为 0。 |
| 100 人本机负载样例 | `npm run load:smoke`：100 个不同合成 viewer 同时读取请求列表，100/100 成功；约 1,573 reads/s，P50/P95/P99 为 49/61/61 ms，CPU 10 核，测试进程 RSS 从约 12.2 MiB 到约 52.8 MiB。只测一次短时只读 burst；阈值未定，不代表持续并发、Bot 混合负载或生产容量通过。 |
| 浏览器工作台检查 | 内置浏览器打开 `http://127.0.0.1:5173/`，以合成管理员登录；检查规则/采集器页显示已审核版本的启用入口，实际启用一条合成规则；事件页查看到 RISK 结论、版本、证据、工单和已送达通知。完整流程由 E2E API 脚本验证，尚未逐步在浏览器里完成全部路径。 |
| OpenMausBot 许可 | 核心仓库许可为 Apache-2.0；`enterprise/` 是单独许可目录。本项目当前没有依赖该目录。 |

## 明确限制和未验证项

- 当前 Worker 使用 `deterministic-rule-evaluator`；OpenMausBot HTTP 客户端单元测试通过，但还未接入 Worker、提交持久化、跨 Worker 限流、`SUBMITTING` 崩溃恢复或返回 JSON 合同校验。OpenMausBot Bot ID/API key 未配置，不能声称已完成 Bot 研判接入。
- DeepSeek key 未写入文件或日志，本轮未发起真实模型调用；E2E 三种结论只来自合成规则样本，不能用于准确率结论。
- 生产启动仍被禁用；OIDC、企业凭证服务、普通用户操作映射、真实数据源/通知、健康故障模拟、持续混合并发、过载保护和跨组织公平性未验收。
- 100 人测量只代表本机一轮 GET 读请求；业务负载、持续时长、错误率/延迟阈值、目标部署容量和真实 Bot 限流参数待确认。

## 可复现命令

在启动 PostgreSQL、执行迁移，并分别启动 `npm run dev` 与 `npm run worker` 后执行：

```sh
npm test
npm run typecheck
npm run build
npm run e2e:smoke
npm run load:smoke
```

停止本地服务后再停止 PostgreSQL 容器。自动化脚本会拒绝非 loopback 地址；只对隔离 fixture 执行。
