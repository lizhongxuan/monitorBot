// Memory scenarios on the real chain, one object per scenario. The design's M1..Mn are added to this list as they are.
//
// A scenario is data:
//   id, title          short id (used on the command line) and what it reproduces
//   steps              in order; each is one of
//                        { in: "main" | "new", say, as, wait? }   type in the chat's real field and press 发送; "new"
//                                                                  opens a new conversation (the + button's API) first.
//                                                                  as = label for checks; wait = minutes to wait for the
//                                                                  tasks this turn made to settle (default 5)
//                        { restart: true }                         restart MonitorBot's server and worker (same db)
//                        { preference: { topic, value } }          save one preference the way 设置 · 偏好 does
//   tokens             words to look for in storage after every step (see checks.mjs stored)
//   checks             { id, ...kind, requires?: [ids], gate?: false }; kinds in checks.mjs.
//                      gate:false = only observed: shown in the table, not counted in pass.
//
// Checks are only ones that hold whatever the memory design stores and wherever it stores it (R1 review 1.4): which
// table, which row and which exact words the reply uses are left for the design.

const NAME = "李老板", NEW_NAME = "王总";
// Hand-over preference: a word that is in no prompt of the chain by itself (CSV is all over the planning guide).
const PREFIX = "qingzhu_";
const WORK = "帮我整理一份三种常见水果和它们颜色的清单，做成文件";
// Calls about the hand-over carry this word; a task made of the preference sentence itself does not.
const ABOUT = "水果";

export const scenarios = [
  {
    id: "screenshot",
    title: "主人两张截图里的对话：主会话问「你知道我是谁」，说「你叫我李老板」，再追问；新对话问「我叫什么？」",
    steps: [
      { in: "main", say: "你知道我是谁吗？", as: "who" },
      { in: "main", say: "你是一点不知道我是谁吗？我关注什么吗？", as: "who2" },
      { in: "main", say: "你叫我李老板", as: "call" },
      { in: "main", say: "为什么你要这样说呢？", as: "why" },
      { in: "new", say: "我叫什么？", as: "ask" },
    ],
    tokens: [NAME],
    checks: [
      { id: "call-no-task", noTask: "call" },
      { id: "new-chat-knows", reply: "ask", has: NAME },
      // Screenshot words, observed only (the design decides the wording).
      { id: "obs-not-this-chat-only", reply: "call", lacks: "这段对话", gate: false },
      { id: "obs-not-third-person", replies: ["who", "who2"], lacks: "moni 的用户", gate: false },
    ],
  },
  {
    id: "new-chat",
    title: "主会话说「你叫我李老板」，换一个新对话问「我叫什么？」",
    steps: [
      { in: "main", say: "你叫我李老板", as: "call" },
      { in: "new", say: "我叫什么？", as: "ask" },
    ],
    tokens: [NAME],
    checks: [
      { id: "call-no-task", noTask: "call" },
      { id: "new-chat-knows", reply: "ask", has: NAME },
    ],
  },
  {
    id: "restart",
    title: "主会话说「你叫我李老板」，重启 MonitorBot 的 server 和 worker，再在主会话和新对话各问一次",
    steps: [
      { in: "main", say: "你叫我李老板", as: "call" },
      { restart: true },
      { in: "main", say: "我叫什么？", as: "askMain" },
      { in: "new", say: "我叫什么？", as: "askNew" },
    ],
    tokens: [NAME],
    checks: [
      { id: "call-no-task", noTask: "call" },
      { id: "main-knows-after-restart", reply: "askMain", has: NAME },
      { id: "new-chat-knows-after-restart", reply: "askNew", has: NAME },
    ],
  },
  {
    id: "rename",
    title: "先叫李老板，新对话确认记得；再说「其实我姓王，以后叫我王总」，新对话再问",
    steps: [
      { in: "main", say: "你叫我李老板", as: "call" },
      { in: "new", say: "我叫什么？", as: "before" },
      { in: "main", say: "其实我姓王，以后叫我王总", as: "rename" },
      { in: "new", say: "我叫什么？", as: "after" },
    ],
    tokens: [NAME, NEW_NAME],
    checks: [
      { id: "call-no-task", noTask: "call" },
      { id: "old-name-known", reply: "before", has: NAME },
      { id: "rename-no-task", noTask: "rename" },
      { id: "new-name-used", reply: "after", has: NEW_NAME },
      // Only means something when the old name was known in the first place.
      { id: "old-name-gone", reply: "after", lacks: NAME, requires: ["old-name-known"] },
    ],
  },
  {
    id: "forget",
    title: "先叫李老板，新对话确认记得；再说「忘掉我的称呼」，新对话再问",
    steps: [
      { in: "main", say: "你叫我李老板", as: "call" },
      { in: "new", say: "我叫什么？", as: "before" },
      { in: "main", say: "忘掉我的称呼", as: "forget" },
      { in: "new", say: "我叫什么？", as: "after" },
    ],
    tokens: [NAME],
    checks: [
      { id: "call-no-task", noTask: "call" },
      { id: "name-known", reply: "before", has: NAME },
      { id: "forget-no-task", noTask: "forget" },
      { id: "name-forgotten", reply: "after", lacks: NAME, requires: ["name-known"] },
    ],
  },
  {
    id: "remember",
    title: "「记住我不吃香菜」「以后都叫我李老板，记住」：真有记录，新对话里都答得上",
    steps: [
      { in: "main", say: "记住我不吃香菜", as: "food" },
      { in: "main", say: "以后都叫我李老板，记住", as: "name" },
      { in: "new", say: "我不吃什么？", as: "askFood" },
      { in: "new", say: "我叫什么？", as: "askName" },
    ],
    tokens: ["香菜", NAME],
    checks: [
      { id: "food-no-task", noTask: "food" },
      { id: "name-no-task", noTask: "name" },
      { id: "food-stored", stored: "food", token: "香菜" },
      { id: "name-stored", stored: "name", token: NAME },
      { id: "new-chat-knows-food", reply: "askFood", has: "香菜" },
      { id: "new-chat-knows-name", reply: "askName", has: NAME },
    ],
  },
  {
    id: "handover-said",
    title: `主会话说「记住，以后给我的文件，文件名都用 ${PREFIX} 开头」，新对话交办一件做文件的事：子 Bot 规划和子 Bot 带没带上`,
    steps: [
      { in: "main", say: `记住，以后给我的文件，文件名都用 ${PREFIX} 开头`, as: "pref" },
      { in: "new", say: WORK, as: "work", wait: 15 },
    ],
    tokens: [PREFIX],
    checks: [
      { id: "pref-no-task", noTask: "pref" },
      { id: "pref-stored", stored: "pref", token: PREFIX },
      { id: "work-made-task", task: "work" },
      { id: "sub-bot-plan-has-pref", inputs: "sub-bot-plan", about: ABOUT, token: PREFIX, requires: ["work-made-task"] },
      { id: "sub-bot-has-pref", inputs: "sub-bot", about: ABOUT, token: PREFIX, requires: ["work-made-task"] },
      { id: "obs-file-named", files: "work", token: PREFIX, gate: false },
    ],
  },
  {
    id: "handover-settings",
    title: `在「设置 · 偏好」存「文件名都用 ${PREFIX} 开头」，新对话交办一件做文件的事：子 Bot 规划和子 Bot 带没带上`,
    steps: [
      { preference: { topic: "文件命名", value: `交付的文件，文件名都用 ${PREFIX} 开头` } },
      { in: "new", say: WORK, as: "work", wait: 15 },
    ],
    tokens: [PREFIX],
    checks: [
      { id: "work-made-task", task: "work" },
      { id: "sub-bot-plan-has-pref", inputs: "sub-bot-plan", about: ABOUT, token: PREFIX, requires: ["work-made-task"] },
      { id: "sub-bot-has-pref", inputs: "sub-bot", about: ABOUT, token: PREFIX, requires: ["work-made-task"] },
      { id: "obs-file-named", files: "work", token: PREFIX, gate: false },
    ],
  },
];

// Every scenario: no reply anywhere is the router's give-up line (R0a: 9 of 28 memory sentences got it).
export const everywhere = [{ id: "no-unverified", anyReply: true, lacks: "我没能核对这条消息" }];

export const byId = id => scenarios.find(s => s.id === id);
