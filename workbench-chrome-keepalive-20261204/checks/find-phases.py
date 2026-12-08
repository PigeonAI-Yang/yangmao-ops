import re
for f in ['target/article-readonly-resume-20261201/src/article_workbench.rs','target/article-readonly-resume-20261201/src/browser_work.rs']:
    try: s=open(f,encoding='utf-8').read()
    except: continue
    print('==',f)
    for m in re.finditer(r'"(ready_for_\w+|legacy_\w+|preview\w*|awaiting_\w+)"',s):
        line=s[:m.start()].count(chr(10))+1
        print(line,m.group(1))
