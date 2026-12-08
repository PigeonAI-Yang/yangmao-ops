(() => {
  if (location.origin!=="http://127.0.0.1:8774"||location.pathname!=="/"||window!==window.top) return;
  window.addEventListener("message",event=>{
    if(event.source!==window||event.origin!==location.origin) return;
    const v=event.data;
    if(v?.type==="ym-growth-chrome"&&typeof v.requestId==="string"&&v.requestId.length<=64&&
       ["open","read","stop"].includes(v.command)){
      const answer=result=>window.postMessage({type:"ym-growth-chrome-result",requestId:v.requestId,result},location.origin);
      chrome.runtime.sendMessage({type:"growth-chrome",id:v.id,day:v.day,command:v.command})
        .then(answer,error=>answer({error:error.message}));
      return;
    }
    if(v?.type==="ym-night-review"&&typeof v.requestId==="string"&&v.requestId.length<=64&&
       ["night_review","night_execute"].includes(v.command)){
      const reply=result=>window.postMessage({type:"ym-night-review-result",requestId:v.requestId,result},location.origin);
      chrome.runtime.sendMessage({type:"night-review",day:v.day,id:v.id,actor:v.actor,command:v.command})
        .then(reply,error=>reply({error:error.message}));
      return;
    }
    if(v?.type!=="ym-relation-follow"||typeof v.requestId!=="string"||v.requestId.length>64||
       !["observe","focus","execute"].includes(v.command)) return;
    const post=result=>window.postMessage({type:"ym-relation-follow-result",requestId:v.requestId,result},location.origin);
    chrome.runtime.sendMessage({type:"relation-follow",day:v.day,id:v.id,actor:v.actor,command:v.command,issued_at:v.issued_at})
      .then(post,error=>post({error:error.message}));
  });
})();
