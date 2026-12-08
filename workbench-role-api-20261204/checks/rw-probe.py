rw = open("ui/role-work.tsx", encoding="utf8").read()
for s in ["全部展开","全部收起","核对正文差异","授权只读续核","pagefit-item"]:
    print(s in rw, "worktree role-work:", s)
