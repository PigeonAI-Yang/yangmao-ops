import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js',encoding='utf-8').read()
lines=t.splitlines()
for i in range(0,60): print(f'{i+1}: {lines[i]}')
