import re
def scan(path, needles):
    data = open(path, "rb").read()
    found = {}
    for n in needles:
        b = n.encode()
        found[n] = data.count(b)
    return len(data), found
needles = [
    "x_thread_transport_runs",     # thread transport (should NOT be in production)
    "article_readonly_rechecks",   # article readonly recheck (in 2EE1D4C1)
    "ordered_media",               # multi-image
    "relationship_follow_pacing",  # pacing fix?
    "expired_after_claim",
    "writeoff",
]
for name, p in [("runtime", "state/runtime/workbench/yangmao-ops.exe"), ("2EE1D4C1", "target/cto-x-coverage-20261201/build/release/yangmao-ops.exe")]:
    size, found = scan(p, needles)
    print(name, "size:", size)
    for k, v in found.items(): print("  ", k, "count:", v)
