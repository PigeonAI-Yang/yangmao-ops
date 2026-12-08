import os, re
bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
lp = open("target/batch3-social-src/ui/ledger-page.tsx", encoding="utf8").read()
strs = re.findall(r'"([^"\n]{6,30})"', lp)
cjk = sorted({s for s in strs if re.search(r"[一-鿿]", s)})[:8]
for s in cjk: print(s in bundle, "|", s)
