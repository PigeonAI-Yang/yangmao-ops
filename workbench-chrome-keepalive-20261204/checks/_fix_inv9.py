# -*- coding: utf-8 -*-
import io, hashlib, json

base = r"J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia"
path = base + r"\extension_jobs.rs"
t = io.open(path, encoding="utf-8").read()
log = json.load(open(base + r"\inversion-log.json", encoding="utf-8"))

bad = """(if p["media"]["id"].is_string(){r["image_count"]==1&&r["image_loaded"]==true}else{r["image_count"]==0}) &&
                    status_url                    }) &&
                    status_url(r"""
good = """                    (if p["media"]["id"].is_string(){r["image_count"]==1&&r["image_loaded"]==true}else{r["image_count"]==0}) &&
                    status_url(r"""
n = t.count(bad)
if n != 1:
    raise SystemExit(f"FATAL: garbled segment found {n} times")
t = t.replace(bad, good, 1)
log.append({"segment": "9b finish 段拼接瑕疵修复", "removed_sha256": hashlib.sha256(bad.encode()).hexdigest(),
            "restored_sha256": hashlib.sha256(good.encode()).hexdigest(),
            "removed_len": len(bad), "restored_len": len(good)})
io.open(path, "w", encoding="utf-8", newline="").write(t)
with open(base + r"\inversion-log.json", "w", encoding="utf-8") as f:
    json.dump(log, f, ensure_ascii=False, indent=1)

bal = 0
for ch in t:
    if ch == "{": bal += 1
    elif ch == "}": bal -= 1
print("brace balance now:", bal)
print("lines:", t.count(chr(10)))
