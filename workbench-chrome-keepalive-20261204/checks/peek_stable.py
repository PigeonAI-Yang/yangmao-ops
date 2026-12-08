import io
s = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
i = s.find("async function stableComposer")
print(s[i:i+900])
# composer 等待点各有几处
import re
for m in re.finditer(r'until\("composer"', s):
    line=s[:m.start()].count(chr(10))+1
    print("until composer at", line)
for m in re.finditer(r'stableComposer\(', s):
    line=s[:m.start()].count(chr(10))+1
    print("stableComposer at", line)
