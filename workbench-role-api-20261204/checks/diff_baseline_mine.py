import difflib, io

for name in ["extension_jobs.rs", "manual_x.rs"]:
    a = io.open("target/cto-follow-article-044/backend-source/src/" + name, encoding="utf-8").read().splitlines()
    b = io.open("src/" + name, encoding="utf-8").read().splitlines()
    diff = list(difflib.unified_diff(a, b, lineterm="", n=2))
    hunks = [l for l in diff if l.startswith("@@")]
    adds = sum(1 for l in diff if l.startswith("+") and not l.startswith("+++"))
    dels = sum(1 for l in diff if l.startswith("-") and not l.startswith("---"))
    print("%s: %d hunks, +%d/-%d" % (name, len(hunks), adds, dels))
    for h in hunks:
        print("  ", h)
