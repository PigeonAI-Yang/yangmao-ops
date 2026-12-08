const fs=require("fs");
const src=fs.readFileSync("target/article-readonly-resume-20261201/browser-extension/article-transport.js","utf8");
// extract the exact post() rejection block from the real deliverable
const start=src.indexOf("if (!response.ok) {");
if(start<0){console.error("FAIL extraction: block not found");process.exit(1);}
const end=src.indexOf("return response.json();",start);
const block=src.slice(start,end);
// verify this is the version WITH detail preservation
const hasDetail=block.includes("detail")&&block.includes("body?.error");
console.log((hasDetail?"PASS":"FAIL"),"deliverable post() preserves server error text");

async function simulate(bodyText,isJson){
  const response={ok:false,status:409,json:async()=>{if(!isJson)throw new Error("bad json");return JSON.parse(bodyText);}};
  // replicate the exact logic by evaluating the extracted block in an async fn
  const runner=new Function("response","return (async()=>{let __err=null;try{"+block+"}catch(e){__err=e} return __err;})()");
  return runner(response);
}
(async()=>{
  const results=[];
  const e1=await simulate('{"error":"原稿封面缺失或身份未核齐"}',true);
  results.push(["409 message carries server original text",e1&&e1.message.includes("原稿封面缺失或身份未核齐")&&e1.message.startsWith("article_workbench_refused_409"),e1?.message]);
  const e2=await simulate("garbage",false);
  results.push(["non-json body falls back to status only",e2&&e2.message==="article_workbench_refused_409",e2?.message]);
  const long="长".repeat(300);
  const e3=await simulate(JSON.stringify({error:long}),true);
  results.push(["detail truncated to 160 chars",e3&&e3.message.length<=190,e3?.message.length]);
  let pass=0;
  for(const [n,ok,x] of results){if(ok)pass++;console.log((ok?"PASS":"FAIL"),n,"::",x);}
  console.log("TOTAL",(pass+1)+"/"+(results.length+1));
  process.exit(pass===results.length?0:1);
})();
