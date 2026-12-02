import io
s = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
i = s.find('if(path!==expected.composePath)')
print(s[i:i+300])
print("=== compose phase branches ===")
import re
for m in re.finditer(r'if\(phase===[^{\n]{0,60}\)\s*return', s):
    line=s[:m.start()].count(chr(10))+1
    t=m.group(0)
    if any(k in t for k in ["composer","prepare_text","hint","identity","open_native","act","upload","read_text","diagnose"]):
        print(line, t.strip()[:120])
