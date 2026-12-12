# 企业监控 Bot

独立的内部监控服务项目。当前只实现本地隔离演示；真实身份源、业务数据源、通知通道和生产环境尚未接入。

## 本地开发

- Node.js 26 LTS
- PostgreSQL 18
- 启动仅绑定本机端口的 PostgreSQL 测试实例：
  `docker run --rm --name monitorbot-pg18 -e POSTGRES_USER=monitor -e POSTGRES_PASSWORD=monitor -e POSTGRES_DB=monitorbot -p 127.0.0.1:55432:5432 postgres:18-alpine`
- 复制 `.env.example` 为本机 `.env`，填入本机数据库地址和随机会话密钥。不要提交 `.env`。
- `npm install`
- `npm run db:migrate`
- `npm run dev` 启动 API
- 另一终端运行 `npm run dev:web` 启动工作台
- 需要后台任务时再开一个终端运行 `npm run worker`
- 生产前端构建后，可用 `npm run start` 启动 API 并托管 `dist/web`
- `npm run e2e:openmausbot-smoke` 会在 loopback 启动 API、Worker 和合成 Bot，执行全流程 E2E、Bot 提交/恢复检查及 100 个合成只读身份的并发读取；不需要先手工启动服务。
- 单独运行 `npm run e2e:smoke` 或 `npm run load:smoke` 时，需要先启动本地 API 和 Worker；两者都只允许 loopback 地址。
- 有 `.env` 和隔离 PostgreSQL 时，`npm test` 运行包含 PostgreSQL 的全部集成测试；`npm run build` 进行类型检查和生产前端构建。

API 和 Worker 使用同一套 PostgreSQL 持久状态，可独立启动。Vite 开发服务只代理到 loopback API；生产构建由 API 静态托管。

## 重要边界

- 本地 fixture 仅使用合成用户、样本与通知。
- OpenMausBot 客户端已接入 Worker：完整配置 Bot URL、Bot ID、API key 后执行受限研判。loopback mock 已验证提交前持久化、限流、线程查询、审批、坏 JSON、丢回执及 Worker 重启恢复；没有配置真实 Bot 凭证，也没有连接真实实例或调用真实模型。不修改底座源代码，不配置 `Acts as me`。
- 尚未配置企业 OIDC 时，不创建可用于生产的登录路径。
- AI 输出只能形成待审核草稿；不能生成或执行任意代码，也不能自行扩大数据权限。
- 事件、判断、证据、通知和操作状态都应保留来源与版本。外部回执未知时显示未知，不盲目重试。
- 未配置 Bot 凭证时，仅开发态 loopback fixture 使用确定性规则评估；生产模式会拒绝启动。企业 OIDC、真实数据源/通知和真实 OpenMausBot Bot ID/API key 尚未配置。

## 文档

- [重新设计方案](企业监控Bot设计方案-落地补充.md)
- [实施任务与验证状态](企业监控Bot实施任务todo清单文档.md)
- [本地 API 约定](docs/http-api.md)
- [隔离验证记录](docs/verification.md)
