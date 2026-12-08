import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# ---- B3 package/media/expected v2-aware ----
rep('''const p=job.package;
    const media=job.purpose==="reconcile"?null:await sourceMedia(send,p);
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;''',
'''const p=job.package;
    const isOrdered=Array.isArray(p.images)&&p.images.length>=2&&p.schema==="x_short_media_v2";
    const media=job.purpose==="reconcile"||isOrdered?null:await sourceMedia(send,p);
    // 有序多图的审定原图逐张下载核验;对账单只需要形状与逐位 ID 对照,
    // 不需要原件字节。
    const orderedList=isOrdered&&job.purpose!=="reconcile"?await sourceMediaList(send,p):null;
    const orderedApproved=isOrdered?p.images.map((img,i)=>({id:img.id,
      width:orderedList?orderedList[i].width:null,height:orderedList?orderedList[i].height:null})):null;
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;''','B3a')

rep('''    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id)};''',
'''    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id),
      ...(isOrdered?{orderedSha:orderedApproved.map(o=>o.id),orderedCount:p.images.length}:{})};''','B3b')

# ---- B3c v2 reuse rejection ----
rep('''    const reuse=job.reuse_tab;
    if(reuse){''',
'''    const reuse=job.reuse_tab;
    // 有序多图不支持预填重绑:v2 从未产生过 prepare_only 预填单,重绑
    // 语义(移除再装)会破坏节点连续性证据。如实停在未提交,不猜。
    if(reuse&&isOrdered)return finish("not_submitted",{reason:"ordered_media_rebind_unsupported"});
    if(reuse){''','B3c')

# ---- B3d ordered chain state + upload dispatch ----
rep('''      if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }''',
'''      let orderedState=null,orderedVerdict=null,orderedUpload=null;
      // 有序多图装版与逐位证明:上传后反复观察预览,每次把位置事实喂给
      // 决策模块——源字节证据(blob SHA)或节点连续性证据(blob 已证明的
      // 同一节点绑定稳定媒体 ID)。只有尺寸或宽高比的位置停在未提交;
      // 链断(节点序变化/替换/媒体 ID 翻转)立即如实停住,不猜修复。
      const orderedObserve=async()=>{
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
      };
      if(isOrdered&&!reuse){
        const upload=await view("upload",{...expected,orderedMedia:orderedList});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
        orderedUpload=upload;
      }else if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }''','B3d')

# ---- B3e ready loop v2-aware ----
rep('''      const ready=await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);''',
'''      const ready=isOrdered?await orderedObserve():await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);''','B3e')

# ---- B3f ready failure reasons v2-aware ----
rep('''      if(!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (!ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":media&&!ready.imageReady?"image_preview":"submit_control"});''',
'''      if(isOrdered?(ready.orderedChainBroken||!ready.orderedAllProven):!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (ready.orderedChainBroken?"ordered_preview_chain_broken":
        isOrdered?"ordered_preview_not_proven":
        !ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":isOrdered?"ordered_preview":media&&!ready.imageReady?"image_preview":"submit_control",
        ...(orderedVerdict?{ordered_tiles:orderedVerdict.tiles}:{})});''','B3f')

# ---- B3g evidence v2-aware ----
rep('''      const evidence=media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,''',
'''      const buildOrderedEvidence=()=>({kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        bound_files:orderedUpload.bound_files,
        tiles:orderedVerdict.tiles.map(tl=>({position:tl.position,proof:tl.proof,
          media_id:tl.media_id,chain:tl.chain,loaded:tl.loaded,source_sha256:tl.source_sha256}))});
      let evidence=isOrdered?buildOrderedEvidence():media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,''','B3g')

# ---- B3h budget wait v2 re-verify ----
rep('''if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});''',
'''if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        if(isOrdered){
          // 装版证据保鲜:等待期间重跑逐位决策。链断或未证明立即停住;
          // 若位置从 blob 升级到稳定媒体 ID,新一轮 intent 携带的是最新
          // 证据,落库的就是服务端核验对照的那份。
          orderedVerdict=YangmaoOrderedProof.decideOrderedProofs(orderedState,{
            positions:still.orderedTiles||[],count_matches:(still.orderedTiles||[]).length===orderedApproved.length},orderedApproved);
          orderedState=orderedVerdict.state;
          if(orderedVerdict.chain_broken)return finish("not_submitted",{reason:"ordered_preview_chain_broken",stage:"submit_intent"});
          if(!orderedVerdict.all_proven)return finish("not_submitted",{reason:"ordered_preview_degraded_during_budget_wait",stage:"submit_intent"});
          evidence=buildOrderedEvidence();
        }''','B3h')

# ---- B3i act v2 snapshot ----
rep('''      const click=await view("act",{...expected,previewSrc:ready.previewSrc});''',
'''      const orderedSnapshot=isOrdered?(orderedVerdict&&orderedState?orderedState.keys.map((key,i)=>{
        const tile=(orderedVerdict.tiles||[])[i];
        const fact=(ready.orderedTiles||[])[i];
        return {key,src:fact?fact.src:null,proof:tile?tile.proof:null};
      }):null):null;
      const click=await view("act",{...expected,previewSrc:ready.previewSrc,orderedSnapshot});''','B3i')

# ---- B3j public readback v2 order proof ----
rep('''    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    return finish("confirmed",publicPost);''',
'''    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    if(isOrdered){
      // 公开回读顺序核验:唯一可确认证据是稳定媒体 ID 与提交前经节点
      // 连续性证明绑定的 ID 逐位一致。任何位置没有 ID 证明(仍是
      // blob_sha)或对不上,保留意图与可见原帖落待核,绝不重发;宽高比
      // 交叉只作为裁切观察记录,不构成顺序证明(两张同比例图对调也会
      // 通过,已列入离线反例)。
      const provenIds=(orderedVerdict?.tiles||[]).map(tl=>tl.proof==="continuity_media_id"?tl.media_id:null);
      const orderDecision=YangmaoOrderedProof.decidePublicOrder(publicPost.media_items||[],provenIds,orderedApproved);
      if(orderDecision.order_proof!=="stable_media_ids")return finish("unknown",{
        reason:"ordered_media_order_unproven",permalink:known,stage:"public",
        media_items:publicPost.media_items,media_order_proof:orderDecision.order_proof,
        order_reason:orderDecision.reason,aspect_cross:orderDecision.aspect_cross});
      return finish("confirmed",{...publicPost,media_order_proof:"stable_media_ids"});
    }
    return finish("confirmed",publicPost);''','B3j')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('batch3 ok:',[x[2] for x in edits])
