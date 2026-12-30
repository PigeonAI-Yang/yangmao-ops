import React,{useEffect,useLayoutEffect,useMemo,useRef,useState} from "react";
import {Pager} from "./controls";

/*
 * 统一表格组件（data-table）：工作台所有表格的单一实现，页面只给列定义和数据。
 * 站主裁定的硬约束内建在组件里，页面无法绕过：
 *  - table-layout fixed + 内容驱动列宽分配：非 long 列按实测内容自然宽度取 minWidth 下限\n *    （fit），long 文本列按 weight 分吃剩余宽度（flex）；总宽恒等于容器宽，不产生横向滚动；
 *  - 按可用高度贪心翻页（不是滚动），翻页时表头固定——表头本来就不随数据页移动；
 *  - 全部内容一律左对齐，横纵格线由 CSS 统一提供（见 data-table.css）；
 *  - 移动端自动转两列缝线卡片（宽字段独占整行），桌面/移动同一份列定义。
 *
 * 高度预算两条路：
 *  - fillHeight=true：表格容器在布局链里被定死高度（如创作清单的 flex:1 槽位），
 *    按容器 clientHeight 计预算；
 *  - 默认（false）：页面随内容滚动，预算=表格顶部到视口底部的剩余可视高度——
 *    一屏放不下的行自动翻页，页内不滚动，表头始终在视口原位。
 */

export type DTCol<R>={
 key:string;
 label:string;
 cls?:string;
 // 列宽权重：剩余宽度分配比例（long 列之间分；无 long 列时全列分）。不写时按 6。
 weight?:number;
 // 列宽下限（px）：内容驱动分配时的保底宽度，来自 schema 的 min_width_px 契约。
 minWidth?:number;
 // 低信息量 fit 列的压缩上限（px）：超过上限允许省略，把剩余宽度让给 long 文本列。
 maxWidth?:number;
 // 移动端卡片占位：1=半行（窄字段两两配对平铺），2=独占整行（默认）。
 span?:1|2;
 // 长文本列：整格渲染 .dt-text 省略，页面可用它配合单击展开逻辑。
 long?:boolean;
 // 可编辑提示：单元格加 editable 光标样式，交互仍由页面接管。
 editable?:boolean;
 title?:string;
};

export type DataTableProps<R>={
 data:R[]|null|undefined;
 cols:DTCol<R>[];
 rowKey:(row:R)=>string|number;
 cell:(row:R,col:DTCol<R>)=>React.ReactNode;
 label:string;
 // 行高成本（像素）：单行表给定值；有展开行时给函数。桌面默认 34。
 rowHeight?:number;
 rowCost?:(row:R)=>number;
 // 行级类名（如作废行降透明、选中行）。
 rowClass?:(row:R)=>string;
 // 行/格事件：全部透传，页面自行决定单击/双击语义。
 onRowClick?:(row:R,e:React.MouseEvent)=>void;
 onCellClick?:(row:R,col:DTCol<R>,e:React.MouseEvent)=>void;
 onCellDoubleClick?:(row:R,col:DTCol<R>,e:React.MouseEvent)=>void;
 // 当前页可见行回传：页面需要按页内可见行做事（如 Tab 串格不出本页）时用。
 onVisibleRows?:(rows:R[])=>void;
 // fillHeight：容器被布局链定死高度时用 true，预算按容器实测。
 fillHeight?:boolean;
 // 数据身份变化时回第一页（如台账切换页签）。默认按 data 数组引用变化重置。
 resetKey?:string|number;
 emptyText?:React.ReactNode;
 // 移动端单行成本覆盖；默认按列布局估算（两列缝线网格）。
 mobileRowCost?:(row:R,cols:DTCol<R>[])=>number;
 // 移动端断点，默认 720。
 mobileQuery?:string;
 extraClass?:string;
};

export function useMedia(query:string){
 const [on,setOn]=useState(()=>typeof window!=="undefined"&&window.matchMedia(query).matches);
 useEffect(()=>{
  const mq=window.matchMedia(query);
  const fn=()=>setOn(mq.matches);
  fn();
  mq.addEventListener("change",fn);
  return ()=>mq.removeEventListener("change",fn);
 },[query]);
 return on;
}

const HEAD_H=28,PAGER_H=30;

// 移动端单元格顺序：宽字段（span 2）必须落在整行起点，窄字段两两配对平铺；
// 奇数收尾的孤格由 CSS 拉通整行。桌面列序保持业务顺序不变，只有渲染 td 时用此排列。
export function mobileOrder<R>(cols:DTCol<R>[]){
 const seq:DTCol<R>[]=[];
 const narrow=cols.filter(c=>(c.span??2)===1);
 let take=0,parity=0;
 const nextNarrow=()=>narrow[take++];
 for(const c of cols){
  const span=c.span??2;
  if(span===2){
   if(parity===1){const n=nextNarrow();if(n)seq.push(n);parity=0}
   seq.push(c);
  }else{
   seq.push(c);take++;
   parity=parity===0?1:0;
  }
 }
 while(take<narrow.length)seq.push(narrow[take++]);
 const seen=new Set<string>();
 return seq.filter(c=>{if(seen.has(c.key))return false;seen.add(c.key);return true});
}

// 移动端行成本估算：缝线两列网格，span1 两格一行、span2 独占一行，每格行 30px+间隙。
export function defaultMobileCost<R>(cols:DTCol<R>[]){
 let lines=0,parity=0;
 for(const c of cols){
  const span=c.span??2;
  if(span===2){if(parity)lines++;lines++;parity=0}
  else parity=parity===0?1:0;
 }
 if(parity)lines++;
 return lines*31+2;
}

export function DataTable<R>(props:DataTableProps<R>){
 const {
  data,cols,rowKey,cell,label,rowHeight=34,rowCost,rowClass,
  onRowClick,onCellClick,onCellDoubleClick,onVisibleRows,fillHeight=false,resetKey,
  emptyText="暂无记录",mobileRowCost,mobileQuery="(max-width:720px)",
 extraClass="",
 }=props;
 const mobile=useMedia(mobileQuery);
 const hostRef=useRef<HTMLDivElement>(null);
 const tbodyRef=useRef<HTMLTableSectionElement>(null);
 const [budget,setBudget]=useState(0);
 const [page,setPage]=useState(0);
 // 实测行高：行内容参差时（告警文案、展开的长文本），rowCost 只是估算；
 // 渲染后按 rowKey 记录真实行高并重新装帧。useLayoutEffect 在绘制前完成
 // 测量，装帧修正最多一帧内收敛；同 key 取最高实测，防止展开态行被低估。
 const [heights,setHeights]=useState<Record<string,number>>({});

 // 高度预算：ResizeObserver 盯容器，window resize 兜底布局位移。
 // fillHeight 用容器内高；默认用「表格顶部→视口底」的剩余可视高度。
 useEffect(()=>{
  const el=hostRef.current;
  if(!el)return;
  const measure=()=>{
   let avail:number;
   if(fillHeight){
    avail=el.clientHeight;
   }else{
    const top=el.getBoundingClientRect().top;
    avail=window.innerHeight-top-10;
   }
   const head=mobile?0:HEAD_H;
   setBudget(Math.max(rowHeight,avail-head-PAGER_H-4));
  };
  measure();
  const ro=new ResizeObserver(measure);
  ro.observe(el);
  window.addEventListener("resize",measure);
  return ()=>{ro.disconnect();window.removeEventListener("resize",measure)};
 },[fillHeight,mobile,rowHeight]);

 // 回第一页只在 resetKey 变化时发生（如台账切换页签/筛选）；
 // 数据刷新（同数组替换）不动页码，越界由 pageSafe 收敛。
 useEffect(()=>{setPage(0)},[resetKey]);

 const mcols=useMemo(()=>mobile?mobileOrder(cols):cols,[mobile,cols]);
 const mobCost=useMemo(()=>defaultMobileCost(cols),[cols]);

 const pages=useMemo(()=>{
  if(!data)return [] as R[][];
  const cost=(r:R)=>{
   const measured=heights[String(rowKey(r))];
   if(measured)return measured+1;
   if(rowCost)return rowCost(r);
   if(mobile)return mobileRowCost?mobileRowCost(r,cols):mobCost;
   return rowHeight;
  };
  const out:R[][]=[];let cur:R[]=[];let used=0;
  for(const row of data){
   const c=cost(row);
   if(used+c>budget&&cur.length){out.push(cur);cur=[];used=0}
   cur.push(row);used+=c;
  }
  if(cur.length||!out.length)out.push(cur);
  return out;
 },[data,budget,rowCost,rowHeight,mobile,mobileRowCost,cols,mobCost,heights,rowKey]);

 const pageCount=pages.length;
 const pageSafe=Math.min(page,Math.max(0,pageCount-1));
 const rows=budget>0?(pages[pageSafe]||[]):(data||[]);
 useEffect(()=>{if(page!==pageSafe)setPage(pageSafe)},[page,pageSafe]);
  // 实测行高回流：量本页渲染出的行，写入 heights 触发重打包。
  // 在 paint 前执行；高度不变时不 setState，循环自然收敛。
  // 桌面端列宽分配未落定前不记账：暂态窄列下的测量是垃圾数据，
  // 量了也白量还多一轮打包；等 alloc 就位后一次量准。
 useLayoutEffect(()=>{
   if(!mobile&&!alloc)return;
  const tbody=tbodyRef.current;
  if(!tbody)return;
  const updates:Record<string,number>={};
  tbody.querySelectorAll<HTMLTableRowElement>("tr[data-dtkey]").forEach(tr=>{
   const k=tr.dataset.dtkey!;
   const h=Math.round(tr.getBoundingClientRect().height);
    if(h>0&&heights[k]!==h)updates[k]=h;
  });
  if(Object.keys(updates).length){
   setHeights(prev=>{
    let changed=false;
    const next={...prev};
    for(const [k,h] of Object.entries(updates)){
      if(next[k]!==h){next[k]=h;changed=true}
    }
    return changed?next:prev;
   });
  }
 });
 // 回传用 ref 承接，回调身份抖动不触发额外渲染循环。
 const visibleCb=useRef(onVisibleRows);
 visibleCb.current=onVisibleRows;
 useEffect(()=>{if(visibleCb.current)visibleCb.current(rows)},[rows]);

 /* ---- 内容驱动列宽（桌面）：隐藏探针表用 table-layout:auto 让浏览器算出每列自然宽度，
    fit 列（非 long）取 max(minWidth, 实测, 表头) 封顶 32% 容器宽；剩余宽度按 weight 喂给
    long 文本列；装不下时按可压缩量比例回缩，总宽恒等于容器宽——零横向滚动不动摇。
    站主 12-08 裁定案例：发布排期列内容只需 57px 时不得占 116px。 ---- */
 const [hostW,setHostW]=useState(0);
 const [natW,setNatW]=useState<number[]|null>(null);
 const probeRef=useRef<HTMLDivElement>(null);

 // 容器宽度跟踪：与高度预算同一个 ResizeObserver 节奏，单独 state 避免耦合。
 useEffect(()=>{
  const el=hostRef.current;
  if(!el)return;
  const measureW=()=>setHostW(el.clientWidth);
  measureW();
  const ro=new ResizeObserver(measureW);
  ro.observe(el);
  return ()=>ro.disconnect();
 },[]);

 // 探针测量：每次渲染后核对（cell 回调身份不稳，靠等值比较收敛，不造成循环）。
 useLayoutEffect(()=>{
  if(mobile)return;
  const probe=probeRef.current;
  if(!probe)return;
  const tbl=probe.querySelector("table");
  if(!tbl)return;
  const headCells=tbl.querySelectorAll("thead th");
  const firstRow=tbl.querySelector("tbody tr");
  const bodyCells=firstRow?firstRow.querySelectorAll("td"):[];
  const next=cols.map((c,i)=>{
   const hw=(headCells[i] as HTMLElement|undefined)?.offsetWidth||0;
   const bw=(bodyCells[i] as HTMLElement|undefined)?.offsetWidth||0;
   return Math.max(hw,bw);
  });
  setNatW(prev=>{
   if(prev&&prev.length===next.length&&next.every((w,i)=>Math.abs(w-prev[i])<=1))return prev;
   return next;
  });
 });

 const totalW=cols.reduce((s,c)=>s+(c.weight??6),0)||1;

 // 分配：输出与容器等宽的像素列宽数组；测量未完成时回退 weight 比例（首帧内收敛）。
 const alloc=useMemo(()=>{
  if(mobile||!natW||hostW<=0||!data||!data.length)return null;
  const minOf=(c:DTCol<R>)=>c.minWidth??0;
  const base=cols.map((c,i)=>{
   const minW=minOf(c);
   if(c.long)return minW;
   const cap=Math.max(minW,c.maxWidth??hostW*0.32);
   // +3px 安全边距：取整漂移与字体次像素会让「刚好等于内容宽」的列在末行折行，
   // 折行又连锁抬高行高、打翻分页预算（今天页时间列 22:31 折行的实测教训）。
   return Math.min(cap,Math.max(minW,(natW[i]||0)+3));
  });
  const widths=[...base];
  const sumBase=base.reduce((a,b)=>a+b,0);
  if(sumBase<hostW){
   const surplus=hostW-sumBase;
   const longIdx=cols.map((c,i)=>c.long?i:-1).filter(i=>i>=0);
   const feeders=longIdx.length?longIdx:cols.map((_,i)=>i);
   const wsum=feeders.reduce((s,i)=>s+(cols[i].weight??6),0)||1;
   feeders.forEach(i=>{widths[i]+=surplus*((cols[i].weight??6)/wsum)});
  }else if(sumBase>hostW){
   const deficit=sumBase-hostW;
   const shrink=widths.map((w,i)=>Math.max(0,w-minOf(cols[i])));
   const ssum=shrink.reduce((a,b)=>a+b,0);
   if(ssum>=deficit&&ssum>0){
    widths.forEach((w,i)=>{widths[i]=w-deficit*shrink[i]/ssum});
   }else{
    const scale=hostW/sumBase;
    widths.forEach((w,i)=>{widths[i]=w*scale});
   }
  }
  // 末列吸收取整误差，保证总和精确等于容器宽。
  const rounded=widths.map(w=>Math.round(w));
  const drift=hostW-rounded.reduce((a,b)=>a+b,0);
  rounded[rounded.length-1]+=drift;
  return rounded;
 },[cols,natW,hostW,mobile,data]);

  // 行高缓存与列宽同生共死（站主 2026-12-12「内容没吃完高度就翻页」病根）：
  // 列宽分配变化时旧测量全部失效——同样的行在窄列下折行多、宽列下折行少，
  // 旧高度记在新宽度名下就是错的。失效发生在渲染期（paint 前），配合回流
  // 测量 effect 同帧完成重测重打包，用户看不到中间态。
  // 未测量行回退 rowCost/rowHeight 装帧，下一帧回流补实测后收敛。
  // alloc 按值比较：数据轮询重建数组但列宽值未变时不动缓存，避免无谓重打包。
  const allocRef=useRef<number[]|null|undefined>(undefined);
  const allocSame=(a:number[]|null,b:number[]|null|undefined)=>
   a===b||(!!a&&!!b&&a.length===b.length&&a.every((v,i)=>v===b[i]));
  if(!allocSame(alloc,allocRef.current)){
   allocRef.current=alloc;
   if(Object.keys(heights).length)setHeights({});
  }
 return <div className={"data-table-host"+(extraClass?" "+extraClass:"")} ref={hostRef}>
  {!mobile&&data&&data.length>0&&<div className="dt-probe" aria-hidden="true" ref={probeRef}>
   <table className="tbl data-table dt-probe-tbl">
    <thead><tr>{cols.map(c=><th key={c.key} className={c.cls}>{c.label}</th>)}</tr></thead>
    <tbody>{data.slice(0,60).map(row=>{
     const key=rowKey(row);
     return <tr key={key}>{cols.map(c=><td key={c.key} className={c.cls}>{cell(row,c)}</td>)}</tr>;
    })}</tbody>
   </table>
  </div>}
  <div className="dt-body">
  <table className={"tbl data-table"+(mobile?" dt-mobile":"")} aria-label={label}>
   <colgroup>{cols.map((c,i)=><col key={c.key} className={c.cls} style={{width:alloc?`${alloc[i]}px`:`calc(100% * ${((c.weight??6)/totalW).toFixed(4)})`}}/>)}</colgroup>
   <thead><tr>{cols.map(c=><th key={c.key} className={c.cls} title={c.title}>{c.label}</th>)}</tr></thead>
   <tbody ref={tbodyRef}>
    {rows.map(row=>{
     const key=rowKey(row);
     return <tr key={key} data-dtkey={String(key)} className={rowClass?rowClass(row):undefined}
      onClick={onRowClick?e=>onRowClick(row,e):undefined}>
      {mcols.map(c=>{
       const span=c.span??2;
       return <td key={c.key} data-th={c.label}
        className={(c.cls||"")+(span===2?" dt-wide":"")+(c.editable?" editable":"")}
        onClick={onCellClick?e=>onCellClick(row,c,e):undefined}
        onDoubleClick={onCellDoubleClick?e=>onCellDoubleClick(row,c,e):undefined}
       >{cell(row,c)}</td>;
      })}
     </tr>;
    })}
    {data&&!data.length&&<tr className="dt-empty"><td colSpan={cols.length}>{emptyText}</td></tr>}
    {data&&data.length>0&&!rows.length&&<tr className="dt-empty"><td colSpan={cols.length}>本页没有行</td></tr>}
   </tbody>
  </table>
  </div>
  {pageCount>1&&<div className="dt-pagerbar"><Pager n={pageSafe} count={pageCount} go={setPage} label={label}/></div>}
 </div>;
}
