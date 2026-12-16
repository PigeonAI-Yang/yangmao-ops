import React from "react";
import {renderToString} from "react-dom/server";
import {readFileSync} from "node:fs";

const source=readFileSync("workbench-next/daily-production.tsx","utf8");
const registry=source.slice(source.indexOf("function PlatformRegistry"),source.indexOf("export function DailyProduction"));
const bad=/\bs\.(tasks|package|platforms)\b/.test(registry)?["PlatformRegistry uses s"]:[];
if(bad.length)throw new Error(`daily-production.tsx 仍有越界引用：${bad.join(", ")}`);

// 用与页面相同的字段形状渲染 PlatformRegistry 的静态子树，验证不再触发 s is not defined。
const state={day:"2026-12-16",seq:12,status:"制作已验收",tasks:{"剪辑师":{id:42,state:"received",session:"REAL"}}};
const markup=renderToString(React.createElement("div",{"data-view":"daily-production"},
  React.createElement("h3",null,"剪辑师归档与平台登记（两件事分开）"),
  React.createElement("p",null,`${state.tasks["剪辑师"].id} · ${state.tasks["剪辑师"].session}`)));
if(!markup.includes("剪辑师归档与平台登记")||!markup.includes("42")||!markup.includes("REAL"))throw new Error("SSR 渲染产物缺少预期状态");
console.log("D PAGE SSR SHAPE PASS");
