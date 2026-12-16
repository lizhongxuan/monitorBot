// Only a direct instruction can write to the shared project inbox. Never
// classify quoted examples, model output or general questions as consent.
export const requestPrompt = "想监控什么，出现什么情况时提醒？例如：支付接口 5 分钟内失败 3 次时提醒我。";
const command = /^(?:(?:你好|请|麻烦|帮我|帮忙|给我|为我|我想要?|我要|我需要|我希望|想要?)\s*[,，]?\s*)+/;
const create = /^(?:新建|添加|新增|创建|建立|登记|提交|发起|增加|加)(?:一下)?\s*(?:一?[个条项份])?\s*(?:新的?)?\s*(?:监控需求|监控请求|监控任务|监控规则|监控)/;
const reject = /[?？]|有多少|有几条|有几项|什么区别|要注意|是否需要|无法创建|不能创建|什么是|是什么|有什么|有哪些|需要哪些|需要什么|可不可以|能不能|是否要|不要登记|先不建|不想建|暂时不建|(?:吗|呢|么)[。！!]*$|怎么|如何|为什么|能否|是否可以|请问|不要(?:创建|添加|新建|登记|监控)|不需要监控|暂不(?:创建|登记)|仅供参考|只是举例/;

export function requestIntent(message: string, followingPrompt = false) {
  const text = message.trim();
  if (reject.test(text.replace(/(?:通知|提醒|告诉)我(?:具体)?有哪些/g,"通知我"))) return;
  const body = text.replace(command, "");
  const named = body.match(/^(?:新建|增加|发起|登记|提交|创建|添加|新增)(?:一?[条个项])?(?:关于|针对)?(.+?)的监控需求[。！!]*$/);
  const explicit = body.match(create);
  const direct = body.match(/^(?:持续监控|监控一下|监控(?!需求|数据|列表|状态|记录|任务|规则|系统|功能|页面))/);
  // R7 (user run): "开一个采集器每30秒查看一下，并设置好告警规则，有 commit 时告诉我" names the parts of a
  // monitor itself (a collector, an alert or trigger rule) instead of the word 监控; it was answered as an event lookup.
  const setup = /(?:开|建|创建|新建|设置|设|配置|加|添加|搞)(?:好|上)?\s*(?:一个|一条|个|条)?\s*(?:新的?)?\s*(?:采集器|采集任务|告警规则|报警规则|触发规则|提醒规则)/.test(body)
    && /提醒|通知|告诉我|告警|报警|触发|有.{0,12}(?:时|的时候)|变化|新增|新的/.test(body);
  let content: string;
  if (explicit) content = body.slice(explicit[0].length);
  else if (setup) content = body;
  else if (named) content = named[1]!;
  else if (direct && (body !== text || direct[0] !== "监控")) content = body.slice(direct[0].length);
  else if (followingPrompt && !/^(?:查|看|写|分析|解释|取消|算了|不用|不要|不想|停止|撤销|关闭|暂停|搜索|联网|翻译|举例|列出|告诉我|总结|改写|润色|介绍|删除|打开)/.test(body)
    && /提醒|通知|告警|超过|高于|低于|失败|异常|超时|缺少|缺失|遗漏|监控|阈值|报错/.test(body)) content = body;
  else return;
  content = content.replace(/^[\s:：，,。！!]+/, "").replace(/[。！!]+$/, "").trim();
  if (/^(?:的|是否|要不要|能否|可以吗|失败了|报错了|不成功|需要|要填|取消|不要|不用|算了)/.test(content) ||
      /^(?:流程|步骤|示例|模板|说明|教程|列表|按钮|页面|功能|接口|文档|代码|测试用例)$/.test(content)) return;
  if (/^(?:一个|一条|如下|如下所示|需求|请求|一下|吧|谢谢|帮我|这个|以上内容)$/.test(content)) content = "";
  return { content, explicit: !!explicit || !!named };
}

// D5 撤回: only a whole sentence "不对 / 改回去 / 撤回" (spaces and end
// punctuation ignored) asks for the revoke card. "不对劲，帮我查一下" is an
// ordinary message. Rule-based, never a model.
const revoke = /^(?:不对|不对的|错了|改回去|改回来|撤回|撤销|不对改回去|不对改回来|不对撤回|撤回吧|改回去吧)$/;
export function revokeIntent(message: string): boolean {
  return revoke.test(message.replace(/[\s，,。.！!～~]/g, ""));
}
