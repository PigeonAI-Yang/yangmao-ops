p=r"J:\PigeonYang\yangmao-ops\checks\attribution-cleanup-check.cjs"
src=open(p,encoding="utf-8").read()
old="""    scripting:{executeScript:async({func})=>{
      const url=state.tab.url;
      const r=func();
      return [{frameId:0,documentId:"doc-"+url.slice(-8),result:r}];
    }},"""
new="""    scripting:{executeScript:async({func})=>{
      const url=state.tab.url;
      // emulate page injection: funcs used here read location.href
      let r;
      try { r=func(); } catch { r=url; }
      if(typeof r!=="string"||!r) r=url;
      return [{frameId:0,documentId:"doc-"+url.slice(-8),result:r}];
    }},"""
assert src.count(old)==1
src=src.replace(old,new)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("patched")
