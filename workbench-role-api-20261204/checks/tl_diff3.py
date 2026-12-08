import io
print('===== lifecycle x-list-transport.js (tail, lines 150-200) =====')
a=io.open(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\x-list-transport.js',encoding='utf-8').read().splitlines()
for i in range(140,len(a)): print(f'{i+1}: {a[i]}')
print()
print('===== live x-list-transport.js (tail, lines 145-202) =====')
b=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension\x-list-transport.js',encoding='utf-8').read().splitlines()
for i in range(144,len(b)): print(f'{i+1}: {b[i]}')
