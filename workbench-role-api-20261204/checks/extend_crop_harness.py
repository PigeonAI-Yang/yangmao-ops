p=r'checks/pending-reconcile-check.cjs'
src=open(p,encoding='utf-8').read()

# nested shell variant for the dialog html
old='''function cropDialogHtml(withImg){
  return `<div role="dialog" aria-label="Media"><button data-testid="applyButton" aria-label="Apply">Apply</button>${withImg?'<img src="blob:https://x.com/crop-1" class="cropimg">':""}</div>`;
}'''
new='''function cropDialogHtml(withImg){
  return `<div role="dialog" aria-label="Media"><button data-testid="applyButton" aria-label="Apply">Apply</button>${withImg?'<img src="blob:https://x.com/crop-1" class="cropimg">':""}</div>`;
}
function nestedCropDialogHtml(withImg){
  // X wraps the crop modal in an outer shell dialog; the Apply control and the
  // blob crop image live in the inner one.
  return `<div role="dialog" aria-label="Shell"><div role="dialog" aria-label="Media"><button data-testid="applyButton" aria-label="Apply">Apply</button>${withImg?'<img src="blob:https://x.com/crop-1" class="cropimg">':""}</div></div>`;
}'''
assert src.count(old)==1
src=src.replace(old,new)

# point FILE at the crop-attribution candidate
old_file='const FILE="J:/PigeonYang/yangmao-ops/target/article-pending-reconcile-20261201/extension/articles.js";'
new_file='const FILE="J:/PigeonYang/yangmao-ops/target/article-crop-attribution-20261201/extension/articles.js";'
assert src.count(old_file)==1
src=src.replace(old_file,new_file)

# read-observation checks for nested shells + crop_diag on unconfirmed
anchor='''{
  const r=runPage(editorDom({}),inputFor("read"));
  ck("R3 empty slot: no crop, zero dialogs",r.cover_crop_open===false&&r.dialogs_open===0,JSON.stringify({c:r.cover_crop_open,d:r.dialogs_open}));
}'''
extra='''{
  const r=runPage(editorDom({}),inputFor("read"));
  ck("R3 empty slot: no crop, zero dialogs",r.cover_crop_open===false&&r.dialogs_open===0,JSON.stringify({c:r.cover_crop_open,d:r.dialogs_open}));
}
// crop_cover direct: nested shell is now attributable (2 visible dialogs, apply+img in the inner one)
function nestedDom(){
  const dom=editorDom({});
  dom.window.document.getElementById("cropHost").innerHTML=nestedCropDialogHtml(true);
  return dom;
}
{
  const dom=nestedDom();
  // simulate ownership of this upload session
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  // first pass: plant the input_sent ownership marker via a cover_file cycle is complex;
  // instead verify the recognition branch shape: without ownership -> crop_not_owned (guard precedes attribution)
  const r0=fn(inp);
  ck("N1 nested dialog without ownership refuses",r0.status==="crop_not_owned",r0.status);
  // now set the ownership marker exactly as the page does after input_sent
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  let clicked=false;
  const applyBtn=dom.window.document.querySelector('button[data-testid="applyButton"]');
  applyBtn.click=()=>{clicked=true};
  const r1=fn(inp);
  ck("N2 nested shell: apply recognized and clicked",r1.status==="dispatched"&&clicked===true,r1.status);
  ck("N3 nested shell detection despite 2 visible dialogs",dom.window.document.querySelectorAll('[role="dialog"]').length===2);
}
// crop_unconfirmed carries diag evidence
{
  const dom=nestedDom();
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  // break the crop image: wrong src kind
  const img=dom.window.document.querySelector(".cropimg");
  img.setAttribute("src","https://x.com/not-a-blob");
  const r=fn(inp);
  ck("N4 unrecognized crop reports crop_unconfirmed",r.status==="crop_unconfirmed",r.status);
  ck("N5 crop_diag present with counts",r.crop_diag&&r.crop_diag.dialogs===2&&r.crop_diag.appliers===1&&r.crop_diag.crop_images===0,JSON.stringify(r.crop_diag));
  ck("N6 crop_unconfirmed carries page_state",!!r.page_state);
}
// flat single dialog still works (regression)
{
  const dom=editorDom({crop:true,cropImg:true});
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  let clicked=false;
  dom.window.document.querySelector('button[data-testid="applyButton"]').click=()=>{clicked=true};
  const r=fn(inp);
  ck("N7 flat dialog still dispatched",r.status==="dispatched"&&clicked,r.status);
}
// ambiguity: two appliers document-wide never clicks
{
  const dom=nestedDom();
  const host=dom.window.document.getElementById("cropHost");
  host.innerHTML+=nestedCropDialogHtml(true);
  const ctx=makePageContext(dom.window);
  const fn=vm.runInContext("("+pageSrc+")",ctx);
  const inp=inputFor("crop_cover");
  ctx.globalThis.ymtArticleAction={kind:"cover",stage:"input_sent",operation:inp.operation,url:inp.url};
  let clicks=0;
  for(const b of dom.window.document.querySelectorAll('button[data-testid="applyButton"]'))b.click=()=>{clicks++};
  const r=fn(inp);
  ck("N8 ambiguous appliers never click",r.status==="crop_unconfirmed"&&clicks===0,r.status+" clicks="+clicks);
}'''
assert src.count(anchor)==1
src=src.replace(anchor,extra)

open(p,'w',encoding='utf-8',newline='').write(src)
print('crop cases added')
