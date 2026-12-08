p=r'checks/pending-reconcile-check.cjs'
src=open(p,encoding='utf-8').read()
# replace the whole broken D block and D2 with a clean implementation
start=src.index("// D. unstable slot:")
end=src.index("// E. inline pending:")
new_d='''// D. real instability: crop appears between the first read and the stability re-read
{
  const dom=editorDom({});
  let readCount=0;
  const docId="doc-1";
  const pageCtx=makePageContext(dom.window);
  const chrome={
    storage:{local:{
      _s:{"article-layout:"+operation:pendingJournal("cover")},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      if(args&&args[0]&&args[0].action==="read"){
        readCount++;
        if(readCount===1)dom.setCrop(true); // state changes between the two reads
      }
      return [{frameId:0,documentId:docId,result}];
    }},
  };
  const sandbox={
    chrome,
    setTimeout:(f,ms)=>setTimeout(f,0),clearTimeout,
    crypto:crypto.webcrypto,
    Uint8Array,ArrayBuffer,btoa:s=>Buffer.from(s,"binary").toString("base64"),atob:s=>Buffer.from(s,"base64").toString("binary"),
    console,globalThis:null,
  };
  sandbox.globalThis=sandbox;
  const ctx=vm.createContext(sandbox);
  vm.runInContext(src,ctx);
  const r=await sandbox.YangmaoArticles.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("D1 unstable slot fails distinct",r.status==="not_completed"&&r.reason==="article_layout_cover_state_unproven",r.status+" "+r.reason);
  ck("D2 evidence resolution unstable",r.evidence&&r.evidence.resolution==="slot_state_unstable",JSON.stringify(r.evidence));
  ck("D3 no upload dispatched under unstable state",r.observed===undefined,"observed present");
}
'''
src=src[:start]+new_d+src[end:]
open(p,'w',encoding='utf-8',newline='').write(src)
print('rewritten')
