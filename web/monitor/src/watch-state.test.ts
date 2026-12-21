import { describe, expect, it } from "vitest";
import type { GithubWatch } from "./types";
import { cadence, startAction, watchState } from "./watch-state";

const live: GithubWatch = {
  repo:"example/project", revision:"test", seconds:300, ready:true, collecting:true, active:true, paused:false,
  rule:"APPROVED", collection:"APPROVED", collectorId:"test", collectorVersion:1, nextAt:"2026-12-19T10:05:00Z",
  checking:false, resuming:false, overdue:false, checkedAt:"2026-12-19T10:00:00Z", failedAt:null, failure:null,
  sha:"a".repeat(40), previous:null, observedAt:"2026-12-19T10:00:00Z",
};

describe("public GitHub monitor",()=>{
  it("requires a separate, explicit consent to collection after the alert condition",()=>{
    const waiting: GithubWatch = {...live, active:false,collecting:false,collection:"PENDING",checkedAt:null,sha:null,nextAt:null};
    expect(startAction({...waiting,rule:"PENDING"})?.action).toBe("confirmRule");
    expect(watchState(waiting).title).toBe("尚未开始");
    expect(startAction(waiting)?.label).toBe("允许采集并开始监控");
    expect(startAction({...waiting,ready:false})).toBeUndefined();
    expect(startAction({...waiting,collection:"REJECTED"})).toBeUndefined();
    expect(startAction(live)).toBeUndefined();
  });
  it("keeps unresolved read gaps visible until recovery, a branch switch or pause",()=>{
    const gap = {eventId:"test",startedAt:live.checkedAt!,recoveredAt:null,missing:null};
    expect(watchState(live,[gap])).toMatchObject({title:"读取中断",tone:"error"});
    expect(watchState(live,[{...gap,recoveredAt:live.checkedAt}]).title).toBe("监控中");
    expect(watchState(live,[{...gap,switchedAt:live.checkedAt!}]).title).toBe("监控中");
    const paused={...live,active:false,collecting:false,paused:true};
    expect(watchState(paused,[gap])).toMatchObject({title:"已暂停",note:""});
    expect(watchState({...paused,ready:false}).note).toContain("数据源不可用");
  });
  it.each<[Partial<GithubWatch>,string]>([
    [{}, "监控中"],
    [{checkedAt:null,sha:null},"等待首次检查"],
    [{checking:true,sha:null},"首次检查中"],
    [{ready:false},"数据源不可用"],
    [{resuming:true},"等待恢复检查"],
    [{active:false},"仅采集"],
    [{active:false,paused:true,collecting:false},"已暂停"],
    [{overdue:true},"检查延迟"],
    [{overdue:true,nextAt:null},"检查中断"],
    [{failure:"SOURCE_NOT_READY",overdue:true},"采集失败"],
  ])("uses receipts and actual collection state %o", (changes,title)=>{
    expect(watchState({...live,...changes}).title).toBe(title);
  });
  it("does not offer to schedule another retry while a poll is due or running",()=>{
    const failed = {...live,failure:"SOURCE_NOT_READY"};
    expect(watchState(failed).note).toContain("已安排自动重试");
    expect(watchState({...failed,nextAt:null}).note).not.toContain("已安排自动重试");
    expect(startAction(failed)).toBeUndefined();
    expect(startAction({...failed,nextAt:null,checking:true})).toBeUndefined();
    expect(startAction({...failed,nextAt:null})?.action).toBe("check");
    expect(cadence(300)).toBe("每 5 分钟");
    expect(cadence(3600)).toBe("每 1 小时");
    expect(cadence(315)).toBe("每 315 秒");
  });
});
