p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()
old='w.Element.prototype.getClientRects=function(){return [{}];};'
new='''w.Element.prototype.getClientRects=function(){return [{}];};
  // jsdom has no innerText implementation; harness DOM is plain text, so
  // textContent is an exact stand-in for these nodes.
  Object.defineProperty(w.HTMLElement.prototype,"innerText",{
    get(){return this.textContent;},set(v){this.textContent=v;},configurable:true});'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('patched')
