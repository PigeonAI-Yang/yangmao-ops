src = open(r"browser-extension/article-transport.js", encoding="utf-8").read()
import re
for m in re.finditer(r"legacy_readback[^\n]*", src):
    print(repr(m.group(0)[:120]))
print("---poll/next---")
i = src.find("async function poll")
if i < 0: i = src.find("poll")
print(src[i:i+900])
