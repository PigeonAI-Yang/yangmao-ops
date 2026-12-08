path = "ui/short-reconcile.tsx"
src = open(path, encoding="utf8").read()

# 1. add import-free helper usage: jsonRequest exists in operations.tsx; check current imports
print("current imports line:", src.splitlines()[0])
print("has jsonRequest:", "jsonRequest" in src)
