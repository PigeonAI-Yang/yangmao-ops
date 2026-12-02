import difflib, io
a = io.open("target/cto-follow-article-044/frontend-source/ui/role-work.tsx", encoding="utf-8").read().splitlines()
b = io.open("ui/role-work.tsx", encoding="utf-8").read().splitlines()
d = list(difflib.unified_diff(a, b, lineterm="", n=1))
print("diff lines:", len(d))
