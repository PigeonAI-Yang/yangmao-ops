import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
i=t.find('for(let attempt=0;;attempt++){')
print(t[i-200:i+2100])
