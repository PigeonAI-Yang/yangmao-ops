(() => {
  if(location.href!=="http://127.0.0.1:8774/browser-extension"||window!==window.top)return;
  const post=(type,value={})=>window.postMessage({type,...value},location.origin);
  const hello=()=>chrome.runtime.sendMessage({type:"hello"})
    .then(result=>post("ym-extension-ready",result||{})).catch(error=>post("ym-extension-ready",{error:error.message}));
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
      if(!r.ok)throw Error("refused: "+(result.error||"工作台请求未完成"));
      return result;
    })().then(ok=>respond({ok}),error=>respond({error:error.message}));
    return true;
  });
  void hello();
})();
