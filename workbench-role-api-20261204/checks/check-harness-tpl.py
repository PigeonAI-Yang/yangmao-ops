p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()

# parametrize account in buildDom + scenario
s=s.replace('function buildDom(stage){','function buildDom(stage,acct){')
s=s.replace('羊毛团 @ymtuanlive','羊毛团 @${acct||"ymtuanlive"}')
s=s.replace('href="https://x.com/ymtuanlive"','href="https://x.com/${acct||"ymtuanlive"}"')
# careful: template literal needed — switch the JSDOM string is already a template literal? check
print('template check:', '`' in s[:1200])
