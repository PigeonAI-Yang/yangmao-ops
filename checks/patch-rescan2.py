p = 'target/posting-batch-20261202/extension/background.js'
src = open(p, encoding='utf-8').read()

# 找到上轮补丁的 freshScan 段并整体替换为修订版
start_marker = """        const profileURL=expected.origin+"/"+expected.account.slice(1);
        await chrome.tabs.update(tab.id,{url:profileURL});"""
end_marker = """        known=found.candidate_url;
      }"""

si = src.find(start_marker)
ei = src.find(end_marker, si)
if si < 0 or ei < 0:
    print('markers not found', si, ei)
    import sys; sys.exit(1)
# 含 end_marker 整段
old_block = src[si:ei+len(end_marker)]

new_block = """        const profileURL=expected.origin+"/"+expected.account.slice(1);
        await chrome.tabs.update(tab.id,{url:profileURL});
        let prior=null,reads=0;
        // 唯一候选跨轮观察:有一致候选但轮次不足或末轮页面未证实时,
        // 候选照样随回执落账供人工只读核对;绝不会被当成 permalink 使用。
        let lastCandidate=null,consistentReads=0,lastScan=null,reloads=0,reload_rounds=[];
        // 受控重渲染(#24 实证根因):个人主页是 SPA,发帖后主页立即可见,
        // 但扫描若持续读同一文档,SPA 不会主动重渲染首屏——逐轮读到的全是
        // intent 之前的旧帖,reads 永远为 0。修复:扫描中周期性用
        // chrome.tabs.reload 强制整页重载(X 服务端重渲染时间线,不是 SPA
        // 局部刷新),重载后等标签载完再扫;候选一致性计数从每次重载后
        // 第一份文档起重新累计——重载前的候选与重载后的候选不混算,
        // 三次一致必须在同一轮新文档渲染链内完成。
        const RESCAN_RELOAD_EVERY=6;
        const SCAN_ROUNDS=48;
        const reloadAndSettle=async()=>{
          await chrome.tabs.reload(tab.id);
          const settleUntil=Date.now()+10000;
          for(;;){
            await waiting(400);
            const live=await chrome.tabs.get(tab.id).catch(()=>null);
            if(live&&live.status==="complete"&&!live.pendingUrl)return true;
            if(Date.now()>settleUntil)return false;
          }
        };
        const scanRound=async()=>{
          const value=await view("published_profile",{...expected,intentAt:sent.intent_at});
          if(value.scan)lastScan=value.scan;
          if(value.reason==="page_script_exception"||value.stop)return {halt:value};
          if(value.reason==="profile_post_ambiguous")return {halt:{...value,ambiguous:true}};
          const link=originalLink(value.candidate_url,expected.account)?value.candidate_url:null;
          reads=link&&link===prior?reads+1:link?1:0;
          if(link){consistentReads=link===lastCandidate?consistentReads+1:1;lastCandidate=link;}
          prior=link;
          return {halt:null,matched:reads>=3};
        };
        let found=null,halted=null;
        for(let round=1;round<=SCAN_ROUNDS&&!found&&!halted;round++){
          if(checked()){halted={stop:checked()};break;}
          await waiting(500);
          const r=await scanRound();
          if(r.halt){halted=r.halt;break;}
          if(r.matched){found={candidate_url:prior};break;}
          if(round%RESCAN_RELOAD_EVERY===0&&round<SCAN_ROUNDS){
            reloads++;reload_rounds.push(round);
            // 重载即新一轮渲染:计数清零,候选若在重载前后同一地址,
            // 也必须在新文档里重新连续读到三次,旧文档的读数不继承。
            prior=null;reads=0;
            const settled=await reloadAndSettle();
            if(!settled){halted={reason:"profile_reload_incomplete",stage:"published_profile"};break;}
          }
        }
        if(halted&&halted.stop)return finish("access_stop",halted.stop);
        if(halted)return finish("unknown",{reason:halted.reason||"profile_post_not_verified",
          stage:"published_profile",exception:halted.exception,
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||halted.scan||null,hint_observed:false,
          profile_rescan:{reloads,rounds:reload_rounds}});
        if(!found)return finish("unknown",{
          reason:"profile_post_not_verified",stage:"published_profile",
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||null,hint_observed:false,
          profile_rescan:{reloads,rounds:reload_rounds}});
        known=found.candidate_url;
      }"""

src = src[:si] + new_block + src[ei+len(end_marker):]
open(p,'w',encoding='utf-8',newline='\n').write(src)
print('freshScan rewritten ok')
