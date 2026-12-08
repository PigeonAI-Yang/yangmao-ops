import {useLayoutEffect,useRef,useState} from "react";

export function pages(heights:number[],budget:number){
 const starts=[0];let used=0;
 heights.forEach((h,i)=>{if(used && used+h>budget){starts.push(i);used=0}used+=h});
 return starts;
}
export function pageAt(starts:number[],anchor:number){
 const next=starts.findIndex(i=>i>anchor);
 return next<0?starts.length-1:Math.max(0,next-1);
}

// Share the available space; a short table leaves its unused share to its neighbour.
export function useTodayPages(){
 const view=useRef<HTMLDivElement>(null);
 const [starts,setStarts]=useState<number[][]>([[0],[0]]);
 const [anchors,setAnchors]=useState([0,0]);
 const receiptAnchor=anchors[1];
 const measure=()=>{
  const el=view.current;if(!el)return;
  el.setAttribute("data-measuring","");
  try{
   const groups=Array.from(el.querySelectorAll<HTMLElement>(".section>.group"));
   const rows=groups.map(g=>Array.from(g.querySelectorAll("tbody tr"),r=>r.getBoundingClientRect().height));
   const totals=rows.map(rs=>rs.reduce((s,h)=>s+h,0));
   // Measure with all rows visible and both pagers removed, including any wrapped text.
   const natural=groups[1].getBoundingClientRect().bottom-el.getBoundingClientRect().top;
   const space=Math.floor(el.clientHeight-natural+totals[0]+totals[1]);
   const pager=parseFloat(getComputedStyle(el).getPropertyValue("--today-pager"));
   let budget=space,needs=[false,false];
   let fits:number[][]=[[0],[0]];
   for(let pass=0;pass<3;pass++){
    const lower=Math.min(totals[1],Math.max(budget/2,budget-totals[0]));
    const lowerStarts=pages(rows[1],lower);
    const page=pageAt(lowerStarts,receiptAnchor);
    const lowerHeight=rows[1].slice(lowerStarts[page],lowerStarts[page+1]).reduce((s,h)=>s+h,0);
    fits=[pages(rows[0],budget-lowerHeight),lowerStarts];
    const next=fits.map(p=>p.length>1);
    if(next.every((v,i)=>v===needs[i]))break;
    needs=next;budget=space-pager*needs.filter(Boolean).length;
   }
   setStarts(prev=>prev.every((p,i)=>p.length===fits[i].length && p.every((v,j)=>v===fits[i][j]))?prev:fits);
  }finally{el.removeAttribute("data-measuring")}
 };
 useLayoutEffect(measure);
 useLayoutEffect(()=>{
  const el=view.current;if(!el)return;
  const ro=new ResizeObserver(measure);ro.observe(el);
  el.querySelectorAll(".head,.intake,thead").forEach(e=>ro.observe(e));
  return ()=>ro.disconnect();
 },[receiptAnchor]);
 function table(i:number){
  const offsets=starts[i],n=pageAt(offsets,anchors[i]);
  return {n,count:offsets.length,hidden:(row:number)=>row<offsets[n]||row>=(offsets[n+1]??Infinity),
   go:(p:number)=>setAnchors(prev=>prev.map((v,k)=>k===i?offsets[p]:v))};
 }
 return {view,tasksPage:table(0),receiptsPage:table(1)};
}
