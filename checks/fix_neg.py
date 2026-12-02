import io
p = r"J:\PigeonYang\yangmao-ops\checks\readback-check.cjs"
s = io.open(p, encoding="utf-8").read()
a = "  body.children[3].children[0].data = \"evil.example\";"
b = "  body.children[3].children[0].children[0].data = \"evil.example\";"
assert s.count(a) == 1
io.open(p, "w", encoding="utf-8", newline="\n").write(s.replace(a, b))
print("fixed")
