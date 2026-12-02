import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-shortmedia\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# ---- B4 mediaIdOf helper after portrait() helper ----
rep('''  const portrait=img=>{
    try{''',
'''  // 稳定媒体 ID 提取:pbs.twimg.com/media/<id>/ 的 path 段。cdn 变体、
  // 尺寸名与格式参数不影响;提取不到即无 ID,绝不从其他字段猜。
  const mediaIdOf=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com")return null;
      const m=url.pathname.match(/^\\/media\\/([A-Za-z0-9_-]{4,64})\\//);
      return m?m[1]:null;
    }catch{return null;}
  };
  const portrait=img=>{
    try{''','B4')

# ---- B11 public readback media_items + orderedCount-aware media_verified ----
rep('''        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;''',
'''        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
        // 有序多图:按 DOM 顺序逐位采集实读事实(位置/加载/宽高比/媒体 ID)。
        // 这里只采集不裁决;顺序证明由 worker 用提交前已证明的 ID 链对照。
        const orderedCount=Number.isSafeInteger(expected.orderedCount)?expected.orderedCount:null;
        const mediaItems=orderedCount?imgs.map((node,i)=>({position:i+1,
          loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
          width:node.naturalWidth||null,height:node.naturalHeight||null,
          aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
          media_id:mediaIdOf(node)})):null;''','B11a')

rep('''        media_verified:expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0}];''',
'''        media_verified:orderedCount!=null?
          (imgs.length===orderedCount&&mediaItems.every(item=>item.loaded)):
          expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0,
        ...(mediaItems?{media_items:mediaItems}:{})}];''','B11b')

# ---- B5 collectOrderedTiles after images/image computation in composer ----
rep('''  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"]').filter(owns): [];
  const image=images.length===1&&images[0].complete&&images[0].naturalWidth>0&&images[0].naturalHeight>0?images[0]:null;''',
'''  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"]').filter(owns): [];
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
  };''','B5')

# ---- B6 upload phase v2 branch ----
rep('''  if(phase==="upload"){
    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
    const fields=[...root.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')].filter(owns);
    if(fields.length!==1||fields[0].disabled||fields[0].files.length)return {reason:"image_field_unconfirmed"};''',
'''  if(phase==="upload"){
    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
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
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
    const fields=[...root.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')].filter(owns);
    if(fields.length!==1||fields[0].disabled||fields[0].files.length)return {reason:"image_field_unconfirmed"};''','B6')

# ---- B7 ready v2-aware ----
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
     !button.disabled&&button.getAttribute("aria-disabled")!=="true";''','B7')

# ---- B10 act v2 branch ----
rep('''  if(phase==="act"){
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    button.click();
    return {clicked:true};
  }''',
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
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    button.click();
    return {clicked:true};
  }''','B10')

# ---- B8 composer default return ordered fields ----
rep('''  return {account,accountBinding:proof?.reused?"retained_owned_prepared_tab":"same_document_home_to_composer",
    body:value,ready:Boolean(ready),editor:true,
    textMatches:proof.editor===editor&&textMatches,unexpectedTextNodes:strayText,
    imageReady:imageShape,attachmentCount:attachments.length,uploadError,
    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null};''',
'''  return {account,accountBinding:proof?.reused?"retained_owned_prepared_tab":"same_document_home_to_composer",
    body:value,ready:Boolean(ready),editor:true,
    textMatches:proof.editor===editor&&textMatches,unexpectedTextNodes:strayText,
    imageReady:imageShape,attachmentCount:attachments.length,uploadError,
    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null,
    ...(orderedTiles?{orderedTiles,orderedReady:orderedOk}:{})};''','B8')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('batch2 ok:',[x[2] for x in edits])
