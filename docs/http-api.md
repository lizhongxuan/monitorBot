# MonitorBot 本机 HTTP API

个人模式是默认入口。只接收本机回环访问，启动后自动建立个人记录。`GET /api/monitor/session` 不需要登录或 Cookie，返回 `{"actor":{"userId":"me","displayName":"我","roles":[],"authMode":"local"},"csrfToken":"<本次运行的校验值>","localSamples":false}`（节选）。网页写操作使用同源 JSON 请求并带 `x-csrf-token`；除 `/session` 本身外，读写都还要本机浏览器 cookie（见下文“本机写入门槛”）。由启动器启动（设了 `MONITOR_HOME`）时，校验值和 cookie 密钥存在 `MONITOR_HOME/browser-session.json`，重启后不变；否则服务重启后重新读取。`GET /api/monitor/auth/options` 两个登录开关均关闭，身份列表为空。不注册登录、切换身份或退出接口（下表 `fixture-login`、OIDC 和 `logout` 只在兼容环境注册）。

下表中的身份、成员、角色和 OIDC 说明仅适用于显式配置的兼容环境。个人模式始终使用服务器指定的本机数据范围，不接受客户端指定账号。外部来源的机器凭证独立处理。

异步操作仅在持久化后返回 `202 { operationId, status: "QUEUED" }`。重复的 `requestId` 且内容一致返回原资源；相同 ID 不同内容返回 `409`。状态未知不得显示成功。

| 方法 | 路径 | 行为 |
| --- | --- | --- |
| GET | `/api/monitor/session` | 个人模式直接返回本机使用者和请求校验值。 |
| GET | `/api/monitor/auth/options` | 返回是否启用本地合成登录或 OIDC 登录；不返回身份提供方凭据。 |
| POST | `/api/monitor/fixture-login` | 仅兼容环境、`localFixtureAuth` 开启且非 production：`{"identityId"}` 选一个合成身份登录；不可用时 404，身份无效 400 `INVALID_FIXTURE_IDENTITY`。 |
| GET | `/api/monitor/auth/oidc/start` | 按配置的 OIDC issuer 开始授权码 + PKCE 登录。 |
| GET | `/api/monitor/auth/oidc/callback` | 验证 state、nonce、PKCE 和 ID Token 后创建工作区会话。 |
| POST | `/api/monitor/logout` | CSRF 校验后清理会话 Cookie。 |
| GET/POST | `/api/monitor/requests` | 查询或登记需求。`title`、`description`、`objectType` 和文本 `scope` 不能全为空白。`timeWindow.from` 与 `to` 须为可解析且递增的时间，否则返回 400。列表和详情的试跑中需求可带最近操作状态，例如 `{"status":"TRIALING","trialStatus":"FAILED"}`。 |
| GET | `/api/monitor/requests/:id` | 获取需求、关联缺口和按时间排序的持久消息。`messages[]` 含 `id`、`role`、`content`、`requestVersion`、`operationId`、`createdAt` 和受限 `metadata`；Bot 草稿结果可含 Bot ID、thread 及规则/采集器版本引用。 |
| POST | `/api/monitor/requests/:id/trials` | 提交 `{"requestId":"独立请求标识"}`，成功返回 202 和操作 ID。相同标识重试幂等，试跑中换标识重复提交返回 409 `TRIAL_EXISTS`。明确失败后可用新标识重试。 |
| POST | `/api/monitor/requests/:id/clarifications` | 对待澄清需求追加用户消息并自动复试；记录答复人、时间和前序描述，返回 operation ID；相同 requestId 幂等。用户答复、试跑状态和完成摘要在同一请求时间线持久关联。 |
| GET | `/api/monitor/operations/:id` | 查 `QUEUED/RUNNING/SUBMITTING/WAITING_APPROVAL/SUBMIT_UNKNOWN/DONE/FAILED`。 |
| POST | `/api/monitor/operations/:id/retries` | 管理员明确确认后，人工重试仍处于活动来源范围内、错误码为 `BOT_BOT_FAILED` 或 `BOT_UNAVAILABLE` 的失败操作；要求 `expectedVersion`，按 `requestId` 幂等。 |
| GET/POST | `/api/monitor/capabilities` | 查阅或管理员（admin）登记能力目录；凭证只保存引用。没有 PATCH：同一 `sourceRef` 的 SKILL 能力再次 POST 即新建版本（返回 200），其他能力 POST 新建（201）。GET 可选按 `domain`、`objectType`、`tag` 和 `status`（`AVAILABLE`/`LIMITED`/`UNAVAILABLE`）精确筛选；`tag` 必须完整匹配一个标签，`status=AVAILABLE` 对应已启用能力。结果始终限定在当前身份的组织/项目权限内，筛选不会扩大可见范围。 |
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
| GET | `/api/monitor/events` | 查询最近 200 条事件及可见告警，含当前成员的查看状态 `viewed` 和事件版本 `version`。时间窗静默时包含 `silencedUntil`。管理员、操作员和审核员可见最近工单的 `ticketStatus`，无工单或无权查看时为 `null`。 |
| GET | `/api/monitor/events/:id` | 返回事件（含 `viewed` 和 `version`）、工单、结论、证据、通知和时间线。GET 不记录查看。 |
| POST | `/api/monitor/events/:id/view` | 主动打开详情后提交 `{"version":1}`（使用详情返回的版本），返回 `{"viewed":true}`。版本不匹配或事件不可见返回 409。按当前成员幂等记录已看到的触发次数，再次触发后恢复未查看。不会修改告警、工单或恢复判断。 |
| POST | `/api/monitor/events/:id/actions` | 记录复核、处置、静默、恢复和原因。 |
| GET | `/api/monitor/health` | 返回当前操作者可见的采集、可执行积压、未来定时任务、Bot、处理和送达健康；按已启用数据源的 `refresh_seconds` 与最近来源事件时间汇总新鲜、过期、未知数量。`metrics` 另含近 24 小时内更新的失败操作数 `failedOperations24h`、同期新建且未静默通知数 `notifications24h` 及其中已送达数 `deliveredNotifications24h`。 |
| GET | `/api/monitor/notifications` | 查询通知及送达状态。`channel` 仅返回“站内通知”或“其他通道”。`kind` 为通知类别：`RISK_ALERT`（风险告警）、`REVIEW_REMINDER`（人工复核提醒）、`RECOVERY`（恢复通知），由迁移 `076_notice_kind.sql` 落库，旧行按 summary 回填。 |
| GET | `/api/monitor/pending` | 待回复计数的唯一来源，返回 `PendingView`（见 `web/monitor/src/pending-contract.ts`）：`main`/`tasks`/`anomalies`/`monitors` 四分项，`total` 恒等于四项之和；`items[]` 每条 `{part,kind,id,title,taskId,updatedAt}`，`kind` 取 `task`/`ask`/`revoke`/`event`/`rule`/`collector`/`gap`/`plugin`/`source-off`。头部、进度面板、跳转按钮、任务页、异常页都读它。 |

`/api/monitor/health` 另含 `latency[]`，即「发现与送达时延」表的数据源：每条 `{eventId,title,mode,happenedAt,receivedAt,triggeredAt,judgedAt,deliveredAt,shownAt,occurToFindMs,findToNotifyMs,missing[]}`。`occurToFindMs` 为发生 → 发现、`findToNotifyMs` 为发现 → 通知；缺时间戳的阶段为 `null`，`missing[]` 写明原因（如来源没给发生时间、已静默没有送达、送达失败、还没送达）。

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

OIDC 首期只映射一个配置组织/项目：subject 白名单成员映射为工作区 `super_admin`，其他有效 subject 默认创建为 `viewer`。每个 API 请求仍检查活动成员关系；已撤销成员不会在登录时自动恢复。OIDC 使用授权码 + PKCE、短时签名 HttpOnly state/nonce/verifier Cookie、ID Token 验签及 nonce 校验；生产要求 HTTPS 并使用 Secure Cookie。部门隔离暂未建模（未开发：只按组织/项目隔离，没有部门维度）。当前仅本地 OIDC Provider fixture 验证流程，企业 IdP、真实账号和生产配置仍需另验。本地 fixture 身份及样本均为合成数据，不得用于生产。

## 采集器连接参数

采集器 `definition` 只接受 `capabilityId`、`objectType`、`origin`、`timeWindow`、`sampleEvents`、`parameters`。传入 `parameters` 时必须引用当前组织/项目登记的数据能力，并符合该能力的 `input_contract`；其他根字段（例如 `script`）会被拒绝。服务端不会把配置内容当代码执行。

`input_contract` 是受限的数据合同：根类型必须是 `object`；类型仅支持 `object`、`array`、`string`、`number`、`integer` 和 `boolean`。可用关键字为 `type`、`required`、`properties`、`items`、`enum`、`minLength`、`maxLength`、`minimum`、`maximum`、`maxItems`。不支持 `pattern`、`$ref`、`default`、`additionalProperties` 或其他 JSON Schema 关键字；对象属性默认严格，未声明的参数会被拒绝。合同深度最多 8、最多 256 个 schema 节点、每个对象最多 100 个属性、数组最多 100 项、字符串最多 4096 个字符。

接口返回校验错误码和安全路径，不包含提交的参数值或未知字段名称。当前实现的 `fixture://` 适配器不消费连接参数：参数符合合同的草稿可以保存并进入审核，但非空 `parameters` 在启用时返回 `409 CONNECTOR_PARAMETERS_UNSUPPORTED`。只有适配器实现并验证了参数读取之后，才能启用对应连接器（未开发：目前没有读取连接参数的适配器）。

## 本地模拟用户连接

开发和测试环境可用 `fixture://simulated-user/<用户标识>` 创建一个纯进程内模拟来源，不访问网络或真实账号。`scope.userId` 必须与来源中的标识相同；`objectType` 固定为 `user_activity`。每次采集生成 5 条模拟活动，包含 `userId`、`displayName`、`department`、`eventType`、`result`、`riskScore` 和 `synthetic: true`。同一用户在同一采集周期内得到稳定事件 ID，重试不会重复入库；下一周期生成新的样本。生产环境拒绝启用该来源。

调用 `POST /api/monitor/capabilities` 登记能力（`outputContract` 只开放希望规则和 Bot 读取的字段）：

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

也可一步建好能力和采集器草稿：`POST /api/monitor/simulated-user-collectors {"requestId","userId","cadenceSeconds"?}`（admin；`userId` 形如 `demo-alice`，周期 10–86400 秒，默认 60）。返回 201 `{capability:{id,name,objectType},collector:{id,name,status:"DRAFT",currentVersion:1},reviewRequired:true}`，之后同样走审核和启用。非 development/test 环境返回 409 `SIMULATED_SOURCE_NOT_AVAILABLE`。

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

调用时使用 `Authorization: Bearer <token>`。非回环请求必须通过 HTTPS。若 TLS 在反向代理终止，用 `MONITOR_TRUSTED_PROXIES` 配置服务端明确允许的代理 IP/CIDR（CIDR 不得宽于 IPv4 `/16` 或 IPv6 `/48`）；只有这些代理可以提供 `X-Forwarded-*`，未配置时服务不信任转发头。代理必须覆盖而非透传客户端提供的转发头，且 API 不得绕过代理直接暴露。服务端只在映射的组织/项目内查找来源，并要求能力为启用的 `DATA_SOURCE`/`API`、对象类型匹配且数据库中的凭证引用等于配置引用；事件以 `source:<sourceId>` 身份写审计。相同 `requestId` 重放返回原结果；新请求 ID 携带相同来源事件 ID 也不会重复建任务。该配置是进程环境凭证注入，不等同于企业密钥管理服务（未开发：没有接企业密钥管理）；生产模式仍未开放，也未连接真实来源。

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
4. `GET /rules` 查看授权版本详情，摘例如下。失败时 `verification.reason` 给出原因。完整快照只在服务端保存。首期采用已登记的本地模拟来源和原字段映射，不支持带凭证或额外连接参数的复用验证（未开发）。

```json
{"reuse":{"collectorId":"11111111-1111-4111-8111-111111111111","version":1,"capabilityVersion":3,"cadenceSeconds":60,"freshnessSeconds":300,"reason":"用户范围相同，每分钟采集可满足时效"},"verification":{"status":"PASS","batchId":"…","at":"2026-12-14T10:30:00Z","records":1}}
```

## 对话、连接监控与健康明细

以下路径统一加 `/api/monitor`。本机直接调用，POST 另带 `x-csrf-token` 与 JSON。身份和项目由会话派生。示例响应节选字段，ID 每次由服务端生成。

| 方法和路径 | 输入与结果 |
| --- | --- |
| GET `/chats/bots` | 返回已绑定的 `items`、允许绑定的 `candidates`、已连接的 `engines` 和本机配置入口 `settings`。未开放时仅返回空列表。`?refresh=1` 重新读取 Kiro 的模型列表并等待（最多约 45 秒）。 |
| POST `/chats/bots` | 新建传 `name,instanceId,model,intensity`，编辑加 `id`，绑定已有专用助手只传 `{"bind":"<id>"}`。不再接受 `browser`（未知字段 400）。返回保存的助手资料。 |
| GET `/chats/assistant-status` | `{service,mainBot,canCreate,services?,checkedAt}`：执行端是否在线、是否已有主 Bot；还没有主 Bot 时 `services` 为可选的模型服务数。 |
| POST `/chats/bots/main` | 可选 `{instanceId,model}`，确保主 Bot 存在，返回 `{state}`。未开放 403；执行端离线、没有可用模型或需要先选模型时 409。 |
| POST `/chats/bots/main/model` | `{instanceId,model,intensity}`，只改主 Bot 的模型和思考强度（Bot 设置）。还没有主 Bot、主 Bot 正忙、执行端没接受该强度或设置刚被改过时 409；模型不可用 400。审计 `bot.model`。 |
| GET `/chats/upstream?chat=<id>` 或 `?task=<id>` | 一个会话或任务背后的上游线程（安排、试跑、执行），`{items:[{id,bot,role,title,model?,live,updatedAt}],missing,warning?}`。两个参数必须且只能给一个（400）；执行端连不上 502。 |
| GET `/chats/upstream/:id` | 读取一个上游线程的记录，`before` 翻页（游标失效 400），不可见 404，执行端读不到 502。 |
| POST `/chats/pin` | 按项目和当前用户保存唯一置顶。传 `{"chatId":"<本人会话 UUID>"}` 更换，`{}` 确保首次默认选最近一条。已有主会话时告警固定归主会话：改到其他会话返回 409，`{}` 把置顶放回主会话。返回 `{"chatId":"<UUID>"}`，没有历史时为 `{"chatId":null}`。其他人的会话返回 404。 |
| GET `/chats`、`/chats/:id` | 前者每页 10 条，`pinned` 的本人会话排首位，其余按更新时间倒序，`nativeBot` 表示绑定的原生助手，有待授权或提交未知的目标任务时带 `pendingGoals` 数量，后者返回消息及授权引用。用 `before=<nextCursor>` 查旧记录。 |
| GET `/chats/:id/stream/:turn` | 普通本机模型对话处于 `WORKING` 且返回 `liveTurn` 时，以其值作 `:turn` 订阅 SSE。每条 `data` 是 JSON 字符串，包含截至当前的正文预览，直接替换上一帧。仅本人当前轮次可订阅。无可用流返回 204，会话不可见返回 404。断流继续读取历史，禁止因此重发消息。审核、失败和最终答复以会话记录为准。 |
| POST `/chats/messages` | `{"requestId":"demo-20261214-01","message":"只查未关闭的告警"}`。主会话可附 `eventId` 引用当前项目的异常，不能与附件或目标模式合用。用户消息返回 `quotedEvent: {id,title}` 供回看。续问另传 `chatId`，每条新消息换 requestId，同一次重试沿用。返回如 `{"id":"…","status":"READY","messages":[{"role":"ASSISTANT","content":"…","references":[]}]}`。|
| POST `/chats/:id/refresh` | 传 `{}`。只回查原线程。等待授权时去底座审批，提交未知时禁止重发。 |
| GET `/chats/bot-tasks` | 只读列表，按更新时间倒序。`items` 包含运行、线程、长目标和计划。接入缺失或部分读取失败时有 `warning`。 |
| GET `/chats/bot-tasks/:id` | 取列表中的完整 ID。可选 `node` 取自本次详情的 `nodes[].id`，默认读取主节点。用 `before` 读取同一节点的更早记录。无权或不存在返回 404，游标失效或跨节点返回 400，详情上游不可用返回 502。 |
| GET `/chats/tasks`、`/chats/tasks/:id` | 列表可加 `status=active` 或 `status=ended`，先筛选再按 `before` 翻页。提交未知保留在进行中。详情含 `status/steps/summary/references`，查询不启动任务。 |
| GET `/connections`、POST `/connections` | 列出或变更模拟连接监控。仅 development/test 且复用旧示例数据或启用测试身份时可用。每项可含 `lastPollAt`（本采集版本最近完成时间）和 `nextPollAt`（已排队的下一次采集计划），均为 ISO 时间或 `null`。计划时间不代表已执行。 |
| POST `/events/:id/actions` | 连接告警先 `{"action":"recover","reason":"已修复，等待新连接","requestId":"report-001"}`，取得新证据后换 requestId 提交 `recheck`。仅 PASS 结案。 |
| GET `/health/audit` | 仅管理员可查当前组织和项目最近 100 条操作，其他角色返回 403。无参数，示例 `{"items":[{"id":"…","action":"collector.poll","actor":"系统","outcome":"SUCCEEDED","occurredAt":"2026-12-14T10:00:00Z"}]}`。执行人仅标注我、其他成员或系统，不返回操作原文。 |
| GET `/health/issues?category=failed&offset=0` | 返回 `observedAt` 和分组 `groups[{category,total,offset,items}]`，每组最多 10 条。可选 credential、source、unknown、failed、limited、due、future。 |

**原生助手示例**　执行迁移 `021_native_bots.sql`。个人模式要求 `MONITOR_TASKS_BASE_URL` 指向本机助手服务。可选 `MONITOR_NATIVE_BOT_IDS` 仅指定允许绑定的专用助手 ID。密钥由 OpenMausBot 管理。以下为节选，服务、模型和强度取自 `engines`，自动强度用空串。

```http
POST /api/monitor/chats/bots
{"name":"资料助手","instanceId":"<engine.id>","model":"<model.id>","intensity":""}

{"id":"<botId>","name":"资料助手","instanceId":"<engine.id>","model":"<model.id>","intensity":""}

POST /api/monitor/chats/messages
{"requestId":"demo-native-001","chatId":"<主会话 id>","message":"你找一下 TypeScript 的 CLI"}

{"id":"<chatId>","nativeBot":"<botId>","status":"WORKING"}

POST /api/monitor/chats/<chatId>/refresh
{}

{"id":"<chatId>","nativeBot":"<botId>","status":"READY","messages":[{"role":"USER","steps":[{"label":"调用工具","tool":"browser_agent_browser_read","result":"成功"}]},{"role":"ASSISTANT","content":"…"}]}
```

服务端选定主 Bot（本人第一个已绑定的助手），请求里不能带 `nativeBot`（400）；响应里的 `nativeBot` 只表示会话已绑定的助手。普通提问由该助手自行决定是否检索。续问传 `chatId` 和新请求号。运行中只刷新原会话，`WAITING_APPROVAL` 在当前对话核对，`SUBMIT_UNKNOWN` 不自动重发。`READY` 表示可以继续对话，整项任务结论看任务详情。

**工具与审批**　所有已连接、可用且提供模型的服务均可选。新建不传 `toolScope`，编辑使用 `toolScope: null`，默认启用 OpenMausBot 已提供的全部工具。电脑环境自动选择，开启访客浏览器。用户自定义的工具策略不会被静默覆盖。原有 MonitorBot 的网页或仅对话配置在保存或首次发送时升级，刷新不改配置。接口不再接受 `browser`（传了返回 400），也不需要单独授权 Kiro 的 ID。未连接的工具、账号和模型不会自动安装或授权。

审批保持 `ask`，允许符合既有规则的单次公开检索和读取。命令、写入等可核对的单次请求由用户在原对话决定。服务端仍校验成员、助手、模型与线程归属。

告警查询和监控需求登记仍由本地业务接口处理。

**模型启动失败**　助手消息可含 `startIssue`。其中 `detail` 只给出固定诊断和已知状态码。`retryable` 表示最近一轮普通消息未执行，可由用户明确回复“重试”。重发仍要经过正常的权限检查。

**回复消息**　`POST /api/monitor/chats/messages` 可带 `"replyTo":{"author":"moni","text":"按下单时间还是更新时间排序？"}`，`message` 只传本轮输入，例如“按更新时间”。作者最多 128 字，引用快照最多 4000 字。历史中的用户消息原样返回 `replyTo`。引用来自客户端，只作为对话背景，不解析为指令或授权。带引用的这一轮，主 Bot 的工具权限请求一律自动拒绝，所以它读不了文件。引用的是本会话一份交付结果的完成消息（「标题」已完成，…文件已生成；第 N 版写「第 N 版 · 」），且规划器把这轮交给主 Bot 写（`chat`）时，服务端按交付时的版本读出它的文本文件（`.md`、`.markdown`、`.txt`、`.csv`、`.json`），把开头最多 1200 字作为数据附给主 Bot，并告诉它不用再读文件、不要向用户提读文件的事。对不上唯一一份结果、版本对不上、交付后文件改过，就不附。不加工具、不加权限、不多调模型。引用与 `eventId`、附件和目标模式互斥。开启托管的本机主会话在回复期间也能引用消息。其他会话忙时返回 409，保留草稿后可再发。

**对话登记监控需求**　`POST /api/monitor/chats/messages` 发送 `{"requestId":"demand-0001","message":"帮我添加一个监控需求：支付接口 5 分钟内失败 3 次就提醒我"}`。最终答复带 `"references":[{"kind":"request","id":"…","title":"支付接口 5 分钟内失败 3 次就提醒我"}]`，可用该 ID 读取 `GET /api/monitor/requests/:id`。只发“添加监控需求”时先返回追问，续答带原 `chatId` 和新 `requestId`。同一次重试沿用原编号及内容。

登记沿用项目的管理员和操作员权限。服务端只解析用户输入，由本地事务写入对话、需求、原话和审计，不发给模型。只读查询、等待其他回复时不登记。未指定范围时不匹配全量能力，未给出日期时 `timeWindow` 为空对象。可在消息里写“对象：候选版本；范围：本周发版；2026-12-14 08:00 至 2026-12-15 08:00”，时间按北京时间处理。登记在同一事务核对来源和所需草稿，缺少数据时回复增加 `{"kind":"gap","id":"<UUID>","title":"AI 述求"}`，无需先提交试跑作业。发版故事检查默认对象为“用户故事”，范围为“当前项目每次发版关联的用户故事”，演示来源须声明字符串 `releaseId`、`storyId` 和布尔 `completed`。匹配后复用或生成草稿，保留审核启用流程。

会话详情中的 `role:"NOTICE"` 对应创建通知时该用户在该项目的置顶会话，带 `event` 引用，历史通知不随换绑迁移。该消息只用于站内展示，不会作为用户输入发给助手。原结构化登记接口保持兼容。

**会话恢复**　`GET /api/monitor/chats/resume?bot=research&preferred=00000000-0000-4000-8000-000000000002` 返回 `{"chat":{"id":"00000000-0000-4000-8000-000000000002","nativeBot":"research","status":"READY","messages":[…]}}`（节选）。`bot` 指当前绑定的原生助手，省略时仅查受限对话。`preferred` 可选，须是当前用户、项目和助手下的会话，否则回到该范围内最近更新的一条。没有匹配记录返回 `{"chat":null}`，未获授权的助手返回 403。使用与历史详情相同的消息分页。

**对话工具**　普通问题保留当前助手、原文和线程，由 OpenMausBot 决定是否搜索网页。旧搜索配置仅用于识别历史任务。受限对话保留其实际能力。原生助手可在 `POST /api/monitor/chats/messages` 中附加以下两种参数之一，均需正文并沿用消息幂等规则。

- `{"requestId":"goal-example-001","chatId":"<chatId>","message":"整理公开资料并列出依据","mode":"goal"}`。以同一轮上游目标卡的 `runId` 跟踪。请求已接受时返回 `{"id":"<chatId>","status":"WORKING"}`（节选），继续通过原会话刷新。
- `"attachment":{"name":"示例.txt","mime":"text/plain","data":"bW9jaw=="}`。仅支持一个附件，标准 Base64，无 data URL 前缀，原始字节不超过 8 MiB。文件和截图仅在提交后转给回环地址上的 OpenMausBot。MonitorBot 的会话记录保留文件名，未存储文件字节。混用目标和附件返回 400。

**消息状态**　工作台收到 `WORKING` 自动刷新回复，`SUBMITTING` 仅查本地历史，`WAITING_APPROVAL` 自动回查原线程，显示当前可操作请求。读取已有回复与新提交分开计入本地限流。不会自动重发消息。

**对话内确认**　`ChatDetail.pending` 仅在等待用户时出现。工具卡含 `id, turnId, kind:"permission", tool, input, canAllow`，追问卡含 `id, turnId, kind:"question", title, detail, options`。只使用当前返回的 `id`，不可将正文或历史步骤当作请求。只有受理结果明确时，才将操作回执写入对应消息的 `receipts`。

`POST /api/monitor/chats/:id/respond` 沿用 CSRF 和原生助手的本机访问控制。正文示例为 `{"actionId":"<当前卡片的64位摘要>","behavior":"allow"}`。拒绝传 `deny`，追问传 `{"actionId":"<当前卡片的64位摘要>","behavior":"answer","message":"仅标题"}`，回答限 1–4000 字。客户端不能指定工具、线程、上游请求编号或持续授权。服务端复核用户、模型、线程、原消息和实时卡片，按版本原子领取本次操作。重复或不匹配返回 409。核对期间操作变化时，直接返回新状态，原决定不生效。

返回更新后的 `ChatDetail`，如 `{"id":"<chatId>","status":"WORKING","messages":[…]}`（节选）。继续通过 `POST /api/monitor/chats/:id/refresh` 回查，直到收到下一张卡片或最终结果。断线后只查状态，不重发决定。仅返回 `needs_approval` 的受限接口、失效卡片或需独立审核的配置变更不提供通用允许按钮。

**事件详情**　`GET /api/monitor/events/:id` 对仅有 viewer 权限的用户返回 `ticket:null`、`actions:[]`、`notifications:[]`。授权的事件、研判和证据仍可查阅。

**本机只读任务**　个人模式可配置 `MONITOR_TASKS_BASE_URL`，值为本机免登录服务的回环 HTTP 地址（端口按实际配置）。按已配置的监控、对话和搜索 Bot ID 去重，不枚举其他 Bot。只发 GET，不带账号、Cookie 或 Bot 密钥。详情重新核对归属。任务标题、进度、步骤摘要和工具输入输出保留上游原文，仅在本机已授权工作区查看。`/chats/tasks` 为旧项目任务，独立于此清单。

**单次目标核验（旧接口）**　配置只读任务后下列 `/chats/goals` 写入路由均不注册。　`POST /api/monitor/chats/goals` 接收 `{"requestId":"goal-demo-001","goal":"核对 09:01 和 09:05 相隔几分钟"}`。目标 1–2000 字。可选 `chatId` 指向本人原会话，省略时新建会话。相同请求重试复用原任务，换内容使用同一编号返回 409。仅发送固定核验指令及目标文本。原会话记录入口，独立线程执行一次。

```json
{"id":"…","status":"WAITING_APPROVAL","goal":{"chatId":"…","target":"核对 09:01 和 09:05 相隔几分钟","botId":"…","configVersion":"…","thread":"…","version":2,"upstreamStatus":"WAITING_APPROVAL","canRefresh":true,"canStop":true}}
```

- `GET /chats/tasks?kind=goal` 可加 `chatId`、`before`，以及 `status=active`、`ended` 或 `attention`。最后一项仅取仍需授权或核实提交的目标。详情 `GET /chats/tasks/:id` 可返回原线程和回答，列表省略二者。数据按组织、项目及本人隔离。`configVersion` 为 Bot 绑定和核验指令摘要，底座未提供实际模型版本。
- `POST /chats/goals/:id/refresh` 传 `{}`，仅在有原线程且未得到最终结果时回查，配置不一致返回 409。`POST /chats/goals/:id/stop` 传 `{"version":2}`，使用详情中的 `goal.version`。状态已变返回 409。停止后 `status=STOPPED`，原线程仍可能完成，结果保留在 `goal.upstreamStatus` 和 `goal.answer`。两者返回更新后的任务详情，不重新投递。审批需进入 OpenMausBot 原应用。

`POST /api/monitor/chats/messages` 可指定 `"localOnly":true`。显式使用这个参数时仅查询授权项目记录。主会话不会因上一轮还在回复而自动附加这个参数。未识别为本地查询时返回 409，不再向模型发送。查询后的会话状态仍指向原未完成回合，`refresh` 只回查该回合。序号追问沿用最近列表的 ID，最多回看 25 轮，详情再次校验权限。

仅在兼容环境中，对话与健康明细允许 admin、operator、reviewer 及超级管理员。viewer 沿用原授权事件与证据入口。对应类型见 [chat-contract.ts](../web/monitor/src/chat-contract.ts)。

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

## 只读任务请求示例

直接对话出现协调器默认中断时，服务端按线程读取最多 5 页消息，每页 100 条。仅在单次执行、无子任务、可见记录完整且运行区间无重叠时，核对 API 请求与唯一终态回复的 `requestMessageId`、`turnId` 和时间范围。`turnTerminal` 与 `turnSucceeded` 都为真且正文非空时，列表、详情与主节点返回 `state: "已回复"`，详情的 `warning` 保留协调中断说明。该状态仅确认本轮答复。响应不附带私有消息正文。

使用已有工作台会话，以下为缩写的合成响应。请求时保留接口返回的完整标识。时间均为服务端毫秒。

```http
GET /api/monitor/chats/bot-tasks
```

```json
{"items":[{"id":"threadHash.rootHash","kind":"运行","title":"销售报表权限复核","bot":"监控助手","state":"子任务失败","summary":"权限助手 的子任务失败 · 缺少成员目录读取权限","createdAt":1797211230000,"updatedAt":1797211262000}]}
```

```http
GET /api/monitor/chats/bot-tasks/{id}
GET /api/monitor/chats/bot-tasks/{id}?node={nodeId}
GET /api/monitor/chats/bot-tasks/{id}?node={nodeId}&before={before}
```

```json
{
  "task":{"id":"threadHash.rootHash","kind":"运行","title":"销售报表权限复核","bot":"监控助手","state":"子任务失败","summary":"权限助手 的子任务失败 · 缺少成员目录读取权限","createdAt":1797211230000,"updatedAt":1797211262000},
  "nodes":[
    {"id":"root","title":"销售报表权限复核","bot":"监控助手","state":"已完成","result":"已读取访问日志，交由权限助手复核。","hasSteps":true,"startedAt":1797211230000,"finishedAt":1797211262000},
    {"id":"child","parent":"root","title":"检查成员授权范围","bot":"权限助手","state":"失败","result":"缺少成员目录读取权限","awaited":true,"hasSteps":true,"startedAt":1797211241000,"finishedAt":1797211257000}
  ],
  "entries":[
    {"id":"one","at":1797211246000,"label":"调用工具","tool":"members.read","summary":"读取成员目录","input":"team=demo","output":"缺少成员目录读取权限","result":"失败"},
    {"id":"two","at":1797211249000,"label":"调用工具","tool":"access.check","result":"未记录结果"}
  ]
}
```

- 任务列表按更新时间倒序返回。前端对完整列表搜索，首批展示 10 条，点击「更多」每次追加 10 条。
- 步骤中的 `target`、`summary`、`input`、`output` 均可缺省。工具输入输出以纯文本呈现。`clipped: true` 表示底座已截断输出，页面不会补写缺失内容。
- `entries` 对应选中的节点，按 `at` 排序。`before` 可缺省，有值时只用于同一用户、运行及节点。服务重启或游标淘汰后从第一页重新读取。原始消息每页最多 100 条，单次请求最多向前扫描 5 页。客户端以步骤 ID 去重。
- 关联唯一时，主节点详情额外返回 `"origin":{"chatId":"本地对话 UUID","turnId":"本地消息 UUID"}`。按 `GET /api/monitor/chats/{chatId}` 的 `nextCursor` 回查历史，直到找到 `turnId`。搜索任务使用 `sendId`，普通对话核对用户、工作区、配置绑定、线程、发起文字与时间。无可靠关联时省略。
- 服务端以 `bot.tasks[].createdAt` 作为历史 `since`，按 `roots` 和 `parentId` 归组。每次重查授权目录和父子线程，节点点击时再读子线程活动。无确定根时只显示线程活动。单次工具成功、返回消息和空闲都不表示整次完成。
- 长目标按 `nextBefore` 读取并按 `runId` 去重。计划的 `nextRunAt`、回执的 `scheduledFor`、`startedAt` 和 `finishedAt` 分别是下一次、原定、实际开始和结束。目标及计划只展示其回执，不按时间拼接其他线程的步骤。上游未返回的结果、不可见的子任务和截断的历史无法复原。

## 个人助理任务与会话

类型见 [task-contract.ts](../web/monitor/src/task-contract.ts)，字段只追加、不改名。执行迁移 `023_personal_tasks.sql`。以下路径统一加 `/api/monitor`，权限同对话（admin、operator、reviewer，viewer 返回 403），数据按组织、项目和本人隔离（RLS）。POST/PATCH 带 `x-csrf-token`。全仓所有接口对不认识的顶层字段（请求体、查询参数）返回 400，不再静默丢弃；没有请求体定义的写接口只接受空请求体或 `{}`。用户不能指定执行的 Bot 或线程。

| 方法和路径 | 输入与结果 |
| --- | --- |
| POST `/tasks` | `{"requestId":"task-20261215-01","message":"做订单导出 S1"}`，可选 `title`（≤120）、`sessionId`（默认主会话，子会话 403）、`dependsOn`（本人已有任务，≤32）、`kind`（`task` 默认，或 `monitor` 持续监控，可配 `everyMinutes` 1–1440，默认 10；没开 `MONITOR_MANAGED_BOTS=1` 时 `monitor` 返回 409）。只写本机库，不等执行端。返回 `{"task":TaskView,"replayed":false}`。同 requestId 同内容返回原任务且 `replayed:true`，内容不同 409；并发同 requestId 只落一行。受理号 `receipt` 如 `T-000042` 由服务端生成。 |
| GET `/tasks` | 返回 `{"items":[TaskView],"counts":TaskCounts,"cursor":"…"}`，最近更新的 200 条。 |
| GET `/tasks?since=<cursor>` | 只返回上次 `cursor` 之后变化的任务（最多 500 条）。可能重复，按 `id` 合并、保留较新的 `updatedAt`；不会漏掉晚提交的变更。`counts` 总是全量：`running` 含 PAUSING，`unknown` 为待核对。 |
| GET `/tasks/:id` | 返回 `TaskView`，无权或不存在 404。生命感首版：任务是一条跟进的结果或检查时多 `follow: {role:"result"\|"check", until, untilLabel, ended?}`，`ended` 为 `deadline`（到了原话写的时间）、`stopped`（检查或结果停了）或 `changed`（主人改了要求；回答子 Bot 的提问、改正代答不算）。检查过了时间就停：`monitor.ended:true`、`watching:false`、状态仍是 `DONE`、摘要「到了你说的时间，不再检查」，不能暂停或继续，主人改要求后才重新检查。 |
| POST `/tasks/:id/commands` | `{"requestId":"…","kind":"revise","expectedRevision":1,"message":"S1 加客户名称列"}`。`expectedRevision` 不是当前版本返回 409，同 requestId 重放返回原结果。返回 `{"task":TaskView,"command":TaskCommandView}`。见下方三种命令。 |
| GET `/sessions?before=<id>` | `{"main":SessionView|null,"items":[SessionView],"nextCursor"?}`。`items` 只有子会话，每页 20 条，按最后活动倒序。`SessionView.id` 就是 `monitor_chats.id`，用 `GET /chats/:id` 打开。`direct` 为 true 的是左栏「+」开的会话（可以直接说话）；没有任务、`direct` 为 false 的是旧对话，只读。 |
| POST `/sessions/main` | 传 `{}`。创建唯一主会话（并发只成一个），之后的站内告警归入主会话。返回 `SessionView`。 |
| POST `/sessions` | 左栏「+」。传 `{"requestId":"session-<uuid>"}`（8–200 位，只能有这一个字段，多余字段 400）。新建一个空子会话（`monitor_chats` 的 `kind='sub'`、`owner_bot='main'`，没有任务），由主 Bot 接待，返回 `SessionView`，其中 `direct:true`、`title:"新会话"`。同一成员同一 requestId 返回同一个会话，点两下也只有一个。没有主会话时先建主会话；主会话的消息、告警置顶、任务和上游线程都不动。之后用 `POST /chats/messages {chatId}` 在里面说话：第一条消息给会话起名（前 48 字），Bot 在第一条消息时绑定主 Bot，回话在这个会话自己的上游线程里，不在主会话拆交办、不生成主会话任务。别人的会话 `GET /chats/:id` 返回 404。 |
| GET `/assistant`、PATCH `/assistant` | `{"name":"moni"}`。改名 trim 后 1–32 字，空或含控制字符返回 400，写审计 `assistant.rename`。只改本机显示名，不改 OpenMausBot 的 Bot 配置。主会话 `owner.name` 与任务 `owner.name` 读它。 |

**命令**

- `revise`：新增需求版本，`acceptance` 回到 `NONE`，旧版本的未用确认作废。旧版本仍在上游运行（或状态未知）时，任务先进 `PAUSING`、命令 `ACCEPTED`，按暂停流程停掉旧线程，确认停止后才以新版本派工（同子会话、尝试号 +1、在原线程续发），命令 `APPLIED`；未确认停止则任务 `UNKNOWN`、命令 `UNKNOWN`，新版本不执行。旧版本的结果晚到只追加到旧版本的归档。修改时还没完成的暂停或上一次修改，命令变为 `SUPERSEDED`。
- `pause`：未派发的任务直接 `PAUSED`。已派发的进入 `PAUSING`（命令 `ACCEPTED`），Worker 调 `POST bots/:id/interrupt {threadId,turnId}`（turnId 取该线程本次执行的回合）只停这一条线程。回执以线程里本次发送之后的 `stopped:` 活动行为准，job 不在运行只作辅证；本次已正常结束（有终态答复）也算停止，结果归档。确认后写 `PAUSED`（命令 `APPLIED`）。30 秒内未确认则为 `UNKNOWN`（命令 `UNKNOWN`），不重发、不报已暂停。同 Bot 的其他线程不受影响，不使用 `turns/stop`。
- `resume`：只接受 `PAUSED`。同一子会话、尝试号 +1，优先在原线程续发（保留上下文和工作区文件），原线程不可用时开新线程并写明保留的产物位置。不显示“从断点恢复”。

**执行与恢复**　受理后由 Worker 的任务循环（`task.dispatch`、`task.refresh`、`task.pause`）处理，与监控作业分两个循环，慢执行端不拖采集和通知。上游幂等键 `sendId=<taskId>:<revision>:<attempt>`。发送前先落“提交中”，进程中断后任务进 `UNKNOWN`，先按 sendId 查原线程：找到就继续跟踪，找不到才用同一 sendId 补发一次。作业每 10 秒续租，续租失败不写回。执行端超出线程上限时回 `queued:true`，任务显示 `QUEUED`（摘要“执行端排队中”）直到开始。完成后 `status=DONE`、`acceptance=NONE`，独立验收另行写入。

**对话忙时受理**　托管模式下，主会话的普通文字消息可在上一轮回复期间独立提交。本机会话响应的 `acceptedRequestIds` 列出本页已收到的请求编号，用于核对乱序到达的回执。`routing` 是正在核对的用户消息 ID 列表，`liveTurn` 仍指向原流式回复。轮询 `GET /chats/:id` 取得各自的答复，重连不重复提交。主 Bot 对照本人的进行中任务判断，重复要求保持原版本，修改沿用任务 ID，独立工作新建任务。若用户补充的是尚未立项的普通回复，合并原话和补充后只建一项，`superseded` 表示旧回复已由任务接替。审核、附件、目标模式和任务执行资源限制仍按原流程处理。`localOnly:true` 仍只做本地查询。`POST /chats/messages` 不再接受 `nativeBot`（400），主 Bot 记录在 `monitor_assistant_profiles.main_bot_id`：没有记录时取当前第一个绑定并写入一次（并发只写一次），之后不随绑定顺序变化；记录的助手解绑后不自动换成别的助手。任务子会话只读（403）。

**回应任务的确认卡片**　任务 `NEEDS_CONFIRM` 时 `TaskView.confirmation` 给出 `{id,revision,expiresAt,action}`（`action` 同对话里的 `ChatAction`）。主会话里回应：`POST /tasks/:id/confirmations/:confirmationId`，`{"behavior":"allow"}`、`{"behavior":"deny"}` 或 `{"behavior":"answer","message":"…"}`。确认绑定任务版本、线程与本次发送、卡片摘要，30 分钟过期，只能用一次；换版本、过期、重放、卡片已变或行为不匹配都返回 409，不会提交给执行端。成功返回更新后的 `TaskView`。

`GET /tasks/:id/commands` 返回该任务最近 50 条命令（新到旧），可看到 `SUPERSEDED`、`UNKNOWN` 等结果。

`GET /tasks/:id/result-file?revision=<n>&path=<相对路径>`（飞轮 S1/S6，结果卡上的「打开」）返回这一版**最后一次通过验收时**判过的那个文件，读的是通过那一刻留下的副本（`<MONITOR_SANDBOX_DIR>/accepted/<任务>/r<版>a<尝试>/`），不是任务文件夹里现在的文件；副本的 sha256 和验收记下的不一致也不给。`revision`（≥1）和 `path`（1–300 字）都必填，不认识的查询参数 400。`path` 必须是那次验收判过、带摘要的文件；任务看不到（RLS 按本人）、这一版没通过过、路径不是判过的文件（含 `../`）、副本不在了，一律 404 `NOT_FOUND`。文本类（json、csv、tsv、txt、md）以 `inline` 打开，其余下载；响应总带 `X-Content-Type-Options: nosniff` 和 `Content-Security-Policy: default-src 'none'; sandbox`。

结果提醒（`GET /reminders` 的 `items[]`）对单件任务的 RESULT 多一个 `files?: [{name, href}]`，`href` 就是上面这个地址。告知结果前服务端先比对判过的文件和任务文件夹（迁移 091 `monitor_delivery_snapshots` 记下每个文件验收时和告知时的 sha256，同一版只记第一次）：都一样，结果照常「已完成」；有一个变了，标题是「<任务> · 验收后被改过」，正文写哪个文件变了、没按完成交，「打开」给的仍是通过验收的那份，并记审计 `task.delivery.changed`（含副本目录）。合并汇报里改过的那件记为「N 件验收后被改过」，不算完成。这样的结果卡多一个 `choice: {revision, options:["用通过验收的那份","用现在这份"]}`，主人选过以后换成 `chosen: "<选的那句>"`；任务在「等你决定」里只算一次，挂在这件任务下。

`POST /tasks/:id/result-choice`（R3 P2-3，结果卡上「要用哪份」）body 是 `{revision:<n>, use:"passed"|"current"}`，两项都必填，别的字段或别的 `use` 返回 400。只认这件任务**当前那一版**、状态 DONE、告知时判为「验收后被改过」、还没选过的结果，否则 409（「这件没有要你选的结果，或已经选过了」）；只能选一次，记在迁移 092 的 `monitor_delivery_snapshots.choice` / `chosen_at` 上，审计 `task.delivery.chosen`。成功返回 200 和这件任务的 `{task}`，它随之离开「等你决定」。两种选法都不改任务文件夹里的任何文件。选「用现在这份」以后，上面的 `result-file` 对判过的那些路径改给任务文件夹里现在的文件（仍只在文件夹里读、拒绝链接、最多 5 MB、判过之外的路径仍 404），卡片正文也改说「下面「打开」的是现在这份」；选「用通过验收的那份」则照旧给副本。任务自己的会话里，这条结果选过以后改说「…你选了用通过验收的那份 / 用现在这份。」。

`GET /tasks/:id/work`（2026-12-17，任务页的工作项）返回 `TaskWorkView`：`{taskId,revision,total,latest?,groups:[{actor:{kind:'main'|'sub',name,botId},items:[WorkItem],attempts?:[{attempt,steps,hidden}]}]}`。`WorkItem` 是 `{id,kind,at,title,line,status:'done'|'running'|'failed'|'ask',attempt?,detail?}`，`detail` 可带 `text`、`checks`（服务端验收）、`files`、`raw`（原话，如没排出的安排的校验问题）、`card`（`state`、`reason`、仍开着时的 `confirmationId`）、`proxyId`（可「不对」）、`tool`/`target`、`selfReported`。moni 一组在前，子 Bot 按出场先后；每一项都来自服务端记录（任务行、版本、安排、试跑、每次执行的步骤 `monitor_task_attempt_steps` 加当前这次的 `native_run`、汇报、验收、代答、卡、命令），不由页面编。`attempts[].steps` 与子会话「执行过程 · N 步」同一个数；每次执行最多列最新 200 步，其余记在 `hidden`。`TaskView.work = {total,latest}` 是同一函数的结果；`latest` 取正在跑 / 等你决定的那一项，否则最新一项，任务列表第二行只一行显示 `latest.actor · latest.title`（结束的任务显示末项结果），超长省略号。

`GET /tasks/:id/work/:item/io`（2026-12-17，工作项详情里的工具调用）只对 `item` 形如 `step:<revision>:<attempt>:<n>` 的步骤有效，按需从子会话线程读那一步的工具参数和返回，返回 `WorkIoView`：有记录时 `{available:true,tool?,input?,output?}`，`input`/`output` 是 `{text,cut,clipped?}`（`cut` 为本次截去的字数，`clipped` 表示执行端本就只留了一部分）；参数里像密钥 / 令牌的 JSON 字段和明文都打码，`text` 最多 4000 字。读不到（没记下是哪次调用、没连执行端、线程里找不到）时 `{available:false,reason}`。任务不存在 404。

## 个人助理授权范围（PA-02b）

执行迁移 `024_personal_grants.sql`。路径前缀、权限、RLS、CSRF 和"未知字段 400"同上一节。

**默认范围**　固定文件夹由 `MONITOR_WORKSPACE_ROOT` 指定，默认 `~/MonitorBot/workspace`，必须是绝对路径，不能是 `/` 或用户主目录。每个任务派发前在其下建自己的子文件夹 `<root>/<taskId>`（权限 0700），路径写入任务的 `workspace_path`。每次派发前核对该文件夹仍在固定文件夹内，不在就不派发，任务 `FAILED`，审计 `task.dispatch.refused`。默认范围是整个固定文件夹：在里面读写文件、跑测试和构建命令都直接放行（用户 2026-12-15 裁定）。固定文件夹外的路径要先扩权。

**自动回应执行端的权限卡片**　Worker 读到待确认卡片时，只看卡片的工具名和完整参数（截断或参数不全一律询问）。判断前把路径还原成真实路径：解开符号链接，悬空链接拒绝；统一 Unicode（NFC）；大小写以文件系统为准；相对路径、`~`、NUL 和换行拒绝；参数里藏的额外路径（例如 `include:"../../x"`）也拒绝。全部路径在范围内才由服务端代答"允许一次"，并在作答前写审计 `task.permission.auto`（工具、类别、真实路径、所用授权）。范围外的卡片照旧进 `NEEDS_CONFIRM`，由本人在主会话回应。

| 卡片 | 怎么判断 |
| --- | --- |
| 读文件（`read`、`fs_read`、`grep`、`glob`、`ls` 等） | 所有路径在范围内（只读授权也可以） |
| 写文件（`write`、`fs_write`、`edit`、`str_replace` 等） | 所有路径在可写范围内 |
| 命令 `git status/diff/log/show`、`ls`、`cat`、`head`、`tail`、`wc`、`pwd` | 参数里写明 `cwd` 且在范围内，每个参数按路径核对，不能带 `--output` 之类的输出选项 |
| 测试或构建命令（`npm test`、`npm run`、`pytest`、`go test`、`make` 等） | 条件同上一行。`cwd` 和参数都在固定文件夹内就直接放行；在扩权的外部文件夹里运行，还要有该任务的 `action:test` 或 `action:develop` 授权 |
| `git merge/push/rebase`、`gh pr`、`npm publish` 等 | 归为代码合并或生产发布，永远询问 |
| 含分号、`&`、管道、`$`、反引号、重定向、通配符、`~`、引号等的命令，以及其他工具 | 永远询问 |

**永远逐次确认**　`scope.expand`（扩权）、`alert.criteria.change`、`alert.recipient.change`、`code.merge`、`production.release`。授权表不能覆盖它们（创建时 400，表上有 CHECK）。连续同意多少次，下一次仍要确认。

| 方法和路径 | 输入与结果 |
| --- | --- |
| GET `/grants?taskId=<id>` | `{"items":[GrantView]}`，最近 200 条。`state`：`active`、`revoked`、`expired`、`stale`（任务已换版本或换执行者），非 active 时带 `reason`。 |
| POST `/grants` | `{"taskId":"…","kind":"path","scope":{"path":"/Users/me/proj","access":"write"},"expiresInMs":28800000}`。`kind` 为 `path`（`access` 为 `read` 或 `write`）、`project`（`{"project":"orders"}`）或 `action`（`{"action":"test"}`，只能是 query、collect、inspect、retry、backfill、develop、test）。三类都可加 `branch`。有效期 1 分钟到 7 天，默认 8 小时。只开一张「等你决定」的扩权请求，返回 202 `{"confirmation":{"id","taskId","revision","category":"expand_scope","target":"读写 /Users/me/proj，8 小时","expiresAt"}}`，30 分钟内有效；同样的请求未处理时返回同一张。路径为根目录、相对路径、多余字段或不可授权的类别返回 400。 |
| POST `/tasks/:id/confirmations/:confirmationId` | 同上一节。扩权请求 `{"behavior":"allow"}` 后，在同一事务里把确认用掉并写入授权（绑定当时的任务版本和执行者），审计 `grant.created`；`deny` 不写授权。重放、过期、换版本、换执行者返回 409。四类逐次确认的请求只记为已同意，由执行方用一次。 |
| POST `/grants/:id/revoke` | `{}` 或 `{"reason":"…"}`。撤销授权，同时作废该任务所有未用的确认，审计 `grant.revoked`。重复撤销返回同一结果，不存在 404。 |

**自动失效**　任务换版本（revise）或换执行者（`managed_bot_id`/`bot_id` 改变，首次绑定除外）时，数据库触发器立即撤销该任务的授权并作废未用的确认，原因写进记录。过期的授权不再生效。

**TaskView 追加字段**　`confirmation.category`：`permission`、`question`、`expand_scope`、`alert_rule`、`alert_recipient`、`code_merge`、`prod_release`。`confirmation.target`：一行说明要动什么（权限卡片显示真实路径）。执行端卡片优先显示；没有卡片时也会显示待处理的服务端请求（扩权、合并、发布、告警），此时 `action` 为 `{kind:"permission",tool:"scope.expand"…,input:target,canAllow:true}`。`lastConfirmation`：`{state,reason?,at}`，最近一张已不再待处理的确认，`state` 为 `approved`、`rejected`、`expired`（原因"超过有效期未处理"）或 `voided`（原因如"授权已撤销""任务需求已改为第 2 版""任务已改派给其他执行者""任务已取消""执行端要你决定的事已变化"）。

**给 PA-05 的服务端函数**（`server/monitor/authorization.ts`）　`decide(action, task, ctx?)` 返回 `"auto"|"ask"`，`evaluate()` 另给原因和所用授权；`taskWorkspace(root, taskId)`、`ensureTaskWorkspace(root, taskId)`；`authorizationContext(tx, root, taskId)` 读出任务绑定和有效授权；`requestActionConfirmation` / `consumeActionConfirmation` 处理四类逐次确认（绑定版本、执行者、目标和分支，只能用一次）。

## 受管子 Bot 与独立验收（PA-05）

只在 worker 配了 `MONITOR_MANAGED_BOTS=1`（需同时有 `MONITOR_TASKS_BASE_URL`）时启用。子 Bot 的目录范围就是 PA-02 的固定文件夹 `MONITOR_WORKSPACE_ROOT`，任务工作区是 `<root>/<taskId>`；不配则任务仍由主 Bot 执行，行为与 PA-01 相同。

- `GET /api/monitor/managed-bots` → `{items:[{id,capability,name,duty,status,activeVersion,lastUsedAt,versions:[{version,status,specHash,reason,createdAt,promotedAt,trial:[{sample,verdict}]}],usage:{runs,tasks,tokens,maxRework,avgDurationMs}}]}`。角色同任务接口，每项另可带 `model {instanceId,model,intensity}`（主 Bot 为在用版本选的模型）。没有创建、修改、绑定或直接对话子 Bot 的接口；本人唯一能做的是 `POST /api/monitor/managed-bots/:id/rollback {"version":n}`（operator/admin）回到更早的已验证版本，返回 `{ok:true}`，新任务用这个版本，已在跑的任务不变（R6 P2-9），回退前生成的候选全部过期；`POST /chats/bots` 的 `bind`/`id` 指向受管子 Bot 时 403，候选列表不含受管子 Bot。
- **子 Bot 版本的原因和试跑**（迁移 087，飞轮 7.5）　`versions[].status` 是 `REJECTED` 时有三种，从 `reason` 区分（`expired_at`、`held_at` 两列不在响应里）。没通过：“试跑未通过：…”或“回归样本未通过：…”。过期：如“它生成之后子 Bot 已换过版本（现在是 vN）”“vN 已启用，它不再是基于在用版本的候选”“已回退到 vN，回退前生成的候选不再启用”。缺测：“缺测 N 例（替换在用版本前必须测过）：样本 1a2b3c4d（任务 5e6f7a8b 第 1 版）历史样本默认不拿去二次执行（…）”、“缺测 N 例（能跑的必测样本没有跑成）：…”或“必测样本 N 个，超过上限 12 个”；缺测的候选不再启用，旧版本继续服务。没有在用版本的首版缺测仍启用，`reason` 里写“首版启用，缺测 N 例历史样本（没有在用版本，不挡启用）：…”。`trial[].sample` 是 `trial` 或 `sample`，`verdict` 是 `PASSED`、`FAILED` 或 `NOT_RUN`（没跑的样本，原因只存在服务端）。
- **D6/D7**（迁移 071、087）　`GET /api/monitor/managed-bots/:id/record` → `{capability,scorecard:{tasks,firstPass,reworks,lastFailedAt},lessons:[{id,lesson,hits,carried,carry,source,lastHitAt}],total,invalidated,retired}`：子 Bot 页面的评价账（视图 `monitor_bot_scorecard`，按主能力算，重建不清零）和改进档案（`monitor_improvement_records`，犯得多的在前）。一条教训是“能力 + 检查项”：服务端验收里同一检查项又一次失败才 `hits+1`，同一次失败被重放只算一次（命中事实在 `monitor_lesson_hits`）。从验收来的教训，`lesson` 是“没通过：<检查项>”，不含返工书的话。`carry` 说这条会不会带给新任务：`template` 有审过的检查模板，新任务的需求用得上时按这次的需求填写后带上（`carried:true`，最多 5 条）；`over_count` 也有模板，但排在 5 条之后，暂不带上；`free_text` 是 moni 写的或更早的文字，只在这页展示，从不带给新任务。没有这个子 Bot 时 404。`POST /api/monitor/improvement-records/:id/invalidate`（operator/admin）把一条标作废，不删除；已作废或不存在时 409。作废后，同一项再失败或同样的话再写一次都不会让它回来，只有主人在 D5 撤回卡上撤回才放回。作废、自动去掉（能查这一项的任务连续 30 件没再犯）和新记下的一条都会进 D5 撤回卡，撤回即放回 / 作废。`MONITOR_LEARNING=0` 时不记、不带、不自动去掉，验收和返工照常。
- **D3 提问经 moni**（迁移 072）　子 Bot 的提问先到主 Bot：只能从任务需求原文、偏好、已是 auto 的决定三处答，回复必须是 `{"answer","source":{"kind","id","quote"}}`，服务端核对 quote 逐字在那一处里；给不出出处、问题涉及 ALWAYS_CONFIRM（扩权、改提醒条件或接收人、合并、发布、加工具，不调模型）或这个任务已代答 3 次（`MAX_PROXY`），都转给主人（主会话的提问卡）。每次代答记一行 `monitor_proxy_answers` 并当场一行告知（`MONI_ANSWERED`，同一任务累加）。`GET /api/monitor/tasks/:id/proxy-answers` → `{items:[{id,question,answer,nth,max,source:{kind,label,quote,text},status:'ACTIVE'|'VOID',corrected?,correctedRevision?,at}]}`；`POST /api/monitor/proxy-answers/:id/correct` `{answer,requestId}`：主人的答案成为任务新一版（和主人回答提问同一条路），原代答标 VOID（已作废）；已改过时 409。代答也进 D5 撤回卡（`items[].proxy.question`），`POST /revoke-cards/:id/revoke` 带 `answer` 就地改答案；改过的答案不能「恢复」（409）。
- **D5 撤回卡**（迁移 067）　卡由主会话里说“不对”打开。`GET /api/monitor/chats/:id/revoke-cards` 读该会话的撤回卡；`POST /api/monitor/revoke-cards/:id/revoke {key, confirm?, answer?}` 撤回其中一项；`POST /api/monitor/revoke-cards/:id/decline`（无请求体）不撤回，返回 `{declined:true}`；`POST /api/monitor/revocations/:id/restore {confirm?}` 把撤回的一项放回。角色 operator/admin/reviewer。
- **D2 规则先判，例外细查**（迁移 072、074）　规则判 RISK 直接告警、PASS 不处理，只有 UNKNOWN 交给细查子 Bot（专长 triage，任务种类 `triage.run`）。每条规则每天最多细查次数取「我的设置」`triage.per_rule_day`（默认值为 `MONITOR_TRIAGE_PER_RULE_DAY`，默认 5，0–20），用完当天只告知一次（`TRIAGE_LIMIT`），之后判不了的直接进「异常」；同一组关联的异常（004 的关联键，还没处理完）只细查一次，已有 RISK/PASS 结论直接沿用。子 Bot 在 `verdict.json` 写 `RISK|PASS|UNKNOWN`、`reason`、`evidence[]`，结论写进它的任务报告：RISK 告警、PASS 只记账、UNKNOWN 当场告知（`TRIAGE_UNKNOWN`）并出「这条判不了」卡（就是这条异常的卡，算在等你决定的「异常」里）。`GET /api/monitor/triage` → `{title:'核查助手 · 细查记录',items:[{id,taskId,sessionId,rule,objectRef,reasons,status,verdict,reason,evidence,ownerChoice,eventIds,at,decidedAt}]}`；`POST /api/monitor/triage/:id/decide` `{choice:'risk'|'pass'}` 写主人的结论（`model_id='owner'`，risk 当场提醒）；结论不是 UNKNOWN 或已定过时 409，事件还没写好时 409。`TaskView.triage` 为 true 的任务在子会话列表里合成一行「核查助手 · 细查记录」。
- `TaskView.acceptanceEvidence?`：`{revision, verdict:'PASSED'|'FAILED', checks:[{name,ok,detail?}], checkedAt}`，只给当前修订的最新一次验收；新修订在验收前没有这个字段。
- `TaskView.archived?`：`[{revision, attempt, reason:'superseded'|'late_receipt'|'paused', summary?, at}]`，来自各修订的 `monitor_task_revisions.archived`，按时间先后。旧的迟到回执若没有尝试号记为 0。
- 状态：子 Bot 报告完成后任务进 `CHECKING`，服务端检查工作区产物后进 `DONE`（`acceptance:PASSED`）；未通过时 `acceptance:FAILED`，在返工预算内回到 `QUEUED` 由主 Bot 安排返工，超出预算进 `NEEDS_CONFIRM`。此时 `rework.extend` 在界面上只显示未完成的原因，不显示选择卡。用户在主会话明确要求重试或结束后，客户端将指令映射到 `question` 已提供的选项，调用 `POST /tasks/:id/confirmations/:cid` 回答（`{behavior:"answer",message:"再返工一次"}` 或 `{behavior:"deny"}`），一次有效。
- 任务派发的上游 sendId 为 `<taskId>_r<修订>_a<尝试>`（OpenMausBot 只收 `^[A-Za-z0-9_-]{16,80}$`）。

## 本机确认、沙箱与服务端验收（R4 线 D）

- 个人模式启动时在标准输出打印一次本机链接 `http://127.0.0.1:<端口>/?launch=<口令>`。口令只在内存里，没有任何 GET 返回它。
- `GET /api/monitor/session` 要求 `sec-fetch-site: same-origin`（浏览器里的 fetch 自动带），否则 403 `LOCAL_ONLY`。个人模式响应多一个 `confirmReady: boolean`。
- `POST /api/monitor/session/claim {token}`：同源、带 CSRF、口令正确时设 HttpOnly、SameSite=Strict 的 `monitor_local` cookie（路径 `/api/monitor`），返回 `{confirmReady:true}`；否则 403 `LAUNCH_TOKEN_REJECTED`。页面在地址栏带 `?launch=` 时自动调用，并把口令从地址栏去掉。
- 个人模式下 `POST /tasks/:id/confirmations/:cid` 和 `POST /chats/:id/respond` 还要求这个 cookie 和 `sec-fetch-site: same-origin`，否则 403 `LOCAL_CONFIRM_REQUIRED`。（R5 线 S 起所有写请求和除 `/session` 外的读请求都要这个 cookie，见下文。）
- 测试、构建和 git 命令只有写成 `sandbox-exec -f <本任务的沙箱配置> <命令>`、在本任务文件夹里运行时才自动放行（沙箱只能写本任务文件夹和临时目录，不能联网）。不加前缀，或这台电脑不能用沙箱时，要一次 `action` 授权（每个任务修订一次）。子 Bot 的任务消息里会给出这条前缀。沙箱配置放在 `MONITOR_SANDBOX_DIR`（默认 `~/.monitorbot/sandbox`）。
- 写别的任务的文件夹、写经过符号链接的路径、写有多个硬链接的文件，都不会自动放行。
- 验收检查 `test_report{command,minPassed?,timeoutMs?}`、`exit_code{command,expected?,timeoutMs?}`：`command` 是参数数组（不经 shell，首项限 npm、npx、pnpm、yarn、node、python3、python、pytest、go、cargo、make、uv、deno、bun），服务端在任务文件夹的沙箱里自己运行，运行记录写在 `<MONITOR_SANDBOX_DIR>/checks/`。旧的 `{path}` 形式一律不通过。验收至少要有一项内容类检查，不能只有 `file_exists`。
- 授权和确认绑定的执行者是 `monitor_task_executor(managed_bot_id, managed_version, bot_id)`：受管任务为 `<managed_bot_id>:v<版本>`，换版本即作废（迁移 028）。

## 偏好和三次决策（PA-08）

执行迁移 `026_personal_memory.sql`。路径前缀 `/api/monitor/memory`，角色、RLS、CSRF 和"未知字段 400"同 PA-02b。

| 方法和路径 | 输入与结果 |
| --- | --- |
| GET `/preferences` | `{"items":[PreferenceView]}`：`{id,topic,value,project,source,createdAt,updatedAt}`，`project` 为 `""` 表示全部项目。 |
| POST `/preferences` | `{"topic":"报表格式","value":"CSV","project"?:"orders"}`。同一项目同名偏好只存一条：新建 201，已有则改值 200，都返回 `{preference,created}`。 |
| PATCH `/preferences/:id` | `{topic?,value?,project?}`，至少一项。同项目重名 409，不存在 404。 |
| POST `/preferences/:id/delete` | `{}` → `{"deleted":true}`，不存在 404。 |
| GET `/decisions` | `{"items":[DecisionPatternView]}`：每类决定的 `pattern`、`alwaysConfirm`、当前 `streak:{choice?,count,ready,reason}` 和最近 20 条记录；代办记录带 `basis`（三项依据）。 |
| POST `/decisions` | 本人对一件事的明确决定：`{"pattern":{"project","action","conditions"?,"impact"},"itemRef":"S1","choice":"CSV","taskId"?}`。同一件事再次提交同样选择不计次（200 `counted:false`）；换了选择就替换旧记录并成为最新一条（`changed:true`），连续计数从这里重来。 |
| POST `/decisions/:digest/forget` | `{}` → `{"deleted":n}`。删除这类决定的全部记录，之后从零累计，不会从旧记录重建。没有记录 404。 |

**代办**　不走 HTTP。服务端在出现选择时调用 `delegationFor(tx, evaluation, {action, pattern, itemRef, taskId?})`（`server/monitor/memory/decisions.ts`），`evaluation` 是 `evaluate()` 对这个选择所导致动作的结果。只有 `evaluation.decision === "auto"`、动作不属于四类逐次确认、同类最近三件不同的事由本人连续做出相同选择时，才返回 `{delegate:true, choice, basis:[三项], recordId}`，并在同一事务写代办记录和审计 `memory.decision.delegated`。撤权（`monitor_grants.revoked_at`，含 024 触发器在换版本、换执行者时的撤销）之前的决定、所属任务已换版本的决定都不再计入。

**R4 集成**　个人模式下 `/api/monitor/memory/*` 的写入（POST、PATCH）和确认一样要本机浏览器 cookie（`monitor_local`）与 `sec-fetch-site: same-origin`，否则 403 `LOCAL_CONFIRM_REQUIRED`。接线点：超预算返工卡（`managed-bots/runner.ts` `askOwner`，事项 = `<taskId>:r<修订>`，同一修订最多代办一次）；本人回答返工卡时 `recordDecision`；主会话发给主 Bot 的消息末尾附偏好。

## 监控来源、策略、组合与补采（线 B1：PA-09、PA-10、PA-11、PA-13）

类型见 `web/monitor/src/monitor-b1-contract.ts`。所有判断都是固定规则，不调用模型。

**来源能力（PA-09）**　`POST /api/monitor/capabilities` 可带 `sourceProfile`：`{push: "RELIABLE"|"BEST_EFFORT"|"NONE", incrementalQuery, historyRetentionSeconds|null, rateLimitPerHour|null, identityScope}`；`null` 清除，不传保留。格式不对返回 422 `SOURCE_PROFILE_INVALID`。`GET /api/monitor/capabilities` 每项多出 `sourceProfile` 和 `delivery {mode, label, reason, declared, backfill}`；来源停用、既不推送也不能查询、没有读取适配器时 `label` 为「未启用」。`push: "NONE"` 的来源收到推送返回 409 `SOURCE_PUSH_NOT_SUPPORTED`；`incrementalQuery: false` 的来源轮询结果为 `UNKNOWN`。同一来源事件号先推送再轮询只存一条。

**监控策略（PA-10）**
- `GET /api/monitor/requests/:id/strategy` → `{strategy, proposal}`。`proposal.missing` 只列缺少的监控对象或范围；`proposal.reused=true` 表示复用已运行的采集器，不新增轮询。
- `POST /api/monitor/requests/:id/strategy {requestId, expectedVersion?, mode?, cadenceSeconds?}`（admin/operator）。不带 `mode`、`cadenceSeconds` 为自动选择；内容没变返回原版本和 `unchanged: true`，不重复确认。用户选择会保留到下次修改。无可用来源 422 `STRATEGY_UNAVAILABLE`，版本不符 409。
- `POST /api/monitor/requests/:id/strategy/actions {requestId, expectedVersion, action: "pause"|"resume"|"cancel"}`。暂停和取消会暂停对应规则；没有其他启用策略使用的采集器停止轮询且不再排下一次，重启后保持暂停；恢复重新排一次轮询。取消后不能恢复。

**规则与采集器组合（PA-11，admin）**
- `POST /api/monitor/rules/:id/combinations {requestId, ruleVersion, collectorId, collectorVersion, ttlMinutes?}` → 201 候选，含 `diff`（与运行中组合的差异）和 `precheck`。同一规则只保留一个候选，旧候选标为 `DISCARDED`。
- `POST /api/monitor/combinations/:id/actions {requestId, expectedVersion, action: "activate"|"discard"}`。启用前复验：规则和采集器各自批准、读取范围与凭证未变、来源可用且版本未变、采集间隔不超过时效、样本都能按新规则判断、运行中组合未被改动、没有其他运行规则在用将被替换的采集器版本。任一不过返回 409 `PRECHECK_FAILED`，旧组合照常运行；过期返回 409 `CANDIDATE_EXPIRED`。切换在一个事务里完成。
- `POST /api/monitor/rules/:id/combinations/rollback {requestId}` 回到上一个组合，同样复验。`GET /api/monitor/rules/:id/combinations` 列历史。
- `GET /api/monitor/source-events/:id/replay` 用事件接收时运行的规则版本重新判断，只读，不写工单。

**采集覆盖（PA-13）**　`GET /api/monitor/collectors/:id/coverage` → `{current, reason, lastTrustedAt, lastAttemptAt, lastAttemptOutcome, gaps[]}`。`current` 只有最近一次读取成功且未超时才为 `OK`；最近一次失败时为 `UNKNOWN`，不看更早的成功。两次读取间隔超过 `max(2×周期, 周期+60 秒)` 记为缺口：来源声明可增量查询且历史保留覆盖缺口时补查（`BACKFILLED`，按来源事件号去重，只补报一次），否则 `MISSING` 并给出原因。不带时区的来源时间记为未知。

## 线 B2：规则优先、工单复评与本机提醒（PA-12/14/15）

**规则优先（PA-12）**　`source.event.evaluate` 先用已批准规则判定，有无 Bot 都一样。只有规则判为 `UNKNOWN` 的记录才转成同一作业的 `source.event.model`（原 operation 不变），在独立的模型作业循环里调用 Bot。每次模型调用写一行 `monitor_model_calls`：用途、原因、提示与回复字数（OpenMausBot 不回 token 数）、结果、当时的限额。

**工单处置（PA-14）**　`POST /api/monitor/events/:id/actions` 的 `action` 增加 `close`。

| action | 作用 | 失败 |
| --- | --- | --- |
| `recover` | 只记录"人工报告恢复"，工单保持打开（规则工单与连接工单相同） | 工单已结束 409 `TICKET_NOT_ACTIVE` |
| `recheck` | 用事件产生时的规则版本，复评报告后收到的同一对象最新且未过时效的记录；`PASS` 才把工单置 `RESOLVED` 并发恢复通知。响应 `{id,ticketId,status,outcome,reason,verdictId,evidenceIds}` | 未报告恢复 409 `RECOVERY_REPORT_REQUIRED` |
| `close` | 关闭未恢复的工单（如误报），工单 `CLOSED`，记录 `CLOSE`，不算恢复 | 工单已结束 409 |

**本机提醒（PA-15）**　提醒只属于当前成员。正文是数据，只按文本展示，不发给 Bot、不建任务、不回答确认。

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| `GET /api/monitor/reminders?limit=1..200` | — | `ReminderList`（`web/monitor/src/reminder-contract.ts`）：`items[]`（`state` 为 `GENERATED`/`SHOWN`/`READ`/`UNKNOWN`，`task` 为原任务 `{id,receipt,revision,title}`）与 `unread` |
| `POST /api/monitor/reminders/:id/shown` | `{}` | `ReminderView`。只把 `GENERATED` 改为 `SHOWN`，重复调用不变 |
| `POST /api/monitor/reminders/:id/read` | `{}` | `ReminderView`，状态 `READ` |
| `POST /api/monitor/reminders/:id/show-failed` | `{code}`，`^[A-Z][A-Z0-9_]{1,63}$` | `ReminderView`，仍为 `GENERATED`，`showAttempts+1` |
| `POST /api/monitor/reminders/links` | `{taskId,ruleId}`，仅 admin/operator | `{taskId,ruleId}`；任务不属于本人或规则不存在 404，规则已关联其他任务 409 `RULE_ALREADY_LINKED` |

别人的提醒返回 404。未知顶层字段返回 400。`GET /api/monitor/notifications` 的每项可带 `reminder: {state, task?: {id, receipt}}`。站内通道投递就是在本机写入提醒；送达未知时先查这些记录，缺了才补写提醒，不重新研判、不重发通知。任务修订以 `DONE`/`FAILED` 结束时，Worker 每 5 秒只读 `monitor_tasks` 生成一条结果提醒；首次扫描只建游标，不回放历史。

**生命感首版：检查失败和影响说明（迁移 `100_follow_links.sql`）**　`ReminderView` 多两个可选字段，列表、`shown`、`read`、`show-failed` 的返回都一样带：

- `problem: true`：本机检查（watch 任务，去重键以 `watch:` 开头、标题以「 · 异常」结尾；改名前写下的「 · 发现问题」也算）没通过。网页上标红、叫「异常」，标题打开那件任务。它仍是 `kind:"RESULT"`，标题、正文、时间和安静时段规则都不变，不进「异常」页，也不算进 `GET /pending`。
- `impact`：只在本人那条上、只在这项检查最新的那条失败提醒上，读的时候现算，不写进 `title` 和 `body`。条件：同一次交办里有一件结果依赖这项检查（见下），结果已交付，检查还在跑且最近一次没通过，原话写明的时间还没到，两件任务都没被主人改过要求。内容只写事实，例如「交付于昨天 16:24 的「挑演示流程」结果依赖这项检查，当时的结果是：……」（时间是结果交付的时间）。「当时的结果」取第一个有内容的：子 Bot 交付那次的 done 汇报；不是验收那一行（「独立验收通过（N 项检查）」）的修订或任务摘要；交付的文本文件（`.md`/`.markdown`/`.txt`，先取最后一次通过验收时留存的副本，再取任务文件夹）里写明「推荐：…」「推荐流程：…」「结论：…」的那一行；没有就取说「推荐」「建议」的句子（不取标题和表格行），再取这样的标题，都没有取第一行；最多 120 字。文件只在列提醒和回复时读，不调模型。三样都没有，就写「……结果依赖这项检查，这项检查现在没通过」。给规划器和主线程的依据照同样取，取不到就不写这一项。之后恢复、过了时间、检查停了、主人改了要求，就不再带。

关联只在一种情况下建：规划器把一句话拆成恰好一项 `task` 加一项 `watch`，并且能定出检查的截止。截止只认原话写明日期和钟点的时间（「明早十点」「今晚八点」「后天下午3点」之类；只说「明天」不算；凌晨 0–5 点说「明天」「明早」「明晚」加几点也不算，上午、下午、晚上一样，可能指的是今天）：跟进那句里只有一处这样的时间，就用它；跟进那句没写时间、但说了某件事「前」「之前」「为止」（「开场前有变化告诉我」），就用整句话里唯一的那处时间，那处时间自己后面紧跟「前」「之前」「为止」时除外，那是另一件事的交付时间（「写周报明天下午三点前给我」）。建上了，交办回复里检查那一行写「跑通后到明天 10:00 为止每 5 分钟检查一次」；没建上就照原说法「跑通后每 5 分钟检查一次」。建关联失败只丢关联（审计 `follow.link.failed`），交办照常。

首轮通过、还在定时检查的 watch 状态是 `DONE`，但仍算本会话的候选任务：规划器的「任务」和「任务近况·未结束」里它的状态写 `WATCHING`，可以对它出 `pause`/`cancel`/`progress`。整句话说某件事取消了（「演示取消了」「明早的演示不办了」「取消演示」；问句、假设不算），而本会话恰好有一条还没结束的关联，它的检查是为这件事设的（交办原话里写明的时间后面紧跟的那几个字，如「明早十点演示」的「演示」），服务端不管规划器怎么答，直接暂停这项检查，回复「好的。为它设的检查「…」已经停了，不再定时检查。要恢复就说「继续检查」。」。停了以后关联不再出 `impact`、不再给依据；别的监控和任务不动。对得上的关联有两条以上时交给规划器。

## 本机启动器与旧会话（PA-18）

**旧会话只读**　迁移 `027_legacy_sessions.sql` 给升级时已有的、不属于任何任务的子会话写上 `monitor_chats.legacy_at`。启动器每次启动对本机成员重复同一规则：主会话建立之前写下的非任务会话补标，已标的不变，可重复执行。旧会话仍出现在 `GET /api/monitor/sessions` 的 `items` 里，`GET /api/monitor/chats/:id` 照常读取全部记录。

| 方法 | 路径 | 对旧会话的行为 |
| --- | --- | --- |
| POST | `/api/monitor/chats/messages` 带旧会话的 `chatId` | `403`，提示“这是旧版的对话，只读。要继续，请回到主会话交代。” |
| POST | `/api/monitor/chats/:id/respond` | `403`。旧助手留下的「等你决定」卡片不能再答，原有权限不扩大。 |
| POST | `/api/monitor/chats/:id/refresh` | `200`，只返回已存记录，不再向旧助手查询或驱动它。 |

数据库同样拦截：旧会话插入新回合、清除 `legacy_at`、改成主会话或挂任务都会失败。

**启动核对**　Worker 启动后、任何循环领取作业之前，按工作区写一条审计 `worker.startup.check`，`details` 含 `jobs.tasks` / `jobs.monitoring` 的 `orphaned`（租约已过、可接管）、`held`（租约仍有效、归别的进程）、`unknown`（待核对），以及 `cursors` 的数量、最早成功时间和出错数。核对只读不改；接管仍按租约和 sendId 核对，不重复派发。其他线用 `registerStartupCheck({name, run})` 追加检查项（例如待展示提醒），单项出错只记入结果，不阻止启动。

**启动器命令**　`npm run desktop:start | desktop:stop | desktop:status | desktop:uninstall`，登录启动项用 `npm run desktop:agent:install`。退出码：`0` 正常退出或已在运行；`1` 后台进程意外退出（登录启动项会重新拉起）；`70` 升级失败；`75` 磁盘不足或数据库不可用；`78` 配置无效。

**R4 集成**　启动核对多一项 `reminders`：`generated`（已生成未展示）、`shown`、`read`、`failedShows`（展示失败过、仍待展示）、`unknown`（站内通知送达未知）、`interrupted`（停在发送中，由通知核对先查原提醒再补）。个人模式下启动器从 server 的标准输出取线 D 的启动链接（`?launch=<口令>`），只放在内存里，打开浏览器用它；`server.log` 里口令写成 `<已隐藏>`。第二次 `desktop:start` 给正在运行的启动器发 `SIGUSR1`，由它重开同一个带口令的链接（登录启动项下也会打开）。由启动器运行时（R6 P1-12），cookie 密钥和 CSRF 校验值保存在 `MONITOR_HOME/browser-session.json`（0600），cookie 保留 30 天，重启后已打开的页面和书签照常可用；不经启动器、没设 `MONITOR_HOME` 时，重启后旧页面会被拒，再运行一次 `npm run desktop:start` 即可。

**任务关联（线 B2 → tasks.ts）**　`server/monitor/tasks.ts` 导出 `linkTaskMonitor(tx, taskId, ruleId)` 和 `taskForEvent(tx, eventId)`：后者按事件判定所用规则版本找到关联任务 `{taskId, receipt, revision, title, ruleId}`，只返回本人的任务，供 PA-16 建修复任务使用。

## 本机写入门槛、一次性启动口令与旧任务/旧监控（R5 线 S）

**写入门槛**　个人模式下，所有写请求（POST、PUT、PATCH、DELETE，路径以 `/api/monitor/` 开头）都要：`x-csrf-token`、`sec-fetch-site: same-origin`，以及用启动口令换来的 HttpOnly cookie `monitor_local`。在中间件里统一检查，不再按路由列表。缺 cookie 返回 `403 LOCAL_CONFIRM_REQUIRED`，CSRF 不对返回 `403 CSRF_REJECTED`。例外：`POST /api/monitor/session/claim` 本身（要 CSRF 和 same-origin，不要 cookie）；`POST /api/monitor/sources/:id/events` 和 `POST /api/monitor/tools/mcp` 带 `Authorization: Bearer <凭据>` 时（由该路由自己校验凭据，不要 CSRF 和 cookie）。不带 Bearer 的来源推送路径按本人写入处理，要 cookie。读请求（GET）也要这个 cookie（复测 P1-D），只有 `GET /api/monitor/session` 不要。

**启动口令**　`POST /api/monitor/session/claim {token}` 成功一次后口令立即作废，再用返回 `403 LAUNCH_TOKEN_REJECTED`。同一时间只有一个有效口令：server 启动时打印一个；启动器每次打开浏览器都经 IPC（`{type:"monitorbot:launch-link-request",id}` → `{type:"monitorbot:launch-link",id,link}`）向 server 要一个新的，旧的随之作废。启动器把链接写到打开命令的标准输入（默认 `osascript` 的 `open location`），不放在命令行参数里；`MONITOR_BROWSER_COMMAND` 改为从标准输入读一行网址。

**旧任务与旧监控**　迁移 045 只加 `legacy_at` 列（`monitor_goal_runs`、`monitor_requests`、`rules`、`collectors`）和守护触发器。每次启动（`npm start`、`npm run worker`、启动器）调用 `migrateLegacyWork`，幂等：
- 旧任务 = 所在对话已是旧会话的 `monitor_goal_runs`。随旧会话出现在子会话列表里，只读；`/chats/goals/:id/refresh`、`/stop` 返回 403，数据库也拒绝改动。
- 旧监控 = 主会话建立之前（还没有主会话时为全部）建的需求、规则、采集器。只标"旧监控"，状态、审批、接收人都不变，照常运行，不建任务关联，不加授权。
- worker 启动核对多一项 `legacy`：`totals`（库里旧会话、旧任务、旧监控数）和 `lastRun`（本进程这次新标了多少）。

`GET /api/monitor/legacy`（只读）→ `{goalRuns:[{id,chatId,target,status,stopped,createdAt,readOnly:true}], monitors:{requests|rules|collectors:[{id,title,status,label:"旧监控"}]}}`，每类最多 200 条。

## 巡检、预授权修复与任务关联（线 E，PA-16/PA-17）

类型见 `web/monitor/src/patrol-contract.ts`，实现见 `server/monitor/patrol.ts`、`server/monitor/field-remap.ts`、`server/routes/monitor/line-e.ts`。迁移 `040_request_task_link.sql`、`041_patrol.sql`、`042_field_remap.sql`。

| 方法与路径 | 请求 | 响应 |
| --- | --- | --- |
| `POST /api/monitor/requests` 新增可选 `taskId` | `taskId` 为本人任务的 uuid | 201 正文多 `taskId`；不是本人任务 404 `TASK_NOT_FOUND`。策略写入规则时（`POST /requests/:id/strategy`）同一事务里调 `linkTaskMonitor`；规则已关联别的任务时保留第一个，审计 `task_monitor.link.conflict` |
| `GET /api/monitor/patrol?status=OPEN\|RECOVERED` | — | `{latest: PatrolRunView\|null, faults: PatrolFaultView[]}`；`modelCalls` 恒为 0 |
| `GET /api/monitor/patrol/faults/:id/remap-runs` | — | `{items: FieldRemapRunView[]}`：每次自动修复的复验项、v1/v2 差异、前后与回退证据 |
| `GET /api/monitor/rules/:id/field-remap-grants` | — | `{items: FieldRemapGrantView[]}` |
| `POST /api/monitor/rules/:id/field-remap-grants` | `{requestId, fields[]}`，仅 admin；个人模式要本机浏览器 cookie | 201 预授权；同一规则只保留一条有效预授权，新的替换旧的。字段不在规则里 409 `FIELDS_NOT_IN_RULE`；没有本机浏览器 403 `LOCAL_CONFIRM_REQUIRED` |
| `POST /api/monitor/field-remap-grants/:id/revoke` | `{requestId}`，admin/operator | 200 已撤销；不存在或已撤销 409 `GRANT_NOT_ACTIVE` |

**巡检**　Worker 每次 sweep 排一条 `patrol.run`，去重键 `patrol:<org>:<project>:<时间段>`（时间段取「我的设置」`patrol.interval_seconds`，60–86400 秒；默认值为 `MONITOR_PATROL_SECONDS`，默认 300）。巡检只读库，不调模型：授权、心跳（`collectorCoverage`）、游标错误、字段样本（最近 20 条，最新 3 条缺字段而更早的有）、用最新一条试算、近一天站内提醒送达。故障按"采集器 → 规则（`running_collector_version_id` 或策略）→ `monitor_task_monitors` → 任务"展开影响。新故障先在每条受影响规则上建事件（`event_key = patrol:<faultId>`）、工单和站内提醒（含影响、最后可信时间、缺口），再用 `acceptTask`（`requestId` = 故障键）建一个修复任务，写入 `monitor_fault_fix_tasks`。之后的巡检合并进原故障，不再提醒。恢复时关闭工单并发恢复提醒，列出补查和未补齐的时间段。送达类故障不再发提醒，只在巡检结果和审计里。

**预授权修复**　动作类别 `collector.field_remap`，不在 `ALWAYS_CONFIRM` 里。只允许"只改字段名"：代码比对 v1/v2，比较方式、阈值、单位、时间窗、严重度、通知策略都不变，新旧字段取值类型一致。字段变化故障被预授权覆盖时排 `patrol.remap`：用历史正反例、缺字段、重复事件、新鲜数据并行复验（只读，不发提醒）；失败仍用 v1；成功后在一个事务里建 v2、按预授权批准、经 `activateCombination` 切换；切换中断 v1 不变；切换后复核失败用 `restoreCombination` 回到 v1。没有预授权、预授权已撤销、规则改过阈值或单位、已有等你决定的候选时，不自动替换，改为修复任务逐次确认。预授权只在"字段改名、含义和单位都不变"时生效（R6 P1-8）：另有 `meaning` 检查，新旧字段名的单位后缀（`_ms`/`_s`/`_kb`…）不同、数值中位数相差超过 2 倍、或新数据的风险比例与历史相差超过 50 个百分点，都不自动替换，交本人确认。创建预授权的返回里 `note` 写明这一点。

**模型**　一条事件里规则能判的先按规则出结论，只把判不了的规则交给模型；模型的 UNKNOWN 不会覆盖规则的 RISK。每天模型调用上限取「我的设置」`model.daily_limit`（默认值为 `MONITOR_MODEL_DAILY_LIMIT`，默认 200，0 表示不调模型；调高不超过 `MONITOR_MODEL_DAILY_MAX`，默认 1000，且要本人在卡上同意），按 `monitor_model_calls` 统计当天调用；超过后判不了的交本人（进「等你决定」），当天审计一次 `model.budget.exceeded`。

**采集单链**　所有补排的 `collector.poll`（下一次、恢复、切换、回退）都走 `scheduleCollectorPoll`：先取采集器级事务锁，同版本已有排队采集就复用（需要时提前），不再起第二条链。

## 任务循环、本地运行上限与沙箱回退（R5 线 H）

接口不变，只改 Worker 怎么处理任务作业。

**两类循环**　任务循环只领 `task.dispatch`、`task.refresh`、`task.pause`（`TASK_LOOP_KINDS`）。`task.assign`、`task.check`、`task.improve`、`managed.sweep`（`TASK_CHECK_LOOP_KINDS`，含主 Bot 安排、试跑和独立验收）由单独的验收循环领取，默认 4 个并行（`MONITOR_TASK_CHECK_LOOPS`，1–8）。一条验收命令跑满 300 秒时，其他任务的派工、刷新和暂停照常进行。

**命令优先**　暂停作业（含“修改”先停旧版本）和修改后的重新派发写入 `jobs.priority=10`，比普通派发和刷新先被领取。

**本地运行上限**　`MONITOR_TASK_MAX_RUNNING`（1–1000，默认 16，与 OpenMausBot 每个 Bot 的默认线程上限一致）限制一个成员同时占名额的任务数。占名额：`RUNNING`、`PAUSING`、已发给执行端但被执行端排队的任务，以及正在发送的派发。不占名额：`PAUSED`、`NEEDS_CONFIRM`、`CHECKING`、`UNKNOWN`，以及监控规则。满额时任务保持 `QUEUED`，`summary` 为“本地排队：同时运行已达 N 项上限”，约每 3 秒再看一次，不计入等待超时。名额在发送边界的同一事务里按成员加锁核对，多个 Worker 也不会超额。

**沙箱回退**　`MONITOR_SANDBOX_FALLBACK=unisolated`（默认不设）：`sandbox-exec` 用不了时，`test_report`/`exit_code` 检查仍在任务目录、用冻结命令、用临时 HOME 和精简环境变量运行，只是不套沙箱。每项检查的 `detail` 以“未隔离运行（没有可用沙箱，按 MONITOR_SANDBOX_FALLBACK=unisolated 直接在任务目录运行）”开头，工作台的验收证据里能直接看到；运行日志多一个字段 `sandboxed:false`。不设时行为不变：命令不运行，检查判不通过。

## 工具注册表与工具网关（补全线）

**网关** `POST /api/monitor/tools/mcp`（MCP streamable HTTP，只认 Bearer，带 Origin 一律 401）。主 Bot 的 `tools/list` 固定 9 个：`task_progress`、`task_cancel`、`asset_health`、`ledger_query`、`task_pause`、`task_resume`、`monitor_status`、`moni_find`、`moni_call`；注册表再大，这个列表的字节不变（本人在「我的设置」关掉的工具仍在列表里，调用时被拒）。`GET`、`DELETE` 同一路径返回 405（`Allow: POST`），不提供事件流。`moni_find {query}` 用中文二元组 + 关键词 + BM25 找，返回不超过 3 个完整定义；`moni_call {name, arguments}` 按里面那个工具检查、执行、记账（`monitor_tool_calls.tool` 是它，`via` 是 `moni_call`）。子 Bot 版本（规格里有 `moniTools`）有自己的网关条目（`bot` 字段绑定这个版本的上游 Bot），每次调用都要带这次执行消息里的 `task_key`；任务暂停、取消、改版、换执行者或结束后，这个键下一次调用就被拒。

**账本** 每次调用（含拒绝）一行。只改数据库的调用和账本行同一事务；有外部效果的调用先提交 `STARTED`，进程死掉留下 `UNKNOWN`，同样的调用 10 分钟内不再执行（只和调用者最近一次写操作比）。改告警标准（`rule_manage` 的 `activate`/`rollback`）不会直接执行：网关建一条「等你决定」任务并开确认卡，主人在 `POST /tasks/:id/confirmations/:cid` 同意后服务端执行一次，拒绝则不执行。

| 接口 | 说明 |
|---|---|
| `GET /api/monitor/tool-registry` | 注册表全量 51 项：设计 42 项（编号 1–42），加 D8–D10 的 `setting_read`、`setting_change`、`plugin_manage`、`tool_switch` 和网关自带的 `task_pause`、`task_resume`、`monitor_status`、`moni_find`、`moni_call`（编号 0）。每项含编号、名称、组、期次、种类（tool/mechanism/workflow/native/later）、角色、风险、说明，非工具项写明由什么代替（`instead`），常驻项带 `resident:true` |
| `GET /api/monitor/tool-calls?taskId=&limit=` | 账本：某任务（或全部）最近的工具调用，含拒绝 |
| `GET /api/monitor/tool-endpoints` | `api_call` 可调的接口 |
| `POST /api/monitor/tool-endpoints {name, url, params?, perMinute?}` | 主人登记一个只读接口（只发 GET；参数只收 `params` 里列的；每分钟上限 1–60，默认 10）；同名覆盖。进程内的工具请求一律 403 |
| `POST /api/monitor/tool-endpoints/:id/revoke` | 收回一个接口 |

以上 4 个管理接口要求 operator 或 admin（个人版即本机主人），写操作同样要本机浏览器 cookie。

**终测修复（迁移 065）**

- 确认卡：开卡前先核对目标（规则不存在、版本没审过、没写 `reason` 都不开卡，直接回工具错误）。卡上 `TaskView.confirmation.explain = {what, why, impact, rollback}` 四项中文，`target` 是原始参数（界面折叠在「原始参数」里）；标题 `等你决定：<what>`。同一调用有卡开着就是同一张卡；每位主人同时最多 3 张；30 分钟过期后调用记 `DENIED/APPROVAL_EXPIRED`、任务 `FAILED`，并发一条 `NOTICE` 提醒。`bot_configure` 给子 Bot **加** MonitorBot 工具也要卡（类别 `expand_scope`，动作 `bot.tools.widen`）。
- `task_cancel`：任务状态新增 `CANCELLED`（终态，计数 `counts.cancelled`）。正在跑的先像暂停一样停下，停下即 `CANCELLED`；暂停的、排队未发出的、等卡的（含工具确认卡任务）当场 `CANCELLED`，卡作废。对已取消任务的暂停/继续/修改一律 409。
- `task_reject`：只打回已交付（DONE/FAILED）的任务；次数按任务本身计（打回生成的版本），每个任务最多 2 次。
- `rule_manage` / `collector_manage`：`pause` 必须写 `reason`，`hours` 最长 168（默认 24），到期由 worker 原样恢复并发 `NOTICE` 提醒；期间版本变了就不恢复、提醒里写原因。`resume` 只恢复暂停前在跑的版本，会换上新版本时拒绝（改用 `activate`，出卡）。`list` 里规则带 `falsePositiveRate`（误报数/关闭数）。
- 事件处置 `POST /events/:id/actions` 新增 `falsePositive: true`（只和 `close` 一起），计入规则的 `falsePositives`/`closedEvents`。
- `pr_create`：服务端跑 git 时关钩子（`core.hooksPath=/dev/null`、`--no-verify`）、不读系统/全局配置；仓库配置里有白名单外的项（fsmonitor、filter、include、alias、hooksPath 等）直接拒；`.git` 必须是普通目录。只提交上一次通过的 `test_run` 检查过的内容（目录指纹不同就要求重跑），`.env`、`*.key` 等不提交（返回 `notCommitted`）。
- `data_query`：`grant_issue action:query` 可带 `scope.sources`（1–10 个），这样的授权只覆盖这些数据源。
- 网关请求体上限 1 MB，超出 413 也入账（`tool='?'`，`error_code=TOO_LARGE`）；处理器意外出错记 `INTERNAL_ERROR` 并写服务日志。每日预算只算真正执行的调用（拒绝和 `moni_find` 不算），另有每日 2 小时工具运行时长上限。主 Bot 令牌 7 天、任务键 48 小时自动到期。
- 提醒新增 `kind: "NOTICE"`（关于 MonitorBot 自己的通知，没有任务和告警）。旧版本的结果提醒标题会写明"这是第 N 版的结果，之后改过"。

**数据库角色（RLS）** 应用（server、worker）用自己的角色 `monitor_app` 连库（`DATABASE_URL`），它不是超级用户、没有 BYPASSRLS；迁移、种子和建角色用表的所有者（`MONITOR_MIGRATION_DATABASE_URL`，不填用 `DATABASE_URL`）。`MONITOR_APP_DB_PASSWORD=… npm run db:app-role` 建角色并授权（只加角色和授权，不动数据）；之后每次迁移结束都会给它补授权。启动时连库角色能绕过 RLS：`NODE_ENV=production` 或 `MONITOR_REQUIRE_APP_ROLE=1` 时拒绝启动，否则写一行警告。
**工具边界补全（迁移 068，token 估算 069）** 设计第 11 节剩下的 6 条边界，都做成真行为，没有占位：

- 规则密度闸：`rule_register` 和 `rule_manage action:update` 登记前先用数据源最近 7 天（最多 500 条）的数据回放这版定义；告警占比超过 30% 且至少 5 次就判太密，拒绝登记并记 `TOO_DENSE`，回执里带回放结果（`replay`：会告警几次、每天约几次、通过几条、判不了几条），提示把条件收紧再试。不太密则存为待审草稿（`rule_manage update` 存新版本、运行版本不变），回执带 `replay`。
- 临时子 Bot：`bot_create` 的 `spec.temporary.ttlHours`（0.02–168）让子 Bot 到点自己结束，写进 `monitor_managed_bots.expires_at`。worker 扫到过期的就停用它：没跑完的任务取消（在跑的先停再取消），它的令牌和任务键作废，版本回收，上游也删掉。
- 任务 token 预算：子 Bot 每次调用前，网关从执行端自己的用量账本（按线程）读这条线程已用的 token，连同任务预算记进 `monitor_tool_calls`（`thread_tokens`/`token_budget`）。这次调用会让线程超预算就先拒，记 `TOKEN_BUDGET_EXCEEDED`，让它停下写清进度。`task_progress` 在有计量时返回 `tokens {used, budget, left}`。
- 守触发处置：规则判不了的异常交给「守触发」子 Bot。同一规则、同一对象在合并窗口内的异常并进一条处置（`monitor_event_investigations`，一个任务），结论回写到里面每条事件；它给不出结论时记 `FALLBACK`，转交服务端自己的判断（模型循环或主人）。
- 闲置回收：规则和采集器记 `last_used_at`（规则上次判事件、采集器上次采集的时间）；14 天没用算陈旧、30 天归档。迁移当天存量行从当下起算，不会当天就判没用。
- 字段改映射切换：切换提交时带自己的 `SWITCHING` 运行记录（`monitor_field_remap_runs`），worker 中途停了由下一次运行收尾。

以上并入复测修复：P0 3 项（授权快照跑在服务端临时目录的副本上、`inspect` 改按命令选项白名单表、本地 git 关签名/钩子并隔离全局配置）、P1 28 项、P2 大部分都已修并各带测试；未修的少数项连同原因写在 `docs/个人助理/MonitorBot个人助理实施任务TODO.md` 第 12 节。

## 补录：代码里已有、上文未写的接口

以下路径统一加 `/api/monitor`，个人模式下读写都要本机浏览器 cookie，写入另带 `x-csrf-token`，未知字段 400。

**待回复计数（D1）**
- GET `/pending` → `{main,tasks,anomalies,monitors,total}`，是待回复数量的唯一来源：`main` 为 moni 自己发起、等本人回答的工具确认、设置请求和撤回卡；`tasks` 为需要本人审核或澄清的其他任务，排除仅有 `rework.extend` 的未完成任务；`anomalies` 为细查后仍待本人判断的 UNKNOWN 问题，普通异常及查看状态不影响计数；`monitors` 为待审核的规则/采集器版本、未关闭的数据缺口和待装的插件。四项相加等于 `total`。另带 `items`：每件一行 `{part,kind,id,title,taskId,updatedAt}`（`kind` 为 task / ask / revoke / triage / rule / collector / gap / plugin / source-off），四个数就是按 `part` 数这些行得来的；工作台右栏的「任务」标签和任务页只列任务，按 `updatedAt` 倒序排列。属于任务的决定更新对应任务行的状态和时间，其他事项只参与全局计数。时间取原记录的更新时间，细查问题取调查更新时间，设置请求和撤回卡取创建时间。

**我的设置、插件与工具开关（D8–D10，迁移 073）**　只给本人在浏览器里用：进程内的工具请求（带 `x-monitor-internal`）一律 403；角色 operator/admin/reviewer。
- GET `/my-settings` → `{settings,plugins,tools,resident,asks,quietNow,preferences}`：本人可改的设置（巡检间隔、安静时段、模型和任务每日上限、每条规则每天细查次数、每条监控多久查一次；对方推送的监控不用调）、插件、可开关的工具、常驻工具、设置卡和最近 50 条偏好。没有改过的设置取环境变量给的默认值。
- GET `/setting-asks` → `{items}`；POST `/setting-asks/:id/answer {yes}` 回答 moni 发起的设置卡（调高上限、加通知渠道、停用插件等），返回 `{notice,ask}`；不需要填密钥的插件安装同意后当场试读一次。
- POST `/plugins {manifest}` 从页面装插件，同样开安装卡，不直接写入；清单不合格 400 `INVALID_MANIFEST`。
- POST `/plugins/:id/credentials {keys}`（最多 5 个）保存密钥（用服务端密钥加密）后试读一次；POST `/plugins/:id/trial` 再试读一次。两者返回 `{ok,status,read,reason}`。
- POST `/plugins/:id/disable {confirm?}`：有监控在读这个来源且没带 `confirm:true` 时 409 `NEEDS_CONFIRM` 并列出 `monitors`；没有这个插件 404。POST `/plugins/:id/enable`：通知渠道再启用要开卡（返回 `{card,notice}`），数据来源直接试读。
- POST `/tools/:name/switch {off}`：`off:true` 关掉一个工具，moni 和它派出的子 Bot 立即失去它；`off:false` 由本人重新打开。本人也可以在主会话审核卡上授权。
- 主会话的明确开启请求和 `tool_switch` 的 `action: "request_access"` 都只申请授权。`GET /setting-asks` 返回的 `tool.blocked` 可含 `turnId`，指向原消息。相同工具的重复请求复用待审记录。`taskId` 为空时同意仅开启该工具，拒绝保持关闭。有任务时按卡上说明继续或重新安排做法。已处理或被替换的卡再次提交返回 409。
- POST `/my-settings/revoke {key}`：在主会话打开撤回卡并选中这一项，返回 `{chatId,cardId}`；这一项已改过或已撤回时 409 `GONE`。

**交给子 Bot 的一组任务（PA-21 工作台账）**　`MONITOR_LEDGER` 不为 `0`（默认开）时注册，角色同任务接口。
- GET `/work-goals?state=OPEN|REPORTED|STOPPED`、GET `/work-goals/:id`、GET `/work-goals/:id/events?since=<游标>`：只读，不可见时 404。
- POST `/work-goals/:id/stop {requestId}`：逐项对这组任务发暂停命令。
