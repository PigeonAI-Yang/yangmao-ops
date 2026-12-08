import re
def literals_all(path):
    text = open(path, encoding="utf8").read()
    out = set()
    for m in re.finditer(r'"([^"\\\n]{10,70})"', text):
        s = m.group(1)
        if re.search(r"[a-zA-Z]{4}", s):
            out.add(s)
    return out
exe = open("state/runtime/workbench/yangmao-ops.exe","rb").read()
for fname in ["article_transport.rs"]:
    a = literals_all(f"target/cto-article-media-on-067/source/src/{fname}")
    b = literals_all(f"target/cto-ordered-on-067/source/src/{fname}")
    only_a, only_b = sorted(a - b), sorted(b - a)
    print(f"== {fname}: A-only {len(only_a)} B-only {len(only_b)}")
    for s in only_a[:8]: print("  A(media-on-067)-only:", exe.count(s.encode("utf8")), s[:60])
    for s in only_b[:8]: print("  B(ordered-on-067)-only:", exe.count(s.encode("utf8")), s[:60])
