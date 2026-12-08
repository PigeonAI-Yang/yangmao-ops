import io, re
s = io.open(r"J:\PigeonYang\pyaireader\scripts\x_executor_publish.py", encoding="utf-8").read()
idx = s.find("TIMELINE_POSTS_JS")
while idx >= 0:
    print("hit at", idx)
    idx = s.find("TIMELINE_POSTS_JS", idx + 1)
m = re.search(r'TIMELINE_POSTS_JS\s*=\s*r?"""(.*?)"""', s, re.S)
if m:
    print(m.group(1)[:2600])
else:
    i2 = s.find("TIMELINE_POSTS_JS =")
    print(repr(s[i2:i2+2400]) if i2 >= 0 else "no assignment in publish")
