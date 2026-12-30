// Run the extension's scheduled path against a local clock and fake tab, without a browser.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../browser-extension/night-review.js"), "utf8");

async function run(mode) {
  let now = Date.parse("2026-12-24T00:00:00Z");
  const iso = n => new Date(now + n).toISOString();
  const stages = [], requests = [];
  const binding = {tab_id:7,document_id:"1".repeat(32),ledger_opened_at:iso(0)};
  const job = {account:"@ymtuanlive",uid:"12345",target:"test",profile_url:"https://x.com/test",
    status:"awaiting_browser_observation",review:true};
  const context = vm.createContext({
    Date:class extends Date { static now(){return now;} },
    waiting: async ms => {now+=ms;},
    engine:()=>"chrome", stops:new Map(), chrome:{storage:{local:{get:async()=>({})}}},
    relationshipLaneWindow:async()=>2,loadFollowTab:async()=>({binding,referenced:true}),
    YangmaoXRequestPacer:{consume:async()=>true}
  });
  vm.runInContext(source,context);
  assert.equal(typeof context.nightUnfollowDiagnostics,"function");
  assert.equal(context.nightUnfollowDiagnostics().stage,"not_started");
  context.nightPage = async (_h,_ctx,stage)=>{
    stages.push(stage||"read");
    const observed = {status:"observed",badge:false,viewer_relationship:"following"};
    let result = observed;
    if(stage==="open")result=mode==="blocked"?{stop:"rate_limit"}:
      mode==="lost open"?{status:"document_unconfirmed"}:{status:"control_opened"};
    if(stage==="menu")result={status:"menu_opened"};
    if(stage==="confirmation" && mode==="menu"&&stages.filter(s=>s==="confirmation").length<=3)
      result={status:"menu_available"};
    if(stage==="submit")result=mode==="lost submit"?{status:"document_unconfirmed"}:{status:"confirmed_once"};
    if(!stage&&stages.includes("submit"))observed.viewer_relationship="not_following";
    return {entry:{documentId:binding.document_id},result};
  };
  const state = {job,trace:{},issues:[],send:async action=>{
    requests.push(action);
    if(action==="observe")return {viewer_relationship:"following",followback:"explicitly_not_seen",profile_signal_at:iso(0)};
    if(action==="begin"){
      if(mode==="lost begin")throw Error("reply lost");
      return {status:"chrome_unfollow_round",execution_handoff:{...job,intent_id:10,browser:binding,evidence_valid_until:iso(12000)}};
    }
    if(action==="confirm"){
      if(mode==="late")now+=13000;
      if(mode==="lost grant")throw Error("reply lost");
      return {status:"confirmation_allowed",intent_id:10};
    }
    if(action==="readback")return {status:"confirmed"};
    throw Error(action);
  }};
  const res=await context.nightReviewCommand({id:10,command:"night_execute",day:"2026-12-24",actor:"采集"},
    {tab:{windowId:2}},state);
  const count=(arr,s)=>arr.filter(v=>v===s).length;
  const click=["menu","lost submit","direct"].includes(mode);
  assert.equal(count(stages,"menu"),Number(mode==="menu"),mode+" menu");
  assert.equal(count(stages,"submit"),Number(click),mode+" submit");
  assert.equal(count(requests,"readback"),Number(click),mode+" readback");
  assert.equal(count(requests,"begin"),1);
  assert.equal(count(requests,"confirm"),Number(!["blocked","lost open","lost begin"].includes(mode)));
  assert.equal(res.status,mode==="blocked"?"access_stop":click?"confirmed":"pending_reconciliation",mode);
  if(mode==="lost submit")assert.equal(state.trace.confirm_dispatch,"unknown");
  if(mode==="blocked")assert.equal(stages.at(-1),"open");
}

(async()=>{
  for (const mode of ["menu","direct","blocked","lost open","lost begin","lost grant","late","lost submit"])
    await run(mode);
  console.log("night dispatch: 8 passed");
})().catch(e=>{console.error(e);process.exitCode=1;});
