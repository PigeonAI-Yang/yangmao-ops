p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()
s=s.replace('pretendToBeVisual:true','pretendToBeVisual:true,runScripts:"outside-only"')
open(p,'w',encoding='utf-8').write(s)
print('patched')
