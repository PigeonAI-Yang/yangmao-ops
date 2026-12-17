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

export async function runShell(packet){
  const key=randomBytes(32).toString("hex");
  async function call(action,data){
    const response=await fetch("http://127.0.0.1:8774/api/article-shell",{
      method:"POST",redirect:"error",signal:AbortSignal.timeout(20000),
      headers:{"Content-Type":"application/json","X-YM-Local-Shell":"1"},
      body:JSON.stringify({key,action,packet:data})});
    if(!response.ok)throw Error("article_shell_"+action+"_"+response.status);
    return response.json();
  }
  const dir="J:/PigeonYang/yangmao-ops/state/article-shell";
  mkdirSync(dir,{recursive:true});
  const proof=dir+"/submit-"+key;
  writeFileSync(proof,"submit",{flag:"wx"});
  try {
    if(!(await call("submit",packet)).queued)throw Error("article_not_queued");
  } finally { rmSync(proof,{force:true}); }
  const until=Date.now()+1000000;
  while(Date.now()<until){
    await new Promise(resolve=>setTimeout(resolve,1500));
    const result=await call("result");
    if(result.outcome)return result.outcome;
  }
  throw Error("article_outcome_unknown");
}
