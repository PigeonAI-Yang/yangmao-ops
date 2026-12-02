import re
src=open(r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js",encoding="utf-8").read()
lines=src.split("\n")
# page body = lines 28..427 (1-based)
body=lines[27:427]
for i,l in enumerate(body):
    if re.search(r'\bfail\(',l) or re.search(r'\bpause\(',l) or re.search(r'\bguard\(',l) or re.search(r'\bbase64\(',l):
        print(i+28, l.strip()[:100])
