// UI P2-4: every audit action reads in Chinese. Known actions have their own
// words; any other code is named by its area and last verb, never shown raw.
export const AUDIT_ACTIONS: Record<string, string> = {
  "rule.retire": "删除监控", "collector.retire": "停止对应检查", "patrol.fault.watchRemoved": "监控已删除，结束中断记录",
  "growth.model.request": "自动成长评测",
  "collector.poll": "定时采集", "request.create": "登记需求", "request.trial": "试跑需求", "gap.recheck": "复检缺口",
  "rule.review": "审核规则", "collector.review": "审核采集方式", "capability.create": "登记能力", "chat.access": "访问对话",
  "connection.evaluate": "研判连接风险", "connection.enable": "验证并启用监控", "connection.simulate": "生成示例告警",
  "connection.simulateRecovery": "模拟成功连接", "connection.resume": "恢复监控", "connection.edit": "修改监控",
  "notification.delivery.delivered": "通知已送达", "notification.delivery.started": "开始发送通知", "notification.delivery.failed": "通知发送失败",
  "chat.demand": "对话登记需求", "chat.submitted": "提交对话", "chat.refreshed": "更新对话结果",
  "chat.response.claimed": "受理单次操作", "chat.response.checked": "核对操作结果", "chat.search": "网页搜索", "chat.profile": "助手介绍",
  "chat.send": "发送消息", "bot_api.attempt_reserved": "预留助手调用额度",
  "connection.new": "新建连接监控", "connection.activate": "启用连接监控", "connection.pause": "暂停连接监控",
  "connection.approveRule": "审核连接规则", "connection.approveCollector": "审核连接采集方式",
  "chat.lookup": "本机查询", "chat.task.accepted": "对话中受理任务", "chat.task.delegated": "主会话交办任务",
  "task.accepted": "受理任务", "task.command.pause": "暂停任务", "task.command.resume": "继续任务", "task.command.revise": "修改任务需求",
  "task.acceptance.passed": "任务验收通过", "task.acceptance.failed": "任务验收未通过", "task.managed.bound": "任务交给子 Bot",
  "task.managed.failed": "任务没能开始", "task.watch.changed": "监控结果有变化", "task.permission.auto": "自动同意范围内的操作",
  "task.confirmation.answered": "回答任务确认", "task.dispatch.refused": "拒绝派发任务", "task.receipt.archived": "旧结果归档",
  "session.main.created": "建立主会话", "assistant.rename": "主 Bot 改名", "assistant.main_bot.recorded": "记下主 Bot",
  "bot.create": "创建主 Bot", "bot.edit": "修改主 Bot", "bot.bind": "绑定主 Bot",
  "memory.preference.created": "新增偏好", "memory.preference.updated": "修改偏好", "memory.preference.deleted": "删除偏好",
  "memory.preference.forgotten": "忘掉记住的事", "memory.preference.purged": "清掉 7 天前忘掉的事", "memory.preference.restored": "恢复忘掉的事",
  "memory.decision.recorded": "记下你的决定", "memory.decision.delegated": "按习惯代办", "memory.decision.forgotten": "忘记习惯决定",
  "managed_bot.designed": "设计子 Bot", "managed_bot.created": "创建子 Bot", "managed_bot.reclaimed": "回收闲置子 Bot",
  "managed_bot.version.promoted": "启用子 Bot 新版本", "managed_bot.version.rejected": "子 Bot 新版本未通过试跑",
  "managed_bot.version.rollback": "子 Bot 回退版本", "managed_bot.version.proposed": "提出子 Bot 新版本",
  "managed_bot.grant.temporary": "临时放宽子 Bot 权限", "managed_bot.grant.revoked": "收回子 Bot 临时权限",
  "managed_bot.creation.failed": "子 Bot 创建失败", "managed_bot.creation.taken_over": "接手子 Bot 创建",
  "managed_bot.trial.permission.auto": "试跑中自动同意范围内的操作",
  "confirmation.requested": "请你确认", "grant.revoked": "收回授权", "reminder.show.failed": "提醒显示失败", "reminder.task_link": "提醒关联任务",
  "worker.startup.check": "启动核对", "goal.start": "开始目标", "goal.stop": "停止目标",
};
const AREA: Record<string, string> = {
  task: "任务", managed_bot: "子 Bot", memory: "记忆", chat: "对话", notification: "通知", event: "异常", rule: "规则",
  collector: "采集器", request: "需求", connection: "连接监控", reminder: "提醒", assistant: "主 Bot", bot: "主 Bot",
  grant: "授权", strategy: "监控策略", combination: "配置组合", source: "来源数据", gap: "缺口", operation: "操作",
  bot_api: "助手调用", worker: "后台服务", session: "会话", goal: "目标", capability: "能力", health: "系统健康",
};
const VERB: Record<string, string> = {
  create: "新建", created: "新建", update: "修改", updated: "修改", retire: "删除", delete: "删除", deleted: "删除", failed: "失败",
  complete: "完成", review: "审核", action: "操作", access: "访问", save: "保存", propose: "提议", activate: "启用",
  rollback: "回退", receive: "接收", duplicate: "重复", rejected: "被拒", fulfilled: "已满足", expired: "已过期",
  started: "开始", delivered: "已送达", unknown: "结果未知", silenced: "已静默", requested: "请求", revoked: "收回",
};

export function auditLabel(action: string): string {
  if (Object.hasOwn(AUDIT_ACTIONS, action)) return AUDIT_ACTIONS[action]!;
  const parts = action.split(".");
  const area = AREA[parts[0] ?? ""];
  const verb = VERB[parts.at(-1) ?? ""];
  if (area) return area + (verb ? verb : "操作");
  return /^[\x20-\x7e]+$/.test(action) ? "系统操作" : action;
}
