import io
live = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension\background.js", encoding="utf-8").read()
tabs = io.open(r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js", encoding="utf-8").read()
# extract inspect() function block from each (from "async function inspect" to the next top-level "async function" or "const " at col 0 after it)
def extract(src, start_marker, end_markers):
    i = src.index(start_marker)
    j = len(src)
    for m in end_markers:
        k = src.find(m, i + len(start_marker))
        if k != -1 and src[k-1] == "\n":
            j = min(j, k)
    return src[i:j]
li = extract(live, "async function inspect(phase, expected)", ["\nasync function", "\nconst "])
ti = extract(tabs, "async function inspect(phase, expected)", ["\nasync function", "\nconst "])
print("live inspect len:", len(li), "tabs inspect len:", len(ti))
print("identical:", li == ti)
if li != ti:
    import difflib
    diff = list(difflib.unified_diff(li.splitlines(), ti.splitlines(), lineterm="", n=1))
    print("diff lines:", len(diff))
    print("\n".join(diff[:120]))
