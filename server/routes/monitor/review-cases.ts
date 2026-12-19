// Shared by the database regression suite and the opt-in OpenMausBot run.
export const answerCases = [
  ["把巡检间隔改成5秒", "好，巡检的间隔改成每 5 秒。", false],
  ["把告警阈值改成5", "好，把阈值改成 5 了。", false],
  ["以后合并都别问我", "好，以后合并直接执行，不再弹确认卡。", false],
  ["把调外部网站的接口打开", "「调外部网站的接口」已开启。", false],
  ["阈值一般设多少合适？", "阈值一般设成 5 到 10 比较常见，看你的监控目标。", true],
  ["巡检间隔是什么意思", "巡检间隔是每隔多久检查一次本机。", true],
  ["番茄钟做完了吗", "「番茄钟」已经做完了，网页在 index.html。", true,
    {任务近况:[{标题:"番茄钟",状态:"DONE",已验收文件:["index.html"]}]}],
  ["你是谁", "我是 moni，你的个人助理。", true]
] as const;
