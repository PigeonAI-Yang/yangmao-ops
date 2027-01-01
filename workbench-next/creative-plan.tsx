import React,{useCallback,useEffect,useLayoutEffect,useMemo,useRef,useState} from "react";
import {DataTable,useMedia,type DTCol} from "./data-table";
import {CellEditor,cpCount,type EditorSchemaField} from "./cell-editors";
import {Badge,Button,PageHeader} from "./primitives";
import {useRead} from "./controls";

// 每日创作清单：编排台账页。清单字段可编辑（题目/方向/素材/载体/门禁/配额），
// 执行状态与效果字段只读——全部由底层稿件、审核、交接、排期、回踩对象实时推导。
// 冲突处理遵循 CTO 方案：409 时保留输入并重新读取服务器版本，由用户显式选择
// 放弃或在新版本上重放，页面不提供静默强制覆盖。
// 布局遵循站主 2026-12-06 裁定（docs/ui/workbench-ia-20261201.md）：
// 表格宽度贴合容器、禁止任何滚动，可用高度放不下时按实测高度翻页，表头固定；
// 不使用折叠式交互，配额判定区为常显表式布局。
// 2026-12-07（item 128）：字段类型体系——编辑器全部由字段注册表驱动：
// enum 用键盘可操作的弹出列表，text 用输入框，materials 用令牌化输入并实时规范化；
// 注册表优先消费服务端 field_schema 元数据，缺失时回退到 CTO 冻结的同形状冻结表。
// 未知历史枚举值原样展示并标 invalid，编辑时只允许选规范值；保存其他字段不覆盖它。

type DraftRef={fact:string;channel:string;revision:number;image_count?:number;media_gap?:number;
 received_by?:string|null;publish_task?:number|null;publish_state?:string|null};
type ScheduleRef={job_id:number;due_at?:string;state:string;note?:string};
type WebsiteRef={id:number;source_kind:string;status:string;label:string;slug?:string|null;zh_url?:string|null;en_url?:string|null;role_work_id?:number|null};
type Row={
 plan_item_id?:string;plan_item_version?:number;request_key:string;
 priority:string;format:string;section:string;title:string;direction:string;
 materials:string[];carrier:string;gate?:string;withdrawn:boolean;superseded_by?:string|null;
 last_event?:string;entered_by?:string;entered_at?:string;
 derived_state?:string;next_role?:string|null;draft?:DraftRef|null;schedule?:ScheduleRef|null;
 permalink?:string;effect?:{state:string;metrics?:unknown}|null;unknown_reason?:string|null;
 website?:WebsiteRef|null;website_sync?:WebsiteRef|null;
 evidence?:unknown[];pending?:boolean;
};
type Plan={day:string;quotas?:Record<string,unknown>;items:Row[];page:{total:number};field_schema?:FieldSchema};
type Conflict={key:string;server:Row;local:Row;baseVersion:number;message:string};

// 字段注册表：与服务端 GET /creative-plan 响应里的 field_schema 同形状（CTO 12-07 冻结）。
// 服务端未提供时以这份冻结表回退；提供后整体替换（含 version），前端不改写值语义。
type SchemaLayout={width_weight?:number;min_width_px?:number;mobile_span?:1|2};
type SchemaField={
 key:string;type:"enum"|"text"|"materials"|"system";editable:boolean;required?:boolean;
 options?:{value:string;label:string}[];max_length?:number;max_items?:number;
 pattern?:string;validation_kind?:string;layout?:SchemaLayout;
};
type FieldSchema={version:number;fields:SchemaField[]};
// 布局契约（CTO 12-07 裁定）：width_weight 决定桌面列宽占比，min_width_px 是窄宽下限，
// mobile_span 决定移动卡片占 1 列还是整行。缺省键用通用默认值，不新增第二套散落配置。
// 这里的回填值就是现有 14 列视觉调优结果，服务端 schema 落地后同名回填。
const LAYOUT_DEFAULTS:Record<string,Required<SchemaLayout>>={
 priority:{width_weight:4.2,min_width_px:34,mobile_span:1},
 format:{width_weight:4.8,min_width_px:40,mobile_span:1},
 section:{width_weight:3.2,min_width_px:28,mobile_span:1},
 title:{width_weight:17,min_width_px:110,mobile_span:2},
 direction:{width_weight:16,min_width_px:110,mobile_span:2},
 materials:{width_weight:3.5,min_width_px:56,mobile_span:2},
 carrier:{width_weight:3.2,min_width_px:28,mobile_span:1},
 gate:{width_weight:1,min_width_px:76,mobile_span:2},
 body:{width_weight:5,min_width_px:52,mobile_span:1},
 next_role:{width_weight:4.5,min_width_px:44,mobile_span:1},
 schedule:{width_weight:7.5,min_width_px:68,mobile_span:2},
 state:{width_weight:5,min_width_px:50,mobile_span:1},
 entered_by:{width_weight:4,min_width_px:42,mobile_span:1},
 op:{width_weight:3,min_width_px:34,mobile_span:1},
};
const GENERIC_LAYOUT:Required<SchemaLayout>={width_weight:7,min_width_px:70,mobile_span:1};

function layoutFor(key:string,layout?:SchemaLayout):Required<SchemaLayout>{
 const d=LAYOUT_DEFAULTS[key]||GENERIC_LAYOUT;
 return {
  width_weight:layout&&layout.width_weight!=null?layout.width_weight:d.width_weight,
  min_width_px:layout&&layout.min_width_px!=null?layout.min_width_px:d.min_width_px,
  mobile_span:layout&&layout.mobile_span!=null?layout.mobile_span:d.mobile_span,
 };
}

const FALLBACK_SCHEMA:FieldSchema={
 version:1,
 fields:[
  {key:"priority",type:"enum",editable:true,required:true,options:["P0","P1","P2","-"].map(v=>({value:v,label:v}))},
  {key:"format",type:"enum",editable:true,required:true,options:["短帖","日报","长文"].map(v=>({value:v,label:v}))},
  {key:"section",type:"enum",editable:true,required:true,options:["X","日报","网站"].map(v=>({value:v,label:v}))},
  {key:"carrier",type:"enum",editable:true,required:true,options:["X","日报","网站"].map(v=>({value:v,label:v}))},
  {key:"title",type:"text",editable:true,required:true,max_length:200},
  {key:"direction",type:"text",editable:true,required:false,max_length:2000},
  {key:"materials",type:"materials",editable:true,required:false,max_items:20},
  {key:"gate",type:"text",editable:true,required:false,max_length:500},
 ],
};

// 计字口径（CTO 12-07 联验裁定）：与服务端 Rust chars().count() 一致，按 Unicode 码点计，
// 展示层属性（标签、列宽类、长文标记、移动端占宽）属于前端职责，不进服务端元数据。
const PRESENTATION:Record<string,{label:string;cls:string;long?:boolean;maxWidth?:number}>={
 priority:{label:"优先级",cls:"cp-c-priority",maxWidth:48},
 format:{label:"文体",cls:"cp-c-format",maxWidth:40},
 section:{label:"分区",cls:"cp-c-section",maxWidth:36},
 title:{label:"选题题目",cls:"cp-c-title",long:true},
 direction:{label:"内容方向",cls:"cp-c-direction",long:true},
 materials:{label:"素材卡",cls:"cp-c-materials",long:true},
 carrier:{label:"载体",cls:"cp-c-carrier",maxWidth:36},
 gate:{label:"核验门禁",cls:"cp-c-gate",long:true},
 body:{label:"正文",cls:"cp-c-body",maxWidth:52},
 next_role:{label:"岗位",cls:"cp-c-next",maxWidth:40},
 schedule:{label:"排期",cls:"cp-c-schedule"},
 state:{label:"状态",cls:"cp-c-state"},
 entered_by:{label:"填单",cls:"cp-c-entered",maxWidth:48},
 op:{label:"操作",cls:"cp-c-op",maxWidth:36},
};
const SYSTEM_FIELDS=["body","next_role","schedule","state","entered_by","op"];

// 药丸语义色：优先级红/琥珀按值，文体中性灰；编辑器选项与网格单元格共用同一套映射。
function chipTone(field:string,value:string){
 if(field==="priority")return value==="P0"?"red":value==="P1"?"amber":"";
 if(field==="format")return "format";
 return "";
}

const stateText:Record<string,string>={planned:"已列单",drafting:"已成稿待核",needs_changes:"待修改",approved:"已签发",in_delivery:"交付中",delivered:"已交接",scheduled:"已排期",publish_unknown:"待对账",zh_published:"中文已上线",published:"已发布",withdrawn:"已撤题"};

// 行成本以像素计：桌面三行长文本约 60px（展开 150px），移动端卡片按列布局估算。
// 分页由 data-table 组件贪心填充，一行放不下整行顺延下一页，绝不溢出滚动。
const ROW_H=60,EXPAND_COST=150,MOBILE_ROW=336,MOBILE_EXPAND_EXTRA=170;

// 核验门禁在网格里只承载核对要点；全文仍在悬停与行展开中保留。
function gateChips(raw:string){
 const clauses=raw.split(/[；;\n]+/).map(s=>s.trim()).filter(Boolean);
 const chips:string[]=[];
 if(/标题[^；;\n]{0,16}(?:<=|≤|不超过)\s*100/.test(raw))chips.push("标题≤100");
 const shot=raw.match(/(?:实拍图|截图|配图)[^；;\n]{0,10}(?:>=|≥|至少)\s*(\d+)\s*张/);
 if(shot)chips.push(`图≥${shot[1]}`);
 if(/免费(?:可实证|商用)?/.test(raw))chips.push("免费实证");
 if(/引流短帖/.test(raw))chips.push("引流同步");
 if(!chips.length&&clauses[0])chips.push(clauses[0].replace(/[。；;\s]+$/,"").slice(0,8));
 return chips.slice(0,2);
}
function writingUrl(date:string,row:Row){
 if(!row.draft)return "";
 const q=new URLSearchParams({view:"write",date,channel:row.draft.channel,fact:row.draft.fact});
 return "?"+q.toString();
}
function materialUrl(date:string,id:string){
 const q=new URLSearchParams({view:"write",date,fact:id});
 return "?"+q.toString();
}
async function api<T=unknown>(url:string,init?:RequestInit):Promise<T>{
 const r=await fetch(url,init);
 const x=await r.json().catch(()=>({})) as {error?:string}&Record<string,unknown>;
 if(!r.ok){
  const err=Object.assign(new Error(x.error||"请求失败"),{status:r.status,body:x});
  throw err;
 }
 return x as T;
}
const newKey=()=>`k${Date.now().toString(36)}${Math.random().toString(36).slice(2,8)}`;

export function CreativePlan({date}:{date:string}){
 const [items,setItems]=useState<Row[]|null>(null);
 const [quotas,setQuotas]=useState<Record<string,unknown>>({});
 const [schema,setSchema]=useState<FieldSchema>(FALLBACK_SCHEMA);
 const [expanded,setExpanded]=useState<Record<string,boolean>>({});
 const [total,setTotal]=useState(0);
 const [error,setError]=useState("");
 const [notice,setNotice]=useState("");
 const [actor,setActor]=useState(()=>localStorage.getItem("cp-actor")||"哈基米");
 const [conflicts,setConflicts]=useState<Conflict[]>([]);
 const [side,setSide]=useState<Row|null>(null);
 const [sideHistory,setSideHistory]=useState<unknown[]|null>(null);
 const [editCell,setEditCell]=useState<{key:string;field:string}|null>(null);
 // 服务端校验驳回后重开编辑器：带草稿与服务端原文。
 const [editDraft,setEditDraft]=useState<string|null>(null);
 const [cellError,setCellError]=useState<{key:string;field:string;msg:string}|null>(null);
 const [anchorRect,setAnchorRect]=useState<{left:number;top:number;width:number;height:number}|null>(null);
 // 分页与高度测量由 data-table 组件统一承担。
 const bases=useRef<Record<string,number>>({});
 const saving=useRef<Promise<unknown>>(Promise.resolve());
 const creating=useRef<Set<string>>(new Set());
 const editingRef=useRef(0);
 const mobile=useMedia("(max-width:720px)");

 // 有编辑器开着就暂停静默刷新，避免打断输入。
 useEffect(()=>{
  editingRef.current+=editCell?1:0;
  return ()=>{editingRef.current-=editCell?1:0};
 },[editCell]);

 const applyPlan=useCallback((x:Plan)=>{
  setItems(rs=>{
   // 服务端行覆盖同名行；本地未创建的 pending 行保留在尾部。
   const pend=(rs||[]).filter(r=>r.pending);
   return [...x.items,...pend.filter(p=>!x.items.some(s=>s.request_key===p.request_key))];
  });
  setQuotas(x.quotas||{});
  setTotal(x.page?.total??x.items.length);
  if(x.field_schema&&Array.isArray(x.field_schema.fields)&&x.field_schema.fields.length)setSchema(x.field_schema);
  for(const r of x.items)if(r.plan_item_id)bases.current[r.request_key]=r.plan_item_version||1;
 },[]);
 const refresh=useCallback(()=>api<Plan>(`/api/days/${date}/creative-plan?limit=500`).then(x=>{applyPlan(x);setError("")}).catch(e=>setError(String((e as Error).message))),[date,applyPlan]);
 useEffect(()=>{setItems(null);setConflicts([]);setSide(null);bases.current={};refresh()},[refresh]);
 const websiteDay=useRead<{items?:{status?:string}[]}>(`/api/website-blog?day=${date}&status=all&limit=500`);
 const websiteRows=websiteDay.data?.items||[];
 const websitePublishedCount=websiteRows.filter(r=>r.status==="published").length;
 const websiteZhOnlyCount=websiteRows.filter(r=>r.status==="zh_published").length;
 // 自动状态由底层对象推导，产线其他岗位在别处推进后这里要跟上；
 // 只在用户没有正在编辑、没有待处理冲突时静默刷新，避免打断输入。
 useEffect(()=>{
  const t=setInterval(()=>{if(!editingRef.current&&!conflicts.length)refresh()},30000);
  return ()=>clearInterval(t);
 },[refresh,conflicts.length]);

 // 写操作串行化：连续快速编辑多个单元格不会互相踩版本。
 const queueSave=useCallback((fn:()=>Promise<void>)=>{
  saving.current=saving.current.then(fn,fn);
 },[]);

 const saveRows=useCallback(async(rows:Row[],reason:string,quotasPatch?:Record<string,unknown>)=>{
  if(!actor.trim())throw new Error("请先填写操作人姓名再保存");
  localStorage.setItem("cp-actor",actor);
  const payload={
   actor:actor.trim(),
   base_versions:{...bases.current},
   quotas:quotasPatch||{},
   items:rows.map(r=>({
    request_key:r.request_key,priority:r.priority,format:r.format,section:r.section,
    title:r.title,direction:r.direction,materials:r.materials,carrier:r.carrier,
    gate:r.gate||null,withdrawn:!!r.withdrawn,superseded_by:r.superseded_by||null,
   })),
   reason,
  };
  await api(`/api/days/${date}/creative-plan`,{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify(payload)});
 },[actor,date]);

 const persist=useCallback((row:Row,field?:string)=>{
  queueSave(async()=>{
   try{
    await saveRows([row],`清单行编辑（${row.title||row.request_key}）`);
    await refresh();
    setNotice("已保存");
   }catch(e){
    const err=e as Error&{status?:number};
    if(err.status===409){
     try{
      const fresh=await api<Plan>(`/api/days/${date}/creative-plan?limit=500`);
      applyPlan(fresh);setError("");
      const server=fresh.items.find(x=>x.request_key===row.request_key);
      if(server){
       setConflicts(cs=>[...cs.filter(c=>c.key!==row.request_key),{key:row.request_key,server,local:{...row},baseVersion:server.plan_item_version||1,message:err.message}]);
       setNotice("保存冲突：该行已被更新，你的输入保留在下方待处理");
       return;
      }
     }catch{/* 读取失败时落到通用提示 */}
     setNotice(`保存失败：${err.message}`);
    }else{
     // 校验类驳回：回滚乐观值、重开编辑器并回显服务端原文。
     try{await refresh()}catch{/* 刷新失败也照常提示 */}
     if(field){
      const draft=field==="materials"?(row.materials||[]).join(", "):(row[field as keyof Row] as string)||"";
      setEditDraft(draft);
      setCellError({key:row.request_key,field,msg:err.message});
      setEditCell({key:row.request_key,field});
     }
     setNotice(`保存失败：${err.message}`);
    }
   }
  });
 },[saveRows,refresh,applyPlan,date]);

 // 长文本列单击切换展开/收回：展开格允许换行显示更多内容（高度有上限，全文看悬停提示），
 // 收回恢复单行截断。
 const toggleExpanded=useCallback((key:string)=>{
  setExpanded(x=>{
   const next={...x,[key]:!x[key]};
   if(!next[key])delete next[key];
   return next;
  });
 },[]);

 const addRow=useCallback(()=>{
  const row:Row={request_key:newKey(),priority:"",format:"",section:"",title:"",direction:"",materials:[],carrier:"",withdrawn:false,pending:true,evidence:[]};
  setItems(rs=>rs?[...rs,row]:[row]);
 },[]);

 const createRow=useCallback((row:Row)=>{
  if(creating.current.has(row.request_key))return;
  if(!row.title.trim()){setNotice("新行需要先填选题题目再创建");return}
  creating.current.add(row.request_key);
  queueSave(async()=>{
   try{
    await saveRows([row],"新建清单行");
    setNotice("已创建，服务端已登记不可变编号");
    await refresh();
   }catch(e){
    setNotice(`创建失败：${(e as Error).message}`);
   }finally{
    creating.current.delete(row.request_key);
   }
  });
 },[queueSave,saveRows,refresh]);

 const withdrawRow=useCallback((row:Row)=>{
  if(!window.confirm(`撤题「${row.title}」？撤题追加历史版本，不删除记录。`))return;
  queueSave(async()=>{
   try{
    await saveRows([{...row,withdrawn:true}],"撤题");
    setNotice("已撤题，历史版本保留");
    await refresh();
   }catch(e){setNotice(`撤题失败：${(e as Error).message}`)}
  });
 },[queueSave,saveRows,refresh]);

 const discardConflict=useCallback((c:Conflict)=>{
  setConflicts(cs=>cs.filter(x=>x.key!==c.key));
  setNotice("已放弃本地修改，保留服务端版本");
 },[]);
 const replayConflict=useCallback((c:Conflict)=>{
  setConflicts(cs=>cs.filter(x=>x.key!==c.key));
  persist({...c.local,plan_item_version:c.server.plan_item_version});
 },[persist]);

 const saveQuotas=useCallback(()=>{
  queueSave(async()=>{
   try{
    await saveRows([],"配额判定区更新",normalizedQuotas(quotas));
    setNotice("配额已保存");
    await refresh();
   }catch(e){setNotice(`配额保存失败：${(e as Error).message}`)}
  });
 },[queueSave,saveRows,quotas,refresh]);

 const openSide=useCallback((row:Row)=>{
  if(!row)return;
  setSide(row);setSideHistory(null);
  if(row.plan_item_id){
   api<{history?:unknown[]}>(`/api/days/${date}/creative-plan/history/${row.plan_item_id}`)
    .then(x=>setSideHistory(x.history||[])).catch(()=>setSideHistory([]));
  }
 },[date]);

 const schemaByKey=useMemo(()=>{
  const m:Record<string,SchemaField>={};
  for(const f of schema.fields)if(f.type!=="system")m[f.key]=f;
  return m;
 },[schema]);

 // 编辑提交：按字段类型规范化并做录入期校验；校验失败返回错误串、编辑器保持打开。
 // 相同值视为无改动直接关闭。服务端驳回由 persist 重开编辑器回显原文。
 const commitEdit=useCallback((row:Row,fieldKey:string,draft:string|string[])=>{
  const sf=schemaByKey[fieldKey];
  const close=()=>{setEditCell(null);setEditDraft(null);setCellError(null)};
  if(!sf||!sf.editable){close();return null}
  if(sf.type==="materials"){
   const materials=(draft as string[]).map(s=>s.trim()).filter(Boolean).filter((v,i,a)=>a.indexOf(v)===i);
   if(materials.join(",")===((row.materials||[]).join(","))){close();return null}
   const next={...row,materials};
   setItems(rs=>rs?rs.map(r=>r.request_key===row.request_key?next:r):rs);
   close();
   if(!row.pending&&!row.withdrawn)persist(next,fieldKey);
   return null;
  }
  const value=(draft as string).trim();
  if(sf.required&&!value)return `${PRESENTATION[fieldKey]?.label||fieldKey}不能为空`;
  if(sf.max_length!=null&&cpCount(value)>sf.max_length)return `超过长度上限 ${sf.max_length} 字`;
  if(sf.type==="enum"&&value&&!(sf.options||[]).some(o=>o.value===value))return `不在规范枚举内`;
  const k=fieldKey as "priority"|"format"|"section"|"title"|"direction"|"carrier"|"gate";
  if((row[k]||"")===value){close();return null}
  const next={...row,[k]:value};
  setItems(rs=>rs?rs.map(r=>r.request_key===row.request_key?next:r):rs);
  close();
  if(!row.pending&&!row.withdrawn)persist(next,fieldKey);
  return null;
 },[persist,schemaByKey]);

 // 列定义：可编辑列由注册表生成，系统列固定在后。列宽由 data-table 组件按
 // 内容驱动分配（fit 列取 max(min_width_px, 实测内容)，long 列吃剩余），
 // 任何容器宽度下都不产生横向滚动；移动端卡片排序/占位也由组件统一处理。
 const cols=useMemo<DTCol<Row>[]>(()=>{
  const out:DTCol<Row>[]=[];
  for(const f of schema.fields){
   if(f.type==="system")continue;
   // 契约要求新增字段只需登记 schema：前端未见过的键用键名作标签、通用布局兜底，照常可编辑。
   const p=PRESENTATION[f.key]||{label:f.key,cls:"",long:false};
   const ly=layoutFor(f.key,f.layout);
   out.push({key:f.key,label:p.label,cls:p.cls,editable:!!f.editable,long:p.long,weight:ly.width_weight,minWidth:ly.min_width_px,maxWidth:p.maxWidth,span:ly.mobile_span,title:p.label});
  }
  for(const key of SYSTEM_FIELDS){
   const p=PRESENTATION[key];
   const ly=layoutFor(key);
   // 操作是行级动作：移动端独占整行，不与数据字段拼格。
   out.push({key,label:p.label,cls:p.cls,editable:false,weight:ly.width_weight,minWidth:ly.min_width_px,maxWidth:p.maxWidth,span:key==="op"?2:ly.mobile_span,title:p.label});
  }
  return out;
 },[schema]);

 // Tab/Shift+Tab 串格：沿当前页可见行内的可编辑列前进/后退，出界即关闭编辑器。
 const navCell=useCallback((row:Row,fieldKey:string,dir:1|-1)=>{
  const rowsNow=rowsRef.current;
  const editCols=cols.filter(c=>c.editable);
  const ri=rowsNow.findIndex(r=>r.request_key===row.request_key);
  const ci=editCols.findIndex(c=>c.key===fieldKey);
  if(ri<0||ci<0){setEditCell(null);return}
  let nr=ri,nc=ci+dir;
  if(nc>=editCols.length){nr+=1;nc=0}
  if(nc<0){nr-=1;nc=editCols.length-1}
  if(nr<0||nr>=rowsNow.length){setEditCell(null);return}
  const target=rowsNow[nr];
  if(target.withdrawn){setEditCell(null);return}
  setEditDraft(null);setCellError(null);
  setEditCell({key:target.request_key,field:editCols[nc].key});
 },[cols]);
 // 可见行由 data-table 组件回传：Tab 串格沿当前页可见行前进，出界即关闭编辑器。
 const rowsRef=useRef<Row[]>([]);
 const onVisibleRows=useCallback((rs:Row[])=>{rowsRef.current=rs},[]);
 // 行成本：桌面三行长文本约 60px（展开 150px），移动端卡片按列布局估算（展开追加余量）。
 const rowCost=useCallback((r:Row)=>{
  if(mobile)return expanded[r.request_key]?MOBILE_ROW+MOBILE_EXPAND_EXTRA:MOBILE_ROW;
  return expanded[r.request_key]?EXPAND_COST:ROW_H;
 },[mobile,expanded]);

 if(!items)return <section className="view creative-plan"><h1 className="view-title">每日创作清单</h1><p role="status">{error||"正在读取…"}</p></section>;

 const pendingCount=items.filter(r=>r.pending).length;

 const renderCell=(row:Row,c:DTCol<Row>)=>{
  const key=row.request_key;
  if(c.editable){
   const fieldKey=c.key;
   const sf=schemaByKey[fieldKey];
   const editing=editCell&&editCell.key===key&&editCell.field===fieldKey;
   if(editing&&sf&&!row.withdrawn){
    const errHere=cellError&&cellError.key===key&&cellError.field===fieldKey?cellError.msg:null;
    return <CellEditor field={sf} anchor={anchorRect}
     initial={fieldKey==="materials"?(row.materials||[]):((row[fieldKey as keyof Row] as string)||"")}
     toneOf={chipTone}
     draftOverride={editDraft} serverError={errHere}
     commit={draft=>commitEdit(row,fieldKey,draft)}
     cancel={()=>{setEditCell(null);setEditDraft(null);setCellError(null)}}
     nav={(dir,draft)=>{
      // Tab 串格：先提交（校验失败则停留），成功则进入下一格。
      const r=commitEdit(row,fieldKey,draft);
      if(r==null)navCell(row,fieldKey,dir);
      else{
       // 校验失败：错误串回显到编辑器——通过 serverError 通道复用。
       setCellError({key,field:fieldKey,msg:r});
       setEditCell({key,field:fieldKey});
      }
     }}/>;
   }
   const text=fieldKey==="materials"?(row.materials||[]).join(", "):(row[fieldKey as keyof Row] as string)||"";
   const wrap=c.long&&expanded[key];
   const cls=(wrap?"cp-text wrap":"cp-text")+((fieldKey==="title"||fieldKey==="direction")?" cp-lines":"");
   // 枚举值用药丸；未知历史值原样展示并标 invalid，悬停给出修复方法。
   if(sf&&sf.type==="enum"&&text){
    const valid=(sf.options||[]).some(o=>o.value===text);
    if(!valid)return <span className="cp-chip invalid" title={`「${text}」不在规范枚举内（历史值）。双击选择规范值即修复。`}>{text} ⚠</span>;
    if(fieldKey==="priority"){
     const cls2=text==="P0"?"cp-chip red":text==="P1"?"cp-chip amber":"cp-chip";
     return <span className={cls2} title={text}>{text}</span>;
    }
    if(fieldKey==="format")return <span className="cp-chip cp-chip-format" title={text}>{text}</span>;
    return <span className="dt-text" title={text}>{text}</span>;
   }
   if(fieldKey==="gate"&&text&&!wrap){
    return <span className="cp-gate" title={text}>{gateChips(text).map(x=><span className="cp-gate-chip" key={x} title={text}>{x}</span>)}</span>;
   }
   return <span className={cls} title={text||undefined}>{text||""}</span>;
  }
  if(c.key==="op"){
   if(row.pending)return <button className="button small" type="button" onClick={e=>{e.stopPropagation();createRow(row)}}>创建</button>;
   if(row.withdrawn)return null;
   // 文字链接样式：不与状态徽章撞脸，撤题是动作不是状态。
   return <button className="cp-action" type="button" title="撤题（追加历史，不删除记录）" onClick={e=>{e.stopPropagation();withdrawRow(row)}}>撤题</button>;
  }
  if(c.key==="body"){
   if(!row.draft)return <span className="dim">—</span>;
   return <a href={writingUrl(date,row)} target="_blank" rel="noreferrer" title={`打开稿：${row.draft.fact} · ${row.draft.channel}`} onClick={e=>e.stopPropagation()}>r{row.draft.revision}</a>;
  }
  if(c.key==="next_role")return <span className="dt-text" title={row.next_role||undefined}>{row.next_role||"—"}</span>;
  if(c.key==="schedule")return <ScheduleCell row={row} date={date} actor={actor} onDone={refresh} onError={setNotice}/>;
  if(c.key==="state"){
   if(row.pending)return <span className="dim">未创建</span>;
   const st=row.derived_state||"";
   const cls=st==="published"?"cp-state ok":st==="publish_unknown"||st==="needs_changes"?"cp-state warn":st==="withdrawn"?"cp-state dim":"cp-state";
   const sync=row.website_sync||row.website;
   return <span className="ds-inline-actions">
    <span className={cls} title={stateText[st]||st||undefined}>{stateText[st]||st||"—"}</span>
    {sync&&sync.status!=="published"&&<Badge tone={sync.status==="zh_published"?"warning":"danger"} dot>{sync.label}</Badge>}
   </span>;
  }
  if(c.key==="entered_by")return <span className="dt-text" title={row.entered_by||undefined}>{row.entered_by||"—"}</span>;
  return null;
 };

 const onCellClick=(row:Row,c:DTCol<Row>)=>{
  if(row.pending)return;
  if(c.long){
   toggleExpanded(row.request_key);
   return;
  }
  if(!c.editable)openSide(row);
 };
 const onCellDoubleClick=(row:Row,c:DTCol<Row>,e:React.MouseEvent)=>{
  if(!c.editable||row.withdrawn)return;
  // 记录单元格位置供编辑器浮层锚定。
  const td=(e.currentTarget as HTMLElement).closest("td")||e.currentTarget as HTMLElement;
  const r=td.getBoundingClientRect();
  setAnchorRect({left:r.left,top:r.top,width:r.width,height:r.height});
  setEditDraft(null);setCellError(null);
  setEditCell({key:row.request_key,field:c.key});
 };

 return <section className="view creative-plan" data-view="creative-plan">
  <PageHeader
   title="每日创作清单"
   subtitle={`业务日 ${date} · 共 ${total} 条`}
   actions={<Button size="sm" onClick={()=>refresh()}>刷新</Button>}
  />

  <QuotaPanel quotas={quotas} setQuotas={setQuotas} onSave={saveQuotas} websitePublished={websitePublishedCount} websiteZhOnly={websiteZhOnlyCount}/>

  <div className="creative-plan-toolbar">
   <label>操作人 <input value={actor} onChange={e=>setActor(e.target.value)} maxLength={40} aria-label="操作人（记账用）"/></label>
   <Button size="sm" variant="primary" onClick={addRow}>+ 新增选题行</Button>
   {pendingCount>0&&<span className="ds-note">{pendingCount} 行未创建，填完点行首「创建」</span>}
   {notice&&<Badge tone="info">{notice}</Badge>}
  </div>

  {conflicts.length>0&&<div className="cp-conflicts" role="alert">
   {conflicts.map(c=><div key={c.key} className="cp-conflict">
    <p><strong>「{c.local.title||c.server.title}」保存冲突</strong>：{c.message}。服务端已是第 {c.server.plan_item_version} 版，你的输入保留在下方，不会丢失。</p>
    <table><thead><tr><th>字段</th><th>服务端现值</th><th>你的输入</th></tr></thead><tbody>
     {schema.fields.filter(f=>f.editable).map(f=>{
      const sv=(c.server as unknown as Record<string,unknown>)[f.key];
      const lv=(c.local as unknown as Record<string,unknown>)[f.key];
      const sj=JSON.stringify(sv??""),lj=JSON.stringify(lv??"");
      if(sj===lj)return null;
      return <tr key={f.key}><td>{PRESENTATION[f.key]?.label||f.key}</td><td>{sj}</td><td>{lj}</td></tr>;
     })}
    </tbody></table>
    <p className="cp-conflict-actions ds-inline-actions">
     <Button size="sm" onClick={()=>discardConflict(c)}>放弃我的修改</Button>
     <Button size="sm" variant="primary" onClick={()=>replayConflict(c)}>在服务端第 {c.server.plan_item_version} 版上重放我的修改</Button>
    </p>
   </div>)}
  </div>}

  <div className="creative-plan-body">
   <DataTable data={items} cols={cols} rowKey={r=>r.request_key} cell={renderCell}
    label="创作清单" fillHeight={true} extraClass="creative-grid"
    rowCost={rowCost}
    rowClass={row=>(row.withdrawn?"cp-withdrawn ":"")+(expanded[row.request_key]?"cp-open":"")}
    onCellClick={onCellClick} onCellDoubleClick={onCellDoubleClick}
    onVisibleRows={onVisibleRows}/>
   {side&&<aside className="cp-side" aria-label="清单行详情">
    <header><h2>{side.title||"未命名选题"}</h2><button className="icon-button plain" type="button" aria-label="关闭" onClick={()=>setSide(null)}>×</button></header>
    <dl>
     <dt>清单编号</dt><dd><code>{side.plan_item_id||"未创建"}</code></dd>
     <dt>当前版本</dt><dd>v{side.plan_item_version||0}{side.last_event?`（${side.last_event}）`:""}</dd>
     <dt>填单</dt><dd>{side.entered_by||"—"}{side.entered_at?` · ${new Date(side.entered_at).toLocaleString()}`:""}</dd>
     <dt>自动状态</dt><dd>{stateText[side.derived_state||""]||side.derived_state||"—"}</dd>
     {(side.website_sync||side.website)&&<><dt>官网同步</dt><dd>
      {(side.website_sync||side.website)?.label}
      {(side.website_sync||side.website)?.zh_url&&<> · <a href={(side.website_sync||side.website)?.zh_url||""} target="_blank" rel="noreferrer">中文</a></>}
      {(side.website_sync||side.website)?.en_url&&<> · <a href={(side.website_sync||side.website)?.en_url||""} target="_blank" rel="noreferrer">英文</a></>}
     </dd></>}
     {side.unknown_reason&&<><dt>待对账原因</dt><dd>{side.unknown_reason}</dd></>}
     {side.permalink&&<><dt>原帖</dt><dd><a href={side.permalink} target="_blank" rel="noreferrer">{side.permalink}</a></dd></>}
     {side.effect&&<><dt>效果回踩</dt><dd>{{followup_received:"已回收到数据",followup_pending:"等待回踩",followup_failed:"回踩失败"}[side.effect.state]||side.effect.state}{side.effect.metrics!=null?<><br/><code className="cp-metrics">{JSON.stringify(side.effect.metrics)}</code></>:null}</dd></>}
     {!!side.materials?.length&&<><dt>素材卡</dt><dd>{side.materials.map(m=><a key={m} className="cp-mat" href={materialUrl(date,m)} target="_blank" rel="noreferrer">{m} </a>)}</dd></>}
     {side.draft&&<><dt>绑定稿件</dt><dd><a href={writingUrl(date,side)} target="_blank" rel="noreferrer">{side.draft.fact} · {side.draft.channel} · r{side.draft.revision}</a></dd></>}
     <dt>状态证据</dt><dd>
      {side.evidence?.length?<ul className="cp-evidence">{side.evidence.map((ev,i)=>{
       const o=ev as {object?:string;detail?:unknown};
       return <li key={i}><strong>{o.object}</strong> <code>{JSON.stringify(o.detail)}</code></li>;
      })}</ul>:"暂无（尚未绑定稿件）"}
     </dd>
     {sideHistory&&<><dt>编排历史</dt><dd>
      {sideHistory.length?<ul className="cp-evidence">{sideHistory.map((h,i)=>{
       const v=h as {version?:number;event?:string;actor?:string;changed_at?:string;reason?:string};
       return <li key={i}>v{v.version} {v.event} · {v.actor} · {v.changed_at?new Date(v.changed_at).toLocaleString():""}{v.reason?` · ${v.reason}`:""}</li>;
      })}</ul>:"无历史记录"}
     </dd></>}
    </dl>
   </aside>}
  </div>
 </section>;
}

function ScheduleCell({row,date,actor,onDone,onError}:{row:Row;date:string;actor:string;onDone:()=>void;onError:(s:string)=>void}){
 const [at,setAt]=useState("");
 const [busy,setBusy]=useState(false);
 const [msg,setMsg]=useState("");
 if(!row||row.pending)return null;
 if(row.withdrawn)return <span className="dim">已撤题</span>;
 const st=row.derived_state||"";
 if(st==="scheduled"&&row.schedule?.due_at)return <span className="cp-scheduled" title={`队列单 #${row.schedule.job_id}`}>{new Date(row.schedule.due_at).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"})}<small className="dim">已入队</small></span>;
 if(st==="published")return row.permalink?<a href={row.permalink} target="_blank" rel="noreferrer" onClick={e=>e.stopPropagation()}>已发 ↗</a>:<span>已发</span>;
 if(st==="publish_unknown")return <span className="cp-state warn" title={row.unknown_reason||""}>待对账</span>;
 if(row.schedule?.note)return <span className="dim" title={row.schedule.note}>未投出</span>;
 if(!row.draft||row.draft.channel!=="x")return <span className="dim">—</span>;
 if(row.draft.media_gap)return <span className="cp-state warn" title="请将图片挂到原稿，保存新版后重新送审">缺 {row.draft.media_gap} 张图</span>;
 if(st!=="delivered")return <span className="dim" title="签发并完成交接签收后可在行内排期">未就绪</span>;
 if(row.draft.publish_task&&row.draft.publish_state==="assigned")
  return <a href={`/?view=work&date=${date}&task=${row.draft.publish_task}`} onClick={e=>e.stopPropagation()}>待领取发布单 #{row.draft.publish_task}</a>;
 if(!actor.trim()||actor.trim()!==row.draft.received_by)
  return <span className="dim">{row.draft.received_by?`由 ${row.draft.received_by} 排期`:"请核对签收人"}</span>;
 const submit=async(e:React.MouseEvent)=>{
  e.stopPropagation();
  if(!at){setMsg("先选时间");return}
  setBusy(true);setMsg("");
  try{
   const when=new Date(at);
   if(Number.isNaN(when.getTime()))throw new Error("时间无效");
   const handoff=`/api/days/${date}/drafts/${encodeURIComponent(row.draft!.fact)}/x/x-handoff/${row.draft!.revision}`;
   await api(handoff,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({action:"prepare"})});
   await api(handoff,{
    method:"POST",headers:{"Content-Type":"application/json"},
    body:JSON.stringify({action:"authorize_schedule",at:when.toISOString(),actor:actor.trim(),evidence:`每日创作清单行内排期（清单行 ${row.plan_item_id}）`}),
   });
   onDone();
  }catch(err){
   const m=(err as Error).message;
   setMsg(m);
   onError(`行内排期未成功：${m}`);
  }finally{setBusy(false)}
 };
 return <span className="cp-schedule" onClick={e=>e.stopPropagation()}>
  <input type="datetime-local" value={at} onChange={e=>setAt(e.target.value)} aria-label="排期时间"/>
  <Button size="sm" variant="primary" disabled={busy} onClick={submit}>{busy?"…":"排期"}</Button>
  {msg&&<Badge tone="warning">{msg}</Badge>}
 </span>;
}

const QUOTA_ALIASES:Record<string,string[]>={
 x_short:["x_short_target","short_x"],
 long_article:["new_longreads","longread_new","outbound_longreads"],
 daily_script:["daily_bulletin","daily_video"],
 web_blog:["web_blog_target","website_blog"],
};
function quotaValue(quotas:Record<string,unknown>,key:string){
 if(quotas[key]!=null)return quotas[key];
 for(const alias of QUOTA_ALIASES[key]||[])if(quotas[alias]!=null)return quotas[alias];
 return undefined;
}
function normalizedQuotas(quotas:Record<string,unknown>){
 const out={...quotas};
 for(const [key,aliases] of Object.entries(QUOTA_ALIASES)){
  if(out[key]==null)for(const alias of aliases){
   if(out[alias]!=null){out[key]=out[alias];break}
  }
 }
 return out;
}

function QuotaNoteInput({value,setValue}:{value:string;setValue:(v:string)=>void}){
 const ref=useRef<HTMLTextAreaElement>(null);
 useLayoutEffect(()=>{
  const el=ref.current;
  if(!el)return;
  el.style.height="0px";
  el.style.height=`${Math.max(26,el.scrollHeight+2)}px`;
 },[value]);
 return <textarea ref={ref} className="cp-quota-note" aria-label="配额备注" value={value} title={value} rows={1}
  onChange={e=>setValue(e.target.value)} placeholder="一句话交代当日定案"/>;
}

// 配额判定区：站主 12-06 裁定禁止折叠式交互，改为常显表式布局——
// 逐行字段与值，编辑控件就地可见；关键配额汇总在首行常显。
function QuotaPanel({quotas,setQuotas,onSave,websitePublished,websiteZhOnly}:{
 quotas:Record<string,unknown>;
 setQuotas:(q:Record<string,unknown>)=>void;
 onSave:()=>void;
 websitePublished:number;
 websiteZhOnly:number;
}){
 const num=(k:string)=>quotaValue(quotas,k)==null?"":String(quotaValue(quotas,k));
 const set=(k:string,v:string)=>setQuotas({...quotas,[k]:v===""?undefined:/^\d+$/.test(v)?Number(v):v});
 const target=Number(quotaValue(quotas,"daily_notes_target"))||0;
 const onhand=Number(quotaValue(quotas,"daily_notes_on_hand"))||0;
 const low=target>0&&onhand<target;
 const webTarget=Number(quotaValue(quotas,"web_blog"))||0;
 const webLow=webTarget>0&&websitePublished<webTarget;
 const note=num("note");
 const cell=(label:string,k:string,ph?:string)=><td data-th={label}><input inputMode="numeric" aria-label={label} value={num(k)} onChange={e=>set(k,e.target.value)} placeholder={ph}/></td>;
 return <section className="cp-quota ds-panel" aria-label="配额判定区">
  <div className="cp-quota-strip"><strong>配额判定区</strong>{low&&<Badge tone="warning" dot>不足，需补料</Badge>}{webLow&&<Badge tone="warning" dot>官网差 {webTarget-websitePublished} 篇</Badge>}<Button size="sm" onClick={onSave}>保存配额</Button></div>
  <table className="tbl cp-quota-table">
   <colgroup><col className="qp-num"/><col className="qp-num"/><col className="qp-num"/><col className="qp-num"/><col className="qp-num"/><col className="qp-tgt"/><col className="qp-tgt"/><col className="qp-note"/></colgroup>
   <thead><tr><th scope="col">X 短帖</th><th scope="col">合集帖</th><th scope="col">长文</th><th scope="col">日报口播</th><th scope="col">官网博客目标</th><th scope="col">日报线索目标</th><th scope="col">现有线索</th><th scope="col">备注</th></tr></thead>
   <tbody><tr>
    {cell("X 短帖","x_short")}
    {cell("合集帖","x_collection")}
    {cell("长文","long_article")}
    {cell("日报口播","daily_script")}
    <td data-th="官网博客目标" className={webLow?"cp-low":""}>
     <span className="cp-quota-with-actual">
      <input inputMode="numeric" aria-label="官网博客目标" value={num("web_blog")} onChange={e=>set("web_blog",e.target.value)}/>
      <small className="ds-note">双语 {websitePublished}/{webTarget||"—"} · 待补英 {websiteZhOnly}</small>
     </span>
    </td>
    {cell("日报线索目标","daily_notes_target","8-15")}
    <td data-th="现有线索" className={low?"cp-low":""}><input inputMode="numeric" aria-label="现有线索" value={num("daily_notes_on_hand")} onChange={e=>set("daily_notes_on_hand",e.target.value)}/></td>
    <td data-th="备注"><QuotaNoteInput value={note} setValue={v=>set("note",v)}/></td>
   </tr></tbody>
  </table>
 </section>;
}
