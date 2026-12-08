import io
s = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
i = s.find("async function pickWindow")
print(s[i:i+700] if i>=0 else "no pickWindow fn")
print("=== create call ===")
import re
for m in re.finditer(r"tabs\.create\([^)]*\)", s):
    line=s[:m.start()].count(chr(10))+1
    print(line, m.group(0)[:120])
print("=== tabs.update active ===")
for m in re.finditer(r"tabs\.update\(tab\.id[^)]*\)", s):
    line=s[:m.start()].count(chr(10))+1
    print(line, m.group(0)[:120])
