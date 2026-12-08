import io
print('===== lifecycle x-list-transport.js lines 1-90 =====')
a=io.open(r'J:\PigeonYang\yangmao-ops\target\cto-browser-tab-lifecycle-20261130\x-list-transport.js',encoding='utf-8').read().splitlines()
for i in range(0,90): print(f'{i+1}: {a[i]}')
