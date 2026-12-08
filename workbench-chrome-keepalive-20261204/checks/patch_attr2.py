p=r"J:\PigeonYang\yangmao-ops\checks\attribution-cleanup-check.cjs"
src=open(p,encoding="utf-8").read()
# instrument: log first failing shape details
old='''  ck("E2 self tab collected",world.calls.some(c=>c[0]==="tabs.remove"&&c[1]===41),JSON.stringify(world.calls.slice(-6)));'''
new='''  console.log("E2 diag: final tab",JSON.stringify(world.tab),"calls",world.calls.length,"query count",world.calls.filter(c=>c[0]==="tabs.query").length,"update",world.calls.filter(c=>c[0]==="tabs.update").length,"scripting count implicit");
  ck("E2 self tab collected",world.calls.some(c=>c[0]==="tabs.remove"&&c[1]===41),JSON.stringify(world.calls.slice(-6)));'''
assert src.count(old)==1
src=src.replace(old,new)
# count executeScript calls too
old2='''    scripting:{executeScript:async({func})=>{'''
new2='''    scripting:{_n:0,executeScript:async function({func}){this._n=(this._n||0)+1;calls.push(["scripting"]);'''
assert src.count(old2)==1
src=src.replace(old2,new2)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("patched")
