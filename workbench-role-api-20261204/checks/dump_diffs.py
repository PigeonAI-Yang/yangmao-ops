import difflib, io

for name in ["extension_jobs.rs", "manual_x.rs"]:
    a = io.open("target/cto-follow-article-044/backend-source/src/" + name, encoding="utf-8").read().splitlines()
    b = io.open("src/" + name, encoding="utf-8").read().splitlines()
    out = io.open("checks/baseline_vs_mine_%s.diff" % name.replace(".rs",""), "w", encoding="utf-8", newline="\n")
    for line in difflib.unified_diff(a, b, fromfile="baseline/"+name, tofile="mine/"+name, lineterm="", n=3):
        out.write(line + "\n")
    out.close()
    print("written diff for", name)
