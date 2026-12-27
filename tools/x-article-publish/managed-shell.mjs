import {mkdirSync,writeFileSync,rmSync} from "node:fs";
import {randomBytes} from "node:crypto";
import {parseNote} from "./md.js";
import {expectedTexts} from "./article-blocks.mjs";

export function material(note,loadImage,verifyOnly){
  const parsed=parseNote(note);
  const media=Object.create(null);
  const refs=[parsed.coverRef,...parsed.segments.filter(s=>s.type==="image").map(s=>s.ref)].filter(Boolean);
  if(!parsed.title||[...parsed.title].length>100||!parsed.segments.some(s=>s.type==="html"&&expectedTexts(s).length)||
    parsed.segments.some(s=>!["image","html"].includes(s.type)))throw Error("invalid_article");
  for(const ref of refs){
    const img=loadImage(ref);
    if(!img)throw Error("image_unreadable:"+ref);
    media[ref]=img;
  }
  return {note,media,verifyOnly};
}

export async function waitForReceipt(call, pause, submitCause=null){
  const until=Date.now()+1000000;
  let timeouts=0;
  const prefix=submitCause==="timeout"?"submit_timeout_then_":
    submitCause==="unconfirmed"?"submit_unconfirmed_then_":
    typeof submitCause==="number"?`submit_http${submitCause}_then_`:"";
  while(Date.now()<until){
    await pause(1500);
    let result;
    try {
      result=await call("result");
    } catch(e) {
      if(e.name!=="TimeoutError")throw Error(prefix+e.message);
      if(++timeouts>=3)throw Error("article_shell_result_timeout_outcome_unknown");
      continue;
    }
    if(result.outcome)return {...result.outcome,transport:{submitCause,resultTimeouts:timeouts}};
  }
  throw Error("article_outcome_unknown");
}

// submit 应答丢失（超时/5xx/网络中断）不等于未提交：服务端可能已把 run 放进
// SLOT。此时只允许轮询 result 查结果，绝不重发 submit。返回 null 表示服务端
// 给了明确拒绝（4xx），调用方应直接失败。
export function submitCauseOf(e){
  if(e.httpStatus>=400&&e.httpStatus<500)return null;
  if(e.name==="TimeoutError")return "timeout";
  return e.httpStatus||"unconfirmed";
}

// submit 已经发出（或应答已丢失）后的收尾：按应答性质决定失败还是只轮询
// result。submitted/submitError 由调用方在摘走 proof 后传入。
export async function driveShell(call,packet,pause,submitted,submitError){
  let submitCause=null;
  if(submitError){
    const cause=submitCauseOf(submitError);
    if(cause===null)throw submitError;
    submitCause=cause;
    console.error(submitError.message);
  }else if(!submitted||!submitted.queued)throw Error("article_not_queued");
  return waitForReceipt(call,pause,submitCause);
}

export async function runShell(packet,options={}){
  const key=randomBytes(32).toString("hex");
  async function call(action,data){
    const started=Date.now();
    try {
      const response=await fetch(`${apiBase}/api/article-shell`,{
        method:"POST",redirect:"error",signal:AbortSignal.timeout(65000),
        headers:{"Content-Type":"application/json","X-YM-Local-Shell":"1"},
        body:JSON.stringify({key,action,packet:data})});
      if(!response.ok){
        const err=Error("article_shell_"+action+"_"+response.status);
        err.httpStatus=response.status;
        throw err;
      }
      return await response.json();
    } catch(e) {
      const reason=e.name==="TimeoutError"?"timeout":e.message;
      const error=new Error("local_"+action+"_"+reason+"_"+(Date.now()-started)+"ms");
      error.name=e.name;
      if(e.httpStatus)error.httpStatus=e.httpStatus;
      throw error;
    }
  }
  const apiBase=(options.apiBase||"http://127.0.0.1:8774").replace(/\/+$/,"");
  const dir=options.dir||"J:/PigeonYang/yangmao-ops/state/article-shell";
  mkdirSync(dir,{recursive:true});
  const proof=dir+"/submit-"+key;
  writeFileSync(proof,"submit",{flag:"wx"});
  let submitted=null,submitError=null;
  try {
    submitted=await call("submit",packet);
  } catch(e) { submitError=e; }
  finally { rmSync(proof,{force:true}); }
  return driveShell(call,packet,ms=>new Promise(resolve=>setTimeout(resolve,ms)),submitted,submitError);
}
