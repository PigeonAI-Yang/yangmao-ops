(() => {
  if(location.origin!=="http://127.0.0.1:8774"||location.pathname!=="/browser-extension"||window!==window.top)return;
  const post=(type,value={})=>window.postMessage({type,...value},location.origin);
  const hello=()=>chrome.runtime.sendMessage({type:"hello"})
    .then(result=>post("ym-extension-ready",result||{})).catch(error=>post("ym-extension-ready",{error:error.message}));
  // Destructive requests originate only from a real click in this isolated script.
  const cleanup=document.createElement("details");
  const title=document.createElement("summary"), status=document.createElement("p"), list=document.createElement("ul");
  const refresh=document.createElement("button");
  title.textContent="标签清理";refresh.type="button";refresh.textContent="检查工作标签";
  status.setAttribute("role","status");
  cleanup.append(title,refresh,status,list);
  document.body.append(cleanup);
  async function inspectTabs(){
    const result=await chrome.runtime.sendMessage({type:"tab-ledger",op:"audit"});
    if(!Array.isArray(result?.rows))throw Error("未能取得扩展台账，请检查扩展连接。");
    list.replaceChildren();
    for(const row of result.rows){
      const item=document.createElement("li");
      const state=row.live_state==="absent"?"标签已不在":row.eligibility==="eligible"?"可安全关闭":"保留";
      item.textContent=`${row.lane} / ${row.key} · 标签 ${row.tab_id??"待绑定"} · ${state}${row.reason?`（${row.reason}）`:""} `;
      if(row.cleanup_id){
        const close=document.createElement("button");
        close.type="button";close.textContent="关闭此任务标签";
        close.onclick=async event=>{
          if(!event.isTrusted||close.disabled)return;
          close.disabled=true;
          try{
            const answer=await chrome.runtime.sendMessage({type:"tab-ledger",op:"close",tab_id:row.tab_id,cleanup_id:row.cleanup_id});
            await inspectTabs();
            status.textContent=answer?.closed?`已确认标签 ${row.tab_id} 关闭。`:`未关闭标签 ${row.tab_id}；当前归属或使用状态未满足条件。`;
          }catch{status.textContent="未能确认关闭结果，请重新检查工作标签。";}
        };
        item.append(close);
      }
      list.append(item);
    }
    const history=document.createElement("details"), heading=document.createElement("summary");
    heading.textContent="最近任务的关页记录";
    history.append(heading);
    for(const rec of result.receipts||[]){
      const item=document.createElement("p");
      const state=rec.result==="already_absent"?"已不在":rec.result==="closed_and_absent"?"已确认关闭":rec.result;
      item.textContent=[rec.at,rec.lane,rec.key,"标签 "+rec.tab_id,rec.last_reason,rec.cleanup_reason,rec.close_error,state].filter(Boolean).join(" · ");
      history.append(item);
    }
    list.nextElementSibling?.remove();
    list.after(history);
    status.textContent='当前登记 '+result.rows.length+' 条，最近关页记录 '+(result.receipts||[]).length+' 条。';
  }
  refresh.onclick=async event=>{
    if(!event.isTrusted||refresh.disabled)return;
    refresh.disabled=true;
    try{await inspectTabs();}catch(error){status.textContent=error.message;}
    finally{refresh.disabled=false;}
  };
  window.addEventListener("message",event=>{
    if(event.origin!==location.origin||event.source!==window)return;
    const value=event.data;
    if(value?.type==="ym-extension-hello")void hello();
    if(value?.type==="ym-extension-reload"){
      chrome.runtime.sendMessage({type:"reload"}).then(result=>post("ym-extension-maintenance",result))
        .catch(error=>post("ym-extension-maintenance",{error:error.message}));
    }
    if(value?.type==="ym-extension-work"&&Number.isSafeInteger(value.id)){
      chrome.runtime.sendMessage({type:"work",id:value.id,permalink:value.permalink})
        .then(result=>post("ym-extension-result",result)).catch(e=>post("ym-extension-result",{error:e.message}));
    }
    if(value?.type==="ym-extension-probe"&&typeof value.text==="string"){
      chrome.runtime.sendMessage({type:"probe",text:value.text})
        .then(result=>post("ym-extension-probe-result",result)).catch(e=>post("ym-extension-probe-result",{error:e.message}));
    }
    if(value?.type==="ym-extension-pair"){
      // 同源页面代领配对令牌并交服务工作者持久保存:自动接单因此不再依赖
      // 本页开着。令牌发放本身由服务端 same_host 把关,任意网页拿不到。
      fetch("/api/browser-extension/jobs",{method:"POST",headers:{"Content-Type":"application/json"},
        body:JSON.stringify({action:"pair",agent:"workbench-bridge"})})
        .then(async r=>{
          const result=await r.json();
          if(!r.ok||typeof result.token!=="string"||!result.token)throw Error(result.error||"配对未发放");
          await chrome.storage.local.set({ym_pairing:result.token});
          return chrome.runtime.sendMessage({type:"paired"});
        })
        .then(result=>post("ym-extension-pair-result",result||{paired:true}))
        .catch(error=>post("ym-extension-pair-result",{error:error.message}));
    }
  });
  chrome.runtime.onMessage.addListener((msg,sender,respond)=>{
    if(sender.id!==chrome.runtime.id||msg?.type!=="bridge")return;
    (async()=>{
      if(msg.body?.action==="media"){
        const p=msg.body.path;
        // mediafix-r53:同 background.js——先解码再校验(放行事实卡名空格),
        // 取图用解码后重新编码的形状,裸空格与 %20 编码两种来料都通过。
        let decoded=p;
        try{decoded=decodeURIComponent(typeof p==="string"?p:"");}catch{}
        const mm=typeof decoded==="string"&&decoded.match(/^\/api\/days\/(\d{4}-\d{2}-\d{2})\/media\/([A-Za-z0-9 -]+)\/([a-f0-9]{64})$/);
        if(!mm)throw Error("不是已登记稿图");
        const response=await fetch(`/api/days/${mm[1]}/media/${encodeURIComponent(mm[2])}/${mm[3]}`,{cache:"no-store"});
        if(!response.ok)throw Error("审定原图读取失败");
        const blob=await response.blob();
        if(!["image/png","image/jpeg","image/webp"].includes(blob.type)||blob.size>4*1024*1024)
          throw Error("审定图格式或大小不符");
        const bytes=new Uint8Array(await blob.arrayBuffer());
        let raw="";
        for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
        return {base64:btoa(raw),mime:blob.type};
      }
      const r=await fetch("/api/browser-extension/jobs",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(msg.body)});
      const result=await r.json();
      if(!r.ok){
        const reason=typeof result?.error==="string"&&result.error?result.error:"工作台请求未完成";
        // 只有明确的业务校验拒绝允许上层判 not_submitted；5xx 可能是
        // 写已提交但响应失败，必须保持不确定，由后台按 unknown 零点击收尾。
        if(msg.body?.action==="intent"&&[403,409].includes(r.status)&&typeof result?.error==="string"&&result.error.trim())
          throw Error("refused: "+reason.slice(0,180));
        if(msg.body?.action==="intent")throw Error("intent_response_uncertain:"+r.status);
        throw Error("refused: "+reason);
      }
      return result;
    })().then(ok=>respond({ok}),error=>respond({error:error.message}));
    return true;
  });
  void hello();
})();
