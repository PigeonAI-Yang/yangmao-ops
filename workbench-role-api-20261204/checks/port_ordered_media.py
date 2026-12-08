# Ordered-media port: apply the 17-hunk increment onto the live 0.3.60
# background.js. Every hunk is anchored on exact live text; any mismatch aborts
# before writing, so a partial transplant cannot occur.
p=r'target/ordered-media-058/extension/background.js'
src=open(p,encoding='utf-8').read()
def rep(old,new,n=1):
    global src
    c=src.count(old)
    assert c==n, f'anchor count {c} != {n} for: {old[:90]!r}'
    src=src.replace(old,new)

# ---- hunk 1: importScripts ordered-proof.js
rep('importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "night-review.js", "growth-visible.js", "growth-chrome.js", "tab-ledger.js");',
    'importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "night-review.js", "growth-visible.js", "growth-chrome.js", "tab-ledger.js");\nimportScripts("ordered-proof.js");')

# ---- hunk 2: mediaIdOf after dialogs() line
rep('''  const dialogSelector='[role="dialog"],[role="alertdialog"]';
  const dialogs=()=>all(document,dialogSelector);
''','''  const dialogSelector='[role="dialog"],[role="alertdialog"]';
  const dialogs=()=>all(document,dialogSelector);
  // 稳定媒体 ID 提取:pbs.twimg.com/media/<id>/ 的 path 段。cdn 变体、
  // 尺寸名与格式参数不影响;提取不到即无 ID,绝不从其他字段猜。
  const mediaIdOf=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com")return null;
      const m=url.pathname.match(/^\\/media\\/([A-Za-z0-9_-]{4,64})(?:[/.?]|$)/);
      return m?m[1]:null;
    }catch{return null;}
  };
''')

# ---- hunk 3: ordered media_items collection in public observer
rep('''        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
''','''        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
        // 有序多图:按 DOM 顺序逐位采集实读事实(位置/加载/宽高比/媒体 ID)。
        // 这里只采集不裁决;顺序证明由 worker 用提交前已证明的 ID 链对照。
        const orderedCount=Number.isSafeInteger(expected.orderedCount)?expected.orderedCount:null;
        const mediaItems=orderedCount?imgs.map((node,i)=>({position:i+1,
          loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
          width:node.naturalWidth||null,height:node.naturalHeight||null,
          aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
          media_id:mediaIdOf(node)})):null;
''')

# ---- hunk 4: media_verified ordered branch
rep('''        media_verified:expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0}];''',
'''        media_verified:orderedCount!=null?
          (imgs.length===orderedCount&&mediaItems.every(item=>item.loaded)):
          expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0,
        ...(mediaItems?{media_items:mediaItems}:{})}];''')

# ---- hunk 5: collectOrderedTiles before imageShape
rep('''  const imageShape=Boolean(image&&expected.media?.width>0&&expected.media?.height>0&&''',
'''  // 有序多图预览事实采集:只有本单是 v2 形状(expected.orderedSha)才发生。
  // 节点身份用 DOM expando 键——同一节点跨注入保留,React 换节点即换键,
  // 链断由决策模块裁决,这里不猜测修复。blob 内容按 SHA-256 读字节,
  // 是源字节证据;同一 blob 的哈希缓存在节点上,内容不可变不会漂移。
  const collectOrderedTiles=async()=>{
    if(!expected.orderedSha)return null;
    const out=[];
    for(const node of images){
      if(typeof node.__ymKey!=="string")node.__ymKey=crypto.randomUUID();
      const key=node.__ymKey;
      const src=node.currentSrc||node.src||"";
      const tile={key,src,loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
        aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
        src_kind:null,media_id:null,sha:null};
      if(src.startsWith("blob:")){
        tile.src_kind="blob";
        try{
          if(typeof node.__ymSha!=="string"){
            const bytes=new Uint8Array(await(await fetch(src)).arrayBuffer());
            node.__ymSha=[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
              .map(b=>b.toString(16).padStart(2,"0")).join("");
          }
          tile.sha=node.__ymSha;
        }catch{tile.sha=null;}
      }else{
        const mid=mediaIdOf(node);
        if(mid){tile.src_kind="pbs";tile.media_id=mid;}
      }
      out.push(tile);
    }
    return out;
  };
  const imageShape=Boolean(image&&expected.media?.width>0&&expected.media?.height>0&&''')

# ---- hunk 6: ordered upload branch
rep('''    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};''',
'''    // 有序多图:一次有序绑定动作。全部审定原图按位置顺序装进同一个
    // DataTransfer,一次赋给 file input——这与旧系统 file input 一次多选
    // 是同一个平台动作;逐位复读 input.files 核对 SHA/尺寸/位置,任何
    // 一位不符即未绑定,绝不派发 change。
    if(Array.isArray(expected.orderedMedia)){
      if(proof.orderedSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
      const fields2=[...root.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')].filter(owns);
      if(fields2.length!==1||fields2[0].disabled||fields2[0].files.length)return {reason:"image_field_unconfirmed"};
      const field=fields2[0];
      const transfer=new DataTransfer();
      const extOf=mime=>({"image/png":"png","image/jpeg":"jpg","image/webp":"webp"})[mime];
      for(const item of expected.orderedMedia){
        if(typeof item.base64!=="string"||!extOf(item.mime))return {reason:"ordered_media_payload_unconfirmed"};
        transfer.items.add(new File([Uint8Array.from(atob(item.base64),c=>c.charCodeAt(0))],
          item.sha+"."+extOf(item.mime),{type:item.mime}));
      }
      field.files=transfer.files;
      const assigned=field.files;
      if(assigned.length!==expected.orderedMedia.length)return {reason:"original_files_not_bound"};
      const boundFiles=[];
      for(let i=0;i<expected.orderedMedia.length;i++){
        const file=assigned[i],want=expected.orderedMedia[i];
        if(!file||file.size!==want.bytes_len||file.type!==want.mime)return {reason:"original_files_not_bound"};
        const hex=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))]
          .map(b=>b.toString(16).padStart(2,"0")).join("");
        if(hex!==want.sha)return {reason:"original_files_not_bound"};
        boundFiles.push({position:i+1,sha256:hex});
      }
      if(!field.isConnected||field.files!==assigned||!editor.isConnected||
        readDraftText()!==expected.body||controls('[data-testid="attachments"]').length)
        return {reason:"original_file_or_editor_changed"};
      proof.orderedSent=true;
      proof.orderedBoundSha=boundFiles.map(f=>f.sha256);
      field.dispatchEvent(new Event("change",{bubbles:true}));
      return {imageSent:true,bound_files:boundFiles};
    }
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};''')

# ---- hunk 7: orderedTiles/orderedOk + ready + act
rep('''  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0)&&button&&
     !button.disabled&&button.getAttribute("aria-disabled")!=="true";''',
'''  const orderedTiles=expected.orderedSha?await collectOrderedTiles():null;
  const orderedOk=expected.orderedSha?Boolean(proof?.orderedSent&&
     orderedTiles&&orderedTiles.length===expected.orderedSha.length&&
     orderedTiles.every(tile=>tile.loaded&&(tile.src_kind==="blob"||tile.src_kind==="pbs"))):null;
  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.orderedSha?orderedOk:
       expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0)&&button&&
     !button.disabled&&button.getAttribute("aria-disabled")!=="true";''')

rep('''  if(phase==="act"){
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))''',
'''  if(phase==="act"){
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。有序多图按位置对比提交意图那一刻的快照——
    // 节点键与渲染源逐位一致(blob 内容不可变,键不变即字节不变;pbs 源
    // 携带稳定媒体 ID),任何位置换节点、重排或换源都视为已变,不点击。
    if(Array.isArray(expected.orderedSnapshot)){
      const nowTiles=orderedTiles||[];
      const same=nowTiles.length===expected.orderedSnapshot.length&&
        expected.orderedSnapshot.every((snap,i)=>nowTiles[i]&&nowTiles[i].key===snap.key&&nowTiles[i].src===snap.src);
      if(!ready||!same)return {reason:"composer_changed_after_intent"};
      button.click();
      return {clicked:true};
    }
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))''')

# ---- hunk 8: trailing orderedTiles in return object
rep('''    previewSrc:image?.currentSrc||image?.src||null};''',
'''    previewSrc:image?.currentSrc||image?.src||null,
    ...(orderedTiles?{orderedTiles,orderedReady:orderedOk}:{})};''')

# ---- hunk 9: sourceMediaList before sourceMedia
rep('''async function sourceMedia(send,pack){''',
'''// 有序多图取件:按冻结包 images[] 的顺序逐张取原件、核 SHA 与类型、
// 读固有尺寸。任何一张不符即整单拒绝,绝不只取第一张或跳过。
async function sourceMediaList(send,pack){
  if(!Array.isArray(pack.images)||pack.images.length<2)return null;
  const list=[];
  for(const img of pack.images){
    if(!Number.isSafeInteger(img.position)||img.position!==list.length+1||typeof img.href!=="string")
      throw Error("有序审定图位置或取件路径不符");
    const original=await send({action:"media",path:img.href});
    const bytes=bytesOf(original.base64);
    const sha=await sha256(bytes);
    if(sha!==img.id||original.mime!==img.mime)throw Error("有序审定原图指纹或类型不符");
    const bmp=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
    try{list.push({position:img.position,sha,mime:original.mime,base64:original.base64,
      bytes_len:bytes.length,width:bmp.width,height:bmp.height});}
    finally{bmp.close();}
  }
  return list;
}
async function sourceMedia(send,pack){''')

# ---- hunk 10: claim capability
rep('    protocol:PROTOCOL,prepared_image_resume:true});',
    '    protocol:PROTOCOL,prepared_image_resume:true,ordered_media:true});')

# ---- hunk 11: package prep
rep('''    const media=job.purpose==="reconcile"?null:await sourceMedia(send,p);''',
'''    const isOrdered=Array.isArray(p.images)&&p.images.length>=2&&p.schema==="x_short_media_v2";
    const media=job.purpose==="reconcile"||isOrdered?null:await sourceMedia(send,p);
    // 有序多图的审定原图逐张下载核验;对账单只需要形状与逐位 ID 对照,
    // 不需要原件字节。
    const orderedList=isOrdered&&job.purpose!=="reconcile"?await sourceMediaList(send,p):null;
    const orderedApproved=isOrdered?p.images.map((img,i)=>({id:img.id,
      width:orderedList?orderedList[i].width:null,height:orderedList?orderedList[i].height:null})):null;''')

rep('''      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id)};''',
'''      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id),
      ...(isOrdered?{orderedSha:orderedApproved.map(o=>o.id),orderedCount:p.images.length}:{})};''')

rep('''    const reuse=job.reuse_tab;
    let publicDocument=null;
    if(reuse){''',
'''    const reuse=job.reuse_tab;
    // 有序多图不支持预填重绑:v2 从未产生过 prepare_only 预填单,重绑
    // 语义(移除再装)会破坏节点连续性证据。如实停在未提交,不猜。
    if(reuse&&isOrdered)return finish("not_submitted",{reason:"ordered_media_rebind_unsupported"});
    let publicDocument=null;
    if(reuse){''')

# ---- hunk 12: ordered upload + observe machinery
rep('''      if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }
      const ready=await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);
      if(ready.stop)return finish("access_stop",ready.stop);
      if(!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (!ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":media&&!ready.imageReady?"image_preview":"submit_control"});''',
'''      let orderedState=null,orderedVerdict=null,orderedUpload=null;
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
      if(isOrdered&&!reuse){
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
        ...(orderedVerdict?{ordered_tiles:orderedVerdict.tiles}:{})});''')

# ---- hunk 13: evidence build
rep('''      const evidence=media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,''',
'''      const buildOrderedEvidence=()=>({kind:"ordered_original_upload",
        empty_before_upload:true,upload_count:1,upload_error:false,
        chain_resets:orderedChainResets,
        bound_files:orderedUpload.bound_files,
        tiles:orderedVerdict.tiles.map(tl=>({position:tl.position,proof:tl.proof,
          media_id:tl.media_id,chain:tl.chain,loaded:tl.loaded,source_sha256:tl.source_sha256}))});
      let evidence=isOrdered?buildOrderedEvidence():media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,''')

# ---- hunk 14: budget wait freshness
rep('''        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        let response;''',
'''        if(windowEnd!==null&&Date.now()>=windowEnd)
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
        let response;''')

# ---- hunk 15: budget-wait single-only re-check + act snapshot
rep('''        const still=await view("composer");
        if(still.stop)return finish("access_stop",still.stop);
        if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        await waiting(4000);''',
'''        if(!isOrdered){
          const still=await view("composer");
          if(still.stop)return finish("access_stop",still.stop);
          if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        }
        await waiting(4000);''')

rep('''      const click=await view("act",{...expected,previewSrc:ready.previewSrc});''',
'''      const orderedSnapshot=isOrdered&&orderedFacts?orderedFacts.map(fact=>({key:fact.key,src:fact.src})):null;
      const click=await view("act",{...expected,previewSrc:ready.previewSrc,orderedSnapshot});''')

# ---- hunk 16: public order verification
rep('''    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    const booked=await finish("confirmed",publicPost);''',
'''    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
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
      return finish("confirmed",{...publicPost,media_order_proof:"stable_media_ids"});
    }
    const booked=await finish("confirmed",publicPost);''')

# ---- hunk 17: next capability
rep('answer=await directCall({action:"next"});',
    'answer=await directCall({action:"next",ordered_media:true});')

open(p,'w',encoding='utf-8',newline='').write(src)
print('transplant applied, lines:',len(src.splitlines()))
