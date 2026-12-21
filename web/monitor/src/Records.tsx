import { useState, type ReactNode } from "react";

export function Records<T>({items,children,size=8,initialIndex=0,showPage=false,onPageChange,hideSingle=false,pageSizes,onSizeChange}:{
  items:T[]; children:(rows:T[])=>ReactNode; size?:number; initialIndex?:number; showPage?:boolean; onPageChange?:()=>void; hideSingle?:boolean;
  pageSizes?:readonly number[]; onSizeChange?:(size:number)=>void;
}) {
  const [offset,setOffset]=useState(Math.max(0,initialIndex));
  const endPage=Math.max(0,Math.ceil(items.length/size)-1);
  const index=Math.min(Math.floor(offset/size),endPage);
  const start=index*size;
  if (offset>=start+size) setOffset(start);
  function move(next:number) {
    setOffset(next);
    onPageChange?.();
  }
  const end=Math.min(items.length,start+size);
  return <>
    {children(items.slice(start,end))}
    {items.length>0 && (!hideSingle || endPage>0) && <footer className="records-foot">
      <span aria-live="polite">{showPage
        ? <>共 {items.length} 项<span className="sr-only">，第 {index+1} 页，共 {endPage+1} 页</span></>
        : <>{start+1}–{end} / 共 {items.length} 条</>}</span>
      {pageSizes && onSizeChange && <select aria-label="每页显示条数" value={size}
        onChange={e=>{onSizeChange(Number(e.target.value));move(0);}}>
        {pageSizes.map(n=><option key={n} value={n}>每页 {n} 项</option>)}
      </select>}
      {endPage>0 && <div>
        <button type="button" aria-label="上一页" disabled={!index} onClick={()=>move(start-size)}>{showPage ? "上一页" : "‹"}</button>
        {showPage && <span>{index+1} / {endPage+1}</span>}
        <button type="button" aria-label="下一页" disabled={index===endPage} onClick={()=>move(start+size)}>{showPage ? "下一页" : "›"}</button>
      </div>}
    </footer>}
  </>;
}
