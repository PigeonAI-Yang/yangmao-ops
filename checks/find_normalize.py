import io, re
found = []
for path in [r"J:\PigeonYang\pyaireader\scripts\x_executor_publish.py", r"J:\PigeonYang\pyaireader\scripts\x_firefox_read_post.py", r"J:\PigeonYang\pyaireader\scripts\post_lane.py"]:
    try:
        s = io.open(path, encoding="utf-8").read()
    except Exception:
        continue
    for m in re.finditer(r"def normalize\(.*?\n(?:.*\n){0,8}", s):
        print(path)
        print(m.group(0)[:400])
        print("---")
# also check import origin in firefox executor
s2 = io.open(r"J:\PigeonYang\pyaireader\scripts\x_executor_firefox.py", encoding="utf-8").read()
i = s2.find("normalize")
print("import context:", repr(s2[max(0,i-400):i+100]))
