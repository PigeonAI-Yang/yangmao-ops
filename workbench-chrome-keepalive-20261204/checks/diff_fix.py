import difflib
a = open("browser-extension/article-transport.js", encoding="utf-8").read().splitlines()
b = open("target/legacy-readback-tabfix-20261130/article-transport.js", encoding="utf-8").read().splitlines()
diff = list(difflib.unified_diff(a, b, "live", "fixed", lineterm="", n=0))
plus = sum(1 for l in diff if l.startswith("+") and not l.startswith("+++"))
minus = sum(1 for l in diff if l.startswith("-") and not l.startswith("---"))
hunks = sum(1 for l in diff if l.startswith("@@"))
print(f"diff: +{plus} -{minus} in {hunks} hunks | live {len(a)} lines, fixed {len(b)} lines")
