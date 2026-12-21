// A service failure may stop planning before the first usable reply. Never display a provider error verbatim.
export function interruptedPlan(reason: string): string {
  if (/没有登录|未通过登录验证|登录已过期|登录过期了|登录已失效|kiro-cli login/.test(reason))
    return "模型未登录或登录已过期，任务没有开始。重新登录后可在主会话重新交代。";
  if (/启动太慢|启动超时/.test(reason)) return "模型启动超时，任务没有开始。请稍后再试。";
  if (/额度用完|请求太频繁/.test(reason)) return "模型额度不足或请求过于频繁，任务没有开始。请稍后再试。";
  return "安排任务时中断了，任务没有开始。请查看任务详情后再试。";
}
