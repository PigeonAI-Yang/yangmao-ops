import React,{useEffect,useState} from "react";
import {InstallWizard} from "./install-wizard";
import {PluginManager,CapabilityList,AuditList} from "./plugin-manager";
import {apiGet} from "./install-contract";
import type {PluginRow,Capability} from "./install-contract";
import {Badge,PageHeader,Segmented} from "./primitives";

/* 插件中心页：安装向导 / 插件管理 / 能力状态 / 审计 四个横向视图。
   向导结论条（缺口提醒）只消费宿主报告，不在前端自行推导。 */

type View="wizard"|"manage"|"capabilities"|"audit";
const VIEWS:[View,string][]=[["wizard","安装向导"],["manage","插件管理"],["capabilities","能力状态"],["audit","审计"]];

function useView():[View,(v:View)=>void]{
  const read=()=>{
    const v=new URLSearchParams(location.search).get("tab");
    return (VIEWS.some(([k])=>k===v)?v:"wizard") as View;
  };
  const [view,setViewState]=useState<View>(read);
  useEffect(()=>{
    const on=()=>setViewState(read());
    window.addEventListener("popstate",on);
    return ()=>window.removeEventListener("popstate",on);
  },[]);
  const set=(v:View)=>{
    const u=new URL(location.href);
    u.searchParams.set("tab",v);
    u.searchParams.delete("step");
    history.pushState(null,"",u);
    setViewState(v);
  };
  return [view,set];
}

export function PluginsPage(){
  const [view,setView]=useView();
  const [summary,setSummary]=useState<{plugins:number;capsMissing:number;readerReady:boolean|null}>({plugins:0,capsMissing:0,readerReady:null});

  useEffect(()=>{
    let alive=true;
    (async()=>{
      try{
        const plugins=await apiGet<{plugins:PluginRow[]}>("/api/plugins");
        let capsMissing=0;
        let readerReady:boolean|null=null;
        try{
          const caps=await apiGet<{capabilities:Capability[]}>("/api/capabilities");
          capsMissing=(caps.capabilities||[]).filter(c=>c.state!=="available").length;
          const rc=(caps.capabilities||[]).find(c=>c.id==="web.read");
          if(rc)readerReady=rc.state==="available";
        }catch{readerReady=null}
        if(alive)setSummary({plugins:(plugins.plugins||[]).length,capsMissing,readerReady});
      }catch{/* 摘要失败不阻塞页面主体，各视图自行报告自己的错误 */}
    })();
    return ()=>{alive=false};
  },[view]);

  return (
    <section className="view pl-page" data-view="plugins" aria-label="插件中心">
      <PageHeader
        title="插件中心"
        subtitle={
          <span className="ds-inline-actions">
            <Badge>{summary.plugins} 个插件</Badge>
            <Badge tone={summary.capsMissing?"warning":"success"} dot>
              {summary.capsMissing?`${summary.capsMissing} 项能力缺口`:"能力就绪"}
            </Badge>
            {summary.readerReady===false&&<Badge tone="warning">读取能力未就绪</Badge>}
          </span>
        }
        actions={
          <Segmented
            label="插件中心视图"
            value={view}
            options={VIEWS.map(([value,label])=>({value,label}))}
            onChange={setView}
          />
        }
      />
      {view==="wizard"&&<InstallWizard/>}
      {view==="manage"&&<PluginManager/>}
      {view==="capabilities"&&<CapabilityList/>}
      {view==="audit"&&<AuditList/>}
    </section>
  );
}
