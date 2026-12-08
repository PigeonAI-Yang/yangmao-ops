import os
exe = open("state/runtime/workbench/yangmao-ops.exe","rb").read()
markers = [
    ("auto-reconcile", "自动对账的原帖链接不符"),
    ("valid-ver4", "扩展版本格式无效，未绑定业务标签"),
    ("article-precedes", "article_precedes_short"),
]
hits = []
for root, dirs, files in os.walk("target"):
    # prune huge build dirs
    if "/build/" in root.replace("\\","/") and "release" in root: continue
    if "x_thread_transport" in root or "thread-loop" in root: pass
    for f in files:
        if f == "extension_jobs.rs":
            p = os.path.join(root, f)
            try: text = open(p, encoding="utf8").read()
            except: continue
            row = {"path": p, "lines": text.count("\n")}
            for name, s in markers:
                row[name] = ("yes" if s in text else "no") if name != "article-precedes" else ("yes" if "article_precedes_short" in text else "no")
            hits.append(row)
print(f"{'path':70} {'lines':>6} {'autoRecon':>9} {'ver4':>5} {'artPrec':>7}")
for h in hits:
    print(f"{h['path']:70} {h['lines']:>6} {h['auto-reconcile']:>9} {h['valid-ver4']:>5} {h['article-precedes']:>7}")
