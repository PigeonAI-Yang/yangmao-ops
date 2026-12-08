import io
pre=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\pre-multimedia\extension_jobs.rs'
src=r'J:\PigeonYang\yangmao-ops\target\cto-slots-release-20261130-1220\source\src\extension_jobs.rs'
for label,p in (('pre',pre),('src',src)):
    t=io.open(p,encoding='utf-8').read()
    print(label,'paren balance:',t.count('(')-t.count(')'),'bracket:',t.count('[')-t.count(']'),'brace:',t.count('{')-t.count('}'))
# show exact region in both
for label,p in (('pre',pre),('src',src)):
    lines=io.open(p,encoding='utf-8').read().splitlines()
    for i,l in enumerate(lines):
        if 'map_or(true,|current|current' in l and 'hold' in ''.join(lines[max(0,i-3):i+1]):
            print(label,f'line {i+1}: {l.strip()[:160]}')
