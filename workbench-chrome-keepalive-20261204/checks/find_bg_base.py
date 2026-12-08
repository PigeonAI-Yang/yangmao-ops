import hashlib, os
# 找所有 background.js 的历史副本及其散列,定位 shortmedia 的 base
def h(p): return hashlib.sha256(open(p,"rb").read()).hexdigest()[:12]
targets = {}
for root, dirs, files in os.walk("target"):
    if "background.js" in files:
        p = os.path.join(root, "background.js")
        targets.setdefault(h(p), []).append((p, os.path.getsize(p)))
cur_sm = h("browser-extension-shortmedia/background.js")
cur_live = h("browser-extension/background.js")
print("shortmedia bg:", cur_sm, os.path.getsize("browser-extension-shortmedia/background.js"))
print("live bg:", cur_live, os.path.getsize("browser-extension/background.js"))
print()
# 打印 11:00-15:00 时段的候选副本(多图开工前后的)
for hh, ps in sorted(targets.items()):
    times = sorted(set(os.path.getmtime(p) for p, _ in ps))
    import datetime
    ts = [datetime.datetime.fromtimestamp(t).strftime("%H:%M") for t in times[:2]]
    print(hh, ps[0][1], "bytes", len(ps), "copies", ts[0] if ts else "?", ps[0][0][:80])
