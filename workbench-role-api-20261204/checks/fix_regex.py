import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js"
s = io.open(p, encoding="utf-8").read()
# 当前文件里的错误形态:字符类里每个反斜杠都被加倍
bad = "value.replace(/[.*+?^${}()|[\\\\\\]\\\\\\\\]/g,\"\\\\\\\\$&\")"
good = "value.replace(/[.*+?^${}()|[\\]\\\\]/g,\"\\\\$&\")"
print("bad count:", s.count(bad))
if bad in s:
    s = s.replace(bad, good)
    io.open(p, "w", encoding="utf-8", newline="\n").write(s)
    print("fixed")
i = s.find("escapeRegExp")
print(repr(s[i-10:i+140]))
