# 我的 src/extension_jobs.rs vs follow-home 基线:增量的形状
import difflib
mine = open("src/extension_jobs.rs", encoding="utf-8").read().splitlines()
base = open("target/follow-home-recovery-45692e71-candidate/backend-source/src/extension_jobs.rs", encoding="utf-8").read().splitlines()
diff = list(difflib.unified_diff(base, mine, "baseline-3d2f", "mine-multimedia", lineterm="", n=1))
plus = sum(1 for l in diff if l.startswith("+") and not l.startswith("+++"))
minus = sum(1 for l in diff if l.startswith("-") and not l.startswith("---"))
hunks = sum(1 for l in diff if l.startswith("@@"))
print(f"mine {len(mine)} lines, base {len(base)} lines | +{plus} -{minus} in {hunks} hunks")
# 检查:差异是否全部是多图增量?抽看非多图语义的删除行
nonmedia_removed = []
for l in diff:
    if l.startswith("-") and not l.startswith("---"):
        txt = l[1:]
        if txt.strip() and not any(k in txt for k in ["media", "Media", "ordered", "Ordered", "shape", "Shape", "tile", "intent_ids"]):
            nonmedia_removed.append(txt[:100])
print("non-media removed lines (potential baseline drift):")
for r in nonmedia_removed[:20]:
    print("  ", r)
print("total:", len(nonmedia_removed))
