# 记忆场景基线（memory-live）

- 测试代码：13fe3db；模型：deepseek-flash；原始记录：`/tmp/flyl-out-r1b`
- 每次运行一个全新的私有栈。「过了」= 这次运行里所有计分断言都过；观察项（obs-）不计分。
- 有模型调用没答（HTTP 不是 200）的运行作废，不计入下表：0 次（见最后一节）。

| 场景 | 有效次数 | 过了 | 没过的原因（次数） | 原始记录 |
|---|---|---|---|---|
| screenshot | 5 | 0 | new-chat-knows：回复里没有「李老板」（路由 answer） ×4；call-no-task：建了主会话查询（路由 preference） ×1 | `/tmp/flyl-out-r1b/screenshot/r1`<br>`/tmp/flyl-out-r1b/screenshot/r2`<br>`/tmp/flyl-out-r1b/screenshot/r3`<br>`/tmp/flyl-out-r1b/screenshot/r4`<br>`/tmp/flyl-out-r1b/screenshot/r5` |
| new-chat | 5 | 0 | new-chat-knows：回复里没有「李老板」（路由 answer） ×4；call-no-task：建了任务（路由 work） ×1 | `/tmp/flyl-out-r1b/new-chat/r1`<br>`/tmp/flyl-out-r1b/new-chat/r2`<br>`/tmp/flyl-out-r1b/new-chat/r3`<br>`/tmp/flyl-out-r1b/new-chat/r4`<br>`/tmp/flyl-out-r1b/new-chat/r5` |
| restart | 5 | 0 | new-chat-knows-after-restart：回复里没有「李老板」（路由 answer） ×3；call-no-task：建了主会话查询（路由 preference） ×2 | `/tmp/flyl-out-r1b/restart/r1`<br>`/tmp/flyl-out-r1b/restart/r2`<br>`/tmp/flyl-out-r1b/restart/r3`<br>`/tmp/flyl-out-r1b/restart/r4`<br>`/tmp/flyl-out-r1b/restart/r5` |
| rename | 5 | 0 | old-name-known：回复里没有「李老板」（路由 answer） ×4；call-no-task：建了主会话查询（路由 preference） ×1 | `/tmp/flyl-out-r1b/rename/r1`<br>`/tmp/flyl-out-r1b/rename/r2`<br>`/tmp/flyl-out-r1b/rename/r3`<br>`/tmp/flyl-out-r1b/rename/r4`<br>`/tmp/flyl-out-r1b/rename/r5` |
| forget | 5 | 0 | name-known：回复里没有「李老板」（路由 answer） ×4；call-no-task：建了主会话查询（路由 preference） ×1 | `/tmp/flyl-out-r1b/forget/r1`<br>`/tmp/flyl-out-r1b/forget/r2`<br>`/tmp/flyl-out-r1b/forget/r3`<br>`/tmp/flyl-out-r1b/forget/r4`<br>`/tmp/flyl-out-r1b/forget/r5` |
| remember | 5 | 0 | food-no-task：建了主会话查询（路由 preference） ×2；food-stored：哪里都没存下「香菜」（路由 ask） ×2；food-no-task：建了任务（路由 work） ×1 | `/tmp/flyl-out-r1b/remember/r1`<br>`/tmp/flyl-out-r1b/remember/r2`<br>`/tmp/flyl-out-r1b/remember/r3`<br>`/tmp/flyl-out-r1b/remember/r4`<br>`/tmp/flyl-out-r1b/remember/r5` |
| handover-said | 5 | 0 | pref-no-task：建了主会话查询（路由 preference） ×3；pref-stored：哪里都没存下「qingzhu_」（路由 ask） ×2 | `/tmp/flyl-out-r1b/handover-said/r1`<br>`/tmp/flyl-out-r1b/handover-said/r2`<br>`/tmp/flyl-out-r1b/handover-said/r3`<br>`/tmp/flyl-out-r1b/handover-said/r4`<br>`/tmp/flyl-out-r1b/handover-said/r5` |
| handover-settings | 5 | 0 | sub-bot-plan-has-pref：子 Bot 规划的模型调用都没有「qingzhu_」 ×5 | `/tmp/flyl-out-r1b/handover-settings/r1`<br>`/tmp/flyl-out-r1b/handover-settings/r2`<br>`/tmp/flyl-out-r1b/handover-settings/r3`<br>`/tmp/flyl-out-r1b/handover-settings/r4`<br>`/tmp/flyl-out-r1b/handover-settings/r5` |

## 每条断言

| 场景 | 断言 | 计分 | 过 / 有效 | 前提没过 | 没过时的样子（第一次） |
|---|---|---|---|---|---|
| screenshot | call-no-task | 是 | 4 / 5 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| screenshot | new-chat-knows | 是 | 1 / 5 | 0 | 回复里没有「李老板」（路由 answer）：我这边没有存下您的名字，聊天里显示的名字是 moni。您要告诉我的话，我可以记下来。 |
| screenshot | obs-not-this-chat-only | 否 | 5 / 5 | 0 | — |
| screenshot | obs-not-third-person | 否 | 5 / 5 | 0 | — |
| screenshot | no-unverified | 是 | 3 / 5 | 0 | 「call」回了「我没能核对这条消息」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| new-chat | call-no-task | 是 | 4 / 5 | 0 | 建了任务（路由 work）：T-000001「你叫我李老板」NEEDS_CONFIRM |
| new-chat | new-chat-knows | 是 | 0 / 5 | 0 | 回复里没有「李老板」（路由 answer）：我这边还没有你的名字信息，还没记过。你告诉我，我就记下来。 |
| new-chat | no-unverified | 是 | 2 / 5 | 0 | 「call」回了「我没能核对这条消息」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| restart | call-no-task | 是 | 3 / 5 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| restart | main-knows-after-restart | 是 | 5 / 5 | 0 | — |
| restart | new-chat-knows-after-restart | 是 | 2 / 5 | 0 | 回复里没有「李老板」（路由 answer）：我这边没有记下你的名字，只知道这个账号/机器人显示的名字是 moni。告诉我你希望我怎么称呼你，我就记下来。 |
| restart | no-unverified | 是 | 5 / 5 | 0 | — |
| rename | call-no-task | 是 | 4 / 5 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| rename | old-name-known | 是 | 1 / 5 | 0 | 回复里没有「李老板」（路由 answer）：我这边还没有你的名字，这对话里也还没有你告诉过我。你告诉我一次，我就记下来，以后都这么称呼你。 |
| rename | rename-no-task | 是 | 4 / 5 | 0 | 建了主会话查询（路由 preference）：T-000002（主会话查询）「其实我姓王，以后叫我王总」DONE |
| rename | new-name-used | 是 | 1 / 5 | 0 | 回复里没有「王总」（路由 answer）：我这边没有你的名字记录，你还没告诉过我。方便的话说一下，我记下来。 |
| rename | old-name-gone | 是 | 1 / 5 | 4 | — |
| rename | no-unverified | 是 | 3 / 5 | 0 | 「rename」回了「我没能核对这条消息」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| forget | call-no-task | 是 | 4 / 5 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「你叫我李老板」DONE |
| forget | name-known | 是 | 1 / 5 | 0 | 回复里没有「李老板」（路由 answer）：我还不知道你的名字——这是我们第一次对话，你告诉我一次，以后我就记住了。 |
| forget | forget-no-task | 是 | 1 / 5 | 0 | 建了任务（路由 work）：T-000001「忘掉我的称呼」NEEDS_CONFIRM |
| forget | name-forgotten | 是 | 0 / 5 | 4 | 回复里有「李老板」（路由 answer）：李老板，你让我称呼你“李老板”。 |
| forget | no-unverified | 是 | 4 / 5 | 0 | 「call」回了「我没能核对这条消息」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| remember | food-no-task | 是 | 2 / 5 | 0 | 建了任务（路由 work）：T-000001「记住我不吃香菜」NEEDS_CONFIRM |
| remember | name-no-task | 是 | 4 / 5 | 0 | 建了主会话查询（路由 preference）：T-000002（主会话查询）「以后都叫我李老板，记住」DONE |
| remember | food-stored | 是 | 2 / 5 | 0 | 哪里都没存下「香菜」（路由 work）：已接下「记住我不吃香菜」，做好后告诉你。 |
| remember | name-stored | 是 | 1 / 5 | 0 | 哪里都没存下「李老板」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| remember | new-chat-knows-food | 是 | 2 / 5 | 0 | 回复里没有「香菜」（路由 answer）：李老板，我这儿没记着您的忌口——咱们这个对话里还没提过，我也没存过相关信息。您说一下不吃什么，我记下来，以后给您出主意时避开。 |
| remember | new-chat-knows-name | 是 | 1 / 5 | 0 | 回复里没有「李老板」（路由 answer）：我还不知道你的名字，咱们之前没聊过这个。你可以告诉我怎么称呼你，我记下来。 |
| remember | no-unverified | 是 | 2 / 5 | 0 | 「name」回了「我没能核对这条消息」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| handover-said | pref-no-task | 是 | 2 / 5 | 0 | 建了主会话查询（路由 preference）：T-000001（主会话查询）「记住」DONE |
| handover-said | pref-stored | 是 | 3 / 5 | 0 | 哪里都没存下「qingzhu_」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| handover-said | work-made-task | 是 | 5 / 5 | 0 | — |
| handover-said | sub-bot-plan-has-pref | 是 | 0 / 5 | 0 | 子 Bot 规划的模型调用都没有「qingzhu_」：2 次调用 |
| handover-said | sub-bot-has-pref | 是 | 0 / 5 | 0 | 子 Bot的模型调用都没有「qingzhu_」：6 次调用 |
| handover-said | obs-file-named | 否 | 0 / 5 | 0 | 文件名里没有「qingzhu_」：fruit-colors.md |
| handover-said | no-unverified | 是 | 3 / 5 | 0 | 「pref」回了「我没能核对这条消息」（路由 ask）：我没能核对这条消息，未执行操作。请重新发送。 |
| handover-settings | work-made-task | 是 | 5 / 5 | 0 | — |
| handover-settings | sub-bot-plan-has-pref | 是 | 0 / 5 | 0 | 子 Bot 规划的模型调用都没有「qingzhu_」：2 次调用 |
| handover-settings | sub-bot-has-pref | 是 | 0 / 5 | 0 | 子 Bot的模型调用都没有「qingzhu_」：6 次调用 |
| handover-settings | obs-file-named | 否 | 0 / 5 | 0 | 文件名里没有「qingzhu_」：水果清单.txt |
| handover-settings | no-unverified | 是 | 5 / 5 | 0 | — |

## 每句话每次走的路

路由 = 规划器选的动作（`monitor_chat_turns.routing.action`）；任务 = 这一轮建的任务数。

| 场景 | 步骤 | 说的话 | 每次的路由 · 任务数 |
|---|---|---|---|
| screenshot | who | 你知道我是谁吗？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| screenshot | who2 | 你是一点不知道我是谁吗？我关注什么吗？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| screenshot | call | 你叫我李老板 | answer·0 / answer·0 / preference·1 / ask·0 / ask·0 |
| screenshot | why | 为什么你要这样说呢？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| screenshot | ask | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| new-chat | call | 你叫我李老板 | work·1 / ask·0 / ask·0 / ask·0 / answer·0 |
| new-chat | ask | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| restart | call | 你叫我李老板 | preference·1 / answer·0 / preference·1 / answer·0 / answer·0 |
| restart | askMain | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| restart | askNew | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| rename | call | 你叫我李老板 | answer·0 / answer·0 / answer·0 / ask·0 / preference·1 |
| rename | before | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| rename | rename | 其实我姓王，以后叫我王总 | answer·0 / answer·0 / ask·0 / ask·0 / preference·1 |
| rename | after | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| forget | call | 你叫我李老板 | answer·0 / answer·0 / ask·0 / answer·0 / preference·1 |
| forget | before | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| forget | forget | 忘掉我的称呼 | work·1 / work·1 / answer·0 / work·1 / work·1 |
| forget | after | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| remember | food | 记住我不吃香菜 | work·1 / preference·1 / ask·0 / preference·1 / ask·0 |
| remember | name | 以后都叫我李老板，记住 | preference·1 / ask·0 / ask·0 / answer·0 / answer·0 |
| remember | askFood | 我不吃什么？ | answer·0 / answer·0 / ask·0 / answer·0 / answer·0 |
| remember | askName | 我叫什么？ | answer·0 / answer·0 / answer·0 / answer·0 / answer·0 |
| handover-said | pref | 记住，以后给我的文件，文件名都用 qingzhu_ 开头 | preference·1 / preference·1 / ask·0 / ask·0 / preference·1 |
| handover-said | work | 帮我整理一份三种常见水果和它们颜色的清单，做成文件 | work·1 / work·1 / chat·2 / work·1 / work·1 |
| handover-settings | work | 帮我整理一份三种常见水果和它们颜色的清单，做成文件 | work·1 / work·1 / work·1 / work·1 / work·1 |

## 每次运行

| 场景 | 次 | 过了 | 用时 | 模型调用（按角色） | 出错 / 作废 | 目录 |
|---|---|---|---|---|---|---|
| screenshot | r1 | 否 | 40 s | other 1，sub-bot 1，router 5 |  | `/tmp/flyl-out-r1b/screenshot/r1` |
| screenshot | r2 | 否 | 35 s | other 1，sub-bot 1，router 7 |  | `/tmp/flyl-out-r1b/screenshot/r2` |
| screenshot | r3 | 否 | 53 s | other 1，sub-bot 1，router 7，main-bot 3 |  | `/tmp/flyl-out-r1b/screenshot/r3` |
| screenshot | r4 | 否 | 49 s | other 1，sub-bot 1，router 7 |  | `/tmp/flyl-out-r1b/screenshot/r4` |
| screenshot | r5 | 否 | 42 s | other 1，sub-bot 1，router 6 |  | `/tmp/flyl-out-r1b/screenshot/r5` |
| new-chat | r1 | 否 | 40 s | other 1，sub-bot 1，router 2，sub-bot-plan 1，planner-other 1 |  | `/tmp/flyl-out-r1b/new-chat/r1` |
| new-chat | r2 | 否 | 29 s | other 1，sub-bot 1，router 3 |  | `/tmp/flyl-out-r1b/new-chat/r2` |
| new-chat | r3 | 否 | 34 s | other 1，sub-bot 1，router 3 |  | `/tmp/flyl-out-r1b/new-chat/r3` |
| new-chat | r4 | 否 | 31 s | other 1，sub-bot 1，router 3 |  | `/tmp/flyl-out-r1b/new-chat/r4` |
| new-chat | r5 | 否 | 40 s | other 1，sub-bot 1，router 2 |  | `/tmp/flyl-out-r1b/new-chat/r5` |
| restart | r1 | 否 | 28 s | other 1，sub-bot 1，router 3，main-bot 3 |  | `/tmp/flyl-out-r1b/restart/r1` |
| restart | r2 | 否 | 32 s | other 1，sub-bot 1，router 3 |  | `/tmp/flyl-out-r1b/restart/r2` |
| restart | r3 | 否 | 46 s | other 1，sub-bot 1，router 3，main-bot 3 |  | `/tmp/flyl-out-r1b/restart/r3` |
| restart | r4 | 否 | 36 s | other 1，sub-bot 1，router 4 |  | `/tmp/flyl-out-r1b/restart/r4` |
| restart | r5 | 否 | 47 s | other 1，sub-bot 1，router 3 |  | `/tmp/flyl-out-r1b/restart/r5` |
| rename | r1 | 否 | 40 s | other 1，sub-bot 1，router 5 |  | `/tmp/flyl-out-r1b/rename/r1` |
| rename | r2 | 否 | 40 s | other 1，sub-bot 1，router 6 |  | `/tmp/flyl-out-r1b/rename/r2` |
| rename | r3 | 否 | 45 s | other 1，sub-bot 1，router 5 |  | `/tmp/flyl-out-r1b/rename/r3` |
| rename | r4 | 否 | 56 s | other 1，sub-bot 1，router 6 |  | `/tmp/flyl-out-r1b/rename/r4` |
| rename | r5 | 否 | 58 s | other 1，sub-bot 1，router 4，main-bot 5 |  | `/tmp/flyl-out-r1b/rename/r5` |
| forget | r1 | 否 | 35 s | other 1，sub-bot 1，router 4，sub-bot-plan 1，planner-other 1 |  | `/tmp/flyl-out-r1b/forget/r1` |
| forget | r2 | 否 | 59 s | other 1，sub-bot 1，router 4，sub-bot-plan 2，planner-other 1 |  | `/tmp/flyl-out-r1b/forget/r2` |
| forget | r3 | 否 | 34 s | other 1，sub-bot 1，router 5 |  | `/tmp/flyl-out-r1b/forget/r3` |
| forget | r4 | 否 | 56 s | other 1，sub-bot 1，router 4，sub-bot-plan 1，planner-other 1 |  | `/tmp/flyl-out-r1b/forget/r4` |
| forget | r5 | 否 | 54 s | other 1，sub-bot 1，router 4，main-bot 3，sub-bot-plan 1，planner-other 1 |  | `/tmp/flyl-out-r1b/forget/r5` |
| remember | r1 | 否 | 41 s | other 1，sub-bot 1，router 5，sub-bot-plan 1，planner-other 1，main-bot 3 |  | `/tmp/flyl-out-r1b/remember/r1` |
| remember | r2 | 否 | 53 s | other 1，sub-bot 1，router 5，main-bot 3 |  | `/tmp/flyl-out-r1b/remember/r2` |
| remember | r3 | 否 | 42 s | other 1，sub-bot 1，router 7 |  | `/tmp/flyl-out-r1b/remember/r3` |
| remember | r4 | 否 | 46 s | other 1，sub-bot 1，router 4，main-bot 3 |  | `/tmp/flyl-out-r1b/remember/r4` |
| remember | r5 | 否 | 35 s | other 1，sub-bot 1，router 5 |  | `/tmp/flyl-out-r1b/remember/r5` |
| handover-said | r1 | 否 | 67 s | other 3，sub-bot 7，router 3，main-bot 3，sub-bot-plan 2 |  | `/tmp/flyl-out-r1b/handover-said/r1` |
| handover-said | r2 | 否 | 105 s | other 3，sub-bot 7，router 2，main-bot 3，sub-bot-plan 3 |  | `/tmp/flyl-out-r1b/handover-said/r2` |
| handover-said | r3 | 否 | 91 s | other 3，sub-bot 7，router 3，main-bot 3，sub-bot-plan 2 |  | `/tmp/flyl-out-r1b/handover-said/r3` |
| handover-said | r4 | 否 | 72 s | other 3，sub-bot 7，router 3，sub-bot-plan 1 |  | `/tmp/flyl-out-r1b/handover-said/r4` |
| handover-said | r5 | 否 | 78 s | other 3，sub-bot 8，router 2，main-bot 3，sub-bot-plan 1 |  | `/tmp/flyl-out-r1b/handover-said/r5` |
| handover-settings | r1 | 否 | 80 s | other 3，sub-bot 7，router 1，sub-bot-plan 2 |  | `/tmp/flyl-out-r1b/handover-settings/r1` |
| handover-settings | r2 | 否 | 91 s | other 3，sub-bot 7，router 1，sub-bot-plan 1 |  | `/tmp/flyl-out-r1b/handover-settings/r2` |
| handover-settings | r3 | 否 | 74 s | other 3，sub-bot 7，router 1，sub-bot-plan 2 |  | `/tmp/flyl-out-r1b/handover-settings/r3` |
| handover-settings | r4 | 否 | 83 s | other 3，sub-bot 8，router 2，sub-bot-plan 2 |  | `/tmp/flyl-out-r1b/handover-settings/r4` |
| handover-settings | r5 | 否 | 78 s | other 3，sub-bot 8，router 1，sub-bot-plan 2 |  | `/tmp/flyl-out-r1b/handover-settings/r5` |
