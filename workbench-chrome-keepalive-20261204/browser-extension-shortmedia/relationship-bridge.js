(() => {
  if (location.origin!=="http://127.0.0.1:8774"||location.pathname!=="/"||window!==window.top) return;
  window.addEventListener("message",event=>{
    if(event.source!==window||event.origin!==location.origin) return;
    const v=event.data;
    if(v?.type!=="ym-relation-follow"||typeof v.requestId!=="string"||v.requestId.length>64||
       !["observe","focus"].includes(v.command)) return;
    const post=result=>window.postMessage({type:"ym-relation-follow-result",requestId:v.requestId,result},location.origin);
    chrome.runtime.sendMessage({type:"relation-follow",day:v.day,id:v.id,actor:v.actor,command:v.command,issued_at:v.issued_at})
      .then(post,error=>post({error:error.message}));
  });
})();
