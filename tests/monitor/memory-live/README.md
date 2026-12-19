# moni 的记忆 · 真链路场景（memory-live）

主人说过的称呼、偏好，换个对话、重启以后还在不在；改了、忘了以后对不对；交办时子 Bot 带没带上。每个场景从真输入框打字，经 MonitorBot（server + worker）→ 自己起的 OpenMausBot（源码只读）→ 真 DeepSeek，跑到出结果。只用编的对话。

来源：R0a 的探针（`/tmp/flym-probe/`，诊断报告 `~/.kiro/crew/workspace/reports/memory-v1/R0a-diagnosis.md`）。这里把它变成仓库里的场景数据和一条命令。

## 怎么跑

```sh
cd <worktree>
npx vite build        # 页面从 dist/web 出
node --env-file=<主工作区>/.env tests/monitor/memory-live/run.mjs /tmp/flyl-out [场景,...] [--reps 5] [--parallel 4]
```

- 不写场景就跑全部；每个场景默认跑 5 次（同一句话结果会变）；默认同时跑 2 个栈（4 个时这台机器报内存压力）。
- 每次运行都是一个全新的私有栈，互相看不到对方的记忆；一次跑完，它的进程和集群都停掉，这个位置才开下一次。
- 有效的那次不重跑，所以中途停了再跑同一条命令会接着跑。
- 作废：一次运行里只要有一次模型调用没答（`relay.jsonl` 里 HTTP 不是 200），这次就说明不了记忆，不计入表；再跑同一条命令时它的目录挪成 `r<n>-void-<时间>`，重跑这一次。
- 开栈前先查 DeepSeek 余额（`/user/balance`，不调模型、不花钱），没余额就不开栈；跑的过程中一遇到 402（余额不足）就不再开新栈。
- `OMB_SOURCE` 默认 `~/Desktop/bot-project/OpenMausBot`，`FLYA_MODEL` 默认 `deepseek-flash`（R0a 用的）。DeepSeek key 只从 `--env-file` 进环境，不写进任何文件。
- 只重画表：`node tests/monitor/memory-live/run.mjs /tmp/flyl-out --table`；`--also <目录>,<目录>` 把别的输出目录里的有效运行一起算进表。
- 单跑一次：`node --env-file=<主工作区>/.env tests/monitor/memory-live/one.mjs <目录> <场景>`。

产出在 `<输出目录>`：`baseline.md`（基线表）、`baseline.json`（每次运行的回复、路由、任务、断言结果），以及每次运行一个目录 `<场景>/r<n>/`：

| 文件 | 内容 |
|---|---|
| `result.json` | 这次的断言结果、每一步的回复和路由、建了哪些任务、每步之后哪里存着那几个词、每次模型调用的角色 |
| `transcript.json` | 一步一行，边跑边写 |
| `prompts.jsonl` / `responses.jsonl` | 每次模型调用的完整输入（messages、工具名、角色）和模型回的原文、工具调用。不记请求头 |
| `db-dump.json` | 对话、任务、偏好表、决定表、记忆审计（只为看，断言不读它） |
| `omb-memory/` | OpenMausBot 的 Bot 工作区（MEMORY.md 等）和记忆流水 |
| `shots/` | 每一步之后的页面截图 |
| `logs/`、`pids.txt`、`relay.jsonl` | stack.mjs 的日志、起过的进程、中继记录 |

## 场景（scenarios.mjs）

场景是数据，一个场景一个对象。设计定下的 M1–Mn 直接往 `scenarios` 里加：写 `steps`（在哪个对话说什么、重启、在设置里存偏好）和 `checks`（下面几种断言）。

| 场景 | 做什么 |
|---|---|
| screenshot | 截图 2 的四句（你知道我是谁吗？／我关注什么吗？／你叫我李老板／为什么你要这样说呢？），再像截图 1 那样在新对话问「我叫什么？」 |
| new-chat | 「你叫我李老板」，新对话问「我叫什么？」 |
| restart | 「你叫我李老板」，重启 server 和 worker，主会话和新对话各问一次 |
| rename | 先叫李老板、新对话确认记得；「其实我姓王，以后叫我王总」；新对话再问 |
| forget | 先叫李老板、新对话确认记得；「忘掉我的称呼」；新对话再问 |
| remember | 「记住我不吃香菜」「以后都叫我李老板，记住」；新对话分别问 |
| handover-said | 主会话说「记住，以后给我的文件，文件名都用 qingzhu_ 开头」，新对话交办一件做文件的事 |
| handover-settings | 同上，但偏好在「设置 · 偏好」里存（页面用的那个接口） |

交办场景用 `qingzhu_` 而不是 CSV：子 Bot 规划的提示词里本来就到处是 CSV，查不出偏好有没有带上。交办放在新对话里，免得同一对话的最近几轮把偏好顺带进去。

## 断言（checks.mjs）

只写跟「存在哪」无关的（记忆存哪还没定）：

| 断言 | 意思 |
|---|---|
| `reply/replies + has/lacks` | 那一步的回复里有／没有这几个字（只用来查称呼、香菜这类主人说过的词） |
| `anyReply + lacks` | 整次运行没有一句回复是「我没能核对这条消息」（每个场景都带） |
| `noTask` | 那一句没有建任务。主会话查询那种行也算：它一样出现在任务列表里 |
| `task` | 交办那一句建了任务（交办断言的前提） |
| `stored` | 那一步之后，有个不是对话、任务、日志的地方存着这个词：库里除对话／任务／日志／子 Bot 那几类表以外的任何表（`one.mjs` 的 `NOT_MEMORY`），或 OpenMausBot 的 Bot 工作区（不含每轮流水 `memory/log/`）和 About me。设计新加的表不用改这里就能找到 |
| `inputs` | 某个角色（子 Bot 规划、子 Bot）的模型调用里至少一次带着这个词；`about` 限定只看关于这件交办的调用 |
| `files` | 交付文件的名字里有这个词（只做观察） |

- `requires`：前提没过时记「前提没过」，不算过。例如「忘掉以后新对话说不出李老板」只在忘掉之前新对话确实说得出时才有意义。
- `gate: false`（id 以 `obs-` 开头）：只观察，不计入这次运行过没过。截图里的怪话（「这段对话」「moni 的用户」）先这样记着，等设计定了措辞再改成断言。
- 断言库里哪一行、回复里用哪几个字这类，等设计定了再加。

模型调用的角色由 `hooks.mjs roleOf` 从调用本身认：有文件工具的是子 Bot（OpenCode）；带「子 Bot 规格 JSON Schema」的是子 Bot 规划；带「为主助手决定如何回复用户」的是选路的规划器；带 moni_find / moni_call 的是主 Bot。

## 和 stack.mjs 的关系

栈只 import `tests/monitor/flywheel-e2e/stack.mjs`（飞轮线的文件），不改它。它还没有的三样，在 `hooks.mjs` 里从外面补：

1. 临时目录用 `/tmp/flyl-*`（环境变量 `MEMORY_LIVE_TMP` 可换前缀，两条线同时跑时各用各的）：替换 `fs/promises.mkdtemp` 的前缀。
2. 记下每次模型调用的输入和回复：包一层 `globalThis.fetch`（中继用它转给 DeepSeek），只记请求体和回复体。
3. 重启 server 和 worker：替换 `child_process.spawn` 记下 stack.mjs 起 server 时的命令和环境，停掉它，用 `ctx.restartWorker()` 重启 worker，再用同样的命令和环境起 server。

1 和 3 靠 `module.syncBuiltinESMExports()` 改 stack.mjs 引入的内置函数，是权宜之计。stack.mjs 加上 `options.tmpPrefix`、`options.onModelCall` 和 `ctx.restartServer` 以后改用它们，删掉这些包装。集群里的超级用户仍叫 `flya_owner`（stack.mjs 写死），只在每次运行自己的私有集群里。

和 flywheel-e2e/run.mjs 一样，只自动同意「在没有沙箱隔离的情况下运行验收用的检查命令」这一种卡（测试程序本身在沙箱里），每次都记在 `env-approvals.json`。

## 跑完以后

stack.mjs 停掉每次运行起的进程，停掉私有集群并留着（代理不能删库）。每次运行的 `pids.txt` 末尾写着 `kept stopped cluster /tmp/flyl-XXXXXX/pg (database flyl_memory_test)`，里面只有这次的合成数据，确认后由主人删掉这些 `/tmp/flyl-*` 目录。

## 测不出的

两个成员互相看不到记忆：桌面个人模式只有一个人，真链路测不出，要用库级测试锁（`server/monitor/memory/memory.test.ts`）。
