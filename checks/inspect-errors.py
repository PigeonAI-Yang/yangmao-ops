import re
s=open('target/article-readonly-resume-20261201/src/article_workbench.rs',encoding='utf-8').read()
# how errors made
for m in list(re.finditer(r'fn (bad|no)\b',s))[:4]:
    print(s[:m.start()].count(chr(10))+1,m.group(1))
print('uses invalid(:',len(re.findall(r'invalid\(',s)))
print('uses no(:',len(re.findall(r'\bno\(',s)))
# where is the remaining `at` error
i=s.find('plan_readonly_recheck')
seg=s[i:i+2600]
print(seg[:2600])
