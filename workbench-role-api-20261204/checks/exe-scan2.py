def scan(path, needles):
    data = open(path, "rb").read()
    return {n: data.count(n.encode()) for n in needles}
needles = [
    "article_dispatch_precedes",   # pacing-tree-only feature
    "auto_reconcile",              # coverage-tree-only feature
    "browser_extension_reconcile_retries",
    "article_precedes_short",
]
for name, p in [("runtime-CB32", "state/runtime/workbench/yangmao-ops.exe"), ("2EE1D4C1-coverage", "target/cto-x-coverage-20261201/build/release/yangmao-ops.exe")]:
    print(name, scan(p, needles))
