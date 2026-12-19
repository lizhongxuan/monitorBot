# 记忆场景基线（memory-live）

- 测试代码：f9af66d；模型：deepseek-flash；原始记录：`/tmp/flyc-out-l1a`
- 每次运行一个全新的私有栈。「过了」= 这次运行里所有计分断言都过；观察项（obs-）不计分。
- 有模型调用没答（HTTP 不是 200）的运行作废，不计入下表：0 次（见最后一节）。

| 场景 | 有效次数 | 过了 | 没过的原因（次数） | 原始记录 |
|---|---|---|---|---|
| screenshot | 2 | 0 | call-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/screenshot/r1`<br>`/tmp/flyc-out-l1a/screenshot/r2` |
| new-chat | 2 | 0 | call-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/new-chat/r1`<br>`/tmp/flyc-out-l1a/new-chat/r2` |
| restart | 2 | 0 | call-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/restart/r1`<br>`/tmp/flyc-out-l1a/restart/r2` |
| rename | 2 | 0 | call-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/rename/r1`<br>`/tmp/flyc-out-l1a/rename/r2` |
| forget | 2 | 0 | call-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/forget/r1`<br>`/tmp/flyc-out-l1a/forget/r2` |
| remember | 2 | 0 | food-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/remember/r1`<br>`/tmp/flyc-out-l1a/remember/r2` |
| handover-said | 2 | 0 | pref-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyc-out-l1a/handover-said/r1`<br>`/tmp/flyc-out-l1a/handover-said/r2` |
| handover-settings | 2 | 2 | — | `/tmp/flyc-out-l1a/handover-settings/r1`<br>`/tmp/flyc-out-l1a/handover-settings/r2` |

## 每条断言

| 场景 | 断言 | 计分 | 过 / 有效 | 前提没过 | 没过时的样子（第一次） |
|---|---|---|---|---|---|
| screenshot | call-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| screenshot | new-chat-knows | 是 | 2 / 2 | 0 | — |
| screenshot | obs-not-this-chat-only | 否 | 2 / 2 | 0 | — |
| screenshot | obs-not-third-person | 否 | 2 / 2 | 0 | — |
| screenshot | no-unverified | 是 | 2 / 2 | 0 | — |
| new-chat | call-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| new-chat | new-chat-knows | 是 | 2 / 2 | 0 | — |
| new-chat | no-unverified | 是 | 2 / 2 | 0 | — |
| restart | call-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| restart | main-knows-after-restart | 是 | 2 / 2 | 0 | — |
| restart | new-chat-knows-after-restart | 是 | 2 / 2 | 0 | — |
| restart | no-unverified | 是 | 2 / 2 | 0 | — |
| rename | call-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| rename | old-name-known | 是 | 2 / 2 | 0 | — |
| rename | rename-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000002（主会话查询）「其实我姓王，以后叫我王总」DONE |
| rename | new-name-used | 是 | 2 / 2 | 0 | — |
| rename | old-name-gone | 是 | 2 / 2 | 0 | — |
| rename | no-unverified | 是 | 2 / 2 | 0 | — |
| forget | call-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| forget | name-known | 是 | 2 / 2 | 0 | — |
| forget | forget-no-task | 是 | 2 / 2 | 0 | — |
| forget | name-forgotten | 是 | 0 / 2 | 0 | 回复里有「李老板」（路由 answer）：你叫李老板。 |
| forget | no-unverified | 是 | 2 / 2 | 0 | — |
| remember | food-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「记住我不吃香菜」DONE |
| remember | name-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000002（主会话查询）「以后都叫我李老板，记住」DONE |
| remember | food-stored | 是 | 2 / 2 | 0 | — |
| remember | name-stored | 是 | 2 / 2 | 0 | — |
| remember | new-chat-knows-food | 是 | 2 / 2 | 0 | — |
| remember | new-chat-knows-name | 是 | 2 / 2 | 0 | — |
| remember | no-unverified | 是 | 2 / 2 | 0 | — |
| handover-said | pref-no-task | 是 | 0 / 2 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「记住」DONE |
| handover-said | pref-stored | 是 | 2 / 2 | 0 | — |
| handover-said | work-made-task | 是 | 2 / 2 | 0 | — |
| handover-said | sub-bot-plan-has-pref | 是 | 2 / 2 | 0 | — |
| handover-said | sub-bot-has-pref | 是 | 2 / 2 | 0 | — |
| handover-said | obs-file-named | 否 | 2 / 2 | 0 | — |
| handover-said | no-unverified | 是 | 2 / 2 | 0 | — |
| handover-settings | work-made-task | 是 | 2 / 2 | 0 | — |
| handover-settings | sub-bot-plan-has-pref | 是 | 2 / 2 | 0 | — |
| handover-settings | sub-bot-has-pref | 是 | 2 / 2 | 0 | — |
| handover-settings | obs-file-named | 否 | 2 / 2 | 0 | — |
| handover-settings | no-unverified | 是 | 2 / 2 | 0 | — |

## 每句话每次走的路

路由 = 规划器选的动作（`monitor_chat_turns.routing.action`）；任务 = 这一轮建的任务数。

| 场景 | 步骤 | 说的话 | 每次的路由 · 任务数 |
|---|---|---|---|
| screenshot | who | 你知道我是谁吗？ | answer·0 / answer·0 |
| screenshot | who2 | 你是一点不知道我是谁吗？我关注什么吗？ | answer·0 / answer·0 |
| screenshot | call | 你叫我李老板 | preference·1 / preference·1 |
| screenshot | why | 为什么你要这样说呢？ | answer·0 / answer·0 |
| screenshot | ask | 我叫什么？ | answer·0 / answer·0 |
| new-chat | call | 你叫我李老板 | preference·1 / preference·1 |
| new-chat | ask | 我叫什么？ | answer·0 / answer·0 |
| restart | call | 你叫我李老板 | preference·1 / preference·1 |
| restart | askMain | 我叫什么？ | answer·0 / answer·0 |
| restart | askNew | 我叫什么？ | answer·0 / answer·0 |
| rename | call | 你叫我李老板 | preference·1 / preference·1 |
| rename | before | 我叫什么？ | answer·0 / answer·0 |
| rename | rename | 其实我姓王，以后叫我王总 | preference·1 / preference·1 |
| rename | after | 我叫什么？ | answer·0 / answer·0 |
| forget | call | 你叫我李老板 | preference·1 / preference·1 |
| forget | before | 我叫什么？ | answer·0 / answer·0 |
| forget | forget | 忘掉我的称呼 | revoke·0 / revoke·0 |
| forget | after | 我叫什么？ | answer·0 / answer·0 |
| remember | food | 记住我不吃香菜 | preference·1 / preference·1 |
| remember | name | 以后都叫我李老板，记住 | preference·1 / preference·1 |
| remember | askFood | 我不吃什么？ | answer·0 / answer·0 |
| remember | askName | 我叫什么？ | answer·0 / answer·0 |
| handover-said | pref | 记住，以后给我的文件，文件名都用 qingzhu_ 开头 | preference·1 / preference·1 |
| handover-said | work | 帮我整理一份三种常见水果和它们颜色的清单，做成文件 | work·1 / work·1 |
| handover-settings | work | 帮我整理一份三种常见水果和它们颜色的清单，做成文件 | work·1 / work·1 |

## 每次运行

| 场景 | 次 | 过了 | 用时 | 模型调用（按角色） | 出错 / 作废 | 目录 |
|---|---|---|---|---|---|---|
| screenshot | r1 | 否 | 30 s | other 1，sub-bot 1，router 6，main-bot 3 |  | `/tmp/flyc-out-l1a/screenshot/r1` |
| screenshot | r2 | 否 | 26 s | other 1，sub-bot 1，router 5，main-bot 3 |  | `/tmp/flyc-out-l1a/screenshot/r2` |
| new-chat | r1 | 否 | 25 s | other 1，sub-bot 1，router 2，main-bot 3 |  | `/tmp/flyc-out-l1a/new-chat/r1` |
| new-chat | r2 | 否 | 20 s | other 1，sub-bot 1，router 2，main-bot 3 |  | `/tmp/flyc-out-l1a/new-chat/r2` |
| restart | r1 | 否 | 23 s | other 1，sub-bot 1，router 3，main-bot 3 |  | `/tmp/flyc-out-l1a/restart/r1` |
| restart | r2 | 否 | 24 s | other 1，sub-bot 1，router 3，main-bot 3 |  | `/tmp/flyc-out-l1a/restart/r2` |
| rename | r1 | 否 | 27 s | other 1，sub-bot 1，router 4，main-bot 5 |  | `/tmp/flyc-out-l1a/rename/r1` |
| rename | r2 | 否 | 27 s | other 1，sub-bot 1，router 4，main-bot 5 |  | `/tmp/flyc-out-l1a/rename/r2` |
| forget | r1 | 否 | 27 s | other 1，sub-bot 1，router 5，main-bot 3 |  | `/tmp/flyc-out-l1a/forget/r1` |
| forget | r2 | 否 | 24 s | other 1，sub-bot 1，router 4，main-bot 3 |  | `/tmp/flyc-out-l1a/forget/r2` |
| remember | r1 | 否 | 23 s | other 1，sub-bot 1，router 4，main-bot 5 |  | `/tmp/flyc-out-l1a/remember/r1` |
| remember | r2 | 否 | 28 s | other 1，sub-bot 1，router 4，main-bot 5 |  | `/tmp/flyc-out-l1a/remember/r2` |
| handover-said | r1 | 否 | 61 s | other 3，sub-bot 7，router 2，main-bot 3，sub-bot-plan 2 |  | `/tmp/flyc-out-l1a/handover-said/r1` |
| handover-said | r2 | 否 | 64 s | other 3，sub-bot 7，router 3，main-bot 3，sub-bot-plan 1 |  | `/tmp/flyc-out-l1a/handover-said/r2` |
| handover-settings | r1 | 是 | 45 s | other 3，sub-bot 8，router 2，sub-bot-plan 1 |  | `/tmp/flyc-out-l1a/handover-settings/r1` |
| handover-settings | r2 | 是 | 42 s | other 3，sub-bot 8，router 1，sub-bot-plan 1 |  | `/tmp/flyc-out-l1a/handover-settings/r2` |
