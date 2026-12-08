p=r'target/article-readonly-resume-20261201/browser-extension/articles.js'
s=open(p,encoding='utf-8').read()

# 1) replace mediaReady with stricter semantics + evidence collector
i=s.find('  // 媒体就绪门:')
j=s.find('\n  }\n',s.find('  function mediaReady(',i))+5
old_block=s[i:j]
new_block='''  // 媒体就绪门:X 的预览/重开页用 <img> 渲染封面与正文图,图片本体异步
  // 加载。元素已上树不等于字节载完——img.complete/naturalWidth 未就位时
  // knownId 拿不到媒体 ID,若此刻把观察交给服务端,verify_editor 必然以
  // 「原稿封面缺失或身份未核齐」拒收(旧实现先例:
  // scripts--x_article_publish.py.retired:826-837 对每张媒体 scroll+wait
  // 最多 20 秒才确认)。这扇门管两件事:凡已上树的媒体元素必须字节载完
  // 且媒体 ID 可读;审定应有的媒体必须挂载——应有封面而 cover=null 不是
  // 「就绪可交服务端」,是「还没挂载,继续等」。元素多余或已载完但 ID
  // 不符不在此判死:身份裁决权在服务端 verify_editor,原样上交落成正式
  // 拒绝回执。页面注入读本身不能等,等待由模块流的有界循环承担(24 轮
  // ×500ms);始终不挂载或不载完时如实收场,留应有/实见/载完计数与等待
  // 时长,不冒充已核。mediaReady 与 mediaStats 同一份规则,前者判就绪、
  // 后者留证据,绝不两套口径。
  const mediaReady=(obs,material)=>{
    if(!obs||!material)return false;
    const ready=m=>!!m&&m.loaded===true&&typeof m.id==="string"&&m.id.length>0;
    if(obs.cover&&!ready(obs.cover))return false;
    const needCover=typeof material.cover?.id==="string"&&material.cover.id.length>0;
    if(needCover&&!obs.cover)return false;
    const want=Array.isArray(material.images)?material.images.length:0;
    const got=Array.isArray(obs.images)?obs.images:[];
    if(got.length<want)return false;
    return got.every(ready);
  };
  const mediaStats=(obs,material)=>{
    const ready=m=>!!m&&m.loaded===true&&typeof m.id==="string"&&m.id.length>0;
    const got=Array.isArray(obs?.images)?obs.images:[];
    return {
      cover_expected:typeof material?.cover?.id==="string"&&material.cover.id.length>0,
      cover_seen:!!obs?.cover,cover_ready:ready(obs?.cover),
      inline_expected:Array.isArray(material?.images)?material.images.length:0,
      inline_seen:got.length,inline_ready:got.filter(ready).length,
    };
  };
'''
s=s[:i]+new_block+s[j:]

# 2) custom wait loop replacing the simple .wait for preview/reopened
old_wait='''      const r=await runner(tabId,{...input,url,scene},adapter)
        .wait(v=>v.status==="observed"&&mediaReady(v.observed,input.material)&&v.documentId!==oldDocument,null,true);'''
new_wait='''      // 预览/重开是只读回读:正文体渲染与媒体挂载都比 tabs.complete 慢,
      // 读到的每一次观察都要先过媒体就绪门才允许上变服务端。等待循环沿用
      // runner 的 inspect(每轮都过 guard 与停点),只把「就绪与否」的判断
      // 与证据留在模块里:就绪只发生在最后一次读取,服务端永远只看到挂载
      // 完整且字节载完的观察,或者根本收不到——早前缺图/未载完的中间态
      // 不会上门。超时如实收场:应有/实见/载完计数与等待时长随回执保留,
      // 停点与账号错位依旧立即中止,确定性正文不符由服务端核验裁决。
      const mediaGated=scene==="preview"||action==="reopen_draft";
      let r=null;
      if(mediaGated){
        const view=runner(tabId,{...input,url,scene},adapter);
        const started=Date.now();
        let last=null;
        for(let round=0;round<24;round++){
          last=await view.inspect("read",{},null);
          if(last.status==="observed"&&mediaReady(last.observed,input.material)&&last.documentId!==oldDocument){r=last;break;}
          if(last.status==="wrong_account"||["wrong_origin","wrong_object"].includes(last.status))break;
          if(round<23)await pause(500);
        }
        if(!r){
          const stats=mediaStats(last?.observed,input.material);
          const err=new Error(last?.status==="observed"?"article_media_readback_unconfirmed":(last?.status||"article_unavailable"));
          err.evidence={status:last?.status||"unavailable",waited_ms:Date.now()-started,rounds:24,
            ...stats,...(last?.page_state?{page_state:last.page_state}:{})};
          throw err;
        }
      }else{
        r=await runner(tabId,{...input,url,scene},adapter)
          .wait(v=>v.status==="observed"&&v.documentId!==oldDocument,null,true);
      }'''
assert old_wait in s
s=s.replace(old_wait,new_wait,1)
open(p,'w',encoding='utf-8').write(s)
print('articles.js reworked')
