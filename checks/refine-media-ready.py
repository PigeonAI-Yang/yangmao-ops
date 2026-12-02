p=r'target/article-readonly-resume-20261201/browser-extension/articles.js'
s=open(p,encoding='utf-8').read()
old_start=s.find('  // 媒体就绪门:')
old_end=s.find('\n  }\n',s.find('  function mediaReady(',old_start))+5
old=s[old_start:old_end]
new='''  // 媒体就绪门:X 的预览/重开页用 <img> 渲染封面与正文图,图片本体异步
  // 加载。元素已上树不等于字节载完——img.complete/naturalWidth 未就位时
  // knownId 拿不到媒体 ID,若此刻把观察交给服务端,verify_editor 必然以
  // 「原稿封面缺失或身份未核齐」拒收(旧实现先例:
  // scripts--x_article_publish.py.retired:826-837 对每张媒体 scroll+wait
  // 最多 20 秒才确认)。因此这扇门只管一件事:凡是已经上树的媒体元素,
  // 必须字节载完且媒体 ID 可读,观察才算齐备;元素缺失/数量差异不在
  // 这里判死——媒体与材料的匹配裁决权属于服务端 verify_editor,缺失
  // 原样上交,由服务端落成正式拒绝回执并保留原文。页面注入读本身不能
  // 等,等待由模块 runner 的有界循环承担(至多 24 轮);始终载不完时
  // 以 article_readback_unconfirmed 如实收场,不冒充已核。
  function mediaReady(obs,material){
    if(!obs||!material)return false;
    if(obs.cover&&!(obs.cover.loaded&&typeof obs.cover.id==="string"&&obs.cover.id))return false;
    const got=Array.isArray(obs.images)?obs.images:[];
    return got.every(img=>img&&img.loaded&&typeof img.id==="string"&&img.id);
  }
'''
s=s[:old_start]+new+s[old_end:]
open(p,'w',encoding='utf-8').write(s)
print('refined')
