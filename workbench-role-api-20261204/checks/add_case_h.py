p=r'checks/pending-reconcile-check.cjs'
src=open(p,encoding='utf-8').read()
anchor='''console.log(pass+" passed, "+failn+" failed");'''
new_case='''// H. control vanishes between reads: empty-slot proof requires positive evidence (cover_known)
{
  const dom=editorDom({});
  let readCount=0;
  const docId="doc-1";
  const pageCtx=makePageContext(dom.window);
  const chrome={
    storage:{local:{
      _s:{["article-layout:"+operation]:pendingJournal("cover")},
      async get(k){const keys=Array.isArray(k)?k:[k];const out={};for(const key of keys)if(key in this._s)out[key]=this._s[key];return out},
      async set(v){Object.assign(this._s,v)},
    }},
    scripting:{executeScript:async({func,args})=>{
      const serialized=vm.runInContext("("+func.toString()+")",pageCtx);
      const result=serialized(...(args||[]));
      if(args&&args[0]&&args[0].action==="read"){
        readCount++;
        if(readCount===1){
          // the empty-slot control disappears before the stability re-read
          const host=dom.window.document.querySelector(".coverarea");
          if(host)host.remove();
        }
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
  const key="article-layout:"+operation;
  const r=await sandbox.YangmaoArticles.run({action:"layout",tabId:1,packet:packet()},adapter());
  ck("H1 vanished control must not clear pending",r.status==="not_completed"&&r.reason==="article_layout_cover_state_unproven",r.status+" "+r.reason);
  ck("H2 pending preserved in journal",chrome.storage.local._s[key]&&chrome.storage.local._s[key].pending==="cover",JSON.stringify(chrome.storage.local._s[key]&&chrome.storage.local._s[key].pending));
  ck("H3 no upload dispatched",r.observed===undefined,"observed present");
}
console.log(pass+" passed, "+failn+" failed");'''
assert src.count(anchor)==1
src=src.replace(anchor,new_case)
open(p,'w',encoding='utf-8',newline='').write(src)
print('case added')
