import io
s=io.open(r'J:\PigeonYang\yangmao-ops\checks\title-preview-check.cjs',encoding='utf-8').read()
s=s.replace('target/article-title-preview-20261201/articles.js','browser-extension/articles.js')
s=s.replace('// Preview-scene title-location verification','// CONTROL RUN against unfixed live version — expected failures at cases 2/3')
io.open(r'J:\PigeonYang\yangmao-ops\checks\title-control-check.cjs','w',encoding='utf-8').write(s)
print('control written')
