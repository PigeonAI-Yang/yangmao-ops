/* 前端模块加载检查（item 309 B 阶段）。
 *
 * 起因：ui/role-work.tsx 把「类型标注 + 箭头函数 + 数组字面量」写在一起，
 * 实际是给常量赋一个引用了还不存在的 p 的数组字面量：
 *   const pubTimeRows:(p:Publication)=>[...] = [["排期到期",p.times_beijing.due_at,...]]
 * vite 构建不报错（该文件走 vite 的 transform 路径），但产物在模块顶层求值时
 * 立刻抛 ReferenceError: p is not defined，页面整块空白。
 *
 * 这个检查用仓库已有的 esbuild（vite 自带，不新增依赖）把每个前端模块打成
 * ESM 后真的 import 一次，检查模块顶层求值不抛错 —— 这正是本次的失败模式。
 * 同时静态扫一遍同形状的误用写法，作为第二道闸。
 */
const fs=require("fs");
const path=require("path");
const {build}=require("esbuild");

const ROOT=path.resolve(__dirname,"..");
// 本次改动涉及、且会进构建产物的模块。全部都要能在模块顶层安全求值。
const MODULES=[
  "ui/role-work.tsx",
  "ui/open-work.tsx",
  "workbench-next/primitives.tsx",
  "workbench-next/today.tsx",
  "workbench-next/work.tsx",
  "workbench-next/queue.tsx",
  "workbench-next/schedule.tsx",
  "workbench-next/writing.tsx",
  "workbench-next/handoff-records.tsx",
  "workbench-next/daily-production.tsx",
  "workbench-next/publisher.tsx",
  "workbench-next/creative-plan.tsx",
  "workbench-next/relationships.tsx",
  "workbench-next/follow-parameters.tsx",
  "workbench-next/business.tsx",
  "workbench-next/ledger.tsx",
  "workbench-next/morning.tsx",
  "workbench-next/plugins-page.tsx",
  "workbench-next/timeline.tsx",
  "workbench-next/system-diagnostics.tsx",
  "workbench-next/social.tsx",
  "workbench-next/task-parameters-panel.tsx",
  "workbench-next/settings.tsx",
  "workbench-next/jobs.tsx",
];

let pass=0,failn=0;
function ck(name,cond,detail){
  if(cond){pass++;console.log("PASS",name)}
  else{failn++;console.log("FAIL",name,detail===undefined?"":detail)}
}

// ===== 第一道闸：静态扫描同形状的误用 =====
// const/let 名字 : (参数)=>类型 = [ 或 { —— 这是把函数类型标注和字面量赋值混在一起。
const STATIC_RE=/\b(?:const|let)\s+[A-Za-z_$][\w$]*\s*:\s*\([^)]*\)\s*=>[^=]*=\s*[\[{]/;
const files=[];
(function walk(dir){
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
    if(entry.name==="node_modules"||entry.name==="dist"||entry.name==="dist-next"
      ||entry.name==="target"||entry.name.startsWith("."))continue;
    const full=path.join(dir,entry.name);
    if(entry.isDirectory())walk(full);
    else if(/\.(tsx|ts)$/.test(entry.name))files.push(full);
  }
})(ROOT);
const offenders=[];
for(const file of files){
  const src=fs.readFileSync(file,"utf8");
  src.split(/\r?\n/).forEach((line,index)=>{
    if(STATIC_RE.test(line))offenders.push(`${path.relative(ROOT,file)}:${index+1}`);
  });
}
ck("静态扫描：类型标注与字面量赋值未混写",offenders.length===0,offenders.join(" "));

// ===== 第二道闸：真实 import 每个模块 =====
(async()=>{
  const os=require("os");
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"ui-load-check-"));
  try{
    fs.symlinkSync(path.join(ROOT,"node_modules"),path.join(dir,"node_modules"),"junction");
    for(const mod of MODULES){
      const out=path.join(dir,mod.replace(/[\\/]/g,"_")+".mjs");
      let built;
      try{
        const result=await build({
          entryPoints:[path.join(ROOT,mod)],
          bundle:true,format:"esm",platform:"node",write:false,
          external:["react","react-dom","react-dom/client","*.svg"],
          loader:{".svg":"dataurl"},jsx:"automatic",absWorkingDir:ROOT,
          // CSS 与图片不参与求值：模块顶层只需要 JS 正确求值。
          plugins:[{
            name:"ignore-styles",
            setup(build){
              // 样式与图片不参与求值：换成空的 stub，避免产物里留下无法解析的相对路径。
              build.onResolve({filter:/\.(css|scss|png|jpg|jpeg|gif|webp|svg)$/},args=>({path:path.join(dir,"stub.js"),namespace:"stub"}));
              build.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export default {};",loader:"js"}));
            },
          }],
        });
        built=result.outputFiles[0].contents;
      }catch(error){
        ck(`构建 ${mod}`,false,String(error && error.message).slice(0,200));
        continue;
      }
      fs.writeFileSync(out,built);
      try{
        const loaded=await import("file:///"+out.replace(/\\/g,"/"));
        ck(`导入 ${mod} 无模块顶层异常`,true);
        // 第三道闸：岗位卡字段来源的取值必须符合真实样本。
        // 任务 5439 的真实形态：发布单自身没有交付包（稿在来源单 5438 上），
        // publication.draft.revision=2，原工单 state=claimed。
        // 岗位卡若取本单 packages 会显示「—」，若裸写状态会与「已确认发布」矛盾。
        if(loaded.draftRevision&&loaded.footState){
          const pubTask={
            id:5439,state:"claimed",assignee:"CEO",recipient:"采集",packages:[],
            publication:{status:"confirmed",actual_result:"已确认发布",owner:null,owner_role:null,
              draft:{fact:"P-20261215-16",channel:"x",channel_label:"X",revision:2,review:"approved"},
              permalink:"https://x.com/ymtuanlive/status/2132682188189782515"},
          };
          ck("发布单稿版取服务端推导的实际发布版",
            loaded.draftRevision(pubTask)==="r2",
            "实际得到："+loaded.draftRevision(pubTask));
          ck("已发布单不再裸写矛盾的原单状态",
            loaded.footState(pubTask)==="原单状态：处理中",
            "实际得到："+loaded.footState(pubTask));
          // 非发布单保持原逻辑：没有 publication 就照旧用 assignee 与自身交付包。
          const plainTask={id:5390,state:"delivered",assignee:"采集",recipient:"统筹",
            packages:[{revision:1}]};
          ck("非发布单稿版仍取自身交付包",
            loaded.draftRevision(plainTask)==="r1",
            "实际得到："+loaded.draftRevision(plainTask));
          ck("非发布单状态仍只写状态本身",
            loaded.footState(plainTask)==="待签收",
            "实际得到："+loaded.footState(plainTask));
        }
        if(loaded.assignedOverdue){
          const now=Date.parse("2026-12-27T12:00:00Z");
          const waiting={
            state:"assigned",
            created_at:"2026-12-27T11:00:00Z",
            events:[{action:"assign",actor:"写手",at:"2026-12-27T11:20:00Z"}],
          };
          ck("待领取时长按派发事件起算",
            loaded.assignedAgeMinutes(waiting,now)===40,
            "实际得到："+loaded.assignedAgeMinutes(waiting,now));
          ck("达到配置阈值即高亮",
            loaded.assignedOverdue(waiting,30,now)===true,
            "40 分钟未领取未按 30 分钟阈值高亮");
          ck("未达配置阈值不高亮",
            loaded.assignedOverdue(waiting,45,now)===false,
            "40 分钟未领取误按 45 分钟阈值高亮");
          ck("已领取任务不按未领取高亮",
            loaded.assignedOverdue({...waiting,state:"claimed"},30,now)===false,
            "claimed 状态误高亮");
        }
        if(loaded.mergePublisherShortcuts&&loaded.publisherLaneErrorCopy){
          const daily=[
            {day:"2026-12-30",label:"日报 2026-12-30",dir:"G:/media/2026-12-30-daily/delivery"},
            {day:"2026-12-29",label:"日报 2026-12-29",dir:"G:/media/2026-12-29-daily/delivery"},
            {day:"2026-12-28",label:"日报 2026-12-28",dir:"G:/media/2026-12-28-daily/delivery"},
          ];
          const recent=[
            {label:"日报 2026-12-25",dir:"G:/media/2026-12-25-daily/delivery",last_used_at:"2026-12-30T01:00:00Z"},
            {label:"日报 2026-12-27",dir:"G:/media/2026-12-27-daily/delivery",last_used_at:"2026-12-30T00:30:00Z"},
            {label:"日报 2026-12-26",dir:"G:/media/2026-12-26-daily/delivery",last_used_at:"2026-12-29T23:00:00Z"},
            {label:"无日期素材",dir:"G:/media/misc",last_used_at:"2026-12-30T02:00:00Z"},
          ];
          const labels=loaded.mergePublisherShortcuts(daily,recent).map(x=>x.label);
          const expect=["日报 2026-12-30","日报 2026-12-29","日报 2026-12-28","日报 2026-12-27","日报 2026-12-26","日报 2026-12-25"];
          ck("发布中心快捷目录按业务日期倒序",
            JSON.stringify(labels)===JSON.stringify(expect),
            "实际得到："+JSON.stringify(labels));
          const dup=loaded.mergePublisherShortcuts(
            [daily[0]],
            [{label:"旧同日期",dir:"G:/media/2026-12-30-other/delivery"},recent[3]],
          ).map(x=>x.label);
          ck("发布中心同日期快捷目录去重且非日期排后",
            JSON.stringify(dup)===JSON.stringify(["日报 2026-12-30","无日期素材"]),
            "实际得到："+JSON.stringify(dup));
          const nowMs=Date.parse("2026-12-30T12:05:00Z");
          const fetchCopy=loaded.publisherLaneErrorCopy("TypeError: Failed to fetch","2026-12-30T12:00:00Z",nowMs);
          ck("Failed to fetch 报错翻译为中文恢复指引",
            fetchCopy.text.includes("5 分钟前")&&fetchCopy.text.includes("连接中断")&&fetchCopy.raw==="TypeError: Failed to fetch",
            "实际得到："+JSON.stringify(fetchCopy));
          const unknownCopy=loaded.publisherLaneErrorCopy("HTTP 502 from upload adapter","2026-12-30T12:00:00Z",nowMs);
          ck("未知发布错误保留原文并带中文前缀",
            unknownCopy.text.includes("未分类错误")&&unknownCopy.raw==="HTTP 502 from upload adapter",
            "实际得到："+JSON.stringify(unknownCopy));
        }
      }catch(error){
        const message=String(error && error.message).slice(0,200);
        ck(`导入 ${mod} 无模块顶层异常`,false,`${error && error.constructor && error.constructor.name}: ${message}`);
      }
    }
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
  console.log(pass+" passed, "+failn+" failed");
  process.exit(failn?1:0);
})();
