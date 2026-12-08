import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# C1: mediaIdOf regex — pbs media URLs end with /media/<id>?format=... or /media/<id>.jpg, no trailing slash
rep('''      const m=url.pathname.match(/^\\/media\\/([A-Za-z0-9_-]{4,64})\\//);
      return m?m[1]:null;''',
'''      const m=url.pathname.match(/^\\/media\\/([A-Za-z0-9_-]{4,64})(?:[/.?]|$)/);
      return m?m[1]:null;''','C1')

# C2: orderedObserve — chain reset is invalidation, not job death; blob_sha byte evidence re-proves itself.
# Track latest facts for the act snapshot; count chain resets forensically.
rep('''      const orderedObserve=async()=>{
        for(let round=0;round<16;round++){
          if(checked())return {stop:checked()};
          const obs=await view("composer");
          if(obs.stop)return obs;
          if(obs.reason==="page_script_exception")return obs;
          if(obs.orderedTiles){
            orderedVerdict=YangmaoOrderedProof.decideOrderedProofs(orderedState,{
              positions:obs.orderedTiles,count_matches:obs.orderedTiles.length===orderedApproved.length},orderedApproved);
            orderedState=orderedVerdict.state;
            if(orderedVerdict.chain_broken)return {...obs,orderedChainBroken:true};
            if(orderedVerdict.all_proven&&obs.ready)return {...obs,ready:true,orderedAllProven:true};
          }
          if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(obs.reason))return obs;
          await waiting(500);
        }
        return {reason:"ordered_preview_not_proven"};
      };''',
'''      let orderedFacts=null,orderedChainResets=0;
      const orderedEvaluate=(obs)=>{
        orderedFacts=obs.orderedTiles;
        orderedVerdict=YangmaoOrderedProof.decideOrderedProofs(orderedState,{
          positions:obs.orderedTiles,count_matches:obs.orderedTiles.length===orderedApproved.length},orderedApproved);
        if(orderedVerdict.chain_broken)orderedChainResets+=1;
        orderedState=orderedVerdict.state;
        return orderedVerdict;
      };
      // 链作废不是单子死亡:节点序变化或节点替换使既有连续性证明失效,
      // 但 blob 阶段的源字节证据自包含,可以在新链上立即重新证明。真正
      // 不可恢复的只有媒体 ID 翻转与第一眼即 pbs——它们没有可证明的字节
      // 历史,会在证明超时里如实停在未提交。
      const orderedObserve=async()=>{
        for(let round=0;round<16;round++){
          if(checked())return {stop:checked()};
          const obs=await view("composer");
          if(obs.stop)return obs;
          if(obs.reason==="page_script_exception")return obs;
          if(obs.orderedTiles){
            orderedEvaluate(obs);
            if(orderedVerdict.all_proven&&obs.ready)return {...obs,ready:true,orderedAllProven:true};
          }
          if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(obs.reason))return obs;
          await waiting(500);
        }
        return {reason:"ordered_preview_not_proven"};
      };''','C2')

# C3: ready failure reasons — remove dead chain-broken branch
rep('''      if(isOrdered?(ready.orderedChainBroken||!ready.orderedAllProven):!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (ready.orderedChainBroken?"ordered_preview_chain_broken":
        isOrdered?"ordered_preview_not_proven":
        !ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":isOrdered?"ordered_preview":media&&!ready.imageReady?"image_preview":"submit_control",
        ...(orderedVerdict?{ordered_tiles:orderedVerdict.tiles}:{})});''',
'''      if(isOrdered?!ready.orderedAllProven:!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (isOrdered?"ordered_preview_not_proven":
        !ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":isOrdered?"ordered_preview":media&&!ready.imageReady?"image_preview":"submit_control",
        ...(orderedVerdict?{ordered_tiles:orderedVerdict.tiles}:{})});''','C3')

# C4: evidence carries chain-reset count for forensics
rep('''      const buildOrderedEvidence=()=>({kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        bound_files:orderedUpload.bound_files,''',
'''      const buildOrderedEvidence=()=>({kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        chain_resets:orderedChainResets,
        bound_files:orderedUpload.bound_files,''','C4')

# C5: budget wait restructure — v2 re-verifies BEFORE each send, skips send while unproven.
# Stale or degraded evidence must never reach the server: its re-validation would refuse
# and falsely read as intent_refused. v1 keeps its historical-fact evidence unchanged.
rep('''        if(isOrdered){
          // 装版证据保鲜:等待期间重跑逐位决策。链断或未证明立即停住;
          // 若位置从 blob 升级到稳定媒体 ID,新一轮 intent 携带的是最新
          // 证据,落库的就是服务端核验对照的那份。
          orderedVerdict=YangmaoOrderedProof.decideOrderedProofs(orderedState,{
            positions:still.orderedTiles||[],count_matches:(still.orderedTiles||[]).length===orderedApproved.length},orderedApproved);
          orderedState=orderedVerdict.state;
          if(orderedVerdict.chain_broken)return finish("not_submitted",{reason:"ordered_preview_chain_broken",stage:"submit_intent"});
          if(!orderedVerdict.all_proven)return finish("not_submitted",{reason:"ordered_preview_degraded_during_budget_wait",stage:"submit_intent"});
          evidence=buildOrderedEvidence();
        }''','''''','C5')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('batch4 ok:',[x[2] for x in edits])
