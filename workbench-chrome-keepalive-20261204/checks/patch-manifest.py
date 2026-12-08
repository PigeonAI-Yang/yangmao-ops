# manifest 升 0.3.69
p = 'target/posting-batch-20261202/extension/manifest.json'
m = open(p, encoding='utf-8').read()
assert '"version": "0.3.68"' in m
m = m.replace('"version": "0.3.68"', '"version": "0.3.69"', 1)
open(p,'w',encoding='utf-8',newline='\n').write(m)
print('manifest 0.3.69')
