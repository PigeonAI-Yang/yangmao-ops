import io, sys

path = "target/ordered-ext-candidate-20261201/browser-extension/background.js"
src = io.open(path, encoding="utf-8").read()
fails = []

def rep(old, new, label):
    global src
    n = src.count(old)
    if n != 1:
        fails.append("%s: count %d" % (label, n))
        return
    src = src.replace(old, new, 1)
    print("ok:", label)

# ---------- X1) capability ----------
rep("protocol:PROTOCOL,prepared_image_resume:true});",
    "protocol:PROTOCOL,prepared_image_resume:true,ordered_media:true});",
    "X1 capability")

# ---------- X2) isOrdered gate + media list ----------
rep("""    const p=job.package;
    const media=job.purpose==="reconcile"?null:await sourceMedia(send,p);
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;
    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id)};""",
    """    const p=job.package;
    const isOrdered=Array.isArray(p.images)&&p.images.length>=2&&p.schema==="x_short_media_v2";
    const media=job.purpose==="reconcile"||isOrdered?null:await sourceMedia(send,p);
    // 有序多图的审定原图逐张下载核验;对账单只需要形状与逐位 ID 对照,
    // 不需要原件字节。
    const orderedList=isOrdered&&job.purpose!=="reconcile"?await sourceMediaList(send,p):null;
    const orderedApproved=isOrdered?p.images.map((img,i)=>({id:img.id,
      width:orderedList?orderedList[i].width:null,height:orderedList?orderedList[i].height:null})):null;
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;
    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id),
      ...(isOrdered?{orderedSha:orderedApproved.map(o=>o.id),orderedCount:p.images.length}:{})};""",
    "X2 isOrdered gate")

# ---------- X3) rebind unsupported ----------
rep("""    const reuse=job.reuse_tab;
    let publicDocument=null;
    if(reuse){""",
    """    const reuse=job.reuse_tab;
    let publicDocument=null;
    // 有序多图不支持预填重绑:v2 从未产生过 prepare_only 预填单,重绑
    // 语义(移除再装)会破坏节点连续性证据。如实停在未提交,不猜。
    if(reuse&&isOrdered)return finish("not_submitted",{reason:"ordered_media_rebind_unsupported"});
    if(reuse){""",
    "X3 rebind unsupported")

# ---------- X4) ordered state declarations after stableComposer ----------
rep("""    if(job.purpose!=="reconcile"){
      if(reuse){""",
    """    let orderedState=null,orderedVerdict=null,orderedUpload=null;
    // 有序多图装版与逐位证明:上传后反复观察预览,每次把位置事实喂给
    // 决策模块——源字节证据(blob SHA)是中间态,节点连续性证据(blob
    // 已证明的同一节点绑定稳定媒体 ID)才是可提交形态。只有尺寸或宽高比
    // 的位置停在未提交;节点序变化或替换使链作废重来(不猜修复),媒体
    // ID 翻转与第一眼即 pbs 没有可证明的字节历史,等不到即如实结算。
    let orderedFacts=null,orderedChainResets=0;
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
          // 提交意图要求逐位连续性证据,不是仅仅 blob 字节证明:blob_sha
          // 证明上传内容,但从不绑定稳定媒体 ID,以它提交的单在公开回读
          // 里没有任何可对照的 ID,必然落待核。每位置升级到 continuity
          // (同一已证明节点绑定稳定媒体 ID)才有可确认的端到端链;升级
          // 不来的位置如实等到执行窗结算,不提前点击浪费确认机会。
          if(YangmaoOrderedProof.canSubmitOrdered(orderedVerdict,orderedApproved.length)&&obs.ready)
            return {...obs,ready:true,orderedAllProven:true};
        }
        if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(obs.reason))return obs;
        await waiting(500);
      }
      return {reason:"ordered_preview_not_proven"};
    };
    if(job.purpose!=="reconcile"){
      if(reuse){""",
    "X4 ordered evaluate/observe")

# ---------- X5) upload branch ----------
rep("""      if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }
      const ready=await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);
      if(ready.stop)return finish("access_stop",ready.stop);
      if(!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (!ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":media&&!ready.imageReady?"image_preview":"submit_control"});""",
    """      if(isOrdered&&!reuse){
        const upload=await view("upload",{...expected,orderedMedia:orderedList});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
        orderedUpload=upload;
      }else if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }
      const ready=isOrdered?await orderedObserve():await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);
      if(ready.stop)return finish("access_stop",ready.stop);
      if(isOrdered?!ready.orderedAllProven:!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (isOrdered?"ordered_media_continuity_not_established":
        !ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":isOrdered?"ordered_preview":media&&!ready.imageReady?"image_preview":"submit_control",
        ...(orderedVerdict?{ordered_tiles:orderedVerdict.tiles}:{})});""",
    "X5 upload branch + ready")

# ---------- X6) evidence builder ----------
rep("""      const evidence=media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,
        empty_before_upload:true,upload_count:1,loaded_count:ready.attachmentCount,upload_error:ready.uploadError,
        source_width:media.width,source_height:media.height,image_width:ready.imageWidth,image_height:ready.imageHeight}
        :{kind:"text_only",attachment_count:ready.attachmentCount,upload_error:ready.uploadError};""",
    """      const buildOrderedEvidence=()=>({kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        chain_resets:orderedChainResets,
        bound_files:orderedUpload.bound_files,
        tiles:orderedVerdict.tiles.map(tl=>({position:tl.position,proof:tl.proof,
          media_id:tl.media_id,chain:tl.chain,loaded:tl.loaded,source_sha256:tl.source_sha256}))});
      let evidence=isOrdered?buildOrderedEvidence():media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,
        empty_before_upload:true,upload_count:1,loaded_count:ready.attachmentCount,upload_error:ready.uploadError,
        source_width:media.width,source_height:media.height,image_width:ready.imageWidth,image_height:ready.imageHeight}
        :{kind:"text_only",attachment_count:ready.attachmentCount,upload_error:ready.uploadError};""",
    "X6 evidence builder")

# ---------- X7) budget freshness for ordered ----------
rep("""        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        let response;""",
    """        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        if(isOrdered&&attempt>0){
          // 装版证据保鲜:每次重发 intent 之前重跑逐位决策。证明退化时
          // 本轮不发送——退化可能是节点重挂的短暂过程,blob 字节证据会在
          // 新链上自行恢复;真正不可恢复的(媒体 ID 翻转、第一眼即 pbs)
          // 由执行窗到期如实结算。证据只携带当下仍然成立的逐位证明,
          // 绝不让过时证据碰到服务端——它的重跑校验会误读成拒绝。
          const fresh=await view("composer");
          if(fresh.stop)return finish("access_stop",fresh.stop);
          if(!fresh.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
          if(!Array.isArray(fresh.orderedTiles)){await waiting(4000);continue;}
          orderedEvaluate(fresh);
          if(!YangmaoOrderedProof.canSubmitOrdered(orderedVerdict,orderedApproved.length)){
            await waiting(4000);continue;
          }
          evidence=buildOrderedEvidence();
        }
        let response;""",
    "X7 budget freshness")

# ---------- X8) non-ordered still-check ----------
rep("""        if(!response?.budget_wait){sent=response;break;}
        // 装版后等准发:期间页面被改动,装版证据就不再有效——每次轮询前
        // 复核编辑器状态,而不是只在第一次。服务端在真正落账时同样重跑
        // 全部校验,这道页内复核是给本地证据保鲜。
        const still=await view("composer");
        if(still.stop)return finish("access_stop",still.stop);
        if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        await waiting(4000);""",
    """        if(!response?.budget_wait){sent=response;break;}
        // 装版后等准发:期间页面被改动,装版证据就不再有效——每次轮询前
        // 复核编辑器状态,而不是只在第一次。服务端在真正落账时同样重跑
        // 全部校验,这道页内复核是给本地证据保鲜。有序多图的复核在下一轮
        // 循环开头做(同时刷新证据),这里只看单图与纯文。
        if(!isOrdered){
          const still=await view("composer");
          if(still.stop)return finish("access_stop",still.stop);
          if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        }
        await waiting(4000);""",
    "X8 non-ordered still-check")

# ---------- X9) click snapshot ----------
rep("""      const click=await view("act",{...expected,previewSrc:ready.previewSrc});""",
    """      const orderedSnapshot=isOrdered&&orderedFacts?orderedFacts.map(fact=>({key:fact.key,src:fact.src})):null;
      const click=await view("act",{...expected,previewSrc:ready.previewSrc,orderedSnapshot});""",
    "X9 click snapshot")

# ---------- X10) public order decision ----------
rep("""    if(publicPost.stop)return finish("access_stop",{...publicPost.stop,permalink:known});
    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    const booked=await finish("confirmed",publicPost);""",
    """    if(publicPost.stop)return finish("access_stop",{...publicPost.stop,permalink:known});
    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    if(isOrdered){
      // 公开回读顺序核验:唯一可确认证据是稳定媒体 ID 与提交前经节点
      // 连续性证明绑定的 ID 逐位一致。任何位置没有 ID 证明(仍是
      // blob_sha)或对不上,保留意图与可见原帖落待核,绝不重发;宽高比
      // 交叉只作为裁切观察记录,不构成顺序证明(两张同比例图对调也会
      // 通过,已列入离线反例)。
      // 提交凭证只在提交意图落账那一刻存在:正常路径用本端连续性链的
      // 逐位 ID;对账路径没有也不可能有新链——服务端从该单 attachment
      // 事件里取出同一份历史记录发来对照,缺证的位置是 null,回读必然
      // unproven。两者都不接受调用方自报的 ID 当证明。
      const provenIds=job.purpose==="reconcile"?
        (Array.isArray(job.ordered_proven_ids)?job.ordered_proven_ids.map(x=>typeof x==="string"?x:null):[]):
        (orderedVerdict?.tiles||[]).map(tl=>tl.proof==="continuity_media_id"?tl.media_id:null);
      const orderDecision=YangmaoOrderedProof.decidePublicOrder(publicPost.media_items||[],provenIds,orderedApproved);
      if(orderDecision.order_proof!=="stable_media_ids")return finish("unknown",{
        reason:"ordered_media_order_unproven",permalink:known,stage:"public",
        media_items:publicPost.media_items,media_order_proof:orderDecision.order_proof,
        order_reason:orderDecision.reason,aspect_cross:orderDecision.aspect_cross});
    }
    const booked=await finish("confirmed",publicPost);""",
    "X10 public order decision")

if fails:
    print("FAILURES:"); [print(" -", f) for f in fails]; sys.exit(1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("stage3 written")
