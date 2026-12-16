import {mkdirSync,writeFileSync} from "node:fs";

const base="http://127.0.0.1:8792";
const out="J:/PigeonYang/yangmao-ops/state/verification/item309-d-20261217";
const events=[],fails=[];
const f=(path="#0")=>({path,sha256:"a".repeat(64)});

async function call(method,path,body,label){
  const res=await fetch(base+path,{method,headers:body?{"Content-Type":"application/json; charset=utf-8"}:{},body:body?JSON.stringify(body):undefined});
  const text=await res.text();let value;try{value=JSON.parse(text)}catch{value=text}
  events.push({step:label,status:res.status,response:value});
  return {status:res.status,value};
}
const read=()=>call("GET","/api/days/2026-12-17/daily-production",null,"readback").then(r=>r.value);
const post=(body,label)=>call("POST","/api/days/2026-12-17/daily-production",body,label);
const last=label=>[...events].reverse().find(e=>e.step===label);
const assert=(label,status)=>{const actual=last(label)?.status;if(actual!==status)fails.push(`${label} status=${actual} expected=${status}`)};

function pkg(revision,changed=""){
  const prior=stateCache?.package;
  const p=prior?structuredClone(prior):{day:"2026-12-17",revision,approval:"哈基米终审消息或附件",files:{},shots:[]};
  if(!prior){
    for(const n of ["口播","繁体口播","屏显","繁体屏显","封面文字","繁体封面","简介","素材清单"])p.files[n]=f(n);
    for(const section of ["主线","工具","社区"])for(let i=1;i<=5;i++)p.shots.push({section,image:f(`${section}-${i}`),line:`${section} 第 ${i} 项`});
  }
  p.revision=revision;
  if(changed){
    const prior=stateCache?.package?.files?.[changed];
    const base=prior?.sha256??"a".repeat(64);
    const next=base==="b".repeat(64)?"c".repeat(64):"b".repeat(64);
    p.files[changed]={path:p.files[changed].path,sha256:next};
  }
  return p;
}
let stateCache=null;
async function state(){stateCache=await read();return stateCache}
const editChecks={文字:true,形象:true,比例:true,开场:true,工具转社区:true,结尾:true,简繁:true,字幕下划线:true,口播同步:true,手机可读:true,三版成片:true,原图与文案:true};
const designChecks={文字:true,形象:true,比例:true};

let s=await state();
const start={action:"start",actor:"CEO",expected_seq:0,request_key:"d-start",new_production:true,package:pkg("daily-v1")};
await post(start,"start");assert("start",200);s=await state();
if(Object.keys(s.tasks).length!==2)fails.push("start 未生成设计与剪辑两张单");
await post(start,"start-replay");assert("start-replay",200);s=await state();
if(Object.keys(s.tasks).length!==2)fails.push("重复建单产生了额外岗位单");
await post({...start,request_key:"d-start-bad",package:pkg("daily-v1","口播")},"old-payload-new-key");assert("old-payload-new-key",409);

for(const role of ["平面设计师","剪辑师"]){
  await post({action:"claim",actor:role,expected_seq:s.seq,request_key:`claim-${role}`,role,task_id:s.tasks[role].id,session:"A"},`claim-${role}`);assert(`claim-${role}`,200);s=await state();
}
await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:"cover-before-deps",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"A",part:"简体标准",file:f("early"),evidence:"early"},"checkpoint-before-deps");assert("checkpoint-before-deps",409);
for(const part of ["配音对齐","画面","简体标准"]){
  await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:`cp-${part}`,role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"A",part,file:f(part),evidence:"self-check"},`cp-${part}`);assert(`cp-${part}`,200);s=await state();
}
await post({action:"checkpoint",actor:"平面设计师",expected_seq:s.seq,request_key:"cp-cover",role:"平面设计师",task_id:s.tasks["平面设计师"].id,session:"A",part:"封面",file:f("cover"),evidence:"cover-check"},"cp-cover");assert("cp-cover",200);s=await state();
await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:"cp-x",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"A",part:"X版",file:f("X版"),evidence:"self-check"},"cp-X版");assert("cp-X版",200);s=await state();
await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:"cp-hant",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"A",part:"繁体YouTube",file:f("繁体YouTube"),evidence:"self-check"},"cp-繁体YouTube");assert("cp-繁体YouTube",200);s=await state();
for(const role of ["平面设计师","剪辑师"]){
  const checks=role==="剪辑师"?editChecks:designChecks;
  await post({action:"deliver",actor:role,expected_seq:s.seq,request_key:`deliver-${role}`,role,task_id:s.tasks[role].id,session:"A",preview:"preview",checks,evidence:"self-check"},`deliver-${role}`);assert(`deliver-${role}`,200);s=await state();
  await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:`receive-${role}`,role,task_id:s.tasks[role].id,session:"A",checks,evidence:"CEO acceptance"},`receive-${role}`);assert(`receive-${role}`,200);s=await state();
}
await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:"revise-voice",package:pkg("daily-v2","口播")},"revise-voice");assert("revise-voice",200);s=await state();
for(const part of ["配音对齐","简体标准","X版","繁体YouTube"])if(s.outputs[part]!=null)fails.push(`口播改版后 ${part} 未失效`);
if(s.outputs["封面"]==null)fails.push("口播改版误删封面");if(s.outputs["画面"]==null)fails.push("口播改版误删画面");
// 失效产物重做一版后，才能继续登记后续变更；重新领取新会话 C。
await post({action:"claim",actor:"剪辑师",expected_seq:s.seq,request_key:"voice-claim-edit",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C"},"voice-claim-edit");assert("voice-claim-edit",200);s=await state();
for(const part of ["配音对齐","画面","简体标准"]){
  await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:`voice-cp-${part}`,role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C",part,file:f(`voice-${part}`),evidence:"self-check"},`voice-cp-${part}`);assert(`voice-cp-${part}`,200);s=await state();
}
await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:"voice-cp-x",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C",part:"X版",file:f("voice-X"),evidence:"self-check"},"voice-cp-X版");assert("voice-cp-X版",200);s=await state();
await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:"voice-cp-hant",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C",part:"繁体YouTube",file:f("voice-hant"),evidence:"self-check"},"voice-cp-繁体YouTube");assert("voice-cp-繁体YouTube",200);s=await state();
await post({action:"deliver",actor:"剪辑师",expected_seq:s.seq,request_key:"voice-deliver-edit",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C",preview:"preview",checks:editChecks,evidence:"self-check"},"voice-deliver-edit");assert("voice-deliver-edit",200);s=await state();
await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:"voice-receive-edit",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C",checks:editChecks,evidence:"CEO acceptance"},"voice-receive-edit");assert("voice-receive-edit",200);s=await state();

await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:"revise-cover",package:pkg("daily-v3","封面文字")},"revise-cover");assert("revise-cover",200);s=await state();
// 只换封面：剪辑师原有同版产物保留，封面单独重做。
if(s.outputs["配音对齐"]==null)fails.push("只换封面误删配音");
if(s.outputs["配音对齐"]?.revision!=="daily-v2")fails.push("只换封面后未保留同版配音");
await post({action:"claim",actor:"平面设计师",expected_seq:s.seq,request_key:"reclaim-cover",role:"平面设计师",task_id:s.tasks["平面设计师"].id,session:"A"},"reclaim-cover");assert("reclaim-cover",200);s=await state();
await post({action:"checkpoint",actor:"平面设计师",expected_seq:s.seq,request_key:"cover-new",role:"平面设计师",task_id:s.tasks["平面设计师"].id,session:"A",part:"封面",file:f("cover-v3"),evidence:"cover-check"},"cover-new");assert("cover-new",200);s=await state();
await post({action:"deliver",actor:"平面设计师",expected_seq:s.seq,request_key:"deliver-cover-new",role:"平面设计师",task_id:s.tasks["平面设计师"].id,session:"A",preview:"preview",checks:designChecks,evidence:"cover-check"},"deliver-cover-new");assert("deliver-cover-new",200);s=await state();
await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:"receive-cover-new",role:"平面设计师",task_id:s.tasks["平面设计师"].id,session:"A",checks:designChecks,evidence:"CEO acceptance"},"receive-cover-new");assert("receive-cover-new",200);s=await state();

// 缺图单停在首个缺项：只验证缺项与不应重做的封面，不完成画面。
const missing=pkg("daily-v4");missing.shots=missing.shots.filter(x=>!(x.section==="工具"&&x.line==="工具 第 5 项"));
await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:"missing-tool-5",package:missing},"missing-tool-5");assert("missing-tool-5",200);s=await state();
if(!s.missing.some(m=>m.includes("工具第5")))fails.push("工具第5项缺图未显示");
await post({action:"claim",actor:"剪辑师",expected_seq:s.seq,request_key:"reclaim-edit",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"C"},"reclaim-edit");assert("reclaim-edit",200);s=await state();
await post({action:"checkpoint",actor:"剪辑师",expected_seq:s.seq,request_key:"wrong-session",role:"剪辑师",task_id:s.tasks["剪辑师"].id,session:"STALE",part:"画面",file:f("stale"),evidence:"stale"},"wrong-session");assert("wrong-session",409);
await post({action:"revise",actor:"CEO",expected_seq:1,request_key:"late-old-seq",package:pkg("daily-v1")},"late-old-seq");assert("late-old-seq",409);

const cancelBody={action:"cancel",actor:"CEO",expected_seq:s.seq,request_key:"cancel",evidence:"站长取消视频，文字版保留"};
await post(cancelBody,"cancel");assert("cancel",200);
await post(cancelBody,"cancel-replay");assert("cancel-replay",200);s=await state();
if(s.status!=="视频已取消")fails.push(`取消后状态=${s.status}`);
await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:"after-cancel",package:pkg("daily-v1")},"after-cancel");assert("after-cancel",409);

// 归档与平台独立：另开 2026-12-16 隔离期次，包日期与 POST 路径保持一致。
const p={day:"2026-12-16",revision:"daily-v1",approval:"哈基米终审消息或附件",files:{},shots:[]};
for(const n of ["口播","繁体口播","屏显","繁体屏显","封面文字","繁体封面","简介","素材清单"])p.files[n]=f(n);
for(const section of ["主线","工具","社区"])for(let i=1;i<=5;i++)p.shots.push({section,image:f(`${section}-${i}`),line:`${section} 第 ${i} 项`});
const start2={action:"start",actor:"CEO",expected_seq:0,request_key:"p-start",new_production:true,package:p};
await call("POST","/api/days/2026-12-16/daily-production",start2,"p-start");assert("p-start",200);
// 跨日提交必须被正式入口拒绝，且不能改变已建单快照。
const crossDay={...start2,request_key:"p-cross-day",expected_seq:1,package:{...p,day:"2026-12-17",revision:"daily-v2"}};
await call("POST","/api/days/2026-12-16/daily-production",crossDay,"p-cross-day");assert("p-cross-day",409);
let ps=(await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value));
if(ps["package"].day!=="2026-12-16"||ps["package"].revision!=="daily-v1")fails.push("跨日请求改变了隔离快照");
for(const role of ["平面设计师","剪辑师"]){
  await call("POST","/api/days/2026-12-16/daily-production",{action:"claim",actor:role,expected_seq:ps.seq,request_key:`p-claim-${role}`,role,task_id:ps.tasks[role].id,session:"P"},`p-claim-${role}`);assert(`p-claim-${role}`,200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
}
for(const part of ["配音对齐","画面","简体标准"]){
  await call("POST","/api/days/2026-12-16/daily-production",{action:"checkpoint",actor:"剪辑师",expected_seq:ps.seq,request_key:`p-cp-${part}`,role:"剪辑师",task_id:ps.tasks["剪辑师"].id,session:"P",part,file:f(part),evidence:"self-check"},`p-cp-${part}`);assert(`p-cp-${part}`,200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
}
await call("POST","/api/days/2026-12-16/daily-production",{action:"checkpoint",actor:"平面设计师",expected_seq:ps.seq,request_key:"p-cover",role:"平面设计师",task_id:ps.tasks["平面设计师"].id,session:"P",part:"封面",file:f("cover"),evidence:"cover-check"},"p-cover");assert("p-cover",200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
for(const part of ["X版","繁体YouTube"]){
  await call("POST","/api/days/2026-12-16/daily-production",{action:"checkpoint",actor:"剪辑师",expected_seq:ps.seq,request_key:`p-cp-${part}`,role:"剪辑师",task_id:ps.tasks["剪辑师"].id,session:"P",part,file:f(part),evidence:"self-check"},`p-cp-${part}`);assert(`p-cp-${part}`,200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
}
for(const role of ["平面设计师","剪辑师"]){
  const checks=role==="剪辑师"?editChecks:designChecks;
  await call("POST","/api/days/2026-12-16/daily-production",{action:"deliver",actor:role,expected_seq:ps.seq,request_key:`p-deliver-${role}`,role,task_id:ps.tasks[role].id,session:"P",preview:"preview",checks,evidence:"self-check"},`p-deliver-${role}`);assert(`p-deliver-${role}`,200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
  await call("POST","/api/days/2026-12-16/daily-production",{action:"receive",actor:"CEO",expected_seq:ps.seq,request_key:`p-receive-${role}`,role,task_id:ps.tasks[role].id,session:"P",checks,evidence:"CEO acceptance"},`p-receive-${role}`);assert(`p-receive-${role}`,200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
}
for(const platform of ["X","B站","视频号","YouTube"]){
  await call("POST","/api/days/2026-12-16/daily-production",{action:"platform",actor:"CEO",expected_seq:ps.seq,request_key:`p-archive-${platform}`,platform,state:"已交付",owner:"剪辑师",evidence:`G:/Yangmao-Media/video/2026-12-16-daily/daily-v2/delivery/${platform}`},`p-archive-${platform}`);assert(`p-archive-${platform}`,200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
}
await call("POST","/api/days/2026-12-16/daily-production",{action:"platform",actor:"CEO",expected_seq:ps.seq,request_key:"p-unknown-x",platform:"X",state:"待核",owner:"站长",evidence:"平台结果未知，禁止重发"},"p-unknown-x");assert("p-unknown-x",200);ps=await call("GET","/api/days/2026-12-16/daily-production",null,"p-read").then(r=>r.value);
if(ps.platforms["B站"].state!=="已交付")fails.push("一个平台未知误改其它平台");
if(ps.platforms.X.archived!==true)fails.push("先归档未落账");
if(ps.platforms.X.state!=="待核")fails.push("平台未知被误写成已确认");

mkdirSync(out,{recursive:true});
writeFileSync(`${out}/isolated-report.json`,JSON.stringify({generated_at:new Date().toISOString(),base,events,failures:fails},null,2),"utf8");
if(fails.length)throw new Error(`D 回放断言失败：\n${fails.join("\n")}`);
console.log("D ISOLATED REPLAY PASS");
