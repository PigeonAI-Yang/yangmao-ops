#!/usr/bin/env node
/* 晨采总盘 UI 行为检查：真实打包 React 组件并做服务端渲染，
 * 覆盖健康、部分失败、访问停点、待开班四类关键状态。 */
const fs = require("fs");
const path = require("path");
const React = require("react");
const {renderToStaticMarkup} = require("react-dom/server");
const {build} = require("esbuild");

const ROOT = path.resolve(__dirname, "..");
let pass = 0;
let fail = 0;
function ck(name, cond, detail) {
  if (cond) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, detail || ""); }
}

function lane(over) {
  return {
    id:"lane",label:"车道",group:"x",kind:"x",owner:"workbench",status:"missing",
    items:null,bodies:null,updated_at:null,reason:null,detail:null,receipt:null,
    control_href:null,control_label:null,action_available:false,source:{},
    ...over,
  };
}

const rows = [
  lane({
    id:"x-1",label:"X 名单 …000001",status:"healthy",status_label:"健康",items:499,
    updated_at:"2026-12-27T07:20:00+08:00",receipt:"/api/days/2026-12-27/native-material/x-ok",
  }),
  lane({
    id:"v2ex-deals",label:"V2EX 交易",group:"forum",kind:"forum",status:"partial",status_label:"部分",
    items:5,bodies:1,updated_at:"2026-12-27T08:01:00+08:00",reason:"topic_body_incomplete",
    receipt:"/api/days/2026-12-27/native-material/v2ex",control_href:"/api/days/2026-12-27/morning-round",control_label:"打开整班回执",
  }),
  lane({
    id:"ClaudeAI",label:"Reddit ClaudeAI",group:"reddit",kind:"reddit",status:"access_stop",status_label:"访问停点",access_stop:true,
    updated_at:"2026-12-27T08:02:00+08:00",reason:"managed_chrome_platform_hold",detail:"HTTP 403",
    control_href:"/api/days/2026-12-27/morning-round",control_label:"打开整班回执",action_available:true,
  }),
  lane({
    id:"W1",label:"W1 官方来源",group:"official",kind:"official",status:"scheduled",status_label:"待开班",
    receipt:"/api/days/2026-12-27/morning-w1",control_href:"#w1-opening",control_label:"打开开班与补采",
  }),
];

const data = {
  date:"2026-12-27",
  generated_at:"2026-12-27T08:03:00+08:00",
  day_imported:false,
  release_state:{state:"released"},
  summary:{total_lanes:4,healthy_lanes:1,partial_lanes:1,access_stop_lanes:1,scheduled_lanes:1,attention_lanes:2},
  lanes:rows,
  groups:[
    {id:"x",label:"X 六名单",summary:{},lanes:rows.filter(row=>row.group==="x")},
    {id:"forum",label:"论坛 / Linux DO / V2EX",summary:{},lanes:rows.filter(row=>row.group==="forum")},
    {id:"official",label:"W1 官方来源",summary:{},lanes:rows.filter(row=>row.group==="official")},
    {id:"reddit",label:"Reddit",summary:{},lanes:rows.filter(row=>row.group==="reddit")},
    {id:"other",label:"其他晨采来源",summary:{},lanes:[]},
  ],
};

(async()=>{
  const dir = fs.mkdtempSync(path.join(ROOT,".morning-overview-check-"));
  try {
    const out = path.join(dir,"morning-overview.mjs");
    const result = await build({
      entryPoints:[path.join(ROOT,"workbench-next/morning-overview.tsx")],
      bundle:true,format:"esm",platform:"node",write:false,
      external:["react","react-dom","react-dom/client","react-dom/server","*.svg"],
      loader:{".svg":"dataurl"},jsx:"automatic",absWorkingDir:ROOT,
      plugins:[{
        name:"ignore-styles",
        setup(build){
          build.onResolve({filter:/\.(css|scss|png|jpg|jpeg|gif|webp|svg)$/},args=>({path:path.join(dir,"stub.js"),namespace:"stub"}));
          build.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export default {};",loader:"js"}));
        },
      }],
    });
    fs.writeFileSync(out,result.outputFiles[0].contents);
    const mod = await import("file:///"+out.replace(/\\/g,"/"));
    ck("状态色调映射覆盖四类关键状态",
      mod.statusTone("healthy")==="success" && mod.statusTone("partial")==="warning" &&
      mod.statusTone("access_stop")==="danger" && mod.statusTone("scheduled")==="info");
    ck("机器停点原因翻译成中文",
      mod.reasonText("managed_chrome_platform_hold")==="同平台访问停点，未继续敲门" &&
      mod.reasonText("topic_body_incomplete")==="正文未完整");
    const html = renderToStaticMarkup(React.createElement(mod.MorningOverviewView,{data}));
    for (const [name,needle] of [
      ["渲染总盘标题","晨采总盘"],
      ["渲染健康状态","健康"],
      ["渲染部分失败状态","部分"],
      ["渲染访问停点状态","访问停点"],
      ["渲染待开班状态","待开班"],
      ["渲染 X 条数","499 条"],
      ["渲染论坛条数与正文数","5 条 / 1 件"],
      ["更新时间带北京时区","08:03 北京"],
      ["翻译部分失败原因","正文未完整"],
      ["翻译访问停点原因","同平台访问停点，未继续敲门"],
      ["显示素材池未导入仍可看","素材池未导入也可实时查看"],
      ["保留原件链接","/api/days/2026-12-27/native-material/v2ex"],
      ["保留 W1 开班控制链接","#w1-opening"],
    ]) ck(name,html.includes(needle),needle);
    ck("空分组不渲染误行",(html.match(/data-lane=/g)||[]).length===4);
  } catch (error) {
    ck("晨采总盘组件真实打包渲染",false,String(error && error.stack || error).slice(0,500));
  } finally {
    fs.rmSync(dir,{recursive:true,force:true});
  }
  console.log(`${pass} passed, ${fail} failed`);
  process.exit(fail ? 1 : 0);
})();
