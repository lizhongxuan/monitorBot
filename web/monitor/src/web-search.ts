// Prevent web questions from creating monitoring reminders. Only OpenMausBot
// decides whether to invoke a web tool in an ordinary conversation.
export function isWebSearch(text: string) {
  const q = text.trim().replace(/^(?:你好[，,！! ]*|请问|请|麻烦|你帮我|帮我|帮忙|你能不能|你能|你可以|能不能|能否|可以)+/, "");
  return /^(?:联网|上网|在网上|网上|网页|全网)(?:搜索|查|搜|找)|^(?:搜索|搜|查找)(?:一下)?(?:网页|全网|网上)/.test(q)
    || /^(?:搜索|查找|搜|查)(?:一下)?[^。！？\n]{1,40}(?:官网|官方网站|官方文档|公开报道)/.test(q)
    || /^(?:搜索|搜搜|搜|查查|查|看看|找|看|列出|总结|告诉我|汇总)?(?:一下)?(?:今天|今日|最新|最近|本周|昨天|昨日|当日|实时|刚刚|现在)[^。！？\n]{0,36}(?:新闻|头条|要闻|快讯|大事件|公开报道)/.test(q)
    || /^(?:搜索|搜|查|找)(?:一下)?[^。！？\n]{0,24}(?:新闻|头条|要闻|快讯|大事件|公开报道)/.test(q)
    || /^(?:search (?:the )?web\b|(?:today's|latest) (?:\w+ )?news\b)/i.test(q);
}
