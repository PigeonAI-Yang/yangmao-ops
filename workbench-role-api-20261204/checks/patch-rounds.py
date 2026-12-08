p=r'target/article-readonly-resume-20261201/browser-extension/articles.js'
s=open(p,encoding='utf-8').read()
old='''        let last=null;
        for(let round=0;round<24;round++){
          last=await view.inspect("read",{},null);
          if(last.status==="observed"&&mediaReady(last.observed,input.material)&&last.documentId!==oldDocument){r=last;break;}
          // 与 runner.wait(afterNavigation=true) 同规则:导航中的 wrong_origin/
          // wrong_object 是中间态,继续等;账号错位立即中止,继续读无意义。
          if(last.status==="wrong_account")break;
          if(round<23)await pause(500);
        }
        if(!r){
          const stats=mediaStats(last?.observed,input.material);
          const err=new Error(last?.status==="observed"?"article_media_readback_unconfirmed":(last?.status||"article_unavailable"));
          err.evidence={status:last?.status||"unavailable",waited_ms:Date.now()-started,rounds:24,
            ...stats,...(last?.page_state?{page_state:last.page_state}:{})};
          throw err;
        }'''
new='''        let last=null,rounds=0;
        for(let round=0;round<24;round++){
          rounds=round+1;
          last=await view.inspect("read",{},null);
          if(last.status==="observed"&&mediaReady(last.observed,input.material)&&last.documentId!==oldDocument){r=last;break;}
          // 与 runner.wait(afterNavigation=true) 同规则:导航中的 wrong_origin/
          // wrong_object 是中间态,继续等;账号错位立即中止,继续读无意义。
          if(last.status==="wrong_account")break;
          if(round<23)await pause(500);
        }
        if(!r){
          const stats=mediaStats(last?.observed,input.material);
          const err=new Error(last?.status==="observed"?"article_media_readback_unconfirmed":(last?.status||"article_unavailable"));
          err.evidence={status:last?.status||"unavailable",waited_ms:Date.now()-started,rounds,
            ...stats,...(last?.page_state?{page_state:last.page_state}:{})};
          throw err;
        }'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('rounds fixed')
