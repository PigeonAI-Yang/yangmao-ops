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

export async function waitForReceipt(call, pause, submitTimedOut=false){
  const until=Date.now()+1000000;
  let timeouts=0;
  while(Date.now()<until){
    await pause(1500);
    let result;
    try {
      result=await call("result");
    } catch(e) {
      if(e.name!=="TimeoutError")throw Error((submitTimedOut?"submit_timeout_then_":"")+e.message);
      if(++timeouts>=3)throw Error("article_shell_result_timeout_outcome_unknown");
      continue;
    }
    if(result.outcome)return {...result.outcome,transport:{submitTimedOut,resultTimeouts:timeouts}};
  }
  throw Error("article_outcome_unknown");
}

export async function runShell(packet){
  const key=randomBytes(32).toString("hex");
  async function call(action,data){
    const started=Date.now();
    try {
      const response=await fetch("http://127.0.0.1:8774/api/article-shell",{
        method:"POST",redirect:"error",signal:AbortSignal.timeout(65000),
        headers:{"Content-Type":"application/json","X-YM-Local-Shell":"1"},
        body:JSON.stringify({key,action,packet:data})});
      if(!response.ok)throw Error("article_shell_"+action+"_"+response.status);
      return await response.json();
    } catch(e) {
      const reason=e.name==="TimeoutError"?"timeout":e.message;
      const error=new Error("local_"+action+"_"+reason+"_"+(Date.now()-started)+"ms");
      error.name=e.name;
      throw error;
    }
  }
  const dir="J:/PigeonYang/yangmao-ops/state/article-shell";
  mkdirSync(dir,{recursive:true});
  const proof=dir+"/submit-"+key;
  writeFileSync(proof,"submit",{flag:"wx"});
  let submitTimedOut=false;
  try {
    if(!(await call("submit",packet)).queued)throw Error("article_not_queued");
  } catch(e) {
    if(e.name!=="TimeoutError")throw e;
    submitTimedOut=true;
    console.error(e.message);
  } finally { rmSync(proof,{force:true}); }
  return waitForReceipt(call,ms=>new Promise(resolve=>setTimeout(resolve,ms)),submitTimedOut);
}
