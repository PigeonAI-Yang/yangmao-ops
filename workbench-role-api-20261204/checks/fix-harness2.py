p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()
s=s.replace('const w=dom.window;\n  // jsdom lacks layout','const w=dom.window;\n  Object.defineProperty(w.document,"readyState",{get:()=>"complete"});\n  // jsdom lacks layout')
open(p,'w',encoding='utf-8').write(s)
print('patched')
