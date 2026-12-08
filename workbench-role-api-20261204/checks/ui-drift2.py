bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
tests = [
  ("关注采样节奏", "pacing panel"),
  ("核对正文差异", "diff-check button"),
  ("授权只读续核", "readonly recheck"),
  ("pagefit-item", "pagefit blocks"),
  ("全文 · 展开", "collapse long text"),
  ("全部展开", "expand all"),
]
for s, label in tests:
    print(s in bundle, label, "|", s)
# does worktree task-admin.tsx have pacing panel?
ta = open("ui/task-admin.tsx", encoding="utf8").read()
print("worktree task-admin has pacing:", "关注采样节奏" in ta)
