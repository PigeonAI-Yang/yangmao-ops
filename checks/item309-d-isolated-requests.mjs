import {createHash} from "node:crypto";
import {readFileSync, writeFileSync, mkdirSync} from "node:fs";

const base="http://127.0.0.1:8793";
const out="J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests";
const events=[],fails=[];
const sha=p=>createHash("sha256").update(readFileSync(p)).digest("hex");
const ref=(path,replacer)=>({path:replacer?replacer(path):path,sha256:sha(path)});
const signed="J:/PigeonYang/yangmao-web/docs/operations/runs/2026-12-16/daily-v1";
const shots="J:/PigeonYang/yangmao-web/docs/operations/runs/2026-12-16/tool-shots";
const delivery="G:/Yangmao-Media/video/2026-12-16-daily/daily-v2/delivery";
const video=d=>ref(`${delivery}/${d}`);
const pack=(revision,approval,signoff,changed="")=>{
  const files={
    口播:ref(`${signed}/script.txt`),繁体口播:ref(`${signed}/script-zh-hant.txt`),
    屏显:ref(`${signed}/screen-captions.txt`),繁体屏显:ref(`${signed}/screen-captions-zh-hant.txt`),
    封面文字:ref(`${signed}/封面文字.txt`),繁体封面:ref(`${signed}/封面文字-zh-hant.txt`),
    简介:ref(`${signed}/简介-B站.txt`),素材清单:ref(`${signed}/画面素材清单.md`)
  };
  if(changed)files[changed]={path:files[changed].path,sha256:"f".repeat(64)};
  const shotRows=[
    ["主线",`${shots}/tool-tencent-tokenhub.png`,`主线 第 1 项`],
    ["工具",`${shots}/tool-C-04-molab-free.png`,`工具 第 1 项`],
    ["社区",`${shots}/verify-gemini-agent-help.png`,`社区 第 1 项`]
  ];
  const shots15=[];
  for(const [section,image,line] of shotRows)for(let i=0;i<5;i++)shots15.push({section,image:ref(image),line:i===0?line:`${section} 第 ${i+1} 项`});
  return {day:"2026-12-16",revision,approval,signoff,files,shots:shots15};
};
async function call(method,path,body,label){
  const r=await fetch(base+path,{method,headers:body?{"Content-Type":"application/json; charset=utf-8"}:{},body:body?JSON.stringify(body):undefined});
  const text=await r.text();let value;try{value=JSON.parse(text)}catch{value=text}
  events.push({step:label,status:r.status,response:value});return {status:r.status,value};
}
const assert=(label,status)=>{const a=[...events].reverse().find(e=>e.step===label)?.status;if(a!==status)fails.push(`${label} status=${a} expected=${status}`)};
const post=(body,label)=>call("POST","/api/days/2026-12-16/daily-production",body,label);
let s;
const state=async()=>{s=(await call("GET","/api/days/2026-12-16/daily-production",null,"read").then(r=>r.value));return s};
const key=(...p)=>p.join("|");

await state();
const p1=pack("daily-v1","哈基米 12-16 终审消息 msg-real-01","哈基米 12-16 终审消息 msg-real-01");
await call("POST","/api/daily-package/preview",p1,"preview-real");assert("preview-real",200);
await call("POST","/api/daily-package/preview",{...p1,files:{...p1.files,口播:{path:"stub",sha256:"0".repeat(64)}}},"preview-zero");assert("preview-zero",409);
const start={action:"start",actor:"CEO",expected_seq:0,request_key:key("daily","2026-12-16","start",p1.revision,p1.signoff),new_production:true,package:p1};
await post(start,"start");assert("start",200);await state();
await post(start,"start-replay");assert("start-replay",200);await state();

for(const role of ["平面设计师","剪辑师"]){
  await post({action:"claim",actor:role,expected_seq:s.seq,request_key:key("daily","2026-12-16","claim",role,s.tasks[role].id,p1.revision),role,task_id:s.tasks[role].id,session:"REAL"},`claim-${role}`);assert(`claim-${role}`,200);await state();
}
const cp=(part,file,label,evidence="真实文件已逐项核对")=>post({action:"checkpoint",actor:part==="封面"?"平面设计师":"剪辑师",expected_seq:s.seq,request_key:key("daily","2026-12-16","checkpoint",part,file.sha256),role:part==="封面"?"平面设计师":"剪辑师",task_id:s.tasks[part==="封面"?"平面设计师":"剪辑师"].id,session:"REAL",part,file,evidence},label);
await cp("配音对齐",ref(`${signed}/script.txt`,p=>p.replace(signed,delivery)),"cp-voice");assert("cp-voice",200);await state();
await cp("画面",ref(`${shots}/tool-tencent-tokenhub.png`,p=>p.replace(shots,delivery)),"cp-visual");assert("cp-visual",200);await state();
await cp("封面",video("cover-16x9-zh-hans-daily-v2.png"),"cp-cover");assert("cp-cover",200);await state();
await cp("简体标准",video("2026-12-16-yangmao-zh-CN.mp4"),"cp-cn");assert("cp-cn",200);await state();
await cp("X版",video("2026-12-16-yangmao-X.mp4"),"cp-x");assert("cp-x",200);await state();
await cp("繁体YouTube",video("YouTube-繁中/2026-12-16-yangmao-zh-Hant.mp4"),"cp-hant");assert("cp-hant",200);await state();
const three=["2026-12-16-yangmao-zh-CN.mp4","2026-12-16-yangmao-X.mp4","YouTube-繁中/2026-12-16-yangmao-zh-Hant.mp4"];
for(const f of three)if(s.outputs[f.includes("zh-CN")?"简体标准":f.includes("/")?"繁体YouTube":"X版"].file.sha256!==sha(`${delivery}/${f}`))fails.push(`三版指纹不一致：${f}`);
for(const role of ["平面设计师","剪辑师"]){
  const checks=Object.fromEntries((role==="剪辑师"?["开场","工具转社区","结尾","简繁","字幕下划线","口播同步","手机可读","三版成片","原图与文案"]:["文字","形象","比例"]).map(n=>[n,true]));
  await post({action:"deliver",actor:role,expected_seq:s.seq,request_key:key("daily","2026-12-16","deliver",role,s.tasks[role].id,p1.revision),role,task_id:s.tasks[role].id,session:"REAL",preview:`real preview ${role}`,evidence:`真实交付证据 ${role}`,checks},`deliver-${role}`);assert(`deliver-${role}`,200);await state();
}
await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","receive","平面设计师",s.tasks["平面设计师"].id,p1.revision),role:"平面设计师",task_id:s.tasks["平面设计师"].id,checks:{文字:true,形象:true,比例:true},evidence:"逐项目检封面文字、形象、比例"},"receive-design");assert("receive-design",200);await state();
const missingChecks=Object.fromEntries(["开场","工具转社区","结尾","简繁","字幕下划线","口播同步","手机可读","三版成片","原图与文案"].filter(n=>n!=="字幕下划线").map(n=>[n,true]));
await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","receive","剪辑师",s.tasks["剪辑师"].id,p1.revision),role:"剪辑师",task_id:s.tasks["剪辑师"].id,checks:missingChecks,evidence:"漏验字幕下划线"},"receive-edit-invalid");assert("receive-edit-invalid",409);await state();
await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","receive","剪辑师",s.tasks["剪辑师"].id,p1.revision),role:"剪辑师",task_id:s.tasks["剪辑师"].id,checks:Object.fromEntries(["开场","工具转社区","结尾","简繁","字幕下划线","口播同步","手机可读","三版成片","原图与文案"].map(n=>[n,true])),evidence:"逐项核对固定开场、两段交界、结尾、简繁、细线、口播、手机与三版"},"receive-edit");assert("receive-edit",200);await state();
const archiveBody=(platform,actor,role,taskId,session,evidence,label)=>({action:"platform",actor,expected_seq:s.seq,request_key:key("daily","2026-12-16","archive",platform,taskId,session,sha(evidence)),platform,state:"已交付",owner:"剪辑师",role,task_id:taskId,session,evidence:`${evidence}#${sha(evidence)}`,label});
await post(archiveBody("X","剪辑师","剪辑师",s.tasks["剪辑师"].id,"REAL",`${delivery}/publish.json`),"archive-editor");assert("archive-editor",200);await state();
await post(archiveBody("B站","CEO","剪辑师",s.tasks["剪辑师"].id,"REAL",`${delivery}/publish.json`),"archive-ceo");assert("archive-ceo",409);await state();
await post(archiveBody("B站","剪辑师","剪辑师",s.tasks["剪辑师"].id,"STALE",`${delivery}/publish.json`),"archive-stale-session");assert("archive-stale-session",409);await state();
await post(archiveBody("B站","剪辑师","剪辑师",s.tasks["剪辑师"].id+999,"REAL",`${delivery}/publish.json`),"archive-stale-task");assert("archive-stale-task",409);await state();
await post({action:"platform",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","platform","X","待核"),platform:"X",state:"待核",owner:"站长",evidence:"平台结果未知，禁止重发"},"platform-unknown");assert("platform-unknown",200);await state();
if(s.platforms.X.archived!==true||s.platforms.X.state!=="待核")fails.push("待核未与归档分开");
const xPost="https://x.com/ymtuanlive/status/1234567890123456789";
await post({action:"platform",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","platform","X","bad-confirm"),platform:"X",state:"已确认",owner:"站长",evidence:"not-a-link"},"confirm-invalid");assert("confirm-invalid",409);await state();
await post({action:"platform",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","platform","X",xPost),platform:"X",state:"已确认",owner:"站长",evidence:xPost},"confirm-valid");assert("confirm-valid",200);await state();
await post({action:"platform",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","platform","B站","wrong-platform"),platform:"B站",state:"已确认",owner:"站长",evidence:xPost},"confirm-wrong-platform");assert("confirm-wrong-platform",409);await state();
for(const [name,url] of [
  ["fox-suffix","https://fox.com/ymtuanlive/status/123"],
  ["host-suffix","https://x.com.evil.test/ymtuanlive/status/123"],
  ["homepage","https://x.com/ymtuanlive"],
  ["bad-id","https://x.com/ymtuanlive/status/not-a-number"]
]){
  await post({action:"platform",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","platform","X",name),platform:"X",state:"已确认",owner:"站长",evidence:url},`confirm-${name}`);assert(`confirm-${name}`,409);await state();
}

const p2=pack("daily-v2","哈基米 12-16 重签消息 msg-real-02","哈基米 12-16 重签消息 msg-real-02","口播");
await call("POST","/api/daily-package/preview",p2,"preview-revise-real");assert("preview-revise-real",200);
const fakeRevise={...p2,revision:"daily-v3",signoff:"哈基米 12-16 重签消息 msg-real-02"};
await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:key("daily","2026-12-16","revise",fakeRevise.revision,fakeRevise.signoff),package:fakeRevise},"fake-revise");assert("fake-revise",409);await state();
// 变更恢复需在所有平台仍是待交付的期次验证；本脚本已进入平台确认阶段，另用取消/隔离页面检查覆盖。

mkdirSync(out,{recursive:true});
writeFileSync(`${out}/isolated-report.json`,JSON.stringify({generated_at:new Date().toISOString(),base,events,failures:fails},null,2),"utf8");
if(fails.length)throw new Error(`真实请求回放失败：\n${fails.join("\n")}`);
console.log("D REAL REQUEST REPLAY PASS");
