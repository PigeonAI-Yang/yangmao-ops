import re
bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
# extract many CJK strings from batch3 ui files NOT present in worktree ui files -> batch3-only feature strings
import os
def cjk_strings(path):
    text = open(path, encoding="utf8").read()
    return sorted({s for s in re.findall(r'[>"]([^"<>\n]{6,40})[<"]', text) if re.search(r"[一-鿿]", s) and " " not in s[:2]})
diff_report = {}
for fname in ["main.tsx","social-overview.tsx","task-admin.tsx","x-list-intake.tsx","page-fit.tsx","today-progress.tsx"]:
    b3p = f"target/batch3-social-src/ui/{fname}"
    wtp = f"ui/{fname}"
    if not (os.path.exists(b3p) and os.path.exists(wtp)): continue
    b3 = set(cjk_strings(b3p)); wt = set(cjk_strings(wtp))
    only = sorted(b3 - wt)
    if not only: continue
    hits = sum(1 for s in only if s in bundle)
    diff_report[fname] = (hits, len(only), only[:4])
for f, (h, n, sample) in diff_report.items():
    print(f"{f}: batch3-only strings in live bundle {h}/{n} | {sample}")
