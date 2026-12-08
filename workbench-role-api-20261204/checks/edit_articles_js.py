import sys
p=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\extension\articles.js"
src=open(p,encoding="utf-8").read()
orig=src
def rep(old,new,tag):
    global src
    n=src.count(old)
    assert n==1,f"{tag}: expected 1, got {n}"
    src=src.replace(old,new)
    print("ok:",tag)

# 1. pageState helper after dialogs line
rep("""    const dialogs = all(document,'[role="dialog"],[data-testid="sheetDialog"]');""","""    const dialogs = all(document,'[role="dialog"],[data-testid="sheetDialog"]');
    // 失败回执随附的页面证据:只读采集,不作判定依据。下次再失败时
    // 从回执就能读出页面实况,不靠后到快照反推。
    const pageState=()=>({
      readyState:document.readyState,
      visibility:document.visibilityState,
      innerWidth:window.innerWidth,
      primary_column:all(document,'[data-testid="primaryColumn"]').length,
      mains:all(document,"main").length,
      dialogs:dialogs.length,
      buttons:all(document,'button,[role="button"]').length,
      editable:all(document,'[contenteditable="true"]').length,
      file_inputs:all(document,'input[type="file"]').length,
      retry_control:all(document,'button,[role="button"]').some(el=>/重试|retry|try again|再試|再试/i.test((el.getAttribute("aria-label")||"")+" "+(el.textContent||"").slice(0,80))),
      error_copy:document.body?/出了点问题|something went wrong/i.test((document.body.innerText||"").slice(0,3000)):false,
    });""","pagestate-helper")

# 2. loading/controls_missing/editor_controls carry evidence
rep('if (document.readyState==="loading") return report("loading");',
    'if (document.readyState==="loading") return report("loading",{page_state:pageState()});',
    "loading-evidence")
rep('if (!primary) return report("controls_missing");',
    'if (!primary) return report("controls_missing",{page_state:pageState()});',
    "controls-evidence")
rep('if (!editor||!titleField) return report("editor_controls_unconfirmed",{title_found:!!titleField,body_candidates:leaves.length});',
    'if (!editor||!titleField) return report("editor_controls_unconfirmed",{title_found:!!titleField,body_candidates:leaves.length,page_state:pageState()});',
    "editor-controls-evidence")

# 3. runner.wait attaches page evidence to the failure
rep('        fail(r?.status==="observed"?"article_readback_unconfirmed":r?.status||"article_unavailable");',
    '''        const reason=r?.status==="observed"?"article_readback_unconfirmed":r?.status||"article_unavailable";
        const failure=new Error(reason);
        if(r?.page_state)failure.evidence={status:r.status,page_state:r.page_state};
        throw failure;''',
    "wait-evidence")

# 4. layout -> layoutPhased + phase markers + wrapper
rep("  async function layout(packet,tabId,view,adapter) {",
    "  async function layoutPhased(packet,tabId,view,adapter,setPhase) {",
    "layout-rename")
rep("    if (before.observed.cover || before.observed.images.length) attachProof(before.observed,journal);",
    """    if (before.observed.cover || before.observed.images.length) attachProof(before.observed,journal);
    setPhase("text");""",
    "phase-text")
rep("    if(material.cover&&!r.observed.cover) {",
    """    setPhase("cover");
    if(material.cover&&!r.observed.cover) {""",
    "phase-cover")
rep("""    for(let i=0;i<material.images.length;i++) {
      const item=material.images[i];""","""    for(let i=0;i<material.images.length;i++) {
      const item=material.images[i];
      setPhase("inline:"+item.after);""",
    "phase-inline")
rep("    if (!!r.observed.cover!==!!material.cover||r.observed.images.length!==material.images.length) fail(\"article_media_incomplete\");",
    """    setPhase("final_verify");
    if (!!r.observed.cover!==!!material.cover||r.observed.images.length!==material.images.length) fail("article_media_incomplete");""",
    "phase-final")
rep("""    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    return observed;
  }""","""    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    return observed;
  }

  // 装版失败回执按真实阶段区分:initial_read 是编辑器控件就位前的预备
  // 读取,text/cover/inline/final_verify 各对应实际写入或校验区域。
  // 阶段只是诊断证据;是否可续办由服务端按包型与实读对账决定,
  // 不从这里反推零写入。
  async function layout(packet,tabId,view,adapter) {
    let phase="initial_read";
    try {
      return await layoutPhased(packet,tabId,view,adapter,name=>{phase=name;});
    } catch(error) {
      if(error&&typeof error==="object"&&error.phase===undefined)error.phase=phase;
      throw error;
    }
  }""",
    "layout-wrapper")

# 5. run() catch carries phase + page evidence
rep('''      return {status:hadSubmit?"awaiting_public_readback":creationPending?"draft_creation_pending":"not_completed",
        intent_confirmed:intent,reason:error.message};''','''      return {status:hadSubmit?"awaiting_public_readback":creationPending?"draft_creation_pending":"not_completed",
        intent_confirmed:intent,reason:error.message,
        ...(error.phase?{phase:error.phase}:{}),...(error.evidence?{evidence:error.evidence}:{})};''',
    "catch-evidence")

assert src!=orig
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("articles.js written, len",len(src))
