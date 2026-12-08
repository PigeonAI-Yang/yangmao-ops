// Attribution-cleanup counterexamples, deterministic edition:
// the waiting() hook advances the mock page load exactly like the real
// browser would across rounds; the YangmaoArticles mock optionally models
// an operator navigating the tab away mid-run.
const fs=require("fs");
const vm=require("vm");

const FILE="J:/PigeonYang/yangmao-ops/target/article-resume-20261201/extension/article-transport.js";
const src=fs.readFileSync(FILE,"utf8");

const WP="http://127.0.0.1:8774/browser-extension";
const EDITOR="https://x.com/compose/articles/edit/2126728992799731712";
let pass=0,failn=0;
function ck(name,cond,extra){ if(cond){pass++}else{failn++;console.log("FAIL",name,extra===undefined?"":JSON.stringify(extra).slice(0,200))} }

function makeWorld(){
  const calls=[];
  const tab={id:41,windowId:7,incognito:false,url:"",status:"loading",active:true,pendingUrl:null};
  const chrome={
    windows:{
      create:async()=>({id:7,incognito:false}),
      get:async()=>({id:7,incognito:false,tabs:[{...tab}]}),
      remove:async()=>{calls.push(["windows.remove"])},
    },
    tabs:{
      query:async()=>[{...tab}],
      get:async()=>({...tab}),
      update:async(id,{url})=>{calls.push(["tabs.update",url]);tab.url=url;tab.status="complete";tab.pendingUrl=null;return {...tab}},
      remove:async(id)=>{calls.push(["tabs.remove",id])},
    },
    scripting:{executeScript:async(o)=>{
      calls.push(["scripting"]);
      const r=tab.url;
      return [{frameId:0,documentId:"doc1",result:r}];
    }},
  };
  return {chrome,calls,tab};
}

function loadTransport(world,{operatorSteals=false,failBootstrap=false}={}){
  const fetch=async(url,opts)=>{
    const body=opts&&JSON.parse(opts.body||"{}");
    if(body&&body.action==="next"){
      return {ok:true,json:async()=>({job:{task:8,day:"2026-11-28",actor:"统筹",
        action:"layout",attempt:2,packet:{operation:"0123456789abcdef0123456789abcdef0123456789abcdef",
        editor:EDITOR,draft_id:"2126728992799731712",account:"@ymtuanlive",execution:"legacy_cover_only",
        material:{title:"t",blocks:[{kind:"p",text:"x"}],cover:null,images:[]},revision:2,
        fingerprint:"a".repeat(64),expires_at:new Date(Date.now()+600000).toISOString()}}})};
    }
    if(body&&body.action==="report"){return {ok:true,json:async()=>({ok:true})}}
    if(body&&body.action==="command"){return {ok:true,json:async()=>({packet:null})}}
    return {ok:true,json:async()=>({})};
  };
  const sandbox={
    chrome:world.chrome,
    fetch,
    AbortSignal:{timeout:()=>({})},
    globalThis:null,
    console,
    setTimeout:(f)=>{f();return 0},clearTimeout:()=>{},
  };
  sandbox.globalThis=sandbox;
  sandbox.globalThis.YangmaoArticles={run:async()=>{
    if(operatorSteals)world.tab.url="https://x.com/someone-else";
    return {status:"layout_observed",observed:{}};
  }};
  const ctx=vm.createContext(sandbox);
  vm.runInContext(src,ctx);
  // deterministic page-load progression driven by the waiting hook:
  // round 1 -> url appears, round 2 -> load complete, round 3 proves document
  const waiting=async()=>{
    if(failBootstrap)return; // page never finishes loading
    if(world.tab.url==="")world.tab.url=WP;
    else if(world.tab.url===WP&&world.tab.status!=="complete")world.tab.status="complete";
  };
  return {instance:sandbox.YangmaoArticleTransport.create({engine:()=>"chrome",version:"0.3.55",
    pairingToken:async()=>"t".repeat(48),stops:new Map(),waiting,reloading:()=>false})};
}

(async()=>{
// E2: healthy run finishes with tab still on editor -> self tab collected by id, window never removed
{
  const world=makeWorld();
  const {instance}=loadTransport(world);
  await instance.poll();
  ck("E2 self tab collected by id",world.calls.some(c=>c[0]==="tabs.remove"&&c[1]===41),JSON.stringify(world.calls.slice(-8)));
  ck("E2b window never removed",!world.calls.some(c=>c[0]==="windows.remove"));
  ck("E2c navigated to editor",world.calls.some(c=>c[0]==="tabs.update"&&c[1]===EDITOR),JSON.stringify(world.calls.filter(c=>c[0]==="tabs.update")));
}
// E3: operator navigated the tab away mid-run -> nothing removed
{
  const world=makeWorld();
  const {instance}=loadTransport(world,{operatorSteals:true});
  await instance.poll();
  ck("E3 foreign-navigated tab preserved",!world.calls.some(c=>c[0]==="tabs.remove"),JSON.stringify(world.calls.slice(-8)));
  ck("E3b window never removed",!world.calls.some(c=>c[0]==="windows.remove"));
}
// E1: bootstrap never completes -> tab never navigated, no close of unproven page, window never removed
{
  const world=makeWorld();
  const {instance}=loadTransport(world,{failBootstrap:true});
  await instance.poll();
  ck("E1 no navigation on bootstrap failure",!world.calls.some(c=>c[0]==="tabs.update"),JSON.stringify(world.calls.filter(c=>c[0]==="tabs.update")));
  ck("E1b window never removed on failure",!world.calls.some(c=>c[0]==="windows.remove"));
  // helper's conservative cleanup: tab is genuinely still at loading state -> not proven -> nothing removed
  ck("E1c unproven tab preserved",!world.calls.some(c=>c[0]==="tabs.remove"),JSON.stringify(world.calls.filter(c=>c[0]==="tabs.remove")));
}
console.log(pass+" passed, "+failn+" failed");
process.exit(failn?1:0);
})().catch(e=>{console.error("harness error",e);process.exit(1)});
