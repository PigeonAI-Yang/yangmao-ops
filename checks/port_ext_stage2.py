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

# ---------- E4) collectOrderedTiles after image extraction ----------
rep("""  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"]').filter(owns): [];
  const image=images.length===1&&images[0].complete&&images[0].naturalWidth>0&&images[0].naturalHeight>0?images[0]:null;
  const imageShape=""",
    """  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"]').filter(owns): [];
  const image=images.length===1&&images[0].complete&&images[0].naturalWidth>0&&images[0].naturalHeight>0?images[0]:null;
  // 有序多图预览事实采集:只有本单是 v2 形状(expected.orderedSha)才发生。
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
  const imageShape=""",
    "E4 collectOrderedTiles")

# ---------- E5) ordered upload branch ----------
rep("""    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};""",
    """    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
    // 有序多图:一次有序绑定动作。全部审定原图按位置顺序装进同一个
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
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};""",
    "E5 ordered upload")

# ---------- E6) ready computation ----------
rep("""  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0)&&button&&
     !button.disabled&&button.getAttribute("aria-disabled")!=="true";""",
    """  const orderedTiles=expected.orderedSha?await collectOrderedTiles():null;
  const orderedOk=expected.orderedSha?Boolean(proof?.orderedSent&&
     orderedTiles&&orderedTiles.length===expected.orderedSha.length&&
     orderedTiles.every(tile=>tile.loaded&&(tile.src_kind==="blob"||tile.src_kind==="pbs"))):null;
  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.orderedSha?orderedOk:
       expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0)&&button&&
     !button.disabled&&button.getAttribute("aria-disabled")!=="true";""",
    "E6 ready computation")

# ---------- E7) act phase ordered snapshot ----------
rep("""  if(phase==="act"){
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    button.click();
    return {clicked:true};
  }""",
    """  if(phase==="act"){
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
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    button.click();
    return {clicked:true};
  }""",
    "E7 act ordered snapshot")

# ---------- E8) final return includes orderedTiles ----------
rep("""    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null};""",
    """    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null,
    ...(orderedTiles?{orderedTiles,orderedReady:orderedOk}:{})};""",
    "E8 final return tiles")

# ---------- E9) sourceMediaList after sourceMedia ----------
rep("""async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;""",
    """// 有序多图取件:按冻结包 images[] 的顺序逐张取原件、核 SHA 与类型、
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
    const image=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
    try{list.push({position:img.position,sha,mime:original.mime,bytes_len:bytes.length,
      base64:original.base64,width:image.width,height:image.height});}
    finally{image.close();}
  }
  return list;
}

async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;""",
    "E9 sourceMediaList")

if fails:
    print("FAILURES:"); [print(" -", f) for f in fails]; sys.exit(1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("stage2 written")
