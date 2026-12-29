const assert = require("node:assert/strict");
const {test} = require("node:test");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");

function mock({moved=false,empty=false}={}) {
  const calls=[], opened=[], removed=[];
  const windows=[{id:1,focused:true,tabs:[{id:10,url:"http://127.0.0.1:8774/browser-extension/reader-blank#ym-growth-reader-a"}]},
    {id:2,incognito:true,tabs:[{id:20}]}, {id:3,tabs:[{id:30,url:"http://127.0.0.1:8774/"}]}];
  const packet={kind:"status_verify",url:"https://x.com/ymtuanlive/status/1234567890123456789",
    draft_id:"1234567890123456789",editor:"https://x.com/compose/articles/edit/1234567890123456789",operation:"test"};
  const job={task:1,id:1,lease:"test",day:"2026-12-17",actor:"tester",action:"observe_public",public_url:packet.url,packet};
  const ctx=vm.createContext({AbortSignal,chrome:{
    storage:{local:{get:async()=>({ym_instance_uuid:"12345678-1111-2222-3333-123456789012",ym_profile_tag:"managed"})}},
    windows:{
      getAll:async()=>empty?windows.slice(0,2):windows,
      get:async id=>windows.find(w=>w.id===id)||null,
      update:async id=>windows.find(w=>w.id===id)||null,
    },
    tabs:{
      create:async opts=>{opened.push(opts);return {...opts,id:31}},
      query:async()=>[{id:30,windowId:3,active:true}],
      get:async()=>({id:31,windowId:moved?8:3,url:packet.url,status:"complete"}),
      update:async()=>{throw Error("simulated load error")},
      remove:async id=>{removed.push(id)}
    },scripting:{executeScript:async()=>{throw Error("simulated probe failure")}}
  },fetch:async(_,req)=>{const body=JSON.parse(req.body);calls.push(body);return {ok:true,json:async()=>({job})}}});
  for (const file of ["desktop-identity","article-transport","x-read-transport"])
    vm.runInContext(fs.readFileSync(path.join(__dirname,"../browser-extension",file+".js"),"utf8"),ctx);
  const options={engine:()=>"chrome",version:"0.3.153",pairingToken:async()=>"mock",stops:new Map(),waiting:async()=>{throw Error("timeout")},reloading:()=>false};
  return {ctx,calls,opened,removed,options};
}
for (const name of ["YangmaoArticleTransport","YangmaoReadScanTransport"]) {
  for(const mode of ["owned","moved","empty"]) test(name+" "+mode, async()=>{
    const {ctx,calls,opened,removed,options}=mock({[mode]:true});
    await ctx[name].create(options).poll();
    const who=calls.find(c=>c.browser)?.browser;
    assert.equal(who?.instance_id,"12345678-1111-2222-3333-123456789012");
    assert.equal(who?.profile_id,"managed");
    assert.deepEqual(opened.map(t=>t.windowId),mode==="empty"?[]:[3]);
    assert.deepEqual(removed,mode==="owned"?[31]:[]);
    assert.equal(calls.at(-1).action,name==="YangmaoArticleTransport"?"report":"finish");
  });
}
