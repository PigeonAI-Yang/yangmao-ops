import hashlib, os
files = {
    "batch3-social-src": "target/batch3-social-src/ui/role-work.tsx",
    "media-on-067-frontend": "target/cto-article-media-on-067/frontend/ui/role-work.tsx",
    "nav-accept": "target/cto-nav-accept-20261201/with-article/ui/role-work.tsx",
    "recheck-patch": "target/ui-recheck-patch/role-work.tsx",
    "narrow-uifix-src": "target/narrow-uifix-src/ui/role-work.tsx",
    "nav-batch2": "target/nav-batch2-src/ui/role-work.tsx",
    "worktree": "ui/role-work.tsx",
}
for name, p in files.items():
    if os.path.exists(p):
        h = hashlib.sha256(open(p,"rb").read()).hexdigest()[:16]
        print(h, os.path.getsize(p), name)
# pairwise equality of the 88477s
import itertools
big = {n: p for n, p in files.items() if os.path.exists(p) and os.path.getsize(p) == 88477}
keys = list(big)
for a, b in itertools.combinations(keys, 2):
    same = open(big[a],"rb").read() == open(big[b],"rb").read()
    print(f"{a} == {b}: {same}")
