lines=open('ui/role-work.tsx',encoding='utf-8').read().splitlines()
# find the plan legacy readback button render region
import re
s=open('ui/role-work.tsx',encoding='utf-8').read()
i=s.find('planLegacyReadback')
while i>=0:
    line=s[:i].count(chr(10))+1
    print('mention line',line)
    i=s.find('planLegacyReadback',i+1)
