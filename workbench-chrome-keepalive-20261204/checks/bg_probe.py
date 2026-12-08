import io
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js',encoding='utf-8').read()
i=t.find('sourceMedia')
print(repr(t[i-60:i+220]))
print('crlf count:',t.count(chr(13)+chr(10)),'lf count:',t.count(chr(10)))
