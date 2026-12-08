import io
for path in [r"J:\PigeonYang\yangmao-ops\checks\readback-check.cjs", r"J:\PigeonYang\yangmao-ops\checks\debug_rb.cjs"]:
    s = io.open(path, encoding="utf-8").read()
    a = "  setEnd(node, off) { this.endNode = node; }"
    b = "  setEnd(node, off) { this.endNode = node; this.endBefore = null; }"
    if a in s:
        io.open(path, "w", encoding="utf-8", newline="\n").write(s.replace(a, b))
        print("fixed", path)
    else:
        print("anchor not found in", path)
