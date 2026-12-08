# 回读重导航：替换固定轮数扫描为受控重渲染扫描
p = 'target/posting-batch-20261202/extension/background.js'
src = open(p, encoding='utf-8').read()

old = """      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        await chrome.tabs.update(tab.id,{url:expected.origin+"/"+expected.account.slice(1)});
        let prior=null,reads=0;
        // 唯一候选跨轮观察:有一致候选但轮次不足或末轮页面未证实时,
        // 候选照样随回执落账供人工只读核对;绝不会被当成 permalink 使用。
        let lastCandidate=null,consistentReads=0,lastScan=null;
        const found=await until("published_profile",x=>{
          if(x.reason==="profile_post_ambiguous")return true;
          if(x.scan)lastScan=x.scan;
          const link=originalLink(x.candidate_url,expected.account)?x.candidate_url:null;
          reads=link&&link===prior?reads+1:link?1:0;
          if(link){consistentReads=link===lastCandidate?consistentReads+1:1;lastCandidate=link;}
          prior=link;
          return reads>=3;
        },{...expected,intentAt:sent.intent_at});
        if(found.stop)return finish("access_stop",found.stop);
        if(reads<3||!originalLink(found.candidate_url,expected.account))return finish("unknown",{
          reason:found.reason||"profile_post_not_verified",stage:"published_profile",exception:found.exception,
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||found.scan||null,hint_observed:false});
        known=found.candidate_url;
      }"""

new = """      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        // 回读重导航(#24 实证根因):个人主页是 SPA,发帖后主页立即可见,
        // 但扫描若持续读同一文档,SPA 不会主动重渲染首屏——逐轮读到的全是
        // intent 之前的旧帖,reads 永远为 0。修复:扫描全程受控重导航,
        // 每次重新进入个人主页强制重新渲染,绝不读后台挂了几十分钟的陈旧
        // 标签。每次重导航等全新文档就位(documentId 变化且行已渲染)再扫,
        // 看不到新帖不是平台没传,是文档没换。
        const profileURL=expected.origin+"/"+expected.account.slice(1);
        await chrome.tabs.update(tab.id,{url:profileURL});
        let prior=null,reads=0;
        // 唯一候选跨轮观察:有一致候选但轮次不足或末轮页面未证实时,
        // 候选照样随回执落账供人工只读核对;绝不会被当成 permalink 使用。
        let lastCandidate=null,consistentReads=0,lastScan=null,lastDocument=null,reloads=0,reload_rounds=[];
        const RESCAN_RELOAD_EVERY=6;
        const freshScan=async(rounds)=>{
          for(let round=1;round<=rounds;round++){
            await waiting(500);
            // 受控重渲染:同一份文档每扫 RESCAN_RELOAD_EVERY 轮仍无候选,
            // 重新导航进个人主页。reloadIfSame 缺失——chrome.tabs.update
            // 同址会重新加载(top-level navigation),X 收到完整 GET 重新
            // 服务端渲染时间线,不是 SPA 局部刷新。重导航后等文档更换再
            // 读,避免把旧文档的末轮误当新一轮。
            if(lastDocument!==null&&round%RESCAN_RELOAD_EVERY===0&&reads<3){
              reloads++;reload_rounds.push(round);
              await chrome.tabs.update(tab.id,{url:profileURL});
              lastDocument=null;
              continue;
            }
            const value=await view("published_profile",{...expected,intentAt:sent.intent_at});
            if(value.exception)lastScan=lastScan||null;
            if(value.reason==="page_script_exception"||value.stop)return {...value,reloads,reload_rounds};
            // 文档序:scan 由 inspect 在页内执行,inject 结果没有 documentId
            // 时(旧 Chrome)退化为逐轮读;有 documentId 时只在新文档里累计。
            if(value.document_id&&value.document_id!==lastDocument){lastDocument=value.document_id;}
            if(value.reason==="profile_post_ambiguous")return {...value,reloads,reload_rounds};
            if(value.scan)lastScan=value.scan;
            const link=originalLink(value.candidate_url,expected.account)?value.candidate_url:null;
            reads=link&&link===prior?reads+1:link?1:0;
            if(link){consistentReads=link===lastCandidate?consistentReads+1:1;lastCandidate=link;}
            prior=link;
            if(reads>=3)return {...value,reloads,reload_rounds,found:true};
          }
          return {reason:"profile_post_not_verified",scan:lastScan,reloads,reload_rounds};
        };
        const found=await freshScan(48);
        if(found.stop)return finish("access_stop",found.stop);
        if(reads<3||!originalLink(found.candidate_url,expected.account))return finish("unknown",{
          reason:found.reason||"profile_post_not_verified",stage:"published_profile",exception:found.exception,
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||found.scan||null,hint_observed:false,
          profile_rescan:{reloads:found.reloads||0,rounds:found.reload_rounds||[]}});
        known=found.candidate_url;
      }"""

if old not in src:
    print('ANCHOR NOT FOUND')
    import sys; sys.exit(1)
if src.count(old)!=1:
    print('ANCHOR NOT UNIQUE', src.count(old)); import sys; sys.exit(1)
src = src.replace(old, new, 1)
open(p,'w',encoding='utf-8',newline='\n').write(src)
print('rescan patch applied')
