import io,hashlib
t=io.open(r'J:\PigeonYang\yangmao-ops\browser-extension\background.js',encoding='utf-8').read()
print('live SHA256',hashlib.sha256(t.encode()).hexdigest().upper())
lines=t.splitlines()
print('lines',len(lines))
# key regions
i=t.find('return finish("confirmed",publicPost);')
print('--- confirmed tail ---')
print(t[max(0,i-1500):i+700])
