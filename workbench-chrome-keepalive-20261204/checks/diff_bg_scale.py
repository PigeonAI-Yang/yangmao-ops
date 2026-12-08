# -*- coding: utf-8 -*-
# 比较 shortmedia background 与现役 background 的差异规模和结构
import difflib
a = open("browser-extension-shortmedia/background.js", encoding="utf-8").read().splitlines()
b = open("browser-extension/background.js", encoding="utf-8").read().splitlines()
print("shortmedia lines:", len(a), "| live lines:", len(b))
diff = list(difflib.unified_diff(a, b, "shortmedia", "live", lineterm="", n=0))
plus = sum(1 for l in diff if l.startswith("+") and not l.startswith("+++"))
minus = sum(1 for l in diff if l.startswith("-") and not l.startswith("---"))
print("diff lines: +", plus, " -", minus)
# 分段看大差异区块
hunks = 0
for l in diff:
    if l.startswith("@@"):
        hunks += 1
print("hunks:", hunks)
