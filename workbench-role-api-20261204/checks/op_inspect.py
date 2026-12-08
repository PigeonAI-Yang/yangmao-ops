import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\ordered-proof.js'
b=io.open(p,'rb').read()
print('len',len(b),'head:',b[:60])
print('tail:',b[-260:])
t=io.open(p,encoding='utf-8').read()
print('lines:',t.count(chr(10)))
print('module.exports count:',t.count('module.exports'))
print('globalThis count:',t.count('globalThis'))
# show export region
idx=t.find('module.exports')
print('--- export region ---')
print(t[max(0,idx-200):idx+400] if idx>=0 else 'NO module.exports FOUND')
