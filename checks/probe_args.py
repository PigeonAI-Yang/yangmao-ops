import re
lines=open(r"J:\PigeonYang\yangmao-ops\target\article-resume-20261201\backend-source\src\main.rs",encoding="utf-8").read().splitlines()
hits=[]
for i,l in enumerate(lines,1):
    if re.search(r"env::args|--db|--port|serve\b",l) and i>180:
        hits.append((i,l.strip()[:150]))
for i,l in hits[:25]: print(i,l)
