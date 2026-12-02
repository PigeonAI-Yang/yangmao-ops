import re
for p in [r"J:\PigeonYang\yangmao-ops\checks\js-equiv-check.cjs",r"J:\PigeonYang\yangmao-ops\checks\cover-gate-check.cjs"]:
    src=open(p,encoding="utf-8").read()
    # anchor extraction on the worker-side (IIFE-level) definitions: use the LAST occurrence index
    src=src.replace('const hs=src.indexOf("  const linkEquivalentMarks=");','const hs=src.lastIndexOf("  const linkEquivalentMarks=");')
    src=src.replace('const he=src.indexOf("  function assertExpected");','const he=src.indexOf("  function assertExpected");')
    src=src.replace('const start=src.indexOf("  const linkEquivalentMarks=");','const start=src.lastIndexOf("  const linkEquivalentMarks=");')
    src=src.replace('const end=src.indexOf("  function assertExpected");','const end=src.lastIndexOf("  function assertExpected");')
    open(p,"w",encoding="utf-8",newline="\n").write(src)
    print("fixed",p.split("\\")[-1])
