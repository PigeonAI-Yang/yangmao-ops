import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-composer\background.js"
s = io.open(p, encoding="utf-8").read()

# diagnose 必须能在编辑器缺位时也返回拓扑证据——故障诊断的全部意义
# 就在于编辑器没出现时读出为什么。把 authorProven 无关的部分前移。
a1 = """  if(editors.length>1)return {reason:"composer_ambiguous",diagnostics};
  const editor=editors[0]?.node;
  if(!editor)return {reason:"composer_unconfirmed",diagnostics};"""
b1 = """  if(phase==="diagnose"&&!editors.length)return {reason:"composer_unconfirmed",diagnostics};
  if(editors.length>1)return {reason:"composer_ambiguous",diagnostics};
  const editor=editors[0]?.node;
  if(!editor)return {reason:"composer_unconfirmed",diagnostics};"""
assert s.count(a1) == 1, "a1 missing"
s = s.replace(a1, b1)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("diagnose forward-fix written")
