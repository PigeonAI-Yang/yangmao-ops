const fs=require("fs");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/article-pending-reconcile-20261201/extension/articles.js","utf8");
const start=src.lastIndexOf("  const linkEquivalentMarks=");
const end=src.lastIndexOf("  function assertExpected");
if(start<0||end<start){console.error("extraction failed");process.exit(1)}
let body=src.slice(start,end)
  .replace("const linkEquivalentMarks=","globalThis.linkEquivalentMarks=")
  .replace("const blocksEquivalent=","globalThis.blocksEquivalent=");
const canonical=value=>{
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value==="object") return "{" + Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonical(value[k])).join(",") + "}";
  return JSON.stringify(value);
};
globalThis.equal=(a,b)=>canonical(a)===canonical(b);
eval(body);
const linkEquivalentMarks=globalThis.linkEquivalentMarks, blocksEquivalent=globalThis.blocksEquivalent;
const URLX="https://qoder.com/open-source-activity";
let pass=0,failn=0;
function ck(name,cond){ if(cond){pass++}else{failn++;console.log("FAIL",name)} }
const w34={kind:"p",text:URLX};
const a34={kind:"p",text:URLX,marks:[{kind:"link",start:0,end:38,href:URLX}]};
ck("b34 equivalent",blocksEquivalent([a34],[w34])===true);
const t44="官方活动页和完整条款在这里，申请前建议再读一遍原文："+URLX;
const w44={kind:"p",text:t44};
const a44={kind:"p",text:t44,marks:[{kind:"link",start:26,end:64,href:URLX}]};
ck("t44 len check",t44.length===64);
ck("b44 equivalent",blocksEquivalent([a44],[w44])===true);
const a34r={kind:"p",text:URLX,marks:[{kind:"link",start:0,end:38,href:"https://t.co/redirected"}]};
ck("redirect not equivalent",blocksEquivalent([a34r],[w34])===false);
ck("type change fails",blocksEquivalent([{kind:"h2",text:URLX,marks:[{kind:"link",start:0,end:38,href:URLX}]}],[w34])===false);
ck("text change fails",blocksEquivalent([{kind:"p",text:URLX+"x",marks:[{kind:"link",start:0,end:38,href:URLX}]}],[w34])===false);
const wx={kind:"p",text:"abc",marks:[{kind:"link",start:0,end:3,href:"abc"}]};
ck("missing approved link fails",blocksEquivalent([{kind:"p",text:"abc"}],[wx])===false);
const wx2={kind:"p",text:"abc "+URLX,marks:[{kind:"link",start:0,end:3,href:"abc"}]};
const ax2={kind:"p",text:"abc "+URLX,marks:[{kind:"link",start:0,end:3,href:"abc"},{kind:"link",start:4,end:42,href:URLX}]};
ck("approved+platform-link equivalent",blocksEquivalent([ax2],[wx2])===true);
const ax3={kind:"p",text:"abc",marks:[{kind:"strong",start:0,end:3}]};
ck("non-link extra fails",blocksEquivalent([ax3],[{kind:"p",text:"abc"}])===false);
ck("length mismatch fails",blocksEquivalent([a34,a44],[w34])===false);
ck("identical pass",blocksEquivalent([w34],[w34])===true);
ck("44-block mixed pass",blocksEquivalent([a34,{kind:"ul",text:"有 100 个以上的仓库依赖你的项目；"},a44],[w34,{kind:"ul",text:"有 100 个以上的仓库依赖你的项目；"},w44])===true);
ck("oob mark fails",blocksEquivalent([{kind:"p",text:URLX,marks:[{kind:"link",start:0,end:99,href:URLX}]}],[w34])===false);
console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
