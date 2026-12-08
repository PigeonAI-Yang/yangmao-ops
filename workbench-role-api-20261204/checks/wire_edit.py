import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
old='listTransport = YangmaoListTransport.create({engine,pairingToken,stops,inspect,waiting,reloading:()=>reloading});'
new='listTransport = YangmaoListTransport.create({engine,pairingToken,stops,inspect,waiting,reloading:()=>reloading,tabLedger});'
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('create wiring ok')
