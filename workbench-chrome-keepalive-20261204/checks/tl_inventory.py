import io,os,re
base=r'J:\PigeonYang\yangmao-ops\browser-extension'
for f in sorted(os.listdir(base)):
    if not f.endswith('.js'): continue
    t=io.open(os.path.join(base,f),encoding='utf-8').read()
    creates=len(re.findall(r'chrome\.tabs\.create',t))
    winCreates=len(re.findall(r'chrome\.windows\.create',t))
    removes=len(re.findall(r'chrome\.tabs\.remove',t))
    updates=len(re.findall(r'chrome\.tabs\.update',t))
    print(f'{f}: tabs.create={creates} windows.create={winCreates} tabs.remove={removes} tabs.update={updates}')
