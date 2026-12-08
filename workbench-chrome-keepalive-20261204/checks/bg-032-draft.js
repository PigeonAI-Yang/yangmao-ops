const jobs = new Set();
const stops = new Map();
const ORIGIN = "http://127.0.0.1:8774";
const WORKBENCH = "http://127.0.0.1:8774/browser-extension";
const PROTOCOL = "account-home-v6";
const VERSION = chrome.runtime.getManifest().version;
let reloading = false;
const engine = () => /\bEdg\//.test(navigator.userAgent)?"edge":/\bChrome\//.test(navigator.userAgent)?"chrome":null;
// 本机配对令牌:工作台页面(同源,受 same_host 保护)经桥发放一次,
// 服务工作者持久持有。之后自动接单的直发调用凭令牌通过服务端校验;
// 任意网页跨域写入没有令牌,照旧被拒。
async function pairingToken(){
  const {ym_pairing}=await chrome.storage.local.get("ym_pairing");
  return typeof ym_pairing==="string"&&ym_pairing?ym_pairing:null;
}
async function workbenchCall(tabId,body){
  const result=await chrome.tabs.sendMessage(tabId,{type:"bridge",body},{frameId:0});
  if(result?.error)throw Error(result.error);
  if(!result?.ok)throw Error("正式工作台没有回执");
  return result.ok;
}
async function directCall(body){
  if(body?.action==="media"){
    const p=body.path;
    if(typeof p!=="string"||!/^\/api\/days\/\d{4}-\d{2}-\d{2}\/media\/[A-Za-z0-9-]+\/[a-f0-9]{64}$/.test(p))
      throw Error("不是已登记稿图");
    const response=await fetch(ORIGIN+p,{cache:"no-store"});
    if(!response.ok)throw Error("审定原图读取失败");
    const blob=await response.blob();
    if(!["image/png","image/jpeg","image/webp"].includes(blob.type)||blob.size>4*1024*1024)
      throw Error("审定图格式或大小不符");
    const bytes=new Uint8Array(await blob.arrayBuffer());
    let raw="";
    for(let i=0;i<bytes.length;i+=8192)raw+=String.fromCharCode(...bytes.subarray(i,i+8192));
    return {base64:btoa(raw),mime:blob.type};
  }
  const headers={"Content-Type":"application/json"};
  const token=await pairingToken();
  if(token)headers["X-YM-Extension-Pairing"]=token;
  const r=await fetch(ORIGIN+"/api/browser-extension/jobs",{method:"POST",
    headers,body:JSON.stringify(body)});
  const result=await r.json();
  if(!r.ok)throw Error("refused: "+(result.error||"工作台请求未完成"));
  return result;
}
const waiting = ms => new Promise(resolve=>setTimeout(resolve,ms));
const originalLink = (value,account) => {
  if(typeof value!=="string")return false;
  const match=/^https:\/\/x\.com\/([A-Za-z0-9_]{1,15})\/status\/[1-9]\d{14,19}$/.exec(value);
  return Boolean(match&&(!account||"@"+match[1].toLowerCase()===account));
};

chrome.webRequest.onHeadersReceived.addListener(info=>{
  const prior=stops.get(info.tabId);
  // 只在本单业务标签注册后记录;已有主文档级停点时不再追加(全停点已经
  // 冻结本单),但「只有窄停点」的条目不能挡住后续的主文档停点登记。
  if(!stops.has(info.tabId)||prior?.reason)return;
  const status=info.statusCode;
  if(![401,403,429].includes(status))return;
  const headers=info.responseHeaders||[];
  const read=name=>headers.find(h=>h.name.toLowerCase()===name)?.value;
  const epoch=Date.parse(info.timeStamp?new Date(info.timeStamp).toISOString():new Date().toISOString());
  const timing=(raw,relative)=>{
    if(!raw)return {state:"not_seen"};
    const number=/^\d{1,12}$/.test(raw)?Number(raw):null;
    const ms=number===null?Date.parse(raw):relative?epoch+number*1000:number*1000;
    return Number.isFinite(ms)&&ms>=epoch&&ms<=epoch+30*86400000?
      {state:"observed",time:new Date(ms).toISOString()}:{state:"unconfirmed"};
  };
  const stop={reason:status===429?"rate_limit":status===401?"login":"forbidden",http_status:status,
    endpoint:(()=>{try{return new URL(info.url).pathname.slice(0,120)}catch{return null}})(),
    network:{observed_at:new Date(epoch).toISOString(),request_type:info.type==="main_frame"?"document":"page_api",
      retry_after:timing(read("retry-after"),true),reset:timing(read("x-rate-limit-reset"),false)}};
  // 停点分级:主文档的登录/挑战/拒绝/限流、以及登录态类的 401/403,
  // 是全停点,立即冻结本单。单次子请求 429 只是受影响的那一步的证据,
  // 记进 narrow 侧账、随回执上交,不冻结无关输入、编辑或本地操作,
  // 也不自动重试——平台给的 retry-after/reset 是最早可人工核验的时刻。
  const document_stop=info.type==="main_frame"||status!==429;
  if(document_stop){
    stops.set(info.tabId,{...stop,narrow:prior?.narrow||[]});
  }else{
    const narrow=[...(prior?.narrow||[]),stop].slice(-12);
    stops.set(info.tabId,prior?{...prior,narrow}:{narrow});
  }
},{urls:["https://x.com/*"],types:["main_frame","xmlhttprequest"]},["responseHeaders"]);

async function inspect(phase, expected) {
  try{
  if(location.origin!==expected.origin)return {reason:"unexpected_origin"};
  const rendered=el=>el.getClientRects().length&&!el.closest('[hidden]')&&getComputedStyle(el).visibility==="visible";
  const visible=el=>rendered(el)&&!el.closest('[aria-hidden="true"]');
  const all=(root,s)=>[...root.querySelectorAll(s)].filter(visible);
  const one=(root,s)=>{const list=all(root,s);return list.length===1?list[0]:null;};
  const text=el=>(el?.innerText||"").trim();
  const normalized=s=>s.replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\n+$/,"");
  const path=location.pathname.replace(/\/$/,"");
  const notices=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,[role="alertdialog"] h1,[role="alertdialog"] h2,[role="heading"],main h1,main h2').map(text);
  const pageStop=(reason)=>({stop:{reason}});
  if(/^\/(?:login|i\/flow\/login)(?:\/|$)/.test(path)||all(document,'input[autocomplete="current-password"]').length||
     notices.some(s=>/^(sign in to x|log in to x|登录 x)[.!。]?$/i.test(s)))return pageStop("login");
  if(/^\/account\/access(?:\/|$)/.test(path)||all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length||
     notices.some(s=>/^(verify your identity|prove you are human|complete the security check|完成安全验证|验证你的身份)[.!。]?$/i.test(s)))return pageStop("challenge");
  if(notices.some(s=>/^(too many requests|rate limit exceeded|请求过于频繁)[.!。]?$/i.test(s)))return pageStop("rate_limit");
  if(notices.some(s=>/^(access denied|forbidden|访问被拒绝)[.!。]?$/i.test(s)))return pageStop("forbidden");
  const profilePath="/"+expected.account.slice(1);
  const profileURL=expected.origin+profilePath;
  const handles=el=>[...new Set((text(el).match(/@[A-Za-z0-9_]{1,15}\b/g)||[]).map(x=>x.toLowerCase()))];
  const resolutions='[data-testid="SideNav_AccountSwitcher_Button"]';
  const dialogSelector='[role="dialog"],[role="alertdialog"]';
  const dialogs=()=>all(document,dialogSelector);
  const portrait=img=>{
    try{
      const url=new URL(img.currentSrc||img.src);
      if(url.origin!=="https://pbs.twimg.com"||!/^\/profile_images\/\d+\//.test(url.pathname))return null;
      return url.pathname.replace(/_(?:normal|bigger|mini|400x400)(?=\.[a-z]+$)/i,"");
    }catch{return null;}
  };
  if(phase==="identity"||phase==="open_native"){
    if(location.href!==expected.startURL||dialogs().length)return {reason:"unexpected_home_or_modal"};
    const switcher=one(document,resolutions);
    const profile=one(document,'a[data-testid="AppTabBar_Profile_Link"][href]');
    const account=handles(switcher);
    if(account.some(a=>a!==expected.account)||profile&&profile.href.toLowerCase()!==profileURL)
      return {reason:"wrong_account"};
    const lines=switcher?text(switcher).split("\n").map(line=>line.trim()).filter(line=>line&&!line.startsWith("@")):[];
    const names=[...new Set(lines)];
    const displayName=names.length===1?names[0]:null;
    if(!switcher||!profile||!displayName)return {reason:"home_account_unconfirmed"};
    if(phase==="identity")return {proofReady:true};
    const candidates=all(document,'[data-testid="SideNav_NewTweet_Button"],nav a[href]')
      .filter(node=>(node instanceof HTMLAnchorElement?node.href===expected.origin+expected.composePath:
        node instanceof HTMLButtonElement&&node.dataset.testid==="SideNav_NewTweet_Button"&&!node.disabled)&&
        node.getAttribute("aria-disabled")!=="true"&&!node.closest('[role="dialog"]'));
    if(candidates.length!==1)return {reason:"native_compose_unconfirmed"};
    const portraits=[...new Set(all(switcher,"img").map(portrait).filter(Boolean))];
    globalThis.__ymOwnComposer={nonce:expected.nonce,account:expected.account,displayName,
      portrait:portraits.length===1?portraits[0]:null};
    candidates[0].click();
    return {opened:true};
  }
  if(phase==="hint"){
    const controls=all(document,'[data-testid="toast"] a[href]');
    const urls=[...new Set([location.href,...controls.map(a=>a.href)]
      .filter(u=>u.startsWith(profileURL+"/status/")&&/^[1-9]\d{14,19}$/.test(u.slice(profileURL.length+8))))];
    return {permalink:urls.length===1?urls[0]:null};
  }
  if(phase==="public"||phase==="published_profile"){
    const direct=phase==="public";
    if(location.href!==(direct?expected.permalink:profileURL))return {reason:"public_target_changed"};
    const intentSecond=Math.floor(Date.parse(expected.intentAt)/1000)*1000;
    const tweet='article[data-testid="tweet"]';
    function matchesPost(pick){
      const columns=pick(document,'[data-testid="primaryColumn"]');
      if(columns.length!==1)return [];
      return pick(columns[0],tweet).flatMap(row=>{
        const inRow=(selector)=>pick(row,selector).filter(node=>node.closest(tweet)===row);
        const authors=inRow('[data-testid="User-Name"]');
        const author=authors.length===1?authors[0]:null;
        if(!author||!pick(author,'a[href]').some(a=>a.href.toLowerCase()===profileURL)||
           !handles(author).includes(expected.account))return [];
        const copies=inRow('[data-testid="tweetText"]');
        if(copies.length!==1||normalized(copies[0].innerText)!==expected.body)return [];
        const clocks=inRow('time[datetime]').flatMap(clock=>{
          const permalink=clock.closest('a[href]')?.href;
          if(!permalink?.startsWith(profileURL+'/status/')||!/^[1-9]\d{14,19}$/.test(permalink.slice(profileURL.length+8))||
             direct&&permalink!==expected.permalink)return [];
          const published=Date.parse(clock.dateTime);
          if(!Number.isFinite(published)||!direct&&(published<intentSecond||published>Date.now()+5000))return [];
          return [{permalink,published_at:clock.dateTime}];
        });
        if(clocks.length!==1)return [];
        const imgs=inRow('[data-testid="tweetPhoto"] img');
        const image=imgs.length===1&&imgs[0].complete&&imgs[0].naturalWidth&&imgs[0].naturalHeight?imgs[0]:null;
      // 配图核验按原稿已审媒体数(由办理时包里的 media 决定,reconcile 也照旧),
      // 有图稿必须一图且完整加载,纯文字稿必须零图。
      const expectsImage=expected.expectsImage===true;
        return [{account:expected.account,body:expected.body,...clocks[0],image_count:imgs.length,image_loaded:Boolean(image),
        image_width:image?.naturalWidth||null,image_height:image?.naturalHeight||null,
        // 配图核验按原稿已审媒体数:有图稿必须一图且完整加载,纯文字稿必须零图;
        // 不把平台公开图的 SHA/像素设为条件。
        media_verified:expectsImage?(imgs.length===1&&Boolean(image)):imgs.length===0}];
      });
    }
    if(!direct){
      if(!Number.isFinite(intentSecond)||dialogs().length)return {reason:"profile_read_unconfirmed"};
      const matches=matchesPost(all).filter(post=>post.media_verified);
      if(matches.length>1)return {reason:"profile_post_ambiguous"};
      return matches[0]?{permalink:matches[0].permalink}:{reason:"profile_post_not_verified"};
    }
    const normal=matchesPost(all);
    if(normal.length===1&&normal[0].media_verified)return normal[0];
    const shown=dialogs();
    const leaves=shown.filter(root=>!shown.some(other=>other!==root&&root.contains(other)));
    const prompt=leaves.length===1?leaves[0]:null;
    if(!prompt||!shown.every(root=>root===prompt||root.contains(prompt)))return {};
    const hasLine=(value,pattern)=>value.split(/\n+/).some(line=>pattern.test(line.trim()));
    const heading=/^(?:尝试推广这个帖子|Try promoting this post)[!！.]?$/i;
    const later=/^(?:以后再说|Not now|Maybe later)$/i;
    const promote=/^(?:立即推广知名度|Promote(?: this post| now)?|Boost (?:visibility|awareness)(?: now)?)$/i;
    const labels=all(prompt,'button,[role="button"],a[href]').map(node=>node.getAttribute('aria-label')?.trim()||text(node));
    if(!hasLine(text(prompt),heading)||labels.filter(label=>later.test(label)).length!==1||
       labels.filter(label=>promote.test(label)).length!==1)return {reason:"public_dialog_unconfirmed"};
    // This notice hides the laid-out permalink article from accessibility, not from the document.
    const behindNotice=(root,selector)=>[...root.querySelectorAll(selector)].filter(el=>rendered(el)&&!shown.some(dialog=>dialog.contains(el)));
    const behind=matchesPost(behindNotice);
    return behind.length===1&&behind[0].media_verified?{...behind[0],readback_context:"promotion_notice"}:{};
  }
  if(path!==expected.composePath)return {reason:"wrong_composer"};
  const proof=globalThis.__ymOwnComposer;
  const readPrepared=(phase==="observe_prepared"||phase==="rebind_prepared")&&expected.reuse===true;
  if(phase!=="diagnose"&&!readPrepared&&(proof?.nonce!==expected.nonce||proof.account!==expected.account))return {reason:"composer_document_changed"};
  const accounts=handles(one(document,resolutions));
  if(accounts.some(a=>a!==expected.account))return {reason:"wrong_account"};
  const candidates=[...document.querySelectorAll('[data-testid="tweetTextarea_0"]')];
  const checks=candidates.map(node=>{
    const root=node.closest(dialogSelector);
    const blocked=node.closest('[hidden],[aria-hidden="true"],[inert],[aria-disabled="true"],[aria-readonly="true"]');
    const reason=blocked?"hidden_inert_disabled_or_readonly":!node.isContentEditable?"not_writable":
      !visible(node)?"not_visible":!root?"no_owning_dialog":!visible(root)?"owning_dialog_not_visible":null;
    return {node,reason,role:node.getAttribute("role")==="textbox"?"textbox":null};
  });
  const editors=checks.filter(item=>!item.reason);
  const diagnostics={candidate_count:candidates.length,writable_count:editors.length,
    candidates:checks.slice(0,12).map(({reason,role})=>({reason,role})),dialog_count:dialogs().length,
    same_document_binding:proof?.account===expected.account};
  if(editors.length>1)return {reason:"composer_ambiguous",diagnostics};
  const editor=editors[0]?.node;
  if(!editor)return {reason:"composer_unconfirmed",diagnostics};
  // Outer modal shells are layout wrappers. Use only the nearest owning dialog.
  const root=editor.closest(dialogSelector);
  const owns=node=>node.closest(dialogSelector)===root;
  const controls=selector=>all(root,selector).filter(owns);
  const singleControl=selector=>{const matches=controls(selector);return matches.length===1?matches[0]:null;};
  const avatars=controls('[data-testid="Tweet-User-Avatar"],[data-testid="tweetAvatar"],[data-testid^="UserAvatar-Container-"],[role="img"][aria-label],a[href],img[alt]');
  const authorProven=avatars.some(node=>
    node instanceof HTMLAnchorElement&&node.href.toLowerCase()===profileURL||
    node.getAttribute("data-testid")==="UserAvatar-Container-"+expected.account.slice(1)||
    proof?.displayName&&[node.getAttribute("alt"),node.getAttribute("aria-label")].some(value=>value?.trim()===proof.displayName)||
    node instanceof HTMLImageElement&&proof?.portrait&&portrait(node)===proof.portrait);
  if(phase==="diagnose")return {reason:authorProven?"composer_observed":"composer_author_unconfirmed",diagnostics:{
    ...diagnostics,author_matched:Boolean(authorProven),empty:!normalized(editor.innerText||""),
    owning_dialog_visible:visible(root),draft_markup:Boolean(editor.querySelector('[data-contents="true"]'))
  }};
  if(!authorProven)return {reason:"composer_author_unconfirmed",diagnostics};
  const account=expected.account;
  const value=normalized(editor.innerText);
  const attachments=controls('[data-testid="attachments"]');
  const draft=editor.querySelector('[data-contents="true"]');
  const leaves=draft&&all(draft,'[data-text="true"]').filter(node=>node.closest('[contenteditable="true"]')===editor);
  let strayText=false;
  if(value!==""&&draft){
    const walker=document.createTreeWalker(editor,NodeFilter.SHOW_TEXT);
    for(let node=walker.nextNode();node;node=walker.nextNode()){
      const parent=node.parentElement;
      if(parent&&visible(parent)&&normalized(node.data).trim()&&!parent.closest('[data-text="true"]')){
        strayText=true;
        break;
      }
    }
  }
  const textMatches=value===expected.body&&Boolean(leaves?.length)&&!strayText;
  const uploadError=all(document,'[role="alert"],[data-testid="toast"],[data-testid="error-detail"]').some(node=>
    /(?:failed to upload|upload failed|could not upload|media failed|上传.{0,10}失败|无法上传)/i.test(text(node)));
  const images=attachments.length===1?all(attachments[0],'[data-testid="tweetPhoto"] img,img[src^="blob:"]').filter(owns): [];
  const image=images.length===1&&images[0].complete&&images[0].naturalWidth>0&&images[0].naturalHeight>0?images[0]:null;
  const imageShape=Boolean(image&&expected.media?.width>0&&expected.media?.height>0&&
    Math.abs((image.naturalWidth/image.naturalHeight)/(expected.media.width/expected.media.height)-1)<=0.02);
  const previewSrc=image?.currentSrc||image?.src||null;
  const button=singleControl('button[data-testid="tweetButton"]');
  if(readPrepared){
    const removers=controls('button[data-testid="removeMedia"],[role="button"][data-testid="removeMedia"],button[aria-label]')
      .filter(node=>node.dataset.testid==="removeMedia"||
        (attachments[0]?.contains(node)&&/^(remove( (media|image|photo))?|移除(图片|媒体|照片)?|删除(图片|媒体|照片)|移除(圖片|媒體)|刪除(圖片|媒體))$/i.test(node.getAttribute("aria-label")||"")));
    const remove=removers.length===1&&!removers[0].disabled&&removers[0].getAttribute("aria-disabled")!=="true"?removers[0]:null;
    const diag={...diagnostics,author_matched:Boolean(authorProven),text_matches:textMatches,
      attachment_count:attachments.length,image_count:images.length,displayed_width:image?.naturalWidth||null,
      displayed_height:image?.naturalHeight||null,image_loaded:Boolean(image),image_shape:imageShape,upload_error:uploadError,
      remove_control_count:removers.length,remove_control_available:Boolean(remove)};
    if(!textMatches||!imageShape||uploadError||!previewSrc)return {reason:"prepared_tab_changed",diagnostics:diag};
    if(!remove)return {reason:"attachment_remove_control_unconfirmed",diagnostics:diag};
    if(phase==="observe_prepared")return {reason:"prepared_image_observed",diagnostics:diag,previewSrc};
    if(previewSrc!==expected.previewSrc||proof?.rebindStarted)return {reason:"prepared_tab_changed",diagnostics:diag};
    globalThis.__ymOwnComposer={...proof,account,nonce:expected.nonce,editor,imageSent:false,reused:true,rebindStarted:true};
    remove.click();
    return {removedRequested:true};
  }
  if(phase==="prepare_text"){
    if(value!==""||attachments.length)return {reason:"draft_already_populated"};
    const leaf=draft?.querySelector('[data-text="true"]')||draft?.querySelector('[data-block="true"]');
    if(!leaf||proof.editor)return {reason:"draft_input_handler_unconfirmed"};
    editor.focus({preventScroll:true});
    const range=document.createRange();range.selectNodeContents(leaf);range.collapse(true);
    const selected=document.getSelection();selected.removeAllRanges();selected.addRange(range);
    if(document.activeElement!==editor||!selected.isCollapsed||!editor.contains(selected.anchorNode))
      return {reason:"text_focus_unconfirmed"};
    proof.editor=editor;
    // 输入本身由服务工作者逐字进行:每一字是真实键盘事件
    // (Input.dispatchKeyEvent / Input.insertText,与旧系统 Playwright
    // keyboard.type 同一管线),每字之间由页外校验净增长。
    return {focused:true,hasFocus:document.hasFocus()};
  }
  if(proof.editor&&proof.editor!==editor)return {reason:"editor_changed_after_text_input"};
  if(phase==="upload"){
    if(proof.editor!==editor||!textMatches)return {reason:"text_changed_before_upload"};
    if(!expected.media||proof.imageSent||attachments.length||uploadError)return {reason:"image_target_already_used"};
    const fields=[...root.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')].filter(owns);
    if(fields.length!==1||fields[0].disabled||fields[0].files.length)return {reason:"image_field_unconfirmed"};
    const bytes=Uint8Array.from(atob(expected.media.base64),c=>c.charCodeAt(0));
    const ext={ "image/png":"png","image/jpeg":"jpg","image/webp":"webp" }[expected.media.mime];
    const transfer=new DataTransfer();
    const field=fields[0];
    transfer.items.add(new File([bytes],expected.media.sha+"."+ext,{type:expected.media.mime}));
    field.files=transfer.files;
    const assigned=field.files;
    const file=assigned.length===1?assigned[0]:null;
    if(!file||file.size!==bytes.length||file.type!==expected.media.mime)return {reason:"original_file_not_bound"};
    const fingerprint=[...new Uint8Array(await crypto.subtle.digest("SHA-256",await file.arrayBuffer()))]
      .map(b=>b.toString(16).padStart(2,"0")).join("");
    if(fingerprint!==expected.media.sha||!field.isConnected||field.files!==assigned||!editor.isConnected||
      normalized(editor.innerText)!==expected.body||controls('[data-testid="attachments"]').length)
      return {reason:"original_file_or_editor_changed"};
    proof.imageSent=true;
    proof.uploadedSha=fingerprint;
    field.dispatchEvent(new Event("change",{bubbles:true}));
    return {imageSent:true};
  }
  const ready=proof?.editor===editor&&textMatches&&!uploadError&&
     Boolean(expected.media?proof.imageSent&&proof.uploadedSha===expected.media.sha&&imageShape:attachments.length===0)&&button&&
     !button.disabled&&button.getAttribute("aria-disabled")!=="true";
  if(phase==="act"){
    // 有图稿核对预览未在提交意图后改变;纯文字稿没有预览可核,以 ready 的
    // 零附件与正文一致为准。
    if(!ready||(expected.media&&(!expected.previewSrc||expected.previewSrc!==(image?.currentSrc||image?.src))))
      return {reason:"composer_changed_after_intent"};
    button.click();
    return {clicked:true};
  }
  return {account,accountBinding:proof?.reused?"retained_owned_prepared_tab":"same_document_home_to_composer",
    body:value,ready:Boolean(ready),editor:true,
    textMatches:proof.editor===editor&&textMatches,unexpectedTextNodes:strayText,
    imageReady:imageShape,attachmentCount:attachments.length,uploadError,
    uploadedSha:proof?.uploadedSha||null,imageWidth:image?.naturalWidth||null,imageHeight:image?.naturalHeight||null,
    previewSrc:image?.currentSrc||image?.src||null};
  }catch(error){
    return {reason:"page_script_exception",exception:{
      phase,name:String(error?.name||"Error").slice(0,80),message:String(error?.message||error).slice(0,220)
    }};
  }
}

const bytesOf=value=>Uint8Array.from(atob(value),c=>c.charCodeAt(0));
const sha256=async bytes=>[...new Uint8Array(await crypto.subtle.digest("SHA-256",bytes))]
  .map(b=>b.toString(16).padStart(2,"0")).join("");
async function sourceMedia(send,pack){
  if(!pack.media?.id)return null;
  const original=await send({action:"media",path:pack.media.href});
  const bytes=bytesOf(original.base64);
  const sha=await sha256(bytes);
  if(sha!==pack.media.id||original.mime!==pack.media.mime)throw Error("审定原图指纹或类型不符");
  const image=await createImageBitmap(new Blob([bytes],{type:original.mime}),{imageOrientation:"from-image"});
  try{return {sha,base64:original.base64,mime:original.mime,width:image.width,height:image.height};}
  finally{image.close();}
}

// pickWindow locates the execution context. The workbench window is preferred
// so the operator sees business tabs beside it; an autonomous (page-closed) run
// falls back to the last focused normal window or opens one of its own.
async function pickWindow(workbench){
  if(workbench){
    try{
      const own=await chrome.tabs.get(workbench.id);
      if(!own.incognito)return own.windowId;
    }catch{}
  }
  try{
    const last=await chrome.windows.getLastFocused({windowTypes:["normal"]});
    if(last&&!last.incognito)return last.id;
  }catch{}
  return (await chrome.windows.create({focused:true})).id;
}

// ─── 真实键盘输入(移植自 pyaireader x_interaction.py::_human_type 的行为,
// 管线改用 Playwright 在 Chrome 上的同一条:CDP Input.dispatchKeyEvent
// 送 ASCII 键,Input.insertText 送非 ASCII 字符)────────────────────────
// 旧系统从未用过 DOM execCommand;0.2.0 的 insertText 捷径在 Draft.js 里
// 造成前缀反复重插(实测 18 字正文叠写成数千字),已废弃。
const ASCII_KEYS=(()=>{
  const keys={};
  const put=(ch,key,code,keyCode,shift)=>keys[ch]={key,code,windowsVirtualKeyCode:keyCode,nativeVirtualKeyCode:keyCode,shift:shift?8:0};
  for(const ch of "abcdefghijklmnopqrstuvwxyz")put(ch,ch,"Key"+ch.toUpperCase(),ch.toUpperCase().charCodeAt(0),false);
  for(const ch of "ABCDEFGHIJKLMNOPQRSTUVWXYZ")put(ch,ch,"Key"+ch,ch.charCodeAt(0),true);
  const digits="0123456789";
  const shifted=")!@#$%^&*(";
  for(let i=0;i<10;i++){
    put(digits[i],digits[i],"Digit"+digits[i],48+i,false);
    put(shifted[i],shifted[i],"Digit"+digits[i],48+i,true);
  }
  put(" "," ","Space",32,false);
  const basePunct={"-":["Minus",189],"=":["Equal",187],",":["Comma",188],".":["Period",190],"/":["Slash",191],
    ";":["Semicolon",186],"'":["Quote",222],"\\":["Backslash",220],"[":["BracketLeft",219],"]":["BracketRight",221],"`":["Backquote",192]};
  const shiftPunct={"_":"-", "+":"=", "<":",", ">":".", "?":"/", ":":";", '"':"'", "|":"\\", "{":"[", "}":"]", "~":"`"};
  for(const [ch,[code,vk]] of Object.entries(basePunct))put(ch,ch,code,vk,false);
  for(const [ch,base] of Object.entries(shiftPunct)){const [code,vk]=basePunct[base];put(ch,ch,code,vk,true);}
  return keys;
})();
const SPECIAL_KEYS={
  "Backspace":{key:"Backspace",code:"Backspace",windowsVirtualKeyCode:8,nativeVirtualKeyCode:8},
  "Enter":{key:"Enter",code:"Enter",windowsVirtualKeyCode:13,nativeVirtualKeyCode:13,text:"\r"},
};

async function debuggerCommand(tabId,method,params){
  return await chrome.debugger.sendCommand({tabId},method,params);
}
// One character or key as a real input event, mirroring Playwright's
// keyboard.type semantics: ASCII goes down as keydown+keyup with text,
// everything else uses Input.insertText (Playwright's own CJK path).
async function dispatchCharacter(tabId,char){
  if(char==="\n"||char==="\r"){
    const k=SPECIAL_KEYS.Enter;
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyDown",key:k.key,code:k.code,
      windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,text:k.text,modifiers:0});
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:k.key,code:k.code,
      windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
    return;
  }
  const spec=ASCII_KEYS[char];
  if(spec){
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyDown",key:spec.key,code:spec.code,
      windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.nativeVirtualKeyCode,
      text:char,modifiers:spec.shift});
    await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:spec.key,code:spec.code,
      windowsVirtualKeyCode:spec.windowsVirtualKeyCode,nativeVirtualKeyCode:spec.nativeVirtualKeyCode,
      modifiers:spec.shift});
    return;
  }
  await debuggerCommand(tabId,"Input.insertText",{text:char});
}
async function dispatchBackspace(tabId){
  const k=SPECIAL_KEYS.Backspace;
  await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"rawKeyDown",key:k.key,code:k.code,
    windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
  await debuggerCommand(tabId,"Input.dispatchKeyEvent",{type:"keyUp",key:k.key,code:k.code,
    windowsVirtualKeyCode:k.windowsVirtualKeyCode,nativeVirtualKeyCode:k.nativeVirtualKeyCode,modifiers:0});
}

// Read the composer editor state in-page. This is the sole source of truth
// for the per-character net-growth verification.
async function composerRead(tabId,documentId){
  const target=documentId?{tabId,documentIds:[documentId]}:{tabId};
  const [entry]=await chrome.scripting.executeScript({target,func:()=>{
    const editor=document.querySelector('[data-testid="tweetTextarea_0"][contenteditable="true"]');
    if(!editor)return {editor:false};
    const normalized=s=>s.replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\n+$/,"");
    return {editor:true,focused:document.activeElement===editor&&document.hasFocus(),
      text:normalized(editor.innerText||"")};
  }});
  return entry?.result||{editor:false};
}

const typePause=ms=>new Promise(resolve=>setTimeout(resolve,ms));
// Wait for the editor to reach exactly `want` (up to ~900ms). Corruption —
// text that is neither a prefix of want nor a superstring — is reported
// immediately instead of being waited out.
async function expectComposerText(tabId,want,documentId){
  for(let i=0;i<12;i++){
    const s=await composerRead(tabId,documentId);
    if(!s.editor)return {ok:false,reason:"editor_lost",got:s.text??null};
    if(s.text===want)return s.focused?{ok:true}:{ok:false,reason:"editor_focus_lost",got:s.text};
    if(!(s.text.startsWith(want)||want.startsWith(s.text)))return {ok:false,reason:"composer_text_corrupted",got:s.text.slice(0,400),length:s.text.length};
    await typePause(75);
  }
  const s=await composerRead(tabId,documentId);
  return {ok:false,reason:"text_not_landing",got:s.text,want};
}

// Plain accurate typing: each character is a real key event (ASCII keys via
// CDP keydown/keyup with proper key codes, non-ASCII via CDP insertText —
// the same transport split Selenium and Playwright use). No cadence
// imitation: the loop advances strictly on the editor's actual state —
// every write is verified by reading the editor back, and the next character
// is sent only after the editor has confirmed the exact net growth of the
// previous one. Any mismatch stops the loop before the draft can grow
// wrong — there is no path that continues typing into a corrupted draft.
// No simulated mistakes, delays or other disguised behavior: the input is
// the approved text, typed accurately, nothing else.
// stopCheck() returns a recorded access stop, if any; input halts on it.
async function typeComposerBody(tabId,body,{stopCheck=()=>null,documentId=null}={}){
  await chrome.debugger.attach({tabId},"1.3");
  try{
    const chars=[...body];
    let typed="";
    const verify=async want=>{
      const result=await expectComposerText(tabId,want,documentId);
      if(!result.ok)return result;
      return null;
    };
    for(const char of chars){
      const stopped=stopCheck();
      if(stopped)return {stop:stopped,typed};
      await dispatchCharacter(tabId,char);
      typed+=char;
      const bad=await verify(typed);
      if(bad)return {...bad,typed,stage:"character_insert"};
    }
    const stopped=stopCheck();
    if(stopped)return {stop:stopped,typed};
    return {textSent:true,chars:chars.length};
  }finally{
    try{await chrome.debugger.detach({tabId});}catch{}
  }
}

async function execute(message,workbench){
  const browser=engine();
  if(!browser)throw Error("这是 Chrome / Edge 扩展");
  const send=workbench?(body=>workbenchCall(workbench.id,body)):directCall;
  const {job}=await send({action:message.permalink?"reconcile":"claim",id:message.id,permalink:message.permalink,engine:browser,
    protocol:PROTOCOL,prepared_image_resume:true});
  if(!job)return {error:"本单未领取。请刷新工作台查看状态。"};
  let intent=job.purpose==="reconcile", tab=null, known=null;
  const core={id:job.id,lease:job.lease};
  // 窄停点(单次子请求 429)随回执上交:只取最近四条,保留类别与平台恢复
  // 提示,供人工核验;它们不构成访问停点,服务端不会据此冻结任何通道。
  const narrowEvidence=()=>{
    const entries=tab==null?null:stops.get(tab.id)?.narrow;
    if(!entries?.length)return null;
    return entries.slice(-4).map(e=>({reason:e.reason,http_status:e.http_status,network:e.network}));
  };
  const finish=(state,receipt)=>{
    const narrow=narrowEvidence();
    return send({action:"finish",...core,state,receipt:narrow?{...receipt,narrow_stops:narrow}:receipt});
  };
  try{
    const params=job.browser;
    if(params?.origin!=="https://x.com"||params.start_url!==params.origin+"/home"||
      params.compose_path!=="/compose/post"||!/^@[a-z0-9_]{1,15}$/.test(params.account)||
      params.mode!==(job.purpose==="reconcile"?"reconcile":"compose"))throw Error("缺本单业务与账号参数");
    const p=job.package;
    const media=job.purpose==="reconcile"?null:await sourceMedia(send,p);
    const imageMeta=media?{sha:media.sha,width:media.width,height:media.height}:null;
    const expected={account:params.account,origin:params.origin,startURL:params.start_url,composePath:params.compose_path,
      nonce:crypto.randomUUID(),body:p.body,media:imageMeta,expectsImage:Boolean(p.media?.id)};
    const windowId=await pickWindow(workbench);
    const reuse=job.reuse_tab;
    if(reuse){
      if(reuse.media_mode!=="replace_once"||!Number.isSafeInteger(reuse.tab_id)||typeof reuse.document_id!=="string")
        return finish("not_submitted",{reason:"prepared_tab_changed"});
      tab=await chrome.tabs.get(reuse.tab_id);
      if(tab.incognito||tab.windowId!==windowId||tab.url!==expected.origin+expected.composePath||
         tab.pendingUrl&&tab.pendingUrl!==tab.url)return finish("not_submitted",{reason:"prepared_tab_changed"});
      await chrome.tabs.update(tab.id,{active:true});
    }else{
      // Reserve an empty tab first so the initial response can be observed.
      tab=await chrome.tabs.create({windowId,url:"about:blank",active:true});
    }
    stops.set(tab.id,null);
    if(job.purpose!=="reconcile")await send({action:"bind_tab",...core,tab_id:tab.id,version:VERSION});
    // 只有主文档级停点(带 reason 的顶层条目)冻结本单;narrow-only 条目
    // 是受影响步骤的证据,不停止输入、编辑或本地操作。
    const checked=()=>{
      const entry=stops.get(tab.id);
      return entry?.reason?entry:null;
    };
    async function view(phase,input=expected){
      try{
        if(checked())return {stop:checked()};
        if(["open_native","prepare_text","upload","act","rebind_prepared"].includes(phase)){
          const own=await chrome.tabs.get(tab.id);
          if(!own.active||own.windowId!==windowId)return {reason:"business_tab_no_longer_active"};
        }
        const target=reuse&&!["hint","public","published_profile"].includes(phase)?{tabId:tab.id,documentIds:[reuse.document_id]}:{tabId:tab.id};
        const [entry]=await chrome.scripting.executeScript({target,func:inspect,args:[phase,input]});
        return entry?.result||{reason:"script_result_missing",phase};
      }catch(error){
        return {reason:"script_dispatch_exception",exception:{
          phase,name:String(error?.name||"Error").slice(0,80),message:String(error?.message||error).slice(0,220)
        }};
      }
    }
    async function until(phase,predicate,input=expected,limit=24){
      let value={},lastException;
      for(let i=0;i<limit;i++){
        await waiting(500);
        value=await view(phase,input);
        if(value.exception)lastException=value.exception;
        if(value.reason==="page_script_exception")return value;
        if(value.stop||predicate(value))return value;
      }
      return {...value,exception:value.exception||lastException};
    }
    async function stableComposer(key){
      let previous=null, streak=0, value={};
      for(let i=0;i<24;i++){
        await waiting(500);
        value=await view("composer");
        if(value.reason==="page_script_exception")return value;
        if(value.stop)return value;
        if(["wrong_account","composer_ambiguous","editor_changed_after_text_input"].includes(value.reason))return value;
        const signature=key(value);
        streak=signature===null?0:signature===previous?streak+1:1;
        previous=signature;
        if(streak>=3)return {...value,stable:true};
      }
      return value;
    }
    if(job.purpose!=="reconcile"){
      if(reuse){
        const observed=await view("observe_prepared",{...expected,reuse:true});
        if(observed.stop)return finish("access_stop",observed.stop);
        if(observed.reason!=="prepared_image_observed")
          return finish("not_submitted",{...observed,reason:observed.reason||"prepared_tab_changed",stage:"existing_attachment"});
        await send({action:"begin_rebind",...core,tab_id:tab.id,document_id:reuse.document_id});
        const removed=await view("rebind_prepared",{...expected,reuse:true,previewSrc:observed.previewSrc});
        if(removed.stop)return finish("access_stop",removed.stop);
        if(!removed.removedRequested)return finish("not_submitted",{reason:removed.reason||"attachment_not_removed",stage:"rebind"});
        const cleared=await stableComposer(x=>x.textMatches&&x.attachmentCount===0&&!x.uploadError?"attachment_cleared":null);
        if(cleared.stop)return finish("access_stop",cleared.stop);
        if(!cleared.stable)return finish("not_submitted",{reason:"attachment_not_removed",stage:"rebind"});
      }else{
      await chrome.tabs.update(tab.id,{url:expected.startURL});
      const here=await until("identity",x=>x.proofReady||x.reason==="wrong_account");
      if(here.stop)return finish("access_stop",here.stop);
      if(!here.proofReady)return finish("not_submitted",{...here,stage:"identity",reason:here.reason||"home_account_unconfirmed"});
      const open=await view("open_native");
      if(open.stop)return finish("access_stop",open.stop);
      if(!open.opened)return finish("not_submitted",{...open,stage:"open_native",reason:open.reason||"native_compose_unconfirmed"});
      const visible=await until("composer",x=>x.editor||["wrong_account","composer_ambiguous"].includes(x.reason));
      if(visible.stop)return finish("access_stop",visible.stop);
      if(!visible.editor)return finish("not_submitted",{reason:visible.reason||"composer_unconfirmed",stage:"composer",
        diagnostics:visible.diagnostics,exception:visible.exception});
      const fill=await view("prepare_text");
      if(fill.stop)return finish("access_stop",fill.stop);
      if(!fill.focused)return finish("not_submitted",{reason:fill.reason||"text_input_unconfirmed",stage:"text",exception:fill.exception});
      // 逐字真实键盘输入,每字之后校验编辑器净增长;任何一字不符立即
      // 停住,绝不在已损坏的草稿上继续打字。
      let typing;
      try{
        typing=await typeComposerBody(tab.id,expected.body,{stopCheck:checked,
          documentId:reuse?.document_id||null});
      }catch(error){
        return finish("not_submitted",{reason:"input_debugger_unavailable",stage:"text",
          detail:String(error?.message||error).slice(0,180)});
      }
      if(typing.stop)return finish("access_stop",typing.stop);
      if(!typing.textSent)return finish("not_submitted",{reason:typing.reason||"typed_body_mismatch",
        stage:typing.stage||"text",detail:{got:typeof typing.got==="string"?typing.got.slice(0,200):typing.got,
          typed_chars:typing.typed?.length??null,editor_length:typing.length??null}});
      const written=await stableComposer(x=>x.textMatches?"exact_body":null);
      if(written.stop)return finish("access_stop",written.stop);
      if(!written.stable)return finish("not_submitted",{reason:written.reason||
        (written.unexpectedTextNodes?"unexpected_raw_text":"body_not_stable_or_mismatched"),stage:"text",exception:written.exception});
      }
      if(media){
        const upload=await view("upload",{...expected,media});
        if(upload.stop)return finish("access_stop",upload.stop);
        if(!upload.imageSent)return finish("not_submitted",{reason:upload.reason||"image_upload_unconfirmed",stage:"image_upload",exception:upload.exception});
      }
      const ready=await stableComposer(x=>x.ready?(x.previewSrc||"text_only"):null);
      if(ready.stop)return finish("access_stop",ready.stop);
      if(!ready.stable)return finish("not_submitted",{exception:ready.exception,reason:ready.reason||
        (!ready.textMatches?"text_changed_after_input":media&&!ready.imageReady?"image_preview_unconfirmed":"submit_control_unconfirmed"),
        stage:!ready.textMatches?"text":media&&!ready.imageReady?"image_preview":"submit_control"});
      if(job.purpose==="prepare_only")return finish("prepared",{reason:"prefilled_only",media_sha256:media?.sha});
      // Set local uncertainty before asking the server to persist the intent:
      // a lost response can never authorize a click.
      intent=true;
      // 附件证据按原稿已审媒体数分流:有图稿必须是一次成功的原图上传,
      // 纯文字稿声明零附件——服务端按包内媒体数核对,纯文永远不能因为
      // image_count==1 的硬编码而无法落 confirmed。
      const evidence=media?{kind:"single_original_upload",source_sha256:ready.uploadedSha,
        empty_before_upload:true,upload_count:1,loaded_count:ready.attachmentCount,upload_error:ready.uploadError,
        source_width:media.width,source_height:media.height,image_width:ready.imageWidth,image_height:ready.imageHeight}
        :{kind:"text_only",attachment_count:ready.attachmentCount,upload_error:ready.uploadError};
      // 预算节奏完全在服务端:装版证据随 intent 上报,服务端预算未到时
      // 回 budget_wait 并留存装版记录;扩展不持计时,只按固定节拍轮询同一
      // 请求。预算到点、过窗、授权变化与否全由本机服务裁定——扩展不封顶
      // 轮询次数,不在浏览器侧裁决「预算永远不来」;唯一的本机界限是服务端
      // 在领取时交付的执行窗截止(deadline),超过它服务端必定拒绝,继续
      // 轮询无意义。断线或浏览器关闭时本单按服务端原意图状态由工作台处理:
      // 有装版记录无意图,过窗由业务时钟结算,不在浏览器重建定时队列。
      // 409 拒绝是服务端已读请求后的决定,事务在写入前被拦,意图确定未落盘,
      // 如实按 not_submitted 交回;网络层异常无法排除响应丢失,沿用 unknown。
      let sent=null;
      const windowEnd=Number.isFinite(Date.parse(job.deadline))?Date.parse(job.deadline):null;
      for(let attempt=0;;attempt++){
        if(checked())return finish("access_stop",checked());
        if(windowEnd!==null&&Date.now()>=windowEnd)
          return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
        let response;
        try{
          response=await send({action:"intent",...core,account:ready.account,account_binding:ready.accountBinding,
          body:ready.body,media_sha256:media?media.sha:null,tab_id:tab.id,document_id:reuse?.document_id,
          attachment_evidence:evidence});
        }catch(error){
          const text=String(error?.message||error);
          // 服务端的明确拒绝(校验在写入之前)证明意图未落盘,如实按
          // not_submitted 交回,授权由服务端退回;桥接断开或网络层失败
          // 不能排除服务端已写入、回执丢失——只能落 unknown 待对账。
          if(text.startsWith("refused: ")){
            intent=false;
            return finish("not_submitted",{reason:"intent_refused",stage:"submit_intent",
              detail:text.slice(9).slice(0,180)});
          }
          // 传输层失败不是服务端裁决:在窗内按节拍续问,窗台自然截止;
          // 服务端恢复后的第一次成功调用重新接受全部校验。绝不改写意图
          // 状态的本地假设——它始终由服务端持有。
          if(windowEnd!==null&&Date.now()+4000>=windowEnd)
            return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",
              deadline:job.deadline,detail:text.slice(0,120)});
          await waiting(4000);
          continue;
        }
        if(!response?.budget_wait){sent=response;break;}
        // 装版后等准发:期间页面被改动,装版证据就不再有效——每次轮询前
        // 复核编辑器状态,而不是只在第一次。服务端在真正落账时同样重跑
        // 全部校验,这道页内复核是给本地证据保鲜。
        const still=await view("composer");
        if(still.stop)return finish("access_stop",still.stop);
        if(!still.ready)return finish("not_submitted",{reason:"composer_changed_during_budget_wait",stage:"submit_intent"});
        await waiting(4000);
      }
      if(!sent)return finish("not_submitted",{reason:"window_elapsed_waiting_budget",stage:"submit_intent",deadline:job.deadline});
      const click=await view("act",{...expected,previewSrc:ready.previewSrc});
      if(click.stop)return finish("access_stop",click.stop);
      if(!click.clicked)return finish("unknown",{reason:click.reason||"click_unconfirmed",stage:"act",exception:click.exception});
      const hinted=await until("hint",x=>originalLink(x.permalink,expected.account),expected,16);
      if(hinted.stop)return finish("access_stop",hinted.stop);
      known=hinted.permalink;
      if(!known&&(hinted.reason||hinted.exception))return finish("unknown",{reason:hinted.reason||"permalink_unconfirmed",
        stage:"hint",exception:hinted.exception});
      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        await chrome.tabs.update(tab.id,{url:expected.origin+"/"+expected.account.slice(1)});
        let prior=null,reads=0;
        const found=await until("published_profile",x=>{
          if(x.reason==="profile_post_ambiguous")return true;
          const link=originalLink(x.permalink,expected.account)?x.permalink:null;
          reads=link&&link===prior?reads+1:link?1:0;
          prior=link;
          return reads>=3;
        },{...expected,intentAt:sent.intent_at});
        if(found.stop)return finish("access_stop",found.stop);
        if(reads<3||!originalLink(found.permalink,expected.account))return finish("unknown",{
          reason:found.reason||"profile_post_not_verified",stage:"published_profile",exception:found.exception});
        known=found.permalink;
      }
    }else known=job.permalink;
    if(!originalLink(known,expected.account))return finish("unknown",{reason:"permalink_unconfirmed"});
    if(checked())return finish("access_stop",{...checked(),permalink:known});
    if((await chrome.tabs.get(tab.id)).url!==known)await chrome.tabs.update(tab.id,{url:known});
    const publicPost=await until("public",x=>x.media_verified===true,{...expected,permalink:known});
    if(publicPost.stop)return finish("access_stop",{...publicPost.stop,permalink:known});
    if(!publicPost.media_verified)return finish("unknown",{reason:publicPost.reason||"original_post_not_verified",permalink:known,
      stage:"public",exception:publicPost.exception});
    return finish("confirmed",publicPost);
  }catch(error){
    try{return await finish(intent?"unknown":"not_submitted",{reason:"extension_interrupted",permalink:known,
      detail:String(error.message).slice(0,180)});}catch{}
    return {state:intent?"unknown":null,error:error.message};
  }finally{
    if(tab)stops.delete(tab.id);
  }
}

chrome.runtime.onMessage.addListener((message,sender,respond)=>{
  if(sender.frameId!==0||sender.tab?.incognito||sender.url!==WORKBENCH)return;
  if(message?.type==="hello"){
    pairingToken().then(token=>{
      respond({version:VERSION,protocol:PROTOCOL,busy:jobs.size>0||reloading||probeState.running,paired:Boolean(token),
        poll:lastPollNote});
    });
    return true;
  }
  if(message?.type==="paired"){
    respond({paired:true});
    void pollDue();
    return;
  }
  if(message?.type==="reload"){
    if(reloading||jobs.size){respond({error:"扩展正在办理任务，未重载"});return;}
    reloading=true;
    workbenchCall(sender.tab.id,{action:"maintenance_status"}).then(status=>{
      if(!status.may_reload){reloading=false;respond({error:"工作台仍有在办投递，未重载"});return;}
      respond({reloadRequested:true,version:VERSION});
      setTimeout(()=>chrome.runtime.reload(),250);
    },error=>{reloading=false;respond({error:error.message});});
    return true;
  }
  if(message?.type==="probe"){
    if(probeState.running||jobs.size||reloading){respond({error:"扩展正在办理任务，不能同时验证输入。"});return;}
    if(typeof message.text!=="string"||![...message.text].length||[...message.text].length>200){
      respond({error:"验证文本须为 1–200 字。"});return;
    }
    const probe=runProbe(message.text).then(respond,error=>respond({error:error.message}));
    void probe;
    return true;
  }
  if(message?.type!=="work"||!Number.isSafeInteger(message.id))return;
  if(reloading){respond({error:"扩展正在重载"});return;}
  if(message.permalink&&!originalLink(message.permalink)){respond({error:"请输入本单账号的原帖永久链接。"});return;}
  if(jobs.has(message.id)){respond({error:"这一张单正在办理。"});return;}
  jobs.add(message.id);
  const action=execute(message,sender.tab);
  action.then(respond,error=>respond({error:error.message})).finally(()=>jobs.delete(message.id));
  return true;
});

// 隔离输入验证:新开一个撰写框,用与正式办理完全相同的输入函数逐字输入,
// 每字校验净增长;结束后全选退格清空草稿并关闭标签。全程不接触工作台队列,
// 不登记意图,绝不点发送——它只回答一个问题:这套输入管线在真实 X 编辑器里
// 是否逐字可信。
const probeState={running:false};
async function runProbe(text){
  probeState.running=true;
  let tab=null;
  let tabId=null;
  try{
    const win=await chrome.windows.getLastFocused({windowTypes:["normal"]}).catch(()=>null);
    const windowId=win&&!win.incognito?win.id:(await chrome.windows.create({focused:true})).id;
    tab=await chrome.tabs.create({windowId,url:"https://x.com/compose/post",active:true});
    tabId=tab.id;
    await chrome.windows.update(windowId,{focused:true}).catch(()=>{});
    stops.set(tab.id,null);
    const target={tabId:tab.id};
    const inPage=async(func,args=[])=>{
      const [entry]=await chrome.scripting.executeScript({target,func,args});
      return entry?.result;
    };
    // Wait for a writable editor and focus it through the production path.
    let ready=null;
    for(let i=0;i<24&&!ready;i++){
      await waiting(500);
      ready=await inPage(()=>{
        const editor=document.querySelector('[data-testid="tweetTextarea_0"][contenteditable="true"]');
        if(!editor||!editor.isConnected)return null;
        const draft=editor.querySelector('[data-contents="true"]');
        const leaf=draft?.querySelector('[data-text="true"]')||draft?.querySelector('[data-block="true"]');
        if(!leaf)return null;
        if((editor.innerText||"").trim())return {reason:"draft_already_populated"};
        editor.focus({preventScroll:true});
        const range=document.createRange();range.selectNodeContents(leaf);range.collapse(true);
        const selected=document.getSelection();selected.removeAllRanges();selected.addRange(range);
        if(document.activeElement!==editor||!document.hasFocus())return {reason:"focus_unconfirmed"};
        return {focused:true};
      });
      if(ready?.reason)return {...ready,stage:"composer"};
    }
    if(!ready?.focused)return {ok:false,reason:"composer_unconfirmed",stage:"composer"};
    const typing=await typeComposerBody(tab.id,text,{stopCheck:()=>{
      const entry=stops.get(tab.id);
      return entry?.reason?entry:null;
    }});
    if(typing.stop)return {ok:false,reason:"access_stop",detail:typing.stop,stage:"text"};
    if(!typing.textSent)return {ok:false,...typing,stage:typing.stage||"text"};
    // Final verification: exact content, then clear the draft so nothing is left behind.
    const finalRead=await composerRead(tab.id);
    const exact=finalRead.text===text;
    let cleared=false;
    if(finalRead.editor){
      await chrome.debugger.attach({tabId:tab.id},"1.3").catch(()=>{});
      try{
        await inPage(()=>{
          const editor=document.querySelector('[data-testid="tweetTextarea_0"][contenteditable="true"]');
          if(editor)editor.focus({preventScroll:true});
          const selected=document.getSelection();
          selected?.selectAllChildren(editor);
        });
        for(let i=0;i<[...text].length+8;i++){
          await dispatchBackspace(tab.id);
          await typePause(30);
          const s=await composerRead(tab.id);
          if(s.text===""){cleared=true;break;}
        }
      }finally{
        try{await chrome.debugger.detach({tabId:tab.id});}catch{}
      }
    }
    const leftovers=await composerRead(tab.id);
    if(leftovers.editor&&leftovers.text==="")cleared=true;
    await chrome.tabs.remove(tab.id).catch(()=>{});
    tab=null;
    return {ok:exact,chars:[...text].length,final_text:finalRead.text,cleared,
      reason:exact?null:"final_text_mismatch"};
  }finally{
    if(tabId!=null)stops.delete(tabId);
    if(tab){
      try{await chrome.debugger.detach({tabId:tab.id});}catch{}
      // 失败的现场保留:标签不关闭,便于核对编辑器实际内容。
    }
    probeState.running=false;
  }
}

// Autonomous due-time execution: the service worker answers for due business
// even when the workbench page is closed. It polls the local workbench API,
// claims at most one job per wake, and opens the business tab itself.
// A browser that is fully closed cannot wake; such jobs expire honestly
// (expired_before_claim) instead of being silently posted late.
// 业务时钟在服务端:心跳只问「现在给我哪一张」,不下载队列表、不排序、
// 不挑稿、不挑重试——服务端答 null 就收工。
const POLL="ym-due-poll";
let lastPollNote=null;
async function pollDue(){
  if(jobs.size||probeState.running)return;
  let answer;
  try{
    answer=await directCall({action:"next"});
  }catch(error){
    // 失败要能在工作台看到,不吞异常:心跳状态随握手回执暴露给页面。
    lastPollNote={at:new Date().toISOString(),error:String(error?.message||error).slice(0,160)};
    return;
  }
  lastPollNote={at:new Date().toISOString(),error:null};
  const target=answer?.job||null;
  if(!target||!Number.isSafeInteger(target.id))return;
  jobs.add(target.id);
  execute({id:target.id,permalink:null},null)
    .catch(()=>{}).finally(()=>jobs.delete(target.id));
}
chrome.alarms.create(POLL,{periodInMinutes:0.5});
chrome.alarms.onAlarm.addListener(alarm=>{if(alarm.name===POLL)void pollDue();});
