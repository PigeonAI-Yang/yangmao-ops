import {mkdirSync, writeFileSync} from "node:fs";

const base="http://127.0.0.1:8794";
const out="J:/PigeonYang/yangmao-ops/leaffish/state/verification/item309-d-claim-recovery";
const events=[],fails=[];
const day="2026-12-17";
const hash="b".repeat(64);
const ref=(path)=>({path,sha256:hash});
const fileNames=["口播","繁体口播","屏显","繁体屏显","封面文字","繁体封面","简介","素材清单"];
const designRole="平面设计师",editRole="剪辑师";
const checksDesign={文字:true,形象:true,比例:true};
const checksEdit={文字:true,形象:true,比例:true,开场:true,工具转社区:true,结尾:true,简繁:true,字幕下划线:true,口播同步:true,手机可读:true,三版成片:true,原图与文案:true};
function pkg(revision,changed=""){
  const files=Object.fromEntries(fileNames.map(n=>[n,ref(n)]));
  if(changed)files[changed]={path:changed,sha256:"c".repeat(64)};
  const shots=[];
  for(const section of ["主线","工具","社区"])for(let i=1;i<=5;i++)shots.push({section,image:ref(`${section}-${i}`),line:`${section} 第 ${i} 项`});
  return {day,revision,approval:`哈基米签发 ${revision}`,signoff:`哈基米签发 ${revision}`,files,shots};
}
async function call(method,path,body,label){
  const r=await fetch(base+path,{method,headers:body?{"Content-Type":"application/json; charset=utf-8"}:{},body:body?JSON.stringify(body):undefined});
  const text=await r.text();let value;try{value=JSON.parse(text)}catch{value=text}
  events.push({step:label,status:r.status,response:value});return {status:r.status,value};
}
const assert=(label,status)=>{const e=[...events].reverse().find(x=>x.step===label);if(!e||e.status!==status)fails.push(`${label} status=${e?.status} expected=${status}`);return e};
const post=(body,label)=>call("POST",`/api/days/${day}/daily-production`,body,label);
let s;const state=async(label="read")=>{s=(await call("GET",`/api/days/${day}/daily-production`,null,label).then(r=>r.value));return s};
const key=(...p)=>p.join("|");
const note=(label,value)=>events.push({step:label,status:200,response:value});
async function checkpointEdit(session,part,label,evidence="实际逐项目检"){
  await post({action:"checkpoint",actor:editRole,expected_seq:s.seq,request_key:key(label),role:editRole,task_id:s.tasks[editRole].id,session,part,file:ref(part),evidence},label);
  assert(label,200);await state();
}
async function deliverReceiveEdit(session,prefix,evidence){
  const files={};
  for(const part of ["配音对齐","画面","简体标准","X版","繁体YouTube"])files[part]=ref(`${prefix}-${part}`);
  await post({action:"deliver",actor:editRole,expected_seq:s.seq,request_key:key("candidate",prefix,"deliver"),role:editRole,task_id:s.tasks[editRole].id,session,preview:"preview",checkpoint_files:files,checkpoint_evidence:evidence,evidence},`${prefix}-deliver`);
  assert(`${prefix}-deliver`,200);await state();
  await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:key("candidate",prefix,"receive"),role:editRole,task_id:s.tasks[editRole].id,checks:checksEdit,evidence},`${prefix}-receive`);
  assert(`${prefix}-receive`,200);await state();
}
async function postCheckpointFilesForCurrentEdit(prefix,evidence){
  const files={};
  for(const part of ["配音对齐","画面","简体标准","X版","繁体YouTube"])files[part]=ref(`${prefix}-${part}`);
  const editTask=s.tasks[editRole];
  await post({action:"deliver",actor:editRole,expected_seq:s.seq,request_key:key("candidate",prefix,"deliver"),role:editRole,task_id:editTask.id,session:editTask.session,preview:"preview",checkpoint_files:files,checkpoint_evidence:evidence,evidence},`${prefix}-deliver`);
  assert(`${prefix}-deliver`,200);await state();
  await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:key("candidate",prefix,"receive"),role:editRole,task_id:s.tasks[editRole].id,checks:checksEdit,evidence},`${prefix}-receive`);
  assert(`${prefix}-receive`,200);await state();
}
const phase=process.env.PHASE==="candidate"?"candidate":"legacy";
const p1=pkg("daily-v1");
await state("legacy-read-0");
if(phase==="legacy"){
await post({action:"start",actor:"CEO",expected_seq:0,request_key:key("legacy-start"),new_production:true,package:p1},"legacy-start");assert("legacy-start",200);await state("legacy-read-1");
const designBefore=s.tasks[designRole],editBefore=s.tasks[editRole];
note("legacy-seq1-snapshot",{seq:s.seq,tasks:structuredClone(s.tasks)});

const p2=pkg("daily-v3","口播");
await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:key("legacy-revise",p2.revision),package:p2},"legacy-revise");assert("legacy-revise",200);await state("legacy-read-2");
if(s.tasks[designRole].state!=="claimed")fails.push("旧版重签未生成 claimed 坏单");
if(s.tasks[designRole].id!==designBefore.id)fails.push("旧版重签错误更换未受影响设计单");
if(s.tasks[editRole].id===editBefore.id)fails.push("旧版重签未更换受影响剪辑单");
note("legacy-bad-shape",{seq:s.seq,design:s.tasks[designRole],edit:s.tasks[editRole]});
}
if(phase==="candidate"){
  const designBad=s.tasks[designRole],editBad=s.tasks[editRole];
  await post({action:"claim",actor:"CEO",expected_seq:s.seq,request_key:key("candidate-legacy-claim-probe"),role:designRole,task_id:designBad.id,session:"ANY-SESSION"},"legacy-claim-probe");assert("legacy-claim-probe",409);
  await post({action:"claim",actor:editRole,expected_seq:s.seq,request_key:key("candidate","edit-claim"),role:editRole,task_id:editBad.id,session:"EDIT-REAL"},"edit-claim");assert("edit-claim",200);await state("candidate-read-1");
  await checkpointEdit("EDIT-REAL","配音对齐","edit-cp-voice");
  const designAfter=designBad.id;
  const recoverBody={action:"claim_recover",actor:designRole,expected_seq:s.seq,request_key:key("candidate","claim-recover",designAfter),role:designRole,task_id:designAfter,session:"DESIGN-RECOVER",evidence:"本人依据 12-17 重签消息重新领取原设计单"};
  const firstRecover=await post(recoverBody,"recover-design");assert("recover-design",200);const recoverSeq=firstRecover.value.seq;await state("candidate-read-3");
  const sameKeyRetry=await post(recoverBody,"same-key-retry");assert("same-key-retry",200);if(sameKeyRetry.value.seq!==recoverSeq)fails.push("同键重试增加了 seq");
  const recovered=s.tasks[designRole].claim_recovery;
  if(!recovered||recovered.actor!==designRole||!recovered.at||!recovered.evidence)fails.push("恢复审计信息缺失");
  await state("before-recover-replay");const replay=await post({...recoverBody,expected_seq:s.seq,request_key:key("candidate","claim-recover-replay",designAfter)},"recover-replay");assert("recover-replay",409);
  await state("after-recover-replay");
  if(JSON.stringify(s.tasks[designRole].claim_recovery)!==JSON.stringify(recovered))fails.push("拒绝恢复重放改变了审计信息");
  await post({action:"checkpoint",actor:designRole,expected_seq:s.seq,request_key:key("candidate","design-cp"),role:designRole,task_id:designAfter,session:"DESIGN-RECOVER",part:"封面",file:ref("cover-v3"),evidence:"新版封面实物已目检"},"design-cp");assert("design-cp",200);await state("candidate-read-4");
  await post({action:"deliver",actor:designRole,expected_seq:s.seq,request_key:key("candidate","design-deliver"),role:designRole,task_id:designAfter,session:"DESIGN-RECOVER",preview:"preview",evidence:"封面交付依据",checks:checksDesign},"design-deliver");assert("design-deliver",200);await state("candidate-read-5");
  await post({action:"receive",actor:"CEO",expected_seq:s.seq,request_key:key("candidate","design-receive"),role:designRole,task_id:designAfter,checks:checksDesign,evidence:"逐项目检封面文字、形象、比例"},"design-receive");assert("design-receive",200);await state("candidate-read-6");
  if(s.tasks[designRole].state!=="received")fails.push("恢复后设计岗未签收");
  const editAfter=s.tasks[editRole];
  if(editAfter.id!==editBad.id)fails.push("恢复过程中其他岗位单被回退");
  if(editAfter.session!=="EDIT-REAL")fails.push("恢复过程中其他岗位会话被改动");
  // v4 顺序：恢复设计后、正式交付前，CEO 重签只改屏显与繁体屏显。
  const voiceBeforeV4=s.outputs["配音对齐"];
  const recoveryBeforeV4=s.tasks[designRole].claim_recovery;
  const oldEditTask=editBad.id;
  const p4=structuredClone(s.package);p4.revision="daily-v4";p4.approval="哈基米重签 daily-v4";p4.signoff="哈基米重签依据 daily-v4";p4.files["屏显"].sha256="d".repeat(64);p4.files["繁体屏显"].sha256="e".repeat(64);
  await post({action:"revise",actor:"CEO",expected_seq:s.seq,request_key:key("candidate","revise-v4"),package:p4},"revise-v4");assert("revise-v4",200);await state("candidate-read-v4");
  if(s.tasks[designRole].id!==designAfter)fails.push("v4 重签换掉已恢复的 6588 同形设计单");
  if(s.tasks[designRole].session!=="DESIGN-RECOVER")fails.push("v4 重签丢失设计恢复会话");
  if(JSON.stringify(s.tasks[designRole].claim_recovery)!==JSON.stringify(recoveryBeforeV4))fails.push("v4 重签丢失恢复凭据");
  if(JSON.stringify(s.outputs["配音对齐"])!==JSON.stringify(voiceBeforeV4))fails.push("v4 重签改动配音指纹");
  for(const part of ["简体标准","X版","繁体YouTube"])if(s.outputs[part]||!s.invalidated.includes(part))fails.push(`v4 未要求重做 ${part}`);
  if(s.tasks[editRole].id===oldEditTask)fails.push("v4 未派新剪辑单");
  const newEditTask=s.tasks[editRole].id;
  await post({action:"claim",actor:editRole,expected_seq:s.seq,request_key:key("candidate","claim-v4-edit"),role:editRole,task_id:newEditTask,session:"EDIT-V4"},"claim-v4-edit");assert("claim-v4-edit",200);await state("candidate-read-v4-edit");
  await post({action:"checkpoint",actor:editRole,expected_seq:s.seq,request_key:key("candidate","write-v3-old-edit"),role:editRole,task_id:oldEditTask,session:"EDIT-REAL",part:"画面",file:ref("stale-v3"),evidence:"旧剪辑单不应可写"},"write-v3-old-edit");assert("write-v3-old-edit",409);
  const editVoiceBefore=events.find(e=>e.step==="before-recover-replay")?.response?.outputs?.["配音对齐"]?.file;
  if(JSON.stringify(s.outputs["配音对齐"]?.file)!==JSON.stringify(editVoiceBefore))fails.push("恢复过程中其他岗位产物被改动");
  // 生产对照只推进到设计已签收；剪辑仍在处理中，不强行结束整期。
}
mkdirSync(out,{recursive:true});
writeFileSync(`${out}/${phase==="candidate"?"candidate-report.json":"legacy-report.json"}`,JSON.stringify({generated_at:new Date().toISOString(),base,phase,events,failures:fails},null,2),"utf8");
if(fails.length)throw new Error(`claim recovery replay failed:\n${fails.join("\n")}`);
console.log(phase==="candidate"?"D CLAIM RECOVERY CANDIDATE PASS":"D LEGACY BAD SHAPE PASS");







