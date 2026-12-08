import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
i=t.find('const orderedUpload=upload')
print('--- evidence/budget/act/public region ---')
print(t[t.find('const ready=isOrdered'):t.find('const ready=isOrdered')+4200])
