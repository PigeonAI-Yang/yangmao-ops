import io
pre=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia\extension_jobs.rs'
src=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\source\src\extension_jobs.rs'
a=io.open(pre,'rb').read(); b=io.open(src,'rb').read()
print('pre len',len(a),'src len',len(b))
print('pre tail:',a[-80:])
print('src tail:',b[-80:])
# find first diff
for i,(x,y) in enumerate(zip(a,b)):
    if x!=y:
        print('first diff at byte',i,repr(a[i-40:i+40]),'VS',repr(b[i-40:i+40])); break
else:
    print('common prefix identical up to',min(len(a),len(b)))
