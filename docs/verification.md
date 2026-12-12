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
| 项目 PostgreSQL 存储及合同测试 | `npm test`：5 个测试文件、34 项通过。覆盖 RLS、幂等、租约和提交状态、陈旧提交恢复、跨组织 scope 的全局 Bot 滚动窗口限流、配置完整性、Bot verdict 严格解析和未知结果处理。 |
| 类型与生产前端构建 | `npm run build`（包含 `tsc --noEmit`）通过；Vite 构建成功，生成本地 `dist/web`。 |
| 全流程及 OpenMausBot Worker loopback 集成 | `npm run e2e:openmausbot-smoke` 通过，脚本在 loopback 启动本地 API、Worker 和合成 Bot。既有业务 E2E 的需求/缺口复检、规则/采集器审核、事件 `RISK / PASS / UNKNOWN`、证据/工单/站内通知、权限隔离均通过；Bot 流程实际产生 7 次 POST 和 1 次 thread GET，验证 `202 working`、`202 needs_approval`、坏 JSON 保留 UNKNOWN、丢回执保持 `SUBMIT_UNKNOWN`。强杀正在等待 Bot 回执的 Worker、将提交记为陈旧并重启后，恢复为 `SUBMIT_UNKNOWN`，事件仍为 `UNKNOWN`，观察期内无重发；合成 API key 未进入 prompt。该脚本使用规则型 mock，不是实际 OpenMausBot 实例，也没有真实 AI 调用。 |
| 100 人本机负载样例 | 同一集成脚本启动 `tests/monitor/load/runner.mjs`：100 个不同合成 viewer 同时读取请求列表，100/100 成功；约 1,657 reads/s，P50/P95/P99 为 50/58/58 ms，CPU 10 核，测试进程 RSS 从约 12.1 MiB 到约 51.6 MiB。只测一次短时只读 burst；阈值未定，不代表持续并发、Bot 混合负载或生产容量通过。 |
| 浏览器工作台检查 | 内置浏览器打开 `http://127.0.0.1:5173/`，以合成管理员登录；检查规则/采集器页显示已审核版本的启用入口，实际启用一条合成规则；事件页查看到 RISK 结论、版本、证据、工单和已送达通知。完整流程由 E2E API 脚本验证，尚未逐步在浏览器里完成全部路径。 |
| OpenMausBot 许可 | 核心仓库许可为 Apache-2.0；`enterprise/` 是单独许可目录。本项目当前没有依赖该目录。 |

## 明确限制和未验证项

- Worker 已支持通过完整配置调用 OpenMausBot，POST 前持久化 `SUBMITTING`，并执行严格 JSON 合同解析、每 Bot 全局滚动窗口限流及中断恢复。本轮只连接 loopback mock；真实 OpenMausBot Bot ID/API key 未配置，不能声称真实 Bot 实例接入或真实 AI 研判完成。
- 未发起真实模型调用；E2E 的判断由合成规则样本和 mock Bot 生成，不能用于模型准确率结论。用户提供的 DeepSeek key 未写入文件、日志或提交。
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
