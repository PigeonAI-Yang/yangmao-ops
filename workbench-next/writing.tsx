import {dailyScriptLink,writerRecords} from "./handoff-records";
import React,{useEffect,useRef,useState} from "react";
import {AssetLinkView,DraftSlotList,DraftEditor,NewDirectExternalDraft,NewDraftFromSource,RelatedDrafts,WriterTools,externalSourceKindLabel,type FrameProps} from "../ui/main";
import {Topic,channelName,type Channel} from "../ui/operations";
import {Icon} from "./icons";
import {route} from "./controls";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel,Segmented} from "./primitives";

const channels:Channel[]=["x","x_article","x_thread","web"];
type Props=Pick<FrameProps,"date"|"day"|"writing"|"error">;

function PanelDialog({title,children,onClose}:{title:string;children:React.ReactNode;onClose:()=>void}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{ref.current?.showModal()},[]);
  return (
    <dialog ref={ref} aria-label={title} className="writer-dialog" onClose={onClose}>
      <header className="dialog-title">
        <h2>{title}</h2>
        <Button variant="ghost" size="sm" aria-label="关闭" onClick={()=>ref.current?.close()}>×</Button>
      </header>
      <div className="dialog-content">{children}</div>
    </dialog>
  );
}

export function Writing({day,date,writing:w,error}:Props){
  const [host,setHost]=useState<HTMLDivElement|null>(null);
  const [panel,setPanel]=useState("");
  const [query,search]=useState("");
  const [group,setGroup]=useState("事实卡");
  const [n,setN]=useState(0);
  const src=w.source,srcId=src?.id,detail=w.detail?.id===srcId?w.detail:null;
  const [rows,setRows]=useState(4);
  const list=useRef<HTMLDivElement>(null);

  useEffect(()=>{
    if(!day||src||!day.date||day.date!==date)return;
    const q=new URLSearchParams(location.search);
    if(q.has("fact")||q.has("candidate"))return;
    const first=day.facts[0]||day.candidates[0];
    if(first)w.open(first.id,w.channel);
  },[day,src,date]);

  useEffect(()=>{if(srcId)setGroup(w.candidate?"候选":"事实卡")},[srcId]);
  useEffect(()=>{if(w.topic&&srcId)setPanel("选题与反馈")},[w.topic,srcId]);
  useEffect(()=>{
    if(!list.current)return;
    const el=list.current;
    function fit(){
      const room=el.clientHeight-(el.querySelector(".stack-head")?.clientHeight||90)-50;
      const rowHeight=el.querySelector(".item")?.clientHeight||66;
      setRows(Math.max(1,Math.min(12,Math.floor(room/Math.max(60,rowHeight)))));
    }
    fit();
    const ro=new ResizeObserver(fit);
    ro.observe(el);
    return ()=>ro.disconnect();
  },[Boolean(day)]);

  const all=group==="候选"?day?.candidates||[]:day?.facts||[];
  const entries=all.filter(x=>(x.title+" "+x.id).toLowerCase().includes(query.trim().toLowerCase()));
  const pages=Math.max(1,Math.ceil(entries.length/rows));
  const at=Math.min(n,pages-1);
  const key=w.slot||srcId;
  const activeDraft=key?day?.drafts.find(d=>d.fact===key&&d.channel===w.channel):undefined;
  const xApproveGate=w.channel==="x"&&(activeDraft?.revision||0)>0?activeDraft?.x_approve_gate:null;
  const canWrite=Boolean(src&&detail&&(w.candidate?detail.writable===true:detail.writable!==false));
  const hf=detail?.historical_fact;
  const assets=detail?.asset_links||[];
  const embedded=src&&"external" in src?src:undefined;
  const sourceKind=detail?.source_kind||embedded?.source_kind;
  const sourceRef=detail?.source_ref||embedded?.source_ref;
  const kindText=sourceKind?externalSourceKindLabel[sourceKind]||sourceKind:"";

  return (
    <div className="view" data-view="write">
      <PageHeader
        title="写稿"
        subtitle={`业务日 ${date}`}
        actions={
          <nav className="ds-subnav" aria-label="写稿入口">
            <a href={route("write",date)} aria-current="page">写稿</a>
            <a href={writerRecords(date)}>写手交接与事实版本</a>
            <a href={dailyScriptLink(date)}>日报审定与留存稿</a>
          </nav>
        }
      />

      <div className="columns writing">
        <section className="group" ref={list}>
          <div className="stack-head">
            <Segmented
              label="素材类型"
              value={group}
              options={[{value:"事实卡",label:"事实卡"},{value:"候选",label:"候选"}]}
              onChange={g=>{setGroup(g);setN(0)}}
            />
            <label className="search-wrap full">
              <Icon name="search"/>
              <input type="search" className="full" value={query} onChange={e=>{search(e.target.value);setN(0)}} aria-label="搜素材" placeholder="搜素材"/>
            </label>
          </div>
          <div className="list">
            {entries.slice(at*rows,(at+1)*rows).map(x=>(
              <button
                type="button"
                className="item item-button item-two"
                key={x.id}
                aria-pressed={srcId===x.id}
                title={x.title}
                onClick={()=>w.open(x.id,w.channel)}
              >
                <Icon name="file"/>
                <span className="entry">
                  <strong className="ellipsis">{x.title}</strong>
                  <small className="dim">{x.id}</small>
                </span>
                <Icon name="right"/>
              </button>
            ))}
            {!entries.length&&<EmptyState text={error||(!day?"正在读取业务日…":query?"没有匹配的素材":"当日暂无"+group)}/>}
          </div>
          {pages>1&&(
            <nav className="pager">
              <Button variant="ghost" size="sm" aria-label="上一页素材" disabled={!at} onClick={()=>setN(at-1)}>‹</Button>
              {at+1} / {pages}
              <Button variant="ghost" size="sm" aria-label="下一页素材" disabled={at+1>=pages} onClick={()=>setN(at+1)}>›</Button>
            </nav>
          )}
        </section>

        <section className="group editor">
          <div className="ds-table-toolbar">
            <Segmented
              label="发布渠道"
              value={w.channel}
              disabled={!src}
              options={channels.map(c=>({value:c,label:channelName[c]}))}
              onChange={c=>{if(srcId)w.open(srcId,c)}}
            />
          </div>
          {day&&src&&key&&canWrite?(
            <>
              <DraftSlotList key={[date,src.id,w.channel].join("|")} compact date={date} day={day} channel={w.channel} draftSlot={w.slot} sourceKey={src.id} onPick={slot=>w.open(src.id,w.channel,slot)} onMinted={w.addSlot}/>
              {xApproveGate?.blocked&&<p className="ds-note" role="note">{xApproveGate.message}</p>}
              <WriterTools.Provider value={host}>
                <DraftEditor rememberEdits key={[date,key,w.channel].join("|")} day={day} id={key} title={src.title} channel={w.channel} onSaved={w.saved}/>
              </WriterTools.Provider>
            </>
          ):(
            <EmptyState text={w.problem||(!src?"请选择素材，或从归档素材起稿。":!detail?"正在核对素材来源…":"这张素材当前只读。")}/>
          )}
        </section>

        <Panel title="素材与附件" className="writer-sources">
          <div className="ds-stack">
            {src&&(
              <>
                <div className="ds-inline-actions">
                  <Badge>{src.id}</Badge>
                  <Badge>{w.sourceDay}</Badge>
                </div>
                {sourceKind&&(
                  <p className="ds-note">来源类型：{kindText}
                    {sourceRef&&<><br/>原始引用：{/^https?:\/\//i.test(sourceRef)
                      ?<LinkAction variant="link" size="sm" href={sourceRef} target="_blank" rel="noreferrer">{sourceRef} ↗</LinkAction>
                      :sourceRef}</>}
                  </p>
                )}
                {(detail?.evidence_url||src.evidence)&&(
                  <LinkAction variant="link" size="sm" href={detail?.evidence_url||`/api/days/${w.sourceDay}/evidence/${encodeURIComponent(src.evidence!)}`} target="_blank" rel="noreferrer">
                    素材出处 ↗
                  </LinkAction>
                )}
                <Button variant="link" size="sm" onClick={()=>setPanel("来源与核据")}>
                  查看核据{assets.length?"与附件（"+assets.length+"）":""} ›
                </Button>
                {!w.candidate&&(
                  <Button variant="link" size="sm" onClick={()=>setPanel("选题与反馈")}>选题与反馈 ›</Button>
                )}
              </>
            )}
            <div className="writer-tools" ref={setHost}/>
            <Button variant="secondary" size="sm" onClick={()=>setPanel("归档素材起稿")}>从归档素材起稿 ›</Button>
            <Button variant="secondary" size="sm" onClick={()=>setPanel("无卡选题直出起稿")}>无卡选题直出起稿 ›</Button>
          </div>
        </Panel>
      </div>

      {panel&&(
        <PanelDialog title={panel} onClose={()=>setPanel("")}>
          {panel==="归档素材起稿"?(
            <NewDraftFromSource
              compact
              date={date}
              onOpen={(key,ch,slot_source,slot_index,source)=>{
                w.addSlot({fact:key,channel:ch,owner:"",title:"",body:"",revision:0,saved_at:"",source,slot_index,slot_source});
                w.open(slot_source.source_key,ch,key);
                setPanel("");
              }}
            />
          ):panel==="无卡选题直出起稿"?(
            <NewDirectExternalDraft
              compact
              date={date}
              onOpen={(key,ch,slot_source,slot_index,source)=>{
                w.addSlot({fact:key,channel:ch,owner:"",title:"",body:"",revision:0,saved_at:"",source,slot_index,slot_source});
                w.open(slot_source.source_key,ch,key);
                setPanel("");
              }}
            />
          ):panel==="选题与反馈"&&srcId?(
            <Topic date={w.sourceDay} fact={srcId}/>
          ):src&&(
            <div className="ds-stack">
              <h3>{src.title}</h3>
              <p className="ds-note">{detail?.body||("summary" in src?src.summary:"")}</p>
              {sourceKind&&<p className="ds-note">来源类型：{kindText}{sourceRef?` · 原始引用：${sourceRef}`:""}</p>}
              {detail?.links?.map((l,i)=>l.url&&/^https?:\/\//i.test(l.url)?<p key={i}><LinkAction variant="link" size="sm" href={l.url} target="_blank" rel="noreferrer">{l.label} ↗</LinkAction></p>:null)}
              {assets.map((a,i)=><p key={i}><AssetLinkView asset={a}/></p>)}
              {hf&&(
                <Panel title={`${hf.day} · ${hf.title}`}>
                  <p className="ds-note">{hf.body}</p>
                  {hf.evidence_url&&<LinkAction variant="link" size="sm" href={hf.evidence_url} target="_blank" rel="noreferrer">事实卡出处 ↗</LinkAction>}
                  {hf.asset_links?.map((a,i)=><p key={i}><AssetLinkView asset={a}/></p>)}
                </Panel>
              )}
              {!w.candidate&&day&&<RelatedDrafts day={day} fact={src} onOpenCandidate={id=>{w.open(id,w.channel);setPanel("")}} onOpenDraft={(id,ch)=>{w.open(id,ch);setPanel("")}}/>}
            </div>
          )}
        </PanelDialog>
      )}
    </div>
  );
}
