(() => {
  if(location.origin!=="http://127.0.0.1:8774"||location.pathname!=="/"||window!==window.top)return;
  window.addEventListener("message",event=>{
    const command=event.data;
    if(event.source!==window||event.origin!==location.origin||command?.type!=="ym-short-reconcile"||
      typeof command.requestId!=="string"||command.requestId.length>64||
      !Number.isSafeInteger(command.id)||command.id<1||
      typeof command.permalink!=="string"||!/^https:\/\/x\.com\/ymtuanlive\/status\/[1-9]\d{14,19}$/.test(command.permalink))return;
    const reply=result=>window.postMessage({type:"ym-short-reconcile-result",requestId:command.requestId,result},location.origin);
    chrome.runtime.sendMessage({type:"short-reconcile",id:command.id,permalink:command.permalink})
      .then(reply,error=>reply({error:error.message}));
  });
})();
