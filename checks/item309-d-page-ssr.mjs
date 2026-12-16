import React from "react";
import {renderToString} from "react-dom/server";
import {readFileSync} from "node:fs";
import {register} from "node:module";
import {pathToFileURL} from "node:url";
import {build} from "esbuild";
import {writeFileSync, mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {resolve} from "node:path";

// 只替换 useRead 的数据来源；DailyProduction/DailyProductionView 仍是正式组件。
const source=readFileSync("workbench-next/daily-production.tsx","utf8");
if(!/export function DailyProductionView/.test(source))throw new Error("缺少正式共用展示组件 DailyProductionView");
if(/ROLE_OUTPUT\["封面"\]/.test(source))throw new Error("产物责任岗仍用封面作为角色键");
const realGet=JSON.parse(readFileSync("J:/PigeonYang/yangmao-ops/state/verification/item309-d-real-requests/isolated-report.json","utf8")).events;
const accepted=realGet.filter(e=>e.step==="confirm-valid").slice(-1)[0].response;
const snapshots=new Map([
  ["2026-12-17",{day:"2026-12-17",status:"未开工",seq:0,tasks:{},outputs:{},platforms:{}}],
  ["2026-12-16",accepted]
]);
const originalFetch=globalThis.fetch;
globalThis.fetch=async url=>{
  const m=String(url).match(/\/api\/days\/(\d{4}-\d\d-\d\d)\/daily-production/);
  const body=m?snapshots.get(m[1]):undefined;
  if(!body)throw new Error(`unexpected fetch ${url}`);
  return {ok:true,status:200,json:async()=>body};
};

globalThis.__YMA_DAILY_DATA__=snapshots;
let Component;
try{
  const temp=mkdtempSync(join(process.cwd(),"state","yma-daily-ssr-"));
  const built=join(temp,"daily-production.mjs");
  await build({entryPoints:["workbench-next/daily-production.tsx"],outfile:built,bundle:true,format:"esm",loader:{".tsx":"tsx"},jsx:"automatic",platform:"node",external:["react","react/jsx-runtime"],plugins:[{name:"daily-controls-stub",setup(b){
    b.onResolve({filter:/controls$/},()=>({path:resolve("checks/item309-d-page-controls-stub.mjs")}));
  }}]});
  writeFileSync(join(temp,"package.json"),JSON.stringify({type:"module"}));
  const hook=`
    export async function resolve(specifier, context, next){
      if(specifier.endsWith('workbench-next/controls')){
        return {shortCircuit:true,url:${JSON.stringify(pathToFileURL("checks/item309-d-page-controls-stub.mjs").href)}};
      }
      if(specifier.includes('workbench-next/controls')||specifier.includes('../controls')){
        return {shortCircuit:true,url:${JSON.stringify(pathToFileURL("checks/item309-d-page-controls-stub.mjs").href)}};
      }
      if(specifier.includes('../ui/main')||specifier.includes('ui/main')){
        return {shortCircuit:true,url:${JSON.stringify(pathToFileURL("checks/item309-d-page-controls-stub.mjs").href)}};
      }
      return next(specifier, context);
    }
  `;
  register("data:text/javascript,"+encodeURIComponent(hook));
  const mod=await import(pathToFileURL(built).href);
  Component=mod.DailyProduction;
}finally{
  globalThis.fetch=originalFetch;
}
if(typeof Component!=="function")throw new Error("未取得真实 DailyProduction 组件");

for(const [label,day] of [["未开工","2026-12-17"],["已验收","2026-12-16"]]){
  const html=renderToString(React.createElement(Component,{date:day}));
  const checks=[
    html.includes("日报制作协作"),
    html.includes(day),
    html.includes("封面")&&html.includes("配音对齐")&&html.includes("画面")&&html.includes("简体标准")&&html.includes("X版")&&html.includes("繁体YouTube"),
    html.includes("平面设计师 bot-3")&&html.includes("剪辑师 bot-8"),
    html.includes("剪辑师本人登记归档")
  ];
  if(checks.some(v=>!v))throw new Error(`${label} 页面断言失败：${JSON.stringify(checks)}`);
  if(label==="已验收"&&!html.includes("已验收"))throw new Error("已验收状态未显示");
  if(label==="未开工"&&!html.includes("未开工"))throw new Error("未开工状态未显示");
}
console.log("D PAGE REAL COMPONENT RENDER PASS");
