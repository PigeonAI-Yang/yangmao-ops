p=r"J:\PigeonYang\yangmao-ops\checks\resume-harness-check.cjs"
src=open(p,encoding="utf-8").read()
old="""  const sandbox={
    document:w.document, location:w.location,"""
new="""  const sandbox={
    document:w.document, location:w.location,
    window:{innerWidth:w.innerWidth||1024},"""
assert src.count(old)==1
src=src.replace(old,new)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("patched")
