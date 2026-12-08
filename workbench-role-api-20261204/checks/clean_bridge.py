import re
path = r"J:\PigeonYang\yangmao-ops\browser-extension\workbench-bridge.js"
src = open(path, encoding="utf-8").read()
m = re.search(r"    if\(value\?\.type===\"ym-extension-diagnose\".*?\n    \}\n", src, re.S)
if m:
    src = src[:m.start()] + src[m.end():]
    open(path, "w", encoding="utf-8").write(src)
    print("bridge diagnose handler removed; remaining mentions:", len(re.findall("diagnose", src)))
else:
    print("no diagnose block found; mentions:", len(re.findall("diagnose", src)))
