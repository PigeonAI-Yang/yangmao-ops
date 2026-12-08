import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js"
s = io.open(p, encoding="utf-8").read()

# ---- 1. 诊断增强:拓扑结构 + 每个候选的出局原因 + 资源加载证据 + 挂载签名
a1 = """  const editors=checks.filter(item=>!item.reason);
  const diagnostics={candidate_count:candidates.length,writable_count:editors.length,
    candidates:checks.slice(0,12).map(({reason,role})=>({reason,role})),dialog_count:dialogs().length,
    same_document_binding:proof?.account===expected.account};"""
b1 = """  const editors=checks.filter(item=>!item.reason);
  // 撰写层拓扑证据:#11 故障证明 flat 计数读不出挂载状态——shell 已挂载
  // 而编辑器未到时,dialog_count/candidate_count 与「嵌套重复容器」的正常
  // 形态无法区分。逐层记录角色/嵌套/包含关系/隐藏祖先,逐候选记录出局原因,
  // 让故障单自带可分辨的证据,不靠事后猜。
  const dialogList=dialogs();
  const topology=dialogList.slice(0,8).map(d=>{
    const areas=[...d.querySelectorAll('[data-testid="tweetTextarea_0"]')];
    return {role:d.getAttribute("role"),nested_child:Boolean(d.querySelector('[role="dialog"],[role="alertdialog"]')),
      inside_ancestor_dialog:Boolean(d.parentElement?.closest('[role="dialog"],[role="alertdialog"]')),
      contains_textarea:areas.length,aria_hidden_ancestor:Boolean(d.closest('[aria-hidden="true"]')),
      child_count:d.children.length,descendant_count:d.querySelectorAll("*").length};
  });
  // 挂载签名:只含结构性事实(个数/包含/隐藏/后代规模),不含像素和动画
  // 态——相邻两次读取签名不变而编辑器仍缺位,就是「挂载已稳定但没有
  // 编辑器」的可定论证据,不必傻等满窗。
  const mountSignature=JSON.stringify([candidates.length,dialogList.length,
    topology.map(t=>[t.role,t.nested_child,t.contains_textarea,t.aria_hidden_ancestor,t.descendant_count])]);
  // 资源加载旁证:最近完成的脚本条目(名称尾段+耗时)。挂载所需懒块从未
  // 完成时这里看不到它——不能区分「还在加载」与「加载失败」,但结合拓扑
  // 停滞本身就是证据。
  let recentScripts=null;
  try{
    recentScripts=performance.getEntriesByType("resource")
      .filter(e=>typeof e.name==="string"&&e.name.includes(".js"))
      .slice(-6).map(e=>({name:e.name.split("/").pop().slice(0,64),ms:Math.round(e.duration)}));
  }catch{}
  const diagnostics={candidate_count:candidates.length,writable_count:editors.length,
    candidates:checks.slice(0,12).map(({node,reason,role})=>({reason,role,
      aria_hidden_ancestor:Boolean(node.closest('[aria-hidden="true"]')),
      in_dialog:Boolean(node.closest(dialogSelector))})),
    dialog_count:dialogList.length,dialog_topology:topology,mount_signature:mountSignature,
    recent_scripts:recentScripts,
    same_document_binding:proof?.account===expected.account};"""
assert s.count(a1) == 1, "a1 missing"
s = s.replace(a1, b1)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("fix1 diagnostics written")
