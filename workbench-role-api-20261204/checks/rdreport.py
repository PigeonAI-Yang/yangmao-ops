lines=open(r'target/article-cover-resume-20261201/backend-source/src/article_transport.rs',encoding='utf-8').read().splitlines()
start=None
for i,l in enumerate(lines):
    if '"report"' in l and start is None: start=i
if start is not None:
    for i in range(start, min(start+70,len(lines))):
        print(i+1, lines[i][:150])
