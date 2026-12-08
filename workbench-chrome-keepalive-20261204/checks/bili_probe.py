import io
for f in ('bilibili-transport.js','RUST-HANDOFF.md','README.md'):
    print('='*10,f)
    print(io.open(r'J:\PigeonYang\yangmao-ops\browser-extension-bilibili\\'+f,encoding='utf-8').read()[:1800])
    print()
