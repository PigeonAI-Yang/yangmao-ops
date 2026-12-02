import io
s = io.open(r"J:\PigeonYang\yangmao-ops\src\task_admin.rs", encoding="utf-8").read()
lines = s.split(chr(10))
print(chr(10).join(lines[40:110]))
print("=== 1780-1870 ===")
print(chr(10).join(lines[1780:1870]))
