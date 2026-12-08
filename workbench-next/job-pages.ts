import {useLayoutEffect,useRef,useState} from "react";
import {pages,pageAt} from "./today-pages";

export function useJobPages(){
 const view=useRef<HTMLDivElement>(null);
 const [starts,setStarts]=useState([[0],[0]]);
 const [anchors,setAnchors]=useState([0,0]);
 const issueAnchor=anchors[0];
 function measure(){
  const el=view.current;if(!el)return;
  el.setAttribute("data-measuring","");
  try{
   const groups=[".jobs-issues [data-act=job-issue]",".jobs-schedule tbody tr"];
   const rows=groups.map(selector=>Array.from(el.querySelectorAll(selector),row=>row.getBoundingClientRect().height));
   const [issueHeight,jobHeight]=rows.map(list=>list.reduce((a,b)=>a+b,0));
   const schedule=el.querySelector(".jobs-schedule")!.getBoundingClientRect();
   const budget=Math.floor(el.clientHeight-(schedule.bottom-el.getBoundingClientRect().top)+issueHeight+jobHeight);
   const pager=parseFloat(getComputedStyle(el).getPropertyValue("--jobs-pager"));
   let available=budget,fit=[[0],[0]],reserved=0;
   const heightOf=(rows:number[],starts:number[],page:number)=>
    rows.slice(starts[page],starts[page+1]).reduce((a,b)=>a+b,0);
   const largest=(rows:number[],starts:number[])=>Math.max(...starts.map((_,i)=>heightOf(rows,starts,i)));
   // Reserve each pager only if its list cannot fit, then divide the remaining height again.
   for(let pass=0;pass<3;pass++){
    const issueBudget=Math.min(issueHeight,Math.max(available*.4,available-jobHeight));
    let issues=pages(rows[0],issueBudget);
    let used=largest(rows[0],issues);
    let jobs=pages(rows[1],available-used);
    // Give unused space back if it fits a whole issue row without taking away a job row.
    const jobsHeight=heightOf(rows[1],jobs,0);
    const wider=pages(rows[0],available-jobsHeight);
    const more=largest(rows[0],wider);
    if(more>used&&more+jobsHeight<=available){issues=wider;used=more;jobs=pages(rows[1],available-used)}
    fit=[issues,jobs];
    const next=fit.filter(p=>p.length>1).length;
    if(next===reserved)break;
    reserved=next;available=budget-pager*next;
   }
   const issuePages=fit[0],issueSpace=heightOf(rows[0],issuePages,pageAt(issuePages,issueAnchor));
   const jobSpace=budget-issueSpace-(issuePages.length>1?pager:0);
   fit[1]=jobHeight<=jobSpace?[0]:pages(rows[1],jobSpace-pager);
   setStarts(prev=>prev.every((p,i)=>p.length===fit[i].length&&p.every((v,j)=>v===fit[i][j]))?prev:fit);
  }finally{el.removeAttribute("data-measuring")}
 }
 useLayoutEffect(measure);
 useLayoutEffect(()=>{
  const el=view.current;if(!el)return;
  const ro=new ResizeObserver(measure);ro.observe(el);
  el.querySelectorAll(".bar,.work-tools,thead").forEach(e=>ro.observe(e));
  return ()=>ro.disconnect();
 },[issueAnchor]);
 function page(i:number){
  const offsets=starts[i],n=pageAt(offsets,anchors[i]);
  return {n,count:offsets.length,start:offsets[n],end:offsets[n+1],
   go:(p:number)=>setAnchors(prev=>prev.map((v,k)=>k===i?offsets[p]??0:v))};
 }
 return {view,issues:page(0),jobs:page(1)};
}
