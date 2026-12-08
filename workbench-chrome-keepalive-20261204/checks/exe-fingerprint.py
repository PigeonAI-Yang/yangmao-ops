import re
def literals(path):
    text = open(path, encoding="utf8").read()
    # rust string literals with CJK chars, length 6-40
    out = set()
    for m in re.finditer(r'"([^"\\\n]{6,60})"', text):
        s = m.group(1)
        if re.search(r"[一-鿿]", s) and len(s) >= 6:
            out.add(s)
    return out
cov = literals("target/cto-x-coverage-20261201/source/src/extension_jobs.rs")
pac = literals("target/follow-request-pacing-20261202/src/extension_jobs.rs")
only_cov = sorted(cov - pac)
only_pac = sorted(pac - cov)
print("only-coverage literals:", only_cov[:8])
print("only-pacing literals:", only_pac[:8])
exe = open("state/runtime/workbench/yangmao-ops.exe","rb").read()
def scan(s): return exe.count(s.encode("utf8"))
print("\n--- coverage-unique in runtime ---")
for s in only_cov: print(scan(s), s[:60])
print("--- pacing-unique in runtime ---")
for s in only_pac: print(scan(s), s[:60])
