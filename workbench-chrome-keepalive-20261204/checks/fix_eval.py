src = open("checks/virgin-adoption-check.cjs", encoding="utf-8").read()
old = "eval(m[0]);"
new = "eval(m[0].replace(\"const virgin\", \"globalThis.virgin\"));"
assert src.count(old) == 1
src = src.replace(old, new)
open("checks/virgin-adoption-check.cjs", "w", encoding="utf-8", newline="\n").write(src)
print("eval fixed")
