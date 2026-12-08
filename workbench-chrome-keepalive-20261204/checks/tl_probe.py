import io
def rd(p): return io.open(p,encoding='utf-8').read()
lc=rd(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\background.js')
live=rd(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js')
print('lifecycle bg len',len(lc),'lines',lc.count(chr(10))+1)
print('live 0.3.29 bg len',len(live),'lines',live.count(chr(10))+1)
# find lifecycle-specific keywords in 0.3.24.4
import re
keys=['close','release','retain','occlusion','managed','same document','document_id','ownership','orphan','cleanup','sweep']
for k in keys:
    a=lc.lower().count(k.lower()); b=live.lower().count(k.lower())
    print(f'{k}: lifecycle {a} vs live {b}')
