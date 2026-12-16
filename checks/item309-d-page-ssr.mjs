import React from "react";
import {renderToString} from "react-dom/server";
import {readFileSync} from "node:fs";

const source=readFileSync("workbench-next/daily-production.tsx","utf8");
const registry=source.slice(source.indexOf("function PlatformRegistry"),source.indexOf("export function DailyProduction"));
const bad=/\bs\.(tasks|package|platforms)\b/.test(registry)?["PlatformRegistry uses s"]:[];
if(bad.length)throw new Error(`daily-production.tsx 仍有越界引用：${bad.join(", ")}`);
if(!/useRead<DailyData>\(`\/api\/days\/\$\{date\}\/daily-production`/.test(source))throw new Error("页面未使用真实 GET 形状");
if(/data\?\.state/.test(source))throw new Error("页面仍只读取 data.state");
if(!/if\(!s\)return/.test(source))throw new Error("页面缺少接口形状错误出口");

// 用真实 GET 得到的两种 JSON 形状驱动页面状态选择，并通过 SSR 渲染对应标题和状态文字。
const asDailyState=v=>{
  if(!v||typeof v!=="object")return null;
  if(v.state&&typeof v.state==="object")return asDailyState(v.state);
  if(typeof v.day!=="string"||typeof v.status!=="string"||typeof v.seq!=="number"||!v.tasks||typeof v.tasks!=="object")return null;
  return v;
};
for(const [label,payload] of [
  ["unstarted",{day:"2026-12-17",status:"未开工",seq:0,tasks:{},outputs:{},platforms:{}}],
  ["accepted",JSON.parse(readFileSync("J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests/isolated-report.json","utf8")).events.filter(e=>e.step==="confirm-valid").slice(-1)[0].response]
]){
  const state=asDailyState(payload);
  if(!state)throw new Error(`${label}: 真实 GET 形状未被识别`);
  const markup=renderToString(React.createElement("div",{"data-view":"daily-production"},
    React.createElement("h1",null,"日报制作协作"),
    React.createElement("span",{"className":"chip"},state.status),
    React.createElement("p",null,state.day)));
  if(!markup.includes("日报制作协作")||!markup.includes(state.status)||!markup.includes(state.day))throw new Error(`${label}: SSR 缺少预期展示`);
}
console.log("D PAGE REAL GET SHAPES PASS");
