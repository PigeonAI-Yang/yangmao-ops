import io
for path in [r"J:\PigeonYang\yangmao-ops\checks\readback-check.cjs", r"J:\PigeonYang\yangmao-ops\checks\debug_rb.cjs"]:
    s = io.open(path, encoding="utf-8").read()
    a = "  getAttribute(k) { return this.attrs[k] ?? null; }"
    b = "  getAttribute(k) { return this.attrs[k] ?? null; }\n  get href() { return this.attrs.href || undefined; }"
    assert s.count(a) == 1, path
    io.open(path, "w", encoding="utf-8", newline="\n").write(s.replace(a, b))
print("href reflection added")
