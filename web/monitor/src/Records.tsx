import { useState, type ReactNode } from "react";

export function Records<T>({items,children,size=8}:{
  items:T[]; children:(rows:T[])=>ReactNode; size?:number;
}) {
  const [page,setPage]=useState(0);
  const endPage=Math.max(0,Math.ceil(items.length/size)-1);
  const index=Math.min(page,endPage);
  const start=index*size;
  const end=Math.min(items.length,start+size);
  return <>
    {children(items.slice(start,end))}
    {items.length>0 && <footer className="records-foot">
      <span aria-live="polite">{start+1}–{end} / 共 {items.length} 条</span>
      {endPage>0 && <div>
        <button type="button" aria-label="上一页" disabled={!index} onClick={()=>setPage(index-1)}>‹</button>
        <button type="button" aria-label="下一页" disabled={index===endPage} onClick={()=>setPage(index+1)}>›</button>
      </div>}
    </footer>}
  </>;
}
