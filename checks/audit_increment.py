import difflib
base = open("target/article-line-3d2f0f28-candidate/backend-source/src/extension_jobs.rs", encoding="utf-8").read().splitlines()
mine = open("src/extension_jobs.rs", encoding="utf-8").read().splitlines()
diff = list(difflib.unified_diff(base, mine, "base", "mine", lineterm="", n=2))
# 逐 hunk 打印,人工核对是否纯多图语义
hunks = []
cur = []
for l in diff:
    if l.startswith("@@"):
        if cur: hunks.append(cur)
        cur = [l]
    elif cur:
        cur.append(l)
if cur: hunks.append(cur)
print(f"{len(hunks)} hunks")
for i, h in enumerate(hunks):
    print(f"--- hunk {i+1} ({h[0]}) ---")
    body = [x for x in h[1:] if x.startswith(('+','-'))]
    # 每个 hunk 的关键词画像
    joined = " ".join(body)
    tags = []
    for kw in ["media", "Media", "ordered", "Ordered", "shape", "Shape", "tile", "capabilit", "upgrade", "sha256", "v2", "frozen"]:
        if kw in joined: tags.append(kw)
    print("tags:", sorted(set(tags)), "| lines:", len(body))
    # 打印删除行(删除行更可能暴露非增量改动)
    removed = [x[1:].strip()[:110] for x in body if x.startswith('-')]
    for r in removed[:6]:
        print("  -", r)
    if len(removed) > 6: print(f"  ... {len(removed)-6} more removed")
