import difflib, io
a = io.open("target/cto-follow-article-044/frontend-source/ui/role-work.tsx", encoding="utf-8").read().splitlines()
b = io.open("ui/role-work.tsx", encoding="utf-8").read().splitlines()
for line in difflib.unified_diff(a, b, fromfile="frontend-source", tofile="repo-ui", lineterm="", n=2):
    print(line)
