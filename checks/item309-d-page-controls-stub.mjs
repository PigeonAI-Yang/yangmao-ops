import React,{useEffect,useRef,useState} from "react";

export function useRead(url,revision=0){
  const map=globalThis.__YMA_DAILY_DATA__||new Map();
  const m=String(url).match(/\/api\/days\/(\d{4}-\d\d-\d\d)\/daily-production/);
  const data=m?map.get(m[1]):undefined;
  return {url,data};
}
export function Sheet({title,children,close}){return React.createElement("dialog",{"aria-label":title},children,React.createElement("button",{onClick:close},"×"))}
export function bjTime(at){return at?String(at).slice(11,16):"—"}
export const route=(view,date)=>"?"+new URLSearchParams({view,date});
export const bjDay=()=>"";
export const Icon=()=>null;
