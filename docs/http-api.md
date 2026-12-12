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

## 规则和来源合同

规则版本只允许数据型检查项，不接受脚本或可执行代码。单条件检查可用 `field`、`operator`、`value`、`outcome` 和可选 `reason`；组合条件使用 `allOf`，要求列表中的每个条件都成立：

```json
{
  "objectType": "release",
  "checks": [
    {
      "id": "merged-but-not-in-candidate",
      "allOf": [
        { "field": "release.inScope", "operator": "equals", "value": true },
        { "field": "commit.merged", "operator": "equals", "value": true },
        { "field": "candidate.association", "operator": "equals", "value": "release-42" },
        { "field": "candidate.included", "operator": "equals", "value": false }
      ],
      "outcome": "RISK",
      "reason": "应发范围内已合并的提交未进入候选版本。"
    }
  ],
  "defaultOutcome": "UNKNOWN"
}
```

字段缺失、关联含糊或检查项无效保持 `UNKNOWN`。如规则需要“没有命中风险即 PASS”，须在经审核的规则版本中显式设置 `defaultOutcome: "PASS"`。运行时记录本次检查实际读取的字段及缺失/歧义标记，并关联证据与规则版本。

`SourceAdapter` 的内存合成实现仅服务隔离测试。它校验来源范围、新鲜度和稳定事件 ID，并使用有上限的分页游标；重复轮询同一源事件不重复建任务。Worker 将每页事件、评估任务和游标保存在同一 PostgreSQL 事务中；本地集成测试验证使用新数据库会话从已提交游标继续读取，并在轮询子进程被 SIGKILL 后由新进程重新领取到期任务、续采和完成。测试调用生产 `claimJobs` / `completeJob` 仓储操作及轮询函数，没有启动常驻 Worker 主循环。企业源授权、回填语义和真实数据新鲜度仍未验证。当前 Worker 只读取 `fixture://` 能力，未配置的真实来源返回 `UNKNOWN`；fixture 不能证明企业数据源可用。
