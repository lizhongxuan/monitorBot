const toolNames: Record<string,string> = {
  browser_agent_browser_open: "打开网页",
  browser_agent_browser_snapshot: "获取网页快照",
  browser_agent_browser_read: "读取网页",
  "@browser/agent_browser_open": "打开网页",
  "@browser/agent_browser_read": "读取网页",
  "@browser/agent_browser_snapshot": "获取网页快照",
  "Fetch URL": "获取网页",
  kiro_fetch_url: "获取网页",
  web_search: "搜索网页",
  ask_user: "问你",
  api_call: "访问外部接口", approval_create: "发起审核", approval_decide: "提交审核决定",
  asset_archive: "归档监控资源", asset_health: "检查监控资源状态", asset_search: "查找监控规则和采集器",
  bot_configure: "调整助手配置", bot_create: "创建助手", bot_disable: "停用助手", budget_gate: "检查用量上限",
  code_read: "读取代码", code_write: "修改代码", collector_generate: "生成采集器", collector_manage: "管理采集器",
  collector_register: "登记采集器", data_query: "查询监控记录", event_investigate: "排查异常",
  gap_recheck: "复查监控缺口", gap_ticket_manage: "处理监控缺口", github_watch_read: "查看 GitHub 分支监控",
  grant_issue: "申请访问权限", grant_narrow: "缩小授权范围", grant_revoke: "撤销授权",
  improvement_record_write: "记录改进", ledger_append: "更新工作记录", ledger_query: "查询工作记录",
  log_read: "读取日志", moni_call: "调用助手工具", moni_find: "查找可用工具", monitor_status: "查看监控状态",
  monitor_trial_run: "试运行监控", permission_gateway: "核对权限", playground_trial: "试运行方案",
  plugin_manage: "管理插件", pr_create: "创建合并请求", rule_manage: "管理监控规则", rule_register: "登记监控规则",
  sandbox_exec: "在隔离环境运行命令", scoring_evaluate: "评估结果", setting_change: "修改设置", setting_read: "查看设置",
  task_cards: "查看待处理卡片", task_card_edit: "整理任务卡片", task_cancel: "取消任务", task_dispatch: "分派任务", task_pause: "暂停任务", task_progress: "查看任务进度",
  task_reject: "退回任务", task_resume: "继续任务", test_run: "运行测试", tool_switch: "调整工具开关",
  user_profile_read: "查看偏好", user_profile_write: "更新偏好", work_item_propose: "提出任务方案",
};
// Only presentation uses the friendly name. Authorization and receipts always use the original id.
export function toolLabel(tool: string) {
  const id = tool.replace(/^remote\//, "");
  return Object.hasOwn(toolNames, id) ? toolNames[id] : undefined;
}
