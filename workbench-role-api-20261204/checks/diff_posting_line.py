import hashlib, difflib
def h(p): return hashlib.sha256(open(p, "rb").read()).hexdigest()[:16]
# 我的 src/ 与 follow-home(59A9EF07 血缘)逐文件对比,找出发帖线增量分布
base_dir = "target/follow-home-recovery-45692e71-candidate/backend-source/src"
cur_dir = "src"
import os
for f in sorted(os.listdir(cur_dir)):
    p1, p2 = os.path.join(cur_dir, f), os.path.join(base_dir, f)
    if not os.path.isfile(p1): continue
    a = h(p1); b = h(p2) if os.path.exists(p2) else None
    if a != b:
        size1 = os.path.getsize(p1)
        size2 = os.path.getsize(p2) if os.path.exists(p2) else 0
        print(f"{f}: mine={a} base={b} ({size1} vs {size2} bytes)")
