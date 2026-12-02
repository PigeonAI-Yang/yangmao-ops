import re
bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
# compare batch3-only strings against nav-accept tree
import os
def cjk_strings(path):
    text = open(path, encoding="utf8").read()
    return sorted({s for s in re.findall(r'[>"]([^"<>\n]{6,40})[<"]', text) if re.search(r"[一-鿿]", s)})
for tree, label in [("target/cto-nav-accept-20261201/with-article/ui", "nav-accept"), ("target/cto-article-media-on-067/frontend/ui", "media-on-067-frontend")]:
    total, hit = 0, 0
    for fname in ["main.tsx","social-overview.tsx","task-admin.tsx","x-list-intake.tsx","today-progress.tsx"]:
        p = os.path.join(tree, fname)
        wp = f"ui/{fname}"
        if not (os.path.exists(p) and os.path.exists(wp)): continue
        tree_s = set(cjk_strings(p)); wt = set(cjk_strings(wp))
        only = tree_s - wt
        total += len(only)
        hit += sum(1 for s in only if s in bundle)
    print(f"{label}: tree-vs-worktree unique strings in live bundle {hit}/{total}")
