p=r'target/article-readonly-resume-20261201/browser-extension/articles.js'
s=open(p,encoding='utf-8').read()

# 1) mediaReady helper next to assertExpected
old_assert='''  function assertExpected(obs,material) {
    if(obs.title!==material.title||!blocksEquivalent(obs.blocks,material.blocks))fail("article_text_not_equal");
  }'''
new_assert='''  function assertExpected(obs,material) {
    if(obs.title!==material.title||!blocksEquivalent(obs.blocks,material.blocks))fail("article_text_not_equal");
  }
  // 媒体就绪门:X 的预览/重开页用 <img> 渲染封面与正文图,图片本体异步
  // 加载。元素已上树不等于字节载完——img.complete/naturalWidth 未就位时
  // knownId 拿不到媒体 ID,若此刻把观察交给服务端,verify_editor 必然以
  // 「原稿封面缺失或身份未核齐」拒收(旧实现先例:
  // scripts--x_article_publish.py.retired:826-837 对每张媒体 scroll+wait
  // 最多 20 秒才确认)。页面注入读本身不能等,所以读取如实报告元素状态,
  // 由模块 runner 的有界等待按材料审定格局裁决"够了没有":
  // 材料有封面就必须读到一张已加载且有媒体 ID 的封面图;材料无封面,
  // 观察到的 cover 为 null 才齐备(若出现封面图那本身就是正文外差异,
  // 交给服务端核验,不在门里判死);正文图按审定数量逐张要 loaded+id。
  // 元素数量差异不等:img 元素随正文同步渲染,缺元素是真实差异不是竞态,
  // 等待无意义,直接视为就绪让服务端核验把差异落成正式回执。
  function mediaReady(obs,material){
    if(!obs||!material)return false;
    const needCover=typeof material.cover?.id==="string"&&material.cover.id.length>0;
    if(needCover&&!(obs.cover&&obs.cover.loaded&&typeof obs.cover.id==="string"&&obs.cover.id))return false;
    if(!needCover&&obs.cover)return false;
    const want=Array.isArray(material.images)?material.images.length:0;
    const got=Array.isArray(obs.images)?obs.images:[];
    if(got.length!==want)return true;
    return got.every(img=>img&&img.loaded&&typeof img.id==="string"&&img.id);
  }'''
assert old_assert in s
s=s.replace(old_assert,new_assert,1)

# 2) tighten the module flow wait predicate for preview/reopened scenes
old_wait='''      const r=await runner(tabId,{...input,url,scene},adapter)
        .wait(v=>v.status==="observed"&&v.documentId!==oldDocument,null,true);'''
new_wait='''      const r=await runner(tabId,{...input,url,scene},adapter)
        .wait(v=>v.status==="observed"&&mediaReady(v.observed,input.material)&&v.documentId!==oldDocument,null,true);'''
assert old_wait in s
s=s.replace(old_wait,new_wait,1)
open(p,'w',encoding='utf-8').write(s)
print('articles.js patched')
