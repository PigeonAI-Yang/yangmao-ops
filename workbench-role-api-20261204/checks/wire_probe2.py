import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js',encoding='utf-8').read()
for line in t.splitlines():
    if 'rticle' in line and ('ransport' in line or 'import' in line):
        print(line[:180])
i=t.find('listTransport =')
print('---')
print(t[i:i+700])
