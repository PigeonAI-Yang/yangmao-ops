p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()
old='''      const result=w.eval(code);
      return [{result,frameId:0,documentId:"0123456789abcdef0123456789abcdef"}];'''
new='''      let result;
      try{ result=w.eval(code); }
      catch(e){
        if(!globalThis.__stackPrinted){globalThis.__stackPrinted=true;console.error("PAGE THREW:",e.stack);}
        throw e;
      }
      return [{result,frameId:0,documentId:"0123456789abcdef0123456789abcdef"}];'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('patched')
