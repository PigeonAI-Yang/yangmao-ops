import re
def literals(path):
    text = open(path, encoding="utf8").read()
    out = set()
    for m in re.finditer(r'"([^"\\\n]{8,60})"', text):
        s = m.group(1)
        if re.search(r"[一-鿿]", s):
            out.add(s)
    return out
exe = open("state/runtime/workbench/yangmao-ops.exe","rb").read()
for fname in ["article_transport.rs", "article_workbench.rs"]:
    a = literals(f"target/cto-article-media-on-067/source/src/{fname}")
    b = literals(f"target/cto-ordered-on-067/source/src/{fname}")
    only_a, only_b = sorted(a - b), sorted(b - a)
    print(f"== {fname}: unique-to-media-on-067 = {len(only_a)}, unique-to-ordered-on-067 = {len(only_b)}")
    for s in only_a[:6]: print("  A-only:", exe.count(s.encode("utf8")), s[:50])
    for s in only_b[:6]: print("  B-only:", exe.count(s.encode("utf8")), s[:50])
