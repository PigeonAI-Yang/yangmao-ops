// Only the list job which initiated this navigation may change the local display.
(async () => {
  const originalUrl=location.href;
  if (!/^https:\/\/x\.com\/i\/lists\/\d+$/.test(originalUrl)) return;
  const grant=await chrome.runtime.sendMessage({type:"list-source-document"}).catch(()=>null);
  if (!grant?.owned || location.href!==originalUrl) return;
  let marked=null, previous=null, addedMeta=null;
  const restore=()=>{
    if(location.href===originalUrl) return;
    if(marked && marked.getAttribute("translate")==="no"){
      if(previous===null) marked.removeAttribute("translate"); else marked.setAttribute("translate",previous);
    }
    addedMeta?.remove();
    window.navigation?.removeEventListener("currententrychange",restore);
    window.removeEventListener("popstate",restore);
    window.removeEventListener("hashchange",restore);
  };
  window.navigation?.addEventListener("currententrychange",restore);
  window.addEventListener("popstate",restore);
  window.addEventListener("hashchange",restore);
  const mark=()=>{
    if(location.href!==originalUrl) return true;
    const root=document.documentElement;
    if(!root) return false;
    if(!marked){marked=root;previous=root.getAttribute("translate");root.translate=false;}
    if(!document.head) return false;
    if(!document.head.querySelector('meta[name="google"][content="notranslate"]')){
      const meta=document.createElement("meta");
      meta.name="google";meta.content="notranslate";document.head.append(meta);addedMeta=meta;
    }
    return true;
  };
  if(!mark()){
    const observer=new MutationObserver(()=>{if(mark())observer.disconnect();});
    observer.observe(document,{childList:true,subtree:true});
  }
})();
