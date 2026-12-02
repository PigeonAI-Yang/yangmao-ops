bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
# is the live bundle == narrow-uifix baseline (fold only, no batch3)?
import re
nw = open("target/narrow-uifix-src/ui/role-work.tsx", encoding="utf8").read()
# distinctive strings in narrow-uifix role-work
strs = sorted({s for s in re.findall(r'"([^"\n]{8,30})"', nw) if re.search(r"[一-鿿]", s)})
present = sum(1 for s in strs if s in bundle)
print(f"narrow-uifix role-work distinctive strings in live bundle: {present}/{len(strs)}")
# same for batch3 role-work
b3 = open("target/batch3-social-src/ui/role-work.tsx", encoding="utf8").read()
strs3 = sorted({s for s in re.findall(r'"([^"\n]{8,30})"', b3) if re.search(r"[一-鿿]", s)})
present3 = sum(1 for s in strs3 if s in bundle)
print(f"batch3 role-work distinctive strings in live bundle: {present3}/{len(strs3)}")
# batch3-only strings
only3 = [s for s in strs3 if s not in strs]
hit_only = sum(1 for s in only3 if s in bundle)
print(f"batch3-ONLY strings in live bundle: {hit_only}/{len(only3)}", "| sample:", only3[:3])
# narrow-only strings
onlyN = [s for s in strs if s not in strs3]
hitN = sum(1 for s in onlyN if s in bundle)
print(f"narrow-ONLY strings in live bundle: {hitN}/{len(onlyN)}", "| sample:", onlyN[:3])
