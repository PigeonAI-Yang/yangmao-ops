// cover_file gate harness: extracts the REAL module code for the gate path and drives it
// with the actual #8 frozen 44 blocks plus the two platform-added links.
const fs=require("fs");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/article-resume-20261201/extension/articles.js","utf8");

// ---- extract equivalence helpers (verbatim from the delivery file) ----
const hs=src.lastIndexOf("  const linkEquivalentMarks=");
const he=src.indexOf("  function assertExpected");
let helpers=src.slice(hs,he)
  .replace("const linkEquivalentMarks=","globalThis.linkEquivalentMarks=")
  .replace("const blocksEquivalent=","globalThis.blocksEquivalent=");
const canonical=value=>{
  if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
  if (value && typeof value==="object") return "{" + Object.keys(value).sort().map(k=>JSON.stringify(k)+":"+canonical(value[k])).join(",") + "}";
  return JSON.stringify(value);
};
globalThis.equal=(a,b)=>canonical(a)===canonical(b);
eval(helpers);

// ---- extract the real gate segment: from "if (!textOK)" through the cover_file branch ----
const gs=src.indexOf("    if (!textOK) return report(\"article_text_unconfirmed\");");
const ge=src.indexOf("    if (input.action===\"crop_cover\")",gs);
if(gs<0||ge<gs){console.error("gate extraction failed");process.exit(1)}
let gate=src.slice(gs,ge);

// ---- minimal fakes ----
const report=(status,extra={})=>({status,...extra});
const sameMedia=(actual,prior)=>(!actual&&!prior)||(!!actual&&!!prior&&actual.id!==null&&actual.id===prior.id&&actual.loaded===true&&actual.after===prior.after);
const mark=()=>{};
const attach=(target,file)=>{
  if(!(target&&target.type==="file")||target.disabled||target.multiple||!target.files||target.files.length||!file)
    return report("file_input_unconfirmed");
  return report("dispatched");
};
// minimal fake control tree for the cover slot: one button labeled correctly + one empty file input
const fileInput={type:"file",disabled:false,multiple:false,files:[]};
const button={kind:"button"};
const coverControlParent={querySelectorAll:sel=>sel.includes('input[type="file"]')?[fileInput]:[]};
button.parentElement=coverControlParent;
const dialogs=[];
const coverControl=[button];
// editor/pack fixtures: REAL #8 frozen blocks, platform adds exactly the two observed links
const URLX="https://qoder.com/open-source-activity";
const frozen=JSON.parse(fs.readFileSync("J:/PigeonYang/yangmao-ops/checks/frozen_blocks_3133.json","utf8"));
function observedBlocks(withRedirect){
  const obs=JSON.parse(JSON.stringify(frozen));
  obs[33].marks=[{kind:"link",start:0,end:38,href:withRedirect?"https://t.co/redirected":URLX}];
  obs[43].marks=[{kind:"link",start:26,end:64,href:URLX}];
  return obs;
}
const pack={title:"开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra",blocks:frozen};

let pass=0,failn=0;
function ck(name,cond,extra){ if(cond){pass++}else{failn++;console.log("FAIL",name,extra||"")} }

function runGate(blocks,opts={}){
  // recreate the exact computation order of the module: textOK then the extracted gate segment
  const textOK=pack && "开源贡献者申请 Qoder 通行证：过审能拿 20,000 Credits，新户多一个月 Ultra"===pack.title
    && globalThis.blocksEquivalent(blocks,pack.blocks);
  const cover=opts.cover||null, images=opts.images||[];
  const input={action:opts.action||"cover_file",prior:null,file:opts.file||{name:"c.png",mime:"image/png",data:"AA=="},operation:"op"};
  const fn=new Function("report","input","prior_unused","cover","images","dialogs","coverControl","mark","attach","sameMedia","textOK",
    gate+"\nreturn report(\"gate_fell_through\");");
  return fn(report,input,null,cover,images,dialogs,coverControl,mark,attach,sameMedia,textOK);
}

// 1. #8 real scenario: platform-linked identical text -> must reach cover control judgment, then dispatch
let r=runGate(observedBlocks(false));
ck("platform-linked whole draft reaches cover_file control",["dispatched","file_input_unconfirmed","cover_slot_unconfirmed"].includes(r.status),r.status);
ck("...and specifically NOT article_text_unconfirmed",r.status!=="article_text_unconfirmed");
ck("cover_file dispatch with clean slot",r.status==="dispatched",r.status);

// 2. redirected link -> still blocked at the text gate
r=runGate(observedBlocks(true));
ck("redirected link stays blocked",r.status==="article_text_unconfirmed",r.status);

// 3. text mutation -> blocked
const mutated=JSON.parse(JSON.stringify(frozen));
mutated[12].text=mutated[12].text.replace("依赖","依賴",1);
r=runGate(mutated);
ck("text mutation stays blocked",r.status==="article_text_unconfirmed",r.status);

// 4. existing cover present -> cover slot correctly refuses (control judgment, not text gate)
r=runGate(observedBlocks(false),{cover:{id:"x",loaded:true}});
ck("occupied cover slot refused as cover_slot_unconfirmed",r.status==="cover_slot_unconfirmed",r.status);

console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
