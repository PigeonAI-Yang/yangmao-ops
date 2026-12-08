import io
p = r"J:\PigeonYang\yangmao-ops\checks\mount-wait-check.cjs"
s = io.open(p, encoding="utf-8").read()
a1 = 'return v.reason === "composer_mount_stalled" && r.calls() === 15; // stable>=8 需要 8+7=15 轮?验证实际'
b1 = 'return v.reason === "composer_mount_stalled" && r.calls() === 9; // stable 从第2轮起计,第9轮达8'
assert s.count(a1) == 1, "a1"
s = s.replace(a1, b1)
a2 = 'return v.reason === "composer_mount_stalled" && r.calls() > 15;'
b2 = 'return v.reason === "composer_mount_stalled" && r.calls() === 13; // 第5轮签名变 y 重计,第13轮稳定达8'
assert s.count(a2) == 1, "a2"
s = s.replace(a2, b2)
io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("fixed")
