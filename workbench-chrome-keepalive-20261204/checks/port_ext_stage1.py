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

# ---------- E1) importScripts ----------
rep('importScripts("x-lists.js", "x-list-transport.js", "relationship-follow.js", "growth-visible.js", "growth-chrome.js", "tab-ledger.js");',
    'importScripts("x-lists.js", "x-list-transport.js", "ordered-proof.js", "relationship-follow.js", "growth-visible.js", "growth-chrome.js", "tab-ledger.js");',
    "E1 importScripts")

# ---------- E2) mediaIdOf helper before portrait ----------
rep("""  const dialogs=()=>all(document,dialogSelector);
  const portrait=img=>{""",
    """  const dialogs=()=>all(document,dialogSelector);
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
  const portrait=img=>{""",
    "E2 mediaIdOf")

# ---------- E3) public readback media_items ----------
rep("""        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
      // 配图核验按原稿已审媒体数(由办理时包里的 media 决定,reconcile 也照旧),
      // 有图稿必须一图且完整加载,纯文字稿必须零图。
      const expectsImage=expected.expectsImage===true;
        return [{account:expected.account,body:checked.body,...clocks[0],link_evidence:checked.evidence,
        body_readback:checked.bodyReadback,
        link_card_count:checked.cardCount,link_card_target_verified:checked.cardTargetVerified,
        image_count:imgs.length,image_loaded:Boolean(image),
        image_width:image?.naturalWidth||null,image_height:image?.naturalHeight||null,
        // 配图核验按原稿已审媒体数:有图稿必须一图且完整加载,纯文字稿必须零图;
        // 不把平台公开图的 SHA/像素设为条件。
        media_verified:expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0}];""",
    """        const imgs=inRow('[data-testid="tweetPhoto"] img').filter(img=>!img.closest(cardSelector));
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
        // 有序多图:按 DOM 顺序逐位采集实读事实(位置/加载/宽高比/媒体 ID)。
        // 这里只采集不裁决;顺序证明由 worker 用提交前已证明的 ID 链对照。
        const orderedCount=Number.isSafeInteger(expected.orderedCount)?expected.orderedCount:null;
        const mediaItems=orderedCount?imgs.map((node,i)=>({position:i+1,
          loaded:Boolean(node.complete&&node.naturalWidth>0&&node.naturalHeight>0),
          width:node.naturalWidth||null,height:node.naturalHeight||null,
          aspect:node.naturalWidth>0&&node.naturalHeight>0?node.naturalWidth/node.naturalHeight:null,
          media_id:mediaIdOf(node)})):null;
      // 配图核验按原稿已审媒体数(由办理时包里的 media 决定,reconcile 也照旧),
      // 有图稿必须一图且完整加载,纯文字稿必须零图。
      const expectsImage=expected.expectsImage===true;
        return [{account:expected.account,body:checked.body,...clocks[0],link_evidence:checked.evidence,
        body_readback:checked.bodyReadback,
        link_card_count:checked.cardCount,link_card_target_verified:checked.cardTargetVerified,
        image_count:imgs.length,image_loaded:Boolean(image),
        image_width:image?.naturalWidth||null,image_height:image?.naturalHeight||null,
        // 配图核验按原稿已审媒体数:有图稿必须一图且完整加载,纯文字稿必须零图;
        // 不把平台公开图的 SHA/像素设为条件。
        media_verified:orderedCount!=null?
          (imgs.length===orderedCount&&mediaItems.every(item=>item.loaded)):
          expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0,
        ...(mediaItems?{media_items:mediaItems}:{})}];""",
    "E3 public media_items")

if fails:
    print("FAILURES:"); [print(" -", f) for f in fails]; sys.exit(1)
io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("stage1 written")
