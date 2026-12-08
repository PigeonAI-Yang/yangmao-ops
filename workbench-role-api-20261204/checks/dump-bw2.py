lines=open('target/article-readonly-resume-20261201/src/browser_work.rs',encoding='utf-8').read().splitlines()
# find wb builder region around phase strings
import re
s=open('target/article-readonly-resume-20261201/src/browser_work.rs',encoding='utf-8').read()
i=s.find('"awaiting_private_preview"')
start=max(0,s.rfind('fn ',0,i-1500))
print(s[i-2600:i+1500])
