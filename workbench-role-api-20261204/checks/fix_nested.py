p=r'checks/pending-reconcile-check.cjs'
src=open(p,encoding='utf-8').read()
old='''function nestedDom(){
  const dom=editorDom({});
  dom.window.document.getElementById("cropHost").innerHTML=nestedCropDialogHtml(true);
  return dom;
}'''
new='''function nestedDom(){
  const dom=editorDom({});
  dom.window.document.getElementById("cropHost").innerHTML=nestedCropDialogHtml(true);
  for(const img of dom.window.document.querySelectorAll(".cropimg")){
    Object.defineProperty(img,"complete",{value:true,configurable:true});
    Object.defineProperty(img,"naturalWidth",{value:800,configurable:true});
  }
  return dom;
}'''
assert src.count(old)==1
src=src.replace(old,new)
open(p,'w',encoding='utf-8',newline='').write(src)
print('fixed')
