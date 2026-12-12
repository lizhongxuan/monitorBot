# HTTP API 合同（首版）

`/api/monitor` 是本项目接口，不属于 OpenMausBot。所有身份来自服务端验证的会话；客户端不得提交 `userId`、组织或授权范围作为身份依据。所有读取和写入按组织/项目范围校验。JSON 错误使用 `{ "error": { "code", "message", "requestId" } }`。

异步操作仅在持久化后返回 `202 { operationId, status: "QUEUED" }`。重复的 `requestId` 且内容一致返回原资源；相同 ID 不同内容返回 `409`。状态未知不得显示成功。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/monitor/session` | 返回后端验证的操作者、角色和可见组织；未配置可信身份时拒绝。 |
| GET/POST | `/api/monitor/requests` | 查询/登记需求。写入接受 `requestId`、描述、对象、范围、时间窗口及期望风险/时效。 |
| GET | `/api/monitor/requests/:id` | 获取需求、试跑状态和关联缺口。 |
| POST | `/api/monitor/requests/:id/trials` | 使用获准的能力/样本试跑，持久化 operation。 |
| GET | `/api/monitor/operations/:id` | 查 `QUEUED/RUNNING/SUBMITTING/WAITING_APPROVAL/SUBMIT_UNKNOWN/DONE/FAILED`。 |
| GET/POST/PATCH | `/api/monitor/capabilities` | 查阅或管理员维护能力目录；凭证只保存引用。 |
| GET | `/api/monitor/gaps` | 查阅缺口。 |
| POST | `/api/monitor/gaps/:id/rechecks` | 以原身份和范围复检，结果持久化。 |
| GET/POST | `/api/monitor/rules` | 查询或创建规则草稿。 |
| POST | `/api/monitor/rules/:id/versions` | 创建不可变规则版本，需 `expectedVersion`。 |
| POST | `/api/monitor/rules/:id/versions/:version/reviews` | 管理员单独批准/退回规则版本。 |
| POST | `/api/monitor/rules/:id/actions` | 启用/暂停/回退到已审核且可用版本。 |
| GET/POST | `/api/monitor/collectors` | 查询或创建采集器草稿。 |
| POST | `/api/monitor/collectors/:id/versions` | 创建不可变采集器版本。 |
| POST | `/api/monitor/collectors/:id/versions/:version/reviews` | 管理员审核采集器版本。 |
| POST | `/api/monitor/collectors/:id/actions` | 启用、暂停或回退。 |
| POST | `/api/monitor/sources/:id/events` | 验证来源后接收事件；按来源和事件 ID 去重。 |
| GET | `/api/monitor/events` | 查询事件及可见告警。 |
| GET | `/api/monitor/events/:id` | 查看工单、结论、证据、通知和时间线。 |
| POST | `/api/monitor/events/:id/actions` | 记录复核、处置、静默、恢复和原因。 |
| GET | `/api/monitor/health` | 返回当前操作者可见的采集、积压、Bot、处理和送达健康。 |
| GET | `/api/monitor/notifications` | 查询站内通知及送达状态。 |

普通用户具体操作和企业角色映射尚待确认。当前本地 fixture 会明确标记为合成身份；不得将该模式用于生产。
