import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\extension\article-transport.js"
src=open(p,encoding="utf-8").read()
orig=src
def rep(old,new,tag):
    global src
    n=src.count(old)
    assert n==1,f"{tag}: expected 1, got {n}"
    src=src.replace(old,new)
    print("ok:",tag)

# ①a helper: on failure, conservatively collect only the proven self-produced tab
# before throwing — never lose the window identity inside the helper, never close
# foreign or unproven pages.
rep("""      if(!tab)throw Error(tag+"_tab_unconfirmed:"+
        JSON.stringify(lastShape||{count:0,url:null,status:null}).slice(0,110));
      return {windowId,tab,documentId:pageDocument};""","""      if(!tab){
        // 窗口身份绝不能随抛错丢在 helper 内:先按归属证据收本单自产标签。
        // 只有「唯一标签精确停在过渡页、已加载完成、注入同一文档核到同一
        // 本机地址」才证明它还是本单未使用的自产物——只收这张标签,窗口
        // 随唯一标签消失而自然关闭,不动窗里后来进来的任何页。探测失败、
        // 已离开、多标签或归属不明一律原样保留;不可见不是空白证据。
        try{
          const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
          const only=current?.tabs?.length===1?current.tabs[0]:null;
          if(current&&!current.incognito&&only&&!only.incognito&&
             Number.isSafeInteger(only.id)&&only.url===waitingPage&&
             only.status==="complete"&&!only.pendingUrl){
            const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
              func:()=>location.href}).catch(()=>[null]);
            if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage)
              await chrome.tabs.remove(only.id).catch(()=>{});
          }
        }catch{}
        throw Error(tag+"_tab_unconfirmed:"+
          JSON.stringify(lastShape||{count:0,url:null,status:null}).slice(0,110));
      }
      return {windowId,tab,documentId:pageDocument};""","helper-cleanup")

# ①b runJob close path: only collect the tab this run itself produced,
# attribution-verified; never remove the whole window.
rep("""        // 无论成败,回执后关闭本动作专窗：草稿在云端,关闭不丢内容;
        // 窗口不跨动作复用,每次都重新证明到达正确对象。
        if (ownsWindow && win && Number.isSafeInteger(win.id) && (!creating || result.status === "draft_bound")) {
          try { await chrome.windows.remove(win.id); } catch {}
        }""","""        // 只收本单自产标签,绝不整窗关:标签必须仍在原窗、且停留在本动作
        // 自己的地址(过渡页/编辑器/预览/公开页/建稿主页之一)。操作者把
        // 它导航去了别处、挪了窗,或窗里后来进了别的页,一律原样保留——
        // 草稿在云端,留着标签不丢内容,误关才会丢操作者的现场。
        if (ownsWindow && win && Number.isSafeInteger(win.id) && tabId !== null &&
            (!creating || result.status === "draft_bound")) {
          try {
            const own=[waitingPage,packet.editor,packet.editor+"/preview",public_url,
              creation?home:null].filter(Boolean);
            const current=await chrome.tabs.get(tabId).catch(()=>null);
            if(current&&!current.incognito&&current.windowId===win.id&&own.some(u=>
               u===waitingPage?current.url===u:
               current.url===u||current.url.startsWith(u+"?")||current.url.startsWith(u+"#")))
              await chrome.tabs.remove(tabId).catch(()=>{});
          } catch {}
        }""","runjob-close")

assert src!=orig
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("written, len",len(src))
