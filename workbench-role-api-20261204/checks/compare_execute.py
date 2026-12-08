import io
cand = io.open("browser-extension-shortmedia/background.js", encoding="utf-8").read().splitlines()
live = io.open("browser-extension/background.js", encoding="utf-8").read().splitlines()
# compare lines 811-966 of candidate (execute opening) with corresponding live region
# locate execute start in live
def find(lines, needle):
    for i,l in enumerate(lines):
        if needle in l: return i
    return -1
cs = find(cand, "async function execute(message,workbench")
ls = find(live, "async function execute(message,workbench")
print("candidate execute at", cs+1, "live at", ls+1)
same = 0; diff = 0
offset_pairs = []
for k in range(150):
    a = cand[cs+k] if cs+k < len(cand) else None
    b = live[ls+k] if ls+k < len(live) else None
    if a == b: same += 1
    else:
        diff += 1
        if diff <= 20: offset_pairs.append((k+1, a, b))
print("same:", same, "diff:", diff)
for k,a,b in offset_pairs:
    print("line +%d\n  cand: %s\n  live: %s" % (k, (a or "")[:130], (b or "")[:130]))
