import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js',encoding='utf-8').read()
# full review of the execute tab lifecycle region
i=t.find('const windowId=await pickWindow(workbench);')
print(t[i:i+2400])
