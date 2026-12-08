p=r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\extension\article-transport.js"
src=open(p,encoding="utf-8").read()
old="""    function create({engine, version, pairingToken, stops, waiting, reloading}) {
      let busy = false;
      // 获准过渡页提升到 create 级:readLegacy 的孤儿回收与 openProvenWindow
      // 共用同一精确地址——在 try 内声明会让 finally 读它时 ReferenceError
      // 并被 catch 吞掉,回收静默失效。
      const waitingPage="http://127.0.0.1:8774/browser-extension";"""
new="""  function create({engine, version, pairingToken, stops, waiting, reloading}) {
    let busy = false;
    // 获准过渡页提升到 create 级:readLegacy 的孤儿回收与 openProvenWindow
    // 共用同一精确地址——在 try 内声明会让 finally 读它时 ReferenceError
    // 并被 catch 吞掉,回收静默失效。
    const waitingPage="http://127.0.0.1:8774/browser-extension";"""
assert src.count(old)==1
src=src.replace(old,new)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("indent cleaned")
