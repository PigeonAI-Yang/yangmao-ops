import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\x-list-transport.js',encoding='utf-8').read()
i=t.find('let settledClose = false;')
print(t[i:i+2100])
