p=r'target/article-cover-resume-20261201/extension/article-transport.js'
src=open(p,encoding='utf-8').read()
old='legacy_readback:true,attempt_echo:true,pending_reconcile:true'
assert src.count(old)==1, 'anchor count '+str(src.count(old))
src=src.replace(old,'legacy_readback:true,attempt_echo:true,pending_reconcile:true,crop_attribution:true')
open(p,'w',encoding='utf-8',newline='').write(src)
print('crop_attribution declared')
