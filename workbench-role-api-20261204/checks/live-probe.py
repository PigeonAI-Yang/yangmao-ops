bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
# batch3-only files distinctive strings
lp = open("target/batch3-social-src/ui/ledger-page.tsx", encoding="utf8").read() if os.path.exists("target/batch3-social-src/ui/ledger-page.tsx") else ""
import os
lp_exists = os.path.exists("target/batch3-social-src/ui/ledger-page.tsx")
if lp_exists:
    lp = open("target/batch3-social-src/ui/ledger-page.tsx", encoding="utf8").read()
    # find a distinctive Chinese string in ledger-page
    import re
    strs = re.findall(r'"([^"\n]{6,30})"', lp)
    cjk = [s for s in strs if re.search(r"[一-鿿]", s)][:6]
    for s in cjk: print(s in bundle, "ledger str in live bundle:", s)
# today-pending?
tp = "target/batch3-social-src/ui/today-pending.tsx"
print("today-pending exists in batch3:", os.path.exists(tp))
