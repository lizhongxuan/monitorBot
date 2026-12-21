import type { GithubWatch, ReadGap, WatchAction } from "./types";

export function cadence(seconds: number) {
  if (seconds % 3600 === 0) return `每 ${seconds / 3600} 小时`;
  return seconds % 60 === 0 ? `每 ${seconds / 60} 分钟` : `每 ${seconds} 秒`;
}

export const watchReceipt: Record<WatchAction, string> = {
  confirmRule: "已确认提醒条件。",
  start: "已启用定时检查和应用内提醒。",
  pause: "监控已暂停。",
  decline: "已退回，未启用监控。",
  remove: "已删除监控，历史记录已保留。",
  check: "已重新安排检查。",
};

// Agreement, a running schedule and an actual observation are three distinct facts.
export function watchState(w: GithubWatch, gaps?: ReadGap[]) {
  const state = collectionState(w);
  const interrupted = w.active && !!gaps?.some(gap => !gap.switchedAt && !gap.recoveredAt);
  if (!interrupted) return {...state, retry:!!w.failure};
  return {title:"读取中断", tone:"error", retry:true, note: state.tone === "error" ? state.note
    : "暂时无法确认是否有新提交，恢复读取后会继续检查。"};
}

function collectionState(w: GithubWatch) {
  if (w.rule === "REJECTED" || w.collection === "REJECTED") return {title:"已退回",tone:"quiet",note:"当前版本未启用。"};
  if (!w.collecting && w.paused) return {title: "已暂停", tone: "quiet", note: w.ready
    ? "暂停期间不检查。恢复后会沿用上次记录。" : "数据源不可用，请在设置中确认 GitHub 访问权限后再恢复。"};
  if (!w.ready) return { title: "数据源不可用", tone: "error", note: "请在设置中核对 GitHub 数据源和授权，暂时无法确认最新提交。" };
  if (!w.collecting) {
    const note = w.rule === "PENDING" ? "请先确认提醒条件。确认后还需单独允许定时读取。"
      : w.collection === "PENDING" ? "提醒条件已确认，还需允许定时读取。" : "已获授权，尚未开启定时检查。";
    return {title: "尚未开始", tone: "waiting", note};
  }
  if (!w.active) return {title: "仅采集", tone: "waiting", note: "已启用定时读取，提醒尚未开启。"};
  if (w.failure) return {title: "采集失败", tone: "error",
    note: w.checking ? "正在重试，暂时无法确认最新提交。"
      : w.nextAt ? "暂时无法确认是否有新提交，已安排自动重试。" : "暂时无法确认是否有新提交，还没有下一次检查安排。"};
  if (w.overdue) return {title: w.nextAt ? "检查延迟" : "检查中断", tone: "error",
    note: w.nextAt ? "未按计划完成检查，请在系统健康里核对后台服务。" : "没有找到下一次检查，请重新安排。"};
  if (w.resuming) return {title:"等待恢复检查",tone:"waiting",note:"已重新安排检查，上次成功记录来自暂停前。"};
  if (!w.checkedAt || !w.sha) return {title: w.checking ? "首次检查中" : "等待首次检查", tone: "waiting",
    note: "已开启定时检查，尚未读到提交编号。"};
  return {title: "监控中", tone: "ok", note: w.checking ? "正在检查最新提交。" : ""};
}

export function startAction(w: GithubWatch): {action: WatchAction; label: string} | undefined {
  if (!w.ready || w.rule === "REJECTED" || w.collection === "REJECTED") return;
  if (w.rule === "PENDING") return { action: "confirmRule", label: "确认提醒条件" };
  if (w.active) {
    if (!w.checking && !w.nextAt && (w.failure || w.overdue)) return {action: "check", label: "重新安排检查"};
    return;
  }
  if (w.collection === "PENDING") return { action: "start", label: "允许采集并开始监控" };
  return {action: "start", label: w.collecting ? "开启提醒" : w.paused ? "恢复监控" : "开始监控"};
}
