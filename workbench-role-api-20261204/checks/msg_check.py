import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js',encoding='utf-8').read()
i=t.find('tab-ledger"')
print(t[i-100:i+900])
