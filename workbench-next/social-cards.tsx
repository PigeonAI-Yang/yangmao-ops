import React,{useCallback,useEffect,useState} from "react";
import {bjDay} from "./controls";
import {Icon} from "./icons";
import {Badge,Button,EmptyState,LinkAction,PageHeader,Panel} from "./primitives";
import "./social-cards.css";

type SocialImage={
  index:number;
  file_path:string;
  width:number;
  height:number;
  mime:string;
  url:string;
};
type SocialPack={
  id:number;
  day:string;
  slug:string;
  source_fact?:string|null;
  title:string;
  title_chars:number;
  body:string;
  tags:string[];
  status:string;
  xhs_published_at?:string|null;
  xhs_note_url?:string|null;
  douyin_published_at?:string|null;
  douyin_note_url?:string|null;
  images:SocialImage[];
  image_count:number;
  rendered_chars:number;
  rendered_char_limit:number;
  download_url:string;
};
type SocialCardsResponse={
  day:string;
  summary:{
    total:number;
    ready_count:number;
    xhs_published_count:number;
    douyin_published_count:number;
    daily_target:number;
  };
  items:SocialPack[];
};
type ImportResponse={
  imported:number;
  scanned_dirs:number;
  errors:{slug?:string;dir?:string;error:string}[];
};

const statusText:Record<string,[string,"neutral"|"success"|"warning"|"danger"|"info"]>={
  draft:["草稿","neutral"],
  in_review:["送校中","info"],
  proofed:["已校毕","info"],
  approved:["已签发","success"],
  ready:["可取件","success"],
};

async function readError(res:Response){
  try{
    const data=await res.json();
    return data?.error||`接口返回 ${res.status}`;
  }catch{
    return `接口返回 ${res.status}`;
  }
}
async function postJson<T>(url:string,body:unknown):Promise<T>{
  const res=await fetch(url,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(body)});
  if(!res.ok)throw new Error(await readError(res));
  return res.json();
}
function copyText(text:string){
  if(navigator.clipboard?.writeText)return navigator.clipboard.writeText(text);
  const node=document.createElement("textarea");
  node.value=text;node.style.position="fixed";node.style.opacity="0";
  document.body.appendChild(node);node.select();document.execCommand("copy");node.remove();
  return Promise.resolve();
}
function shiftDay(day:string,delta:number){
  const at=new Date(day+"T00:00:00+08:00");
  at.setDate(at.getDate()+delta);
  return at.toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"});
}
function today(){
  return new Date().toLocaleDateString("en-CA",{timeZone:"Asia/Shanghai"});
}
function folderOf(path?:string){
  if(!path)return "";
  return path.replace(/[\\/][^\\/]+$/,"");
}
function bodyWithTags(pack:SocialPack){
  return [pack.body,pack.tags.join(" ")].filter(part=>part.trim()).join("\n\n");
}
function allCopy(pack:SocialPack){
  return [pack.title,pack.body,pack.tags.join(" ")].filter(part=>part.trim()).join("\n\n");
}
function Toast({text}:{text:string}){
  return text?<output className="pickup-toast" role="status"><Icon name="check-circle"/>{text}</output>:null;
}
function Lightbox({pack,index,close,move}:{pack:SocialPack;index:number;close:()=>void;move:(delta:number)=>void}){
  const image=pack.images[index];
  useEffect(()=>{
    const key=(event:KeyboardEvent)=>{
      if(event.key==="Escape")close();
      if(event.key==="ArrowLeft")move(-1);
      if(event.key==="ArrowRight")move(1);
    };
    addEventListener("keydown",key);
    return ()=>removeEventListener("keydown",key);
  },[close,move]);
  if(!image)return null;
  return <div className="pickup-lightbox" role="dialog" aria-modal="true" aria-label={`${pack.title} 第 ${index+1} 张卡片`} onClick={close}>
    <div className="pickup-lightbox__frame" onClick={event=>event.stopPropagation()}>
      <header>
        <strong>{pack.title}</strong>
        <span>P{index+1} / {pack.images.length}</span>
        <Button size="sm" variant="ghost" aria-label="关闭大图" onClick={close}><Icon name="close"/></Button>
      </header>
      <img src={image.url} alt={`${pack.title} P${index+1}`}/>
      <footer>
        <Button size="sm" disabled={index<=0} onClick={()=>move(-1)}><Icon name="left"/>上一张</Button>
        <span>{image.width} × {image.height}</span>
        <Button size="sm" disabled={index>=pack.images.length-1} onClick={()=>move(1)}>下一张<Icon name="right"/></Button>
      </footer>
    </div>
  </div>;
}
function PublishToggle({pack,platform,busy,toggle}:{pack:SocialPack;platform:"xhs"|"douyin";busy:boolean;toggle:(pack:SocialPack,platform:"xhs"|"douyin")=>void}){
  const xhs=platform==="xhs";
  const at=xhs?pack.xhs_published_at:pack.douyin_published_at;
  const label=xhs?"小红书已发":"抖音已发";
  return <Button size="sm" variant={at?"primary":"secondary"} className="publish-toggle" data-on={at?"true":undefined} disabled={busy} aria-pressed={Boolean(at)} onClick={()=>toggle(pack,platform)}>
    <Icon name={xhs?"redbook":"douyin"}/>{label}{at&&<time>{bjDay(at)||"已记录"}</time>}
  </Button>;
}
function PackCard({pack,ordinal,busy,toggle,copy,openImage}:{pack:SocialPack;ordinal:number;busy:boolean;toggle:(pack:SocialPack,platform:"xhs"|"douyin")=>void;copy:(label:string,text:string)=>void;openImage:(pack:SocialPack,index:number)=>void}){
  const [expanded,setExpanded]=useState(true);
  const [status,tone]=statusText[pack.status]||[pack.status,"neutral" as const];
  const ready=pack.status==="ready"&&pack.image_count>0;
  const folder=folderOf(pack.images[0]?.file_path);
  return <Panel className="pickup-card" flush
    title={<span className="pickup-titleline"><em>{String(ordinal).padStart(2,"0")}</em><strong>{pack.title}</strong><small>{pack.title_chars} / 40 字</small></span>}
    meta={<span className="pickup-meta"><Badge tone={tone} dot>{status}</Badge>{ready&&<Badge tone="success" dot>卡片齐备</Badge>}{pack.source_fact&&<span>素材 {pack.source_fact}</span>}<span>{pack.slug}</span></span>}
    actions={<><PublishToggle pack={pack} platform="xhs" busy={busy} toggle={toggle}/><PublishToggle pack={pack} platform="douyin" busy={busy} toggle={toggle}/></>}>
    <div className="pickup-layout">
      <section className="pickup-images" aria-label="卡片缩略图">
        {pack.images.length?pack.images.map((image,index)=><button type="button" key={image.index} className="pickup-thumb" onClick={()=>openImage(pack,index)} aria-label={`放大检查 P${index+1}`}>
          <img src={image.url} alt={`${pack.title} P${index+1}`} loading="lazy"/>
          <span>P{index+1}</span>
        </button>):<div className="pickup-noimage"><Icon name="image"/><span>尚未挂图</span></div>}
      </section>
      <section className="pickup-copy" aria-label="正文与标签">
        <header>
          <strong>正文 + 标签</strong>
          <span data-over={pack.rendered_chars>pack.rendered_char_limit||undefined}>{pack.rendered_chars} / {pack.rendered_char_limit} 字</span>
          <Button size="sm" variant="link" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>{expanded?"收起":"展开"}</Button>
        </header>
        {expanded&&<pre>{bodyWithTags(pack)}</pre>}
      </section>
    </div>
    <footer className="pickup-actions">
      <Button size="sm" onClick={()=>copy("标题",pack.title)}><Icon name="file"/>复制标题</Button>
      <Button size="sm" onClick={()=>copy("正文 + 标签",bodyWithTags(pack))}><Icon name="file"/>复制正文 + 标签</Button>
      <Button size="sm" variant="primary" onClick={()=>copy("全部文案",allCopy(pack))}><Icon name="check"/>复制全部</Button>
      <LinkAction size="sm" href={pack.download_url} download><Icon name="inbox"/>打包下载图片（ZIP）</LinkAction>
      {folder&&<Button size="sm" variant="ghost" title={folder} onClick={()=>copy("图片文件夹路径",folder)}><Icon name="link"/>复制图片文件夹路径</Button>}
    </footer>
  </Panel>;
}

export function SocialCards({initialDate}:{initialDate:string}){
  const [day,setDay]=useState(initialDate||today());
  const [revision,setRevision]=useState(0);
  const [data,setData]=useState<SocialCardsResponse|null>(null);
  const [error,setError]=useState("");
  const [loading,setLoading]=useState(true);
  const [syncing,setSyncing]=useState(false);
  const [toggleBusy,setToggleBusy]=useState("");
  const [toast,setToast]=useState("");
  const [lightbox,setLightbox]=useState<{pack:SocialPack;index:number}|null>(null);
  useEffect(()=>setDay(initialDate||today()),[initialDate]);
  useEffect(()=>{
    const ctrl=new AbortController();
    setLoading(true);setError("");
    fetch(`/api/social-cards?day=${encodeURIComponent(day)}`,{signal:ctrl.signal})
      .then(async res=>{if(!res.ok)throw new Error(await readError(res));return res.json()})
      .then((rows:SocialCardsResponse)=>{if(!ctrl.signal.aborted)setData(rows)})
      .catch(err=>{if(!ctrl.signal.aborted)setError(err.message)})
      .finally(()=>{if(!ctrl.signal.aborted)setLoading(false)});
    return ()=>ctrl.abort();
  },[day,revision]);
  useEffect(()=>{
    if(!toast)return;
    const timer=setTimeout(()=>setToast(""),1800);
    return ()=>clearTimeout(timer);
  },[toast]);
  const summary=data?.summary;
  const target=summary?.daily_target||5;
  const ready=summary?.ready_count||0;
  const items=data?.items||[];
  const sync=useCallback(async()=>{
    setSyncing(true);setError("");
    try{
      const result=await postJson<ImportResponse>("/api/social-cards/import-dir",{day});
      const failed=result.errors?.length?`；${result.errors.length} 个目录未导入`:"";
      setToast(`已同步 ${result.imported} / ${result.scanned_dirs} 篇${failed}`);
      setRevision(n=>n+1);
    }catch(err){setError(err instanceof Error?err.message:String(err))}
    finally{setSyncing(false)}
  },[day]);
  const copy=useCallback((label:string,text:string)=>{
    copyText(text).then(()=>setToast(`${label}已复制`)).catch(()=>setError(`复制${label}失败，请检查浏览器剪贴板权限`));
  },[]);
  const toggle=useCallback(async(pack:SocialPack,platform:"xhs"|"douyin")=>{
    const key=`${pack.id}:${platform}`;
    setToggleBusy(key);setError("");
    try{
      const published=platform==="xhs"?pack.xhs_published_at:pack.douyin_published_at;
      await postJson(`/api/social-cards/${pack.id}/manual-status`,{platform,published:!published});
      setToast(`${platform==="xhs"?"小红书":"抖音"}${published?"已撤销":"已标记"}发布`);
      setRevision(n=>n+1);
    }catch(err){setError(err instanceof Error?err.message:String(err))}
    finally{setToggleBusy("")}
  },[]);
  const openImage=useCallback((pack:SocialPack,index:number)=>setLightbox({pack,index}),[]);
  const moveLightbox=useCallback((delta:number)=>{
    setLightbox(current=>{
      if(!current)return current;
      const next=Math.max(0,Math.min(current.pack.images.length-1,current.index+delta));
      return {...current,index:next};
    });
  },[]);
  return <div className="view pickup-view" data-view="social-cards">
    <PageHeader title="图文取件" subtitle="小红书 + 抖音图文 · 纯手工发布"
      actions={<div className="pickup-datebar" aria-label="日期切换">
        <Button size="sm" onClick={()=>setDay(shiftDay(day,-1))}><Icon name="left"/>前一天</Button>
        <input type="date" aria-label="选择图文日期" value={day} onChange={event=>event.target.value&&setDay(event.target.value)}/>
        <Button size="sm" onClick={()=>setDay(shiftDay(day,1))}>后一天<Icon name="right"/></Button>
        <Button size="sm" variant="ghost" onClick={()=>setDay(today())}>今天</Button>
      </div>}/>
    <Panel className="pickup-summary" title="今日取件进度" meta={<span>{day} · 目标每日 ≥ {target} 篇</span>} actions={<>
      <Button size="sm" disabled={loading} onClick={()=>setRevision(n=>n+1)}><Icon name="refresh"/>刷新</Button>
      <Button size="sm" variant="primary" disabled={syncing} onClick={sync}><Icon name="repeat"/>{syncing?"同步中…":"从资产目录同步"}</Button>
    </>}>
      <div className="pickup-progress" role="progressbar" aria-valuemin={0} aria-valuemax={target} aria-valuenow={ready} aria-label="今日可取件进度">
        <span data-progress={Math.min(target,ready)}/>
      </div>
      <div className="pickup-stats">
        <strong>今日可取件 {ready} / {target} 篇</strong>
        <span>图文包 {summary?.total??0} 篇</span>
        <span>小红书已发 {summary?.xhs_published_count??0} 篇</span>
        <span>抖音已发 {summary?.douyin_published_count??0} 篇</span>
      </div>
    </Panel>
    {error&&<p role="alert" className="ds-note ds-note--danger">{error}</p>}
    {loading&&!data?<EmptyState text="正在读取今日图文包…"/>:!items.length?<EmptyState text="这一天还没有图文包。点右上角「从资产目录同步」导入 p1.png 起的有序卡片。"/>:
      <div className="pickup-list">{items.map((pack,index)=><PackCard key={pack.id} pack={pack} ordinal={index+1} busy={toggleBusy===`${pack.id}:xhs`||toggleBusy===`${pack.id}:douyin`} toggle={toggle} copy={copy} openImage={openImage}/>)}</div>}
    {lightbox&&<Lightbox pack={lightbox.pack} index={lightbox.index} close={()=>setLightbox(null)} move={moveLightbox}/>}
    <Toast text={toast}/>
  </div>;
}
