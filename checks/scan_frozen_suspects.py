import json, io, re

blocks = json.load(io.open("checks/frozen_blocks_3133.json", encoding="utf-8"))
print("=== 易触发平台侧变化的冻结块扫描 ===")
urlpat = re.compile(r"(https?://|www\.|[a-zA-Z0-9-]+\.(com|net|org|io|app|dev|cn)\b)")
for i, b in enumerate(blocks):
    flags = []
    t = b["text"]
    if urlpat.search(t): flags.append("含URL样文本→平台可能自动转成link标记,而冻结无marks")
    if re.search(r"[   ]", t): flags.append("含非普通空格")
    if t != t.strip(): flags.append("首尾空白")
    if re.search(r"^\d+[.、)]", t) and b["kind"]=="ol": flags.append("ol块文本自身带编号→渲染可能双重编号或剥离")
    if re.search(r"^[-*•·]\s", t) and b["kind"]=="ul": flags.append("ul块文本自身带符号")
    if "…" in t or "…" in t: pass
    if re.search(r'[""'']', t): flags.append("含弯引号")
    if flags:
        print("块%d kind=%s: %s" % (i, b["kind"], "; ".join(flags)))
        print("   文本:", t[:110])
print()
print("=== ol/ul 块文本开头 ===")
for i, b in enumerate(blocks):
    if b["kind"] in ("ol","ul"):
        print("块%d %s: %s" % (i, b["kind"], b["text"][:80]))
