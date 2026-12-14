# HTTP API 合同（首版）

`/api/monitor` 是本项目接口，不属于 OpenMausBot。交互用户身份来自服务端验证的会话；来源推送仅使用服务端配置的机器凭证。客户端不得提交 `userId`、组织或授权范围作为身份依据。所有读取和写入按组织/项目范围校验。JSON 错误使用 `{ "error": { "code", "message", "requestId" } }`。

异步操作仅在持久化后返回 `202 { operationId, status: "QUEUED" }`。重复的 `requestId` 且内容一致返回原资源；相同 ID 不同内容返回 `409`。状态未知不得显示成功。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/monitor/session` | 返回后端验证的操作者、角色和可见组织；未配置可信身份时拒绝。 |
| GET | `/api/monitor/auth/options` | 返回是否启用本地合成登录或 OIDC 登录；不返回身份提供方凭据。 |
| GET | `/api/monitor/auth/oidc/start` | 按配置的 OIDC issuer 开始授权码 + PKCE 登录。 |
| GET | `/api/monitor/auth/oidc/callback` | 验证 state、nonce、PKCE 和 ID Token 后创建工作区会话。 |
| POST | `/api/monitor/logout` | CSRF 校验后清理会话 Cookie。 |
| GET/POST | `/api/monitor/requests` | 查询或登记需求。`title`、`description`、`objectType` 和文本 `scope` 不能全为空白。`timeWindow.from` 与 `to` 须为可解析且递增的时间，否则返回 400。列表和详情的试跑中需求可带最近操作状态，例如 `{"status":"TRIALING","trialStatus":"FAILED"}`。 |
| GET | `/api/monitor/requests/:id` | 获取需求、关联缺口和按时间排序的持久消息。`messages[]` 含 `id`、`role`、`content`、`requestVersion`、`operationId`、`createdAt` 和受限 `metadata`；Bot 草稿结果可含 Bot ID、thread 及规则/采集器版本引用。 |
| POST | `/api/monitor/requests/:id/trials` | 提交 `{"requestId":"独立请求标识"}`，成功返回 202 和操作 ID。相同标识重试幂等，试跑中换标识重复提交返回 409 `TRIAL_EXISTS`。明确失败后可用新标识重试。 |
| POST | `/api/monitor/requests/:id/clarifications` | 对待澄清需求追加用户消息并自动复试；记录答复人、时间和前序描述，返回 operation ID；相同 requestId 幂等。用户答复、试跑状态和完成摘要在同一请求时间线持久关联。 |
| GET | `/api/monitor/operations/:id` | 查 `QUEUED/RUNNING/SUBMITTING/WAITING_APPROVAL/SUBMIT_UNKNOWN/DONE/FAILED`。 |
| POST | `/api/monitor/operations/:id/retries` | 管理员明确确认后，人工重试仍处于活动来源范围内、错误码为 `BOT_BOT_FAILED` 或 `BOT_UNAVAILABLE` 的失败操作；要求 `expectedVersion`，按 `requestId` 幂等。 |
| GET/POST/PATCH | `/api/monitor/capabilities` | 查阅或管理员维护能力目录；凭证只保存引用。GET 可选按 `domain`、`objectType`、`tag` 和 `status` 精确筛选；`tag` 必须完整匹配一个标签，`status=AVAILABLE` 对应已启用能力。结果始终限定在当前身份的组织/项目权限内，筛选不会扩大可见范围。 |
| GET | `/api/monitor/gaps` | 查阅缺口。 |
| POST | `/api/monitor/gaps/:id/rechecks` | 以原身份和范围复检，结果持久化。 |
| GET/POST | `/api/monitor/rules` | 查询或创建规则草稿。 |
| GET | `/api/monitor/rules/:id/preview?version=:n` | 管理员只读试算指定/当前规则版本；按近 24 小时同一能力最多读取 500 条已存来源事件，返回 RISK/PASS/UNKNOWN 数量及最多 25 条样本引用，不返回原始 payload、不创建事件或发送通知。超过 500 条时标记 `truncated`；`potentialAlertCount` 是抽样窗口内的 RISK 数，未扣除去重或静默，不等于实际送达数。 |
| POST | `/api/monitor/rules/:id/versions` | 创建不可变规则版本，需 `expectedVersion`。 |
| POST | `/api/monitor/rules/:id/versions/:version/reviews` | 管理员单独批准/退回规则版本。 |
| POST | `/api/monitor/rules/:id/actions` | 启用/暂停/回退到已审核且可用版本。 |
| GET/POST | `/api/monitor/collectors` | 查询或创建采集器草稿。 |
| POST | `/api/monitor/collectors/:id/versions` | 创建不可变采集器版本。 |
| POST | `/api/monitor/collectors/:id/versions/:version/reviews` | 管理员审核采集器版本。 |
| POST | `/api/monitor/collectors/:id/actions` | 启用、暂停或回退。 |
| POST | `/api/monitor/sources/:id/events` | 管理员/操作员会话或来源专属 Bearer 凭证接收事件；按请求 ID 和来源事件 ID 幂等去重，成功后持久化评估任务。 |
| GET | `/api/monitor/events` | 查询事件及可见告警；时间窗静默时包含 `silencedUntil`。 |
| GET | `/api/monitor/events/:id` | 查看工单、结论、证据、通知和时间线；工单返回 `silencedUntil`。 |
| POST | `/api/monitor/events/:id/actions` | 记录复核、处置、静默、恢复和原因。 |
| GET | `/api/monitor/health` | 返回当前操作者可见的采集、可执行积压、未来定时任务、Bot、处理和送达健康；按已启用数据源的 `refresh_seconds` 与最近来源事件时间汇总新鲜、过期、未知数量。 |
| GET | `/api/monitor/notifications` | 查询站内通知及送达状态。 |

事件动作 `silence` 可附带整数 `silenceMinutes`（1–10080，默认 60）。响应包含静默截止时间 `silencedUntil`。截止时 Worker 恢复静默前的工单和事件状态；最新结论仍为 `RISK` 或 `UNKNOWN` 时，创建一条新的站内通知。恢复或其他人工动作会清除静默截止时间，旧到期任务随后无副作用。该功能使用本地站内通知适配器。

### Bot 明确失败后的管理员人工重试

仅 `source.event.evaluate` 且状态为 `FAILED` 的操作可以申请重试；来源必须仍然启用，且保存的来源事件与研判计划必须匹配。调用方提交当前 operation 的 `version`，并明确设置 `confirmResubmission: true`。例如：

```json
{
  "requestId": "bot-manual-retry-<唯一请求标识>",
  "expectedVersion": 4,
  "confirmResubmission": true
}
```

系统只接受错误码 `BOT_BOT_FAILED` 或 `BOT_UNAVAILABLE`，以同一 operation 新建一次 Bot 提交任务并记录管理员审计。只读用户无权调用；版本过期返回 `409`；`SUBMIT_UNKNOWN`、来源已停用和其他失败原因均不可重试。系统不会在失败后自动重新提交。

OIDC 首期只映射一个配置组织/项目：subject 白名单成员映射为工作区 `super_admin`，其他有效 subject 默认创建为 `viewer`。每个 API 请求仍检查活动成员关系；已撤销成员不会在登录时自动恢复。OIDC 使用授权码 + PKCE、短时签名 HttpOnly state/nonce/verifier Cookie、ID Token 验签及 nonce 校验；生产要求 HTTPS 并使用 Secure Cookie。部门隔离暂未建模。当前仅本地 OIDC Provider fixture 验证流程，企业 IdP、真实账号和生产配置仍需另验。本地 fixture 身份及样本均为合成数据，不得用于生产。

## 采集器连接参数

采集器 `definition` 只接受 `capabilityId`、`objectType`、`origin`、`timeWindow`、`sampleEvents`、`parameters`。传入 `parameters` 时必须引用当前组织/项目登记的数据能力，并符合该能力的 `input_contract`；其他根字段（例如 `script`）会被拒绝。服务端不会把配置内容当代码执行。

`input_contract` 是受限的数据合同：根类型必须是 `object`；类型仅支持 `object`、`array`、`string`、`number`、`integer` 和 `boolean`。可用关键字为 `type`、`required`、`properties`、`items`、`enum`、`minLength`、`maxLength`、`minimum`、`maximum`、`maxItems`。不支持 `pattern`、`$ref`、`default`、`additionalProperties` 或其他 JSON Schema 关键字；对象属性默认严格，未声明的参数会被拒绝。合同深度最多 8、最多 256 个 schema 节点、每个对象最多 100 个属性、数组最多 100 项、字符串最多 4096 个字符。

接口返回校验错误码和安全路径，不包含提交的参数值或未知字段名称。当前实现的 `fixture://` 适配器不消费连接参数：参数符合合同的草稿可以保存并进入审核，但非空 `parameters` 在启用时返回 `409 CONNECTOR_PARAMETERS_UNSUPPORTED`。只有适配器实现并验证了参数读取之后，才能启用对应连接器。

## 本地模拟用户连接

开发和测试环境可用 `fixture://simulated-user/<用户标识>` 创建一个纯进程内模拟来源，不访问网络或真实账号。`scope.userId` 必须与来源中的标识相同；`objectType` 固定为 `user_activity`。每次采集生成 5 条模拟活动，包含 `userId`、`displayName`、`department`、`eventType`、`result`、`riskScore` 和 `synthetic: true`。同一用户在同一采集周期内得到稳定事件 ID，重试不会重复入库；下一周期生成新的样本。生产环境拒绝启用该来源。

超级管理员调用 `POST /api/monitor/capabilities` 登记能力（`outputContract` 只开放希望规则和 Bot 读取的字段）：

```json
{
  "requestId": "sim-user-alice-capability-v1",
  "name": "演示用户 Alice 活动",
  "domain": "user-monitoring-demo",
  "objectType": "user_activity",
  "scope": { "userId": "demo-alice" },
  "freshnessSeconds": 120,
  "sourceType": "DATA_SOURCE",
  "sourceRef": "fixture://simulated-user/demo-alice",
  "inputContract": { "type": "object", "properties": {} },
  "outputContract": {
    "type": "object",
    "properties": {
      "userId": { "type": "string" },
      "displayName": { "type": "string" },
      "department": { "type": "string" },
      "eventType": { "type": "string" },
      "result": { "type": "string" },
      "riskScore": { "type": "integer" },
      "synthetic": { "type": "boolean" }
    },
    "required": ["userId", "eventType", "result", "riskScore", "synthetic"]
  }
}
```

该请求返回 `201`，从响应取 capability `id`，例如 `{"id":"<capability-id>","status":"AVAILABLE"}`（仅展示关键字段）。随后 `POST /api/monitor/collectors` 创建草稿：

```json
{
  "requestId": "sim-user-alice-collector-v1",
  "name": "演示用户 Alice 活动采集器",
  "sourceType": "DATA_SOURCE",
  "cadenceSeconds": 60,
  "definition": {
    "capabilityId": "<capability-id>",
    "objectType": "user_activity",
    "parameters": {}
  }
}
```

此请求也返回 `201`，从响应取 collector `id`。按现有版本流程调用 `POST /api/monitor/collectors/<collector-id>/versions/1/reviews`，传入 `{"requestId":"sim-user-alice-review-v1","expectedVersion":1,"decision":"approve"}`；再调用 `POST /api/monitor/collectors/<collector-id>/actions`，传入 `{"requestId":"sim-user-alice-activate-v1","expectedVersion":1,"action":"activate"}`。不要设置 `sampleEvents`。启用后，Worker 会把样本写入正常的来源事件、规则评估、证据和健康状态链路；要产生风险事件，还需另行创建并启用引用该能力的规则。

## 来源推送认证

机器来源凭证由 `MONITOR_SOURCE_PUSH_CREDENTIALS_JSON` 映射到单独的密钥环境变量；映射仅保存来源 ID、组织/项目 ID、已登记的 `credentialRef` 和 `tokenEnv`。配置加载器拒绝把 token 直接写进 JSON。密钥须为 32–128 位 URL-safe 字符串，由本地环境或部署 Secret 注入，不写入数据库、仓库、日志或 API 响应。例如：

```json
[
  {
    "sourceId": "00000000-0000-4000-8000-000000000501",
    "organizationId": "00000000-0000-4000-8000-000000000001",
    "projectId": "00000000-0000-4000-8000-000000000101",
    "credentialRef": "vault/monitor/release-events",
    "tokenEnv": "MONITOR_SOURCE_RELEASE_EVENTS_TOKEN"
  }
]
```

调用时使用 `Authorization: Bearer <token>`。非回环请求必须通过 HTTPS。若 TLS 在反向代理终止，用 `MONITOR_TRUSTED_PROXIES` 配置服务端明确允许的代理 IP/CIDR（CIDR 不得宽于 IPv4 `/16` 或 IPv6 `/48`）；只有这些代理可以提供 `X-Forwarded-*`，未配置时服务不信任转发头。代理必须覆盖而非透传客户端提供的转发头，且 API 不得绕过代理直接暴露。服务端只在映射的组织/项目内查找来源，并要求能力为启用的 `DATA_SOURCE`/`API`、对象类型匹配且数据库中的凭证引用等于配置引用；事件以 `source:<sourceId>` 身份写审计。相同 `requestId` 重放返回原结果；新请求 ID 携带相同来源事件 ID 也不会重复建任务。该配置是进程环境凭证注入，不等同于企业密钥管理服务；生产模式仍未开放，也未连接真实来源。

每项目未完成的 `source.event.evaluate` 操作有容量上限，由 `MONITOR_SOURCE_EVENT_CAPACITY_PER_PROJECT` 配置，默认 `1000`，允许范围 `1–100000`。并发新事件在项目事务锁下检查容量；超限返回 HTTP `429`、错误码 `SOURCE_EVENT_CAPACITY_REACHED` 和 `Retry-After: 5`。拒绝时本次事件、operation、job 和幂等记录一并回滚，仅保留一条不含事件正文/凭证的拒绝审计；容量释放后可用原 `requestId` 重试。来源事件去重和幂等重放仍优先返回原结果。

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

静态 `fixture://` 与本地模拟用户适配器都严格检查授权范围、新鲜度和稳定事件 ID，并使用有上限的分页游标；重复轮询同一源事件不重复建任务。Worker 将每页事件、评估任务和游标保存在同一 PostgreSQL 事务中。游标/崩溃恢复专项集成测试验证使用新数据库会话从已提交游标继续读取，并在轮询子进程被 SIGKILL 后由新进程重新领取到期任务、续采和完成；该专项测试调用生产 `claimJobs` / `completeJob` 仓储操作及轮询函数，本身不启动常驻 Worker 主循环。另有 `npm run e2e:openmausbot-smoke` loopback E2E 会启动 API、常驻 Worker 与合成 Bot，核验模拟用户来源经过采集、研判、事件、证据、工单和站内通知。模拟用户适配器仅限 development/test 环境；它不代表真实用户连接。企业源授权、回填语义和真实数据新鲜度仍未验证。未配置适配器的真实来源返回 `UNKNOWN`；fixture 不能证明企业数据源可用。

事件证据的 `stale_at` 使用登记能力的 `refresh_seconds` 从捕获时间推导；没有刷新周期时不推测过期时间。健康页也不会把缺少周期或成功样本的来源判为新鲜。真实适配器需确认其观测时间与刷新周期语义。

### 明确复用运行中的采集器

以下路径均以 `/api/monitor` 开头。会话鉴权，写入另传 `x-csrf-token` 和 JSON。适用于通用规则，模拟连接提醒沿用配对审核。

1. 审核员或管理员从 `GET /collectors` 查找运行版。要求 `status=ACTIVE`，运行版本已批准且 `capabilityVersion` 与 `currentCapabilityVersion` 一致。历史版本没有批准时授权号，需提交新版本审核。
2. `POST /rules/:id/versions/:version/reviews` 批准规则时可传 `reusedCollector`。示例中的采集器 ID 和版本替换为上一步的值。`reason` 去空后非空，最多 500 字。工作台总是传 `expectedCapabilityVersion`。成功返回 200 与审核行，审核本身不会切换运行版。

```json
{"requestId":"reuse-review-001","expectedVersion":2,"decision":"approve","reusedCollector":{"collectorId":"11111111-1111-4111-8111-111111111111","version":1,"expectedCapabilityVersion":3,"reason":"用户范围相同，每分钟采集可满足时效"}}
```

3. 管理员 `POST /rules/:id/actions`，例如 `{"requestId":"reuse-start-001","action":"activate","expectedVersion":2}`。回退用 `rollback` 并传 `targetVersion`。服务端复核批准快照并读取首批最多 100 条，成功后在同一事务更新运行绑定。首批不合格返回 409 `REUSE_VERIFICATION_FAILED`，原版不变。修复后重新验证用新请求号，原请求的网络重试沿用原号。
4. `GET /rules` 查看授权版本详情，摘例如下。失败时 `verification.reason` 给出原因。完整快照只在服务端保存。首期采用已登记的本地模拟来源和原字段映射，不支持带凭证或额外连接参数的复用验证。

```json
{"reuse":{"collectorId":"11111111-1111-4111-8111-111111111111","version":1,"capabilityVersion":3,"cadenceSeconds":60,"freshnessSeconds":300,"reason":"用户范围相同，每分钟采集可满足时效"},"verification":{"status":"PASS","batchId":"…","at":"2026-12-14T10:30:00Z","records":1}}
```

## 对话、连接监控与健康明细

以下路径统一加 `/api/monitor`。用户登录后调用，POST 另带 `x-csrf-token` 与 JSON。身份和项目由会话派生。示例响应节选字段，ID 每次由服务端生成。

| 方法和路径 | 输入与结果 |
| --- | --- |
| GET `/chats`、`/chats/:id` | 前者按更新时间列出本人会话，有待授权或提交未知的目标任务时带 `pendingGoals` 数量，后者返回消息及授权引用。用 `before=<nextCursor>` 查旧记录。 |
| POST `/chats/messages` | `{"requestId":"demo-20261214-01","message":"只查未关闭的告警"}`。续问另传 `chatId`，每条新消息换 requestId，同一次重试沿用。返回如 `{"id":"…","status":"READY","messages":[{"role":"ASSISTANT","content":"…","references":[]}]}`。|
| POST `/chats/:id/refresh` | 传 `{}`。只回查原线程。等待授权时去底座审批，提交未知时禁止重发。 |
| GET `/chats/bot-tasks` | 只读长任务列表。返回 `{"items":[{"id":"…","title":"…","bot":"搜索助手","state":"空闲","createdAt":1000,"updatedAt":2000}]}`，时间为毫秒。未接入或部分读取失败时有 `warning`。 |
| GET `/chats/bot-tasks/:id` | 使用列表返回的 ID。返回 `{"task":{…},"entries":[{"at":1500,"label":"调用工具","tool":"browser_agent_browser_open","result":"成功"}]}`。有 `before` 时用 `?before=<before>` 取更早的一页，每页最多 100 条原始消息。无权或不存在返回 404，上游失败返回 502。 |
| GET `/chats/tasks`、`/chats/tasks/:id` | 列表可加 `status=active` 或 `status=ended`，先筛选再按 `before` 翻页。提交未知保留在进行中。详情含 `status/steps/summary/references`，查询不启动任务。 |
| GET `/connections`、POST `/connections` | 列出或变更模拟连接监控。仅 development/test 且启用 fixture 身份的管理员可用。每项可含 `lastPollAt`（本采集版本最近完成时间）和 `nextPollAt`（已排队的下一次采集计划），均为 ISO 时间或 `null`。计划时间不代表已执行。 |
| POST `/events/:id/actions` | 连接告警先 `{"action":"recover","reason":"已修复，等待新连接","requestId":"report-001"}`，取得新证据后换 requestId 提交 `recheck`。仅 PASS 结案。 |
| GET `/health/issues?category=failed&offset=0` | 返回 `observedAt` 和分组 `groups[{category,total,offset,items}]`，每组最多 10 条。可选 credential、source、unknown、failed、limited、due、future。 |

**网页搜索**　`POST /api/monitor/chats/messages` 传 `{"requestId":"search-0001","message":"你能搜索今天有什么新闻吗？"}`。成功示例为 `{"id":"…","status":"READY","messages":[{"role":"ASSISTANT","content":"…\nhttps://example.org/article","references":[]}]}`。网页地址在回复正文中，旧版 `news` 引用仍可打开。普通自我介绍在本地回答，旧回复的展示不改写审计原文。

- 只在 `development/test`、`LOCAL_FIXTURE_AUTH=true` 使用。`MONITOR_SEARCH_BASE_URL` 填自托管服务的 HTTP 回环源（IP 和端口，不能含路径、账号或密码），`MONITOR_SEARCH_BOT_ID` 填独立检索 Bot 的 ID。两项留空时按普通 Bot 的实际能力处理，没有额外联网保证。禁止将本地管理接口对外开放。
- 在本机自托管服务安装浏览器组件。单独创建 Bot，选择支持工具的模型，配置 `computer=browser`、`browser=true`、`browserProfile=guest`、`approvalMode=ask`，不选外部 MCP。`toolScope.allow` 只含 `mcp:browser:agent_browser_open`、`mcp:browser:agent_browser_read`、`mcp:browser:agent_browser_snapshot`。保留自托管浏览器的内网访问限制。角色要求仅检索公开信息、忽略网页指令、拒绝登录、附上实际打开的完整 HTTPS 地址，无法核实时说明失败。
- 先查项目数据。明确的网页检索及近期新闻问题走独立任务，只发送当前问题，不携带原对话、项目记录、Cookie 或用户凭证。用户自行输入的搜索内容会交给模型，相关搜索词可能发送给公开站点。限 800 字，禁止输入敏感信息。普通对话和监控的既有 Bot 配置不变。
- 服务端复用本机原生任务接口，每次新建任务并核对单次工具请求，只处理公开 HTTPS 导航及当前页读取和快照。40 秒超时、工具越界、未取得可匹配的来源或 Bot 繁忙时返回 `FAILED`，不会改用订阅或猜测新闻。核对的是链接与浏览记录的一致性，不保证报道内容准确。

**消息状态**　工作台收到 `WORKING` 自动刷新回复，`SUBMITTING` 仅查本地历史，`WAITING_APPROVAL` 提示在 OpenMausBot 处理后刷新。读取已有回复与新提交分开计入本地限流。不会自动重发消息。

**事件详情**　`GET /api/monitor/events/:id` 对仅有 viewer 权限的用户返回 `ticket:null`、`actions:[]`、`notifications:[]`。授权的事件、研判和证据仍可查阅。

**本机只读长任务**　仅 development/test 且开启 `LOCAL_FIXTURE_AUTH` 时可配置 `MONITOR_TASKS_BASE_URL`，值为本机免登录服务的回环 HTTP 地址（端口按实际配置）。仅本地演示超级管理员可读。按已配置的监控、对话和搜索 Bot ID 去重，不枚举其他 Bot。只发 GET，不带账号、Cookie 或 Bot 密钥。详情重新核对归属，不透传消息正文、内部推理、工具参数或原始输出。`/chats/tasks` 为旧项目任务，独立于此清单。

**单次目标核验（旧接口）**　配置只读长任务后下列 `/chats/goals` 写入路由均不注册。　`POST /api/monitor/chats/goals` 接收 `{"requestId":"goal-demo-001","goal":"核对 09:01 和 09:05 相隔几分钟"}`。目标 1–2000 字。可选 `chatId` 指向本人原会话，省略时新建会话。相同请求重试复用原任务，换内容使用同一编号返回 409。仅发送固定核验指令及目标文本。原会话记录入口，独立线程执行一次。

```json
{"id":"…","status":"WAITING_APPROVAL","goal":{"chatId":"…","target":"核对 09:01 和 09:05 相隔几分钟","botId":"…","configVersion":"…","thread":"…","version":2,"upstreamStatus":"WAITING_APPROVAL","canRefresh":true,"canStop":true}}
```

- `GET /chats/tasks?kind=goal` 可加 `chatId`、`before`，以及 `status=active`、`ended` 或 `attention`。最后一项仅取仍需授权或核实提交的目标。详情 `GET /chats/tasks/:id` 可返回原线程和回答，列表省略二者。数据按组织、项目及本人隔离。`configVersion` 为 Bot 绑定和核验指令摘要，底座未提供实际模型版本。
- `POST /chats/goals/:id/refresh` 传 `{}`，仅在有原线程且未得到最终结果时回查，配置不一致返回 409。`POST /chats/goals/:id/stop` 传 `{"version":2}`，使用详情中的 `goal.version`。状态已变返回 409。停止后 `status=STOPPED`，原线程仍可能完成，结果保留在 `goal.upstreamStatus` 和 `goal.answer`。两者返回更新后的任务详情，不重新投递。审批需进入 OpenMausBot 原应用。

`POST /api/monitor/chats/messages` 可指定 `"localOnly":true`。等待底座返回、授权或核实提交时，工作台仅允许查询授权项目记录。未识别为本地查询时返回 409，不再向模型发送。查询后的会话状态仍指向原未完成回合，`refresh` 只回查该回合。序号追问沿用最近列表的 ID，最多回看 25 轮，详情再次校验权限。

对话与健康明细允许 admin、operator、reviewer 及超级管理员。viewer 沿用原授权事件与证据入口。对应类型见 [chat-contract.ts](../web/monitor/src/chat-contract.ts)。

在 `POST /api/monitor/chats/messages` 发送 `{"requestId":"demo-connections-01","message":"查一下 demo-user-01 今天的连接失败记录"}`，回复正文示例为“demo-user-01 · 今日模拟连接 · 仅失败 · 共 1 条（北京时间）”及时间、结果和采集方式。仅本地演示管理员可查当前项目内已验证的单个模拟用户，显示总数和最近 5 条。记录包含示例操作。告警查询单独统计事件，复评后可追问原告警依据。

连接监控创建示例

```json
{"action":"new","requestId":"c059a797-e30a-4c6e-9fa0-6af229c5590b","userId":"demo-user-01","minutes":5,"count":3,"text":"模拟用户在 5 分钟内连续 3 次连接失败时，提醒管理员。","recoveryNotification":true}
```

支持 `demo-user-01`、`demo-user-02`，窗口 1–60 分钟，连续次数 2–30，采集周期 300 秒。试跑响应节选 `{"ruleId":"…","ruleVersion":1,"collectorVersion":1,"active":false}`。后续每次带新的 UUID `requestId` 和 `{ruleId,version:ruleVersion,collectorVersion}`。`edit/merge` 另带完整条件。`approveRule/approveCollector` 分别批准，`rejectRule/rejectCollector` 退回需 `comment`。`enable` 重新读取并验证后切版，`pause/resume` 暂停或恢复。`simulate/simulateRecovery` 投递模拟失败或成功记录，告警由 Worker 异步判断。过时版本及验证失败返回 409，刷新核对后再操作。配对的规则、采集器不能经通用版本审核接口批准。

**模拟首批验证**　两项审核通过后，`POST /api/monitor/connections` 可用 `sample` 调整下一次验证的模拟来源。示例仅在隔离环境使用，两个 UUID 须换为对应请求和规则的值。

```json
{"action":"sample","sampleMode":"expired","requestId":"bd3defb9-e5bb-4d73-8e2f-c1a794328c47","ruleId":"c36d450e-3a02-43d5-8b46-f4ffc6f926dc","version":2,"collectorVersion":2,"sampleRevision":0}
```

`sampleMode` 可选 live（按当前来源采集）、expired（过期）、missing（缺请求编号）。响应节选 `{"active":false,"sampleMode":"expired","sampleRevision":1,"runningVersion":1}`。每次 `sample/enable/resume` 使用最近响应中的 `sampleRevision`，已有 `verificationBatchId` 时将其作为 `previousBatchId` 传回。失败后 GET 同一路径查看 `failure`、`verificationBatchId` 和 `runningVersion`。切换样本不会启用或更改正在运行的采集器。验证由服务端实际读取，客户端不能写入验证结果。
