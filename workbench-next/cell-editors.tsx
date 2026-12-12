import React,{useEffect,useLayoutEffect,useRef,useState} from "react";

/*
 * 单元格编辑器公共模块：与 data-table 配套的「多维表格」编辑层。
 * 三类编辑器（enum 选项列表 / text 单行输入 / materials 令牌输入）由字段注册表驱动，
 * 任何页面拿到 schema 后即可获得同样的编辑体验，不再逐字段手搓。
 * 样式类沿用 .cp-edpop/.cp-edit-input/.cp-tokens 等，集中在 data-table.css。
 */

export type EditorSchemaField={
 key:string;
 type:string; // "enum" | "text" | "materials" | 其他（落 text 编辑器）
 editable?:boolean;
 required?:boolean;
 max_length?:number;
 max_items?:number;
 pattern?:string;
 options?:{value:string;label:string}[];
};

// 码点计字/截断：maxLength 属性是 UTF-16 口径，会误伤 emoji（CTO 联验裁定）。
export function cpCount(s:string):number{let n=0;for(const _c of s)n++;return n}
export function cpSlice(s:string,max:number):string{return [...s].slice(0,max).join("")}

export const MATERIAL_RE=/^[CP]-\d{8}-\d{2,3}$/;

// 编辑器统一收进锚定单元格的浮层：fixed 定位不被单元格 overflow 裁切，
// 贴边翻转、不出视口。浮层外按下提交，Esc 由具体编辑器处理。
function Popover({anchor,children,onOutside}:{
 anchor:{left:number;top:number;width:number;height:number}|null;
 children:React.ReactNode;onOutside:()=>void;
}){
 const ref=useRef<HTMLDivElement>(null);
 // 首帧即按锚点算出近似位置（不隐藏元素，子编辑器 mount 时 focus 才有效），
 // 绘制前的 layout effect 再按实测宽高精确校正，用户看不到跳动。
 const guess=(a:{left:number;top:number;width:number;height:number}|null)=>{
  if(!a)return {left:8,top:8,maxH:320};
  const vw=window.innerWidth,vh=window.innerHeight;
  const wEst=300,hEst=220;
  const left=Math.min(a.left,Math.max(8,vw-wEst-8));
  let top=a.top+a.height+2;
  if(top+hEst>vh-8&&a.top-hEst-2>=8)top=a.top-hEst-2;
  return {left,top,maxH:Math.max(120,vh-16)};
 };
 const [pos,setPos]=useState(()=>guess(anchor));
 useEffect(()=>{
  const fn=(e:MouseEvent)=>{
   if(ref.current&&!ref.current.contains(e.target as Node))onOutside();
  };
  document.addEventListener("mousedown",fn,true);
  return ()=>document.removeEventListener("mousedown",fn,true);
 },[onOutside]);
 useLayoutEffect(()=>{
  const el=ref.current;
  if(!el||!anchor)return;
  const w=el.offsetWidth,h=el.offsetHeight;
  const vw=window.innerWidth,vh=window.innerHeight;
  const left=Math.min(anchor.left,Math.max(8,vw-w-8));
  let top=anchor.top+anchor.height+2;
  if(top+h>vh-8){
   const above=anchor.top-h-2;
   if(above>=8)top=above;
   else top=Math.max(8,vh-h-8);
  }
  setPos(p=>p.left===left&&p.top===top?p:{left,top,maxH:Math.max(120,vh-16)});
 },[anchor]);
 return <div ref={ref} className="cp-edpop" style={{left:pos.left,top:pos.top,maxHeight:pos.maxH}} role="dialog"
  onClick={e=>e.stopPropagation()} onDoubleClick={e=>e.stopPropagation()}>{children}</div>;
}

export type CommitResult=string|null; // 字符串=校验错误（编辑器保持打开）；null=已提交或无改动
export type EditorProps={
 field:EditorSchemaField;
 // 初始值：text/enum 传字符串，materials 传字符串数组。
 initial:string|string[];
 draftOverride?:string|null;
 serverError?:string|null;
 // 枚举值药丸配色：页面按字段语义给 tone（red/amber/format），缺省无底色。
 toneOf?:(fieldKey:string,value:string)=>string;
 commit:(draft:string|string[])=>CommitResult;
 cancel:()=>void;
 nav:(dir:1|-1,draft:string|string[])=>void;
 report?:(draft:string|string[])=>void;
};

function TextEditor({field,initial,draftOverride,serverError,commit,cancel,nav,report}:EditorProps){
 const start=draftOverride!=null?draftOverride:(typeof initial==="string"?initial:"");
 const ref=useRef<HTMLInputElement>(null);
 const [val,setVal]=useState(start);
 useEffect(()=>{const el=ref.current;if(el){el.focus();el.select()}},[]);
 useEffect(()=>{report&&report(val)},[val,report]);
 return <>
  <input ref={ref} className="cp-edit-input" value={val}
   aria-label={field.key} onChange={e=>{
    const v=e.target.value;
    // 粘贴/输入统一按码点截断（maxLength 属性是 UTF-16 口径，会误伤 emoji）。
    setVal(field.max_length!=null?cpSlice(v,field.max_length):v)
   }}
   onKeyDown={e=>{
    if(e.key==="Enter"){e.preventDefault();commit(val)}
    if(e.key==="Escape"){e.preventDefault();cancel()}
    if(e.key==="Tab"){e.preventDefault();nav(e.shiftKey?-1:1,val)}
   }}/>
  {serverError&&<p className="cp-edit-error" role="alert">{serverError}</p>}
  {field.max_length!=null&&<p className="cp-edit-hint">{cpCount(val)}/{field.max_length}</p>}
 </>;
}

function EnumEditor({field,initial,draftOverride,serverError,toneOf,commit,cancel,nav}:EditorProps){
 const current=draftOverride!=null?draftOverride:(typeof initial==="string"?initial:"");
 const opts=field.options||[];
 const valid=opts.some(o=>o.value===current);
 const [active,setActive]=useState(()=>{
  const i=opts.findIndex(o=>o.value===current);
  return i>=0?i:0;
 });
 const boxRef=useRef<HTMLDivElement>(null);
 useEffect(()=>{boxRef.current?.focus()},[]);
 const doCommit=(i:number)=>{if(opts[i])commit(opts[i].value)};
 return <div ref={boxRef} className="cp-edpop-list slim" tabIndex={-1} role="listbox" aria-label={field.key}
  onKeyDown={e=>{
   if(e.key==="ArrowDown"){e.preventDefault();setActive(a=>(a+1)%opts.length)}
   if(e.key==="ArrowUp"){e.preventDefault();setActive(a=>(a-1+opts.length)%opts.length)}
   if(e.key==="Enter"){e.preventDefault();doCommit(active)}
   if(e.key==="Escape"){e.preventDefault();cancel()}
   if(e.key==="Tab"){e.preventDefault();nav(e.shiftKey?-1:1,opts[active]?opts[active].value:current)}
  }}>
  {opts.map((o,i)=>{
   const tone=toneOf?toneOf(field.key,o.value):"";
   const chipCls="cp-chip"+(tone==="red"?" red":tone==="amber"?" amber":tone==="format"?" cp-chip-format":"");
   return <button key={o.value} type="button" role="option" aria-selected={o.value===current}
   className={"cp-opt"+(i===active?" active":"")+(o.value===current?" sel":"")}
   onMouseEnter={()=>setActive(i)}
   onMouseDown={e=>e.preventDefault()}
   onClick={()=>doCommit(i)}
  ><span className={chipCls}>{o.label}</span>{o.value===current&&<span className="cp-opt-mark">当前</span>}</button>;
  })}
  {!valid&&current&&<p className="cp-edit-hint">现值「{current}」不在规范枚举内，选择下方规范值即修复。</p>}
  {serverError&&<p className="cp-edit-error" role="alert">{serverError}</p>}
 </div>;
}

function MaterialsEditor({field,initial,draftOverride,serverError,commit,cancel,nav,report}:EditorProps){
 const init=draftOverride!=null?draftOverride.split(/[,，\s]+/).map(s=>s.trim()).filter(Boolean)
  :(Array.isArray(initial)?initial:[]);
 const [chips,setChips]=useState<string[]>(init);
 const [input,setInput]=useState("");
 const [err,setErr]=useState("");
 const [warn,setWarn]=useState("");
 const ref=useRef<HTMLInputElement>(null);
 useEffect(()=>{ref.current?.focus()},[]);
 useEffect(()=>{
  const rest=input.split(/[,，\s]+/).map(s=>s.trim()).filter(Boolean);
  const seen=new Set<string>();const merged:string[]=[];
  for(const t of [...chips,...rest]){const v=t.trim();if(v&&!seen.has(v)){seen.add(v);merged.push(v)}}
  report&&report(merged);
 },[chips,input,report]);
 const maxItems=field.max_items||20;
 // 校验契约（CTO 12-07 裁定）：服务端是最终裁决者。schema 下发 pattern 时编译为阻断校验；
 // 下发前本地正则只作录入期预警（warning），不构成拒绝提交的依据。
 const schemaRe=(()=>{try{return field.pattern?new RegExp(field.pattern):null}catch{return null}})();
 const warnings=(list:string[])=>{
  if(schemaRe)return "";
  const bad=list.filter(t=>!MATERIAL_RE.test(t));
  if(bad.length)return `卡号格式存疑：${bad.slice(0,3).join("、")}${bad.length>3?" 等":""}（现网形如 C-20261206-01；仅提示，不阻止保存）`;
  return "";
 };
 const problems=(list:string[])=>{
  if(schemaRe){
   const bad=list.filter(t=>!schemaRe.test(t));
   if(bad.length)return `不符合服务端校验规则：${bad.slice(0,3).join("、")}${bad.length>3?" 等":""}`;
  }
  if(list.length>maxItems)return `超过上限 ${maxItems} 张`;
  return "";
 };
 // 规范化：trim、按首次出现去重；服务端再做最终裁决，这里是录入期防错。
 const normalize=(list:string[])=>{
  const seen=new Set<string>();const out:string[]=[];
  for(const t of list){
   const v=t.trim();
   if(v&&!seen.has(v)){seen.add(v);out.push(v)}
  }
  return out;
 };
 const addTokens=(text:string)=>{
  const parts=text.split(/[,，\s]+/).map(s=>s.trim()).filter(Boolean);
  if(!parts.length)return;
  setChips(cs=>{
   const next=normalize([...cs,...parts]);
   setErr(problems(next));
   setWarn(warnings(next));
   return next;
  });
 };
 const onInput=(v:string)=>{
  if(/[,，\s]/.test(v)){
   const keep=v.replace(/[,，\s]+/g," ").trim().split(" ").filter(Boolean);
   // 最后一个片段未加分隔符时保留在输入框里
   const endsSep=/[,，\s]$/.test(v);
   const emit=endsSep?keep:keep.slice(0,-1);
   addTokens(emit.join(","));
   setInput(endsSep?"":keep[keep.length-1]||"");
  }else setInput(v);
 };
 // 阻断只看 problems()（schema pattern/数量上限）；warnings() 仅提示不阻止提交。
 const finish=(draftOut:string[])=>{
  const merged=normalize([...chips,...draftOut]);
  const p=problems(merged);
  if(p){setErr(p);return}
  commit(merged);
 };
 return <>
  <div className="cp-tokens">
   {chips.map((t,i)=><span key={t+i} className={"cp-token"+(MATERIAL_RE.test(t)?"":" bad")} title={MATERIAL_RE.test(t)?t:`${t}：卡号格式不符`}>
    {t}<button type="button" aria-label={`移除 ${t}`} onMouseDown={e=>e.preventDefault()}
     onClick={()=>{setChips(cs=>cs.filter((_,x)=>x!==i));setErr("");setWarn("")}}>×</button>
   </span>)}
   <input ref={ref} className="cp-edit-input cp-token-input" value={input}
    aria-label="素材卡号输入" placeholder="逗号或空格分隔"
    onChange={e=>onInput(e.target.value)}
    onKeyDown={e=>{
     if(e.key==="Backspace"&&!input&&chips.length){setChips(cs=>cs.slice(0,-1));setErr("");setWarn("")}
     if(e.key==="Enter"){
      e.preventDefault();
      const rest=input.split(/[,，\s]+/).map(s=>s.trim()).filter(Boolean);
      finish(rest);
     }
     if(e.key==="Escape"){e.preventDefault();cancel()}
     if(e.key==="Tab"){
      e.preventDefault();
      const rest=input.split(/[,，\s]+/).map(s=>s.trim()).filter(Boolean);
      const merged=normalize([...chips,...rest]);
      if(problems(merged)){setErr(problems(merged));return}
      nav(e.shiftKey?-1:1,merged);
     }
    }}/>
  </div>
  <p className="cp-edit-hint">规范结果：{normalize(chips).join(", ")||"（空）"} · {chips.length}/{maxItems} 张</p>
  {warn&&!err&&<p className="cp-edit-warn">{warn}</p>}
  {err&&<p className="cp-edit-error" role="alert">{err}</p>}
  {serverError&&<p className="cp-edit-error" role="alert">{serverError}</p>}
 </>;
}

// 编辑器分发：不再按字段名散落判断，类型来自注册表。
export function CellEditor(props:EditorProps&{anchor:{left:number;top:number;width:number;height:number}|null}){
 const {anchor,field,...rest}=props;
 const draftRef=useRef<string|string[]|null>(null);
 const inner=field.type==="enum"
  ?<EnumEditor {...rest} field={field} initial={props.initial} commit={d=>{draftRef.current=d;return rest.commit(d)}}/>
  :field.type==="materials"
  ?<MaterialsEditor {...rest} field={field} initial={props.initial} commit={d=>{draftRef.current=d;return rest.commit(d)}} report={d=>{draftRef.current=d}}/>
  :<TextEditor {...rest} field={field} initial={props.initial} commit={d=>{draftRef.current=d;return rest.commit(d)}} report={d=>{draftRef.current=d}}/>;
 return <Popover anchor={anchor} onOutside={()=>{
  // 浮层外按下等价于提交当前草稿；草稿为空（未触碰）时安全取消。
  if(draftRef.current!=null)rest.commit(draftRef.current);
  else rest.cancel();
 }}>{inner}</Popover>;
}
