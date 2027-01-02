/* Classic extension worker module. The shared worker owns task delivery and tabs. */
(() => {
  const ACCOUNT = "@ymtuanlive";
  const BASE = "https://x.com";
  const HOME = BASE + "/compose/articles";
  const EDIT = BASE + "/compose/articles/edit/";
  const PROFILE = BASE + "/ymtuanlive";
  const POST = PROFILE + "/status/";
  const ID = /^[0-9]{15,20}$/;
  const SHA = /^[a-f0-9]{64}$/;
  const TOKEN = /^[a-f0-9]{48}$/;
  const ACTIONS = new Set(["create_draft", "reconcile_create", "observe_draft", "editor_snapshot", "editor_snapshot_ordered", "editor_slot_repair", "layout", "private_preview", "reopen_draft", "submit_due", "observe_public", "observe_profile"]);
  const active = new Set();
  const activeOperations = new Set();
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const equal = (a,b) => canonical(a) === canonical(b);
  async function guard(adapter,scope) {
    if(await adapter.guard(scope)===false) fail("article_guard_refused");
  }
  function canonical(value) {
    if (Array.isArray(value)) return "[" + value.map(canonical).join(",") + "]";
    if (value && typeof value === "object") return "{" + Object.keys(value).sort()
      .map(key => JSON.stringify(key) + ":" + canonical(value[key])).join(",") + "}";
    return JSON.stringify(value);
  }
  function fail(code) { throw new Error(code); }

  // Serialized by chrome.scripting; keep every page dependency inside.
  function page(input) {
    const origin = "https://x.com";
    const exact = input.url;
    const normText=s=>s.replace(/\u200b/g,"").trim().replace(/\s+/gu," ");
    const pureAsciiDomain=s=>typeof s==="string"&&s.length<=253&&s.includes(".")&&
      s.split(".").every(part=>part.length>=1&&part.length<=63&&/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(part))&&
      /^[A-Za-z]{2,}$/.test(s.split(".").at(-1));
    // X linkifies bare host text even inside code spans, and keeps any path the
    // text carries (draw.io -> //draw.io, github.com/trending -> //github.com/trending).
    // That decoration is the platform's own, not pasted content: accept href exactly
    // "//"+label when the host is a pure ASCII public domain and the optional path
    // is plain URL characters without query, fragment or trailing punctuation.
    const bareHostPath=s=>{
      if(typeof s!=="string"||s.length>253)return false;
      const slash=s.indexOf("/");
      const host=slash<0?s:s.slice(0,slash),path=slash<0?"":s.slice(slash+1);
      if(!pureAsciiDomain(host))return false;
      if(path&&(path.includes("..")||/[^A-Za-z0-9\-._~!$&'()*+,;=:@%/?]/.test(path)||/[.,;:!?)\]]$/.test(path)))return false;
      return true;
    };
    const platformAutoLink=(label,href)=>bareHostPath(label)&&href==="//"+label;
    function bodyDifference(actual,expected,preview=false) {
      function project(blocks) {
        if(!Array.isArray(blocks))return null;
        const texts=[],links=[];
        let prefix="";
        for(const [i,b] of blocks.entries()){
          if(!b||typeof b.text!=="string"||b.marks!=null&&!Array.isArray(b.marks))return null;
          if(b.kind==="image")continue;
          const text=b.text;
          texts.push(normText(text));
          for(const m of b.marks||[]){
            if(m.kind!=="link")continue;
            if(!Number.isInteger(m.start)||!Number.isInteger(m.end)||m.start<0||m.end<=m.start||
               m.end>text.length||typeof m.href!=="string"||!m.href)return null;
            const label=text.slice(m.start,m.end);
            // Include the normalized position: identical labels at different places are distinct links.
            links.push({key:JSON.stringify([preview?null:i,normText((preview?prefix:"")+text.slice(0,m.start)),normText(label),m.href]),self:label===m.href,block:i+1,start:m.start,end:m.end,label:label.slice(0,120),href:m.href});
          }
          if(preview)prefix+=text+"\n";
        }
        return {texts,links};
      }
      const a=project(actual),e=project(expected);
      if(!a||!e)return {clause:"invalid_blocks_or_link_range"};
      const i=Array.from({length:Math.max(a.texts.length,e.texts.length)},(_,k)=>k).find(k=>a.texts[k]!==e.texts[k]);
      if(preview?normText(a.texts.join("\n"))!==normText(e.texts.join("\n")):i!==undefined)
        return {clause:"body_text",block:(i??0)+1,observed_blocks:a.texts.length,expected_blocks:e.texts.length};
      const remaining=[...a.links];
      for(const link of e.links){
        const j=remaining.findIndex(other=>other.key===link.key);
        if(j<0)return {clause:"approved_link_missing_or_changed",block:link.block};
        remaining.splice(j,1);
      }
      const redirect=remaining.find(link=>!link.self&&!platformAutoLink(link.label,link.href));
      return redirect?{clause:"additional_redirect",block:redirect.block,detail:{block:redirect.block,start:redirect.start,end:redirect.end,label:redirect.label,href:(h=>{try{const u=new URL(h);return (u.origin+u.pathname).slice(0,160)}catch{return typeof h==="string"?h.split(/[?#]/)[0].slice(0,160):null}})(redirect.href)}}:null;
    }
    const blocksEquivalent=(a,b)=>bodyDifference(a,b)===null;
    const report = (status, extra={}) => ({status, ...extra});
    let readUnderPicker=false;
    const visible = el => el instanceof Element && el.getClientRects().length > 0 &&
      !el.closest(readUnderPicker?'[hidden]':'[hidden],[inert],[aria-hidden="true"]') &&
      getComputedStyle(el).visibility === "visible";
    const all = (root,selector) => [...(root?.querySelectorAll(selector) || [])].filter(visible);
    const only = (root,selector) => {
      const nodes=all(root,selector);
      return nodes.length===1 ? nodes[0] : null;
    };
    const label = el => (el?.getAttribute("aria-label") || el?.innerText || "").trim();
    const enabled = el => !!el && !el.disabled && !el.closest('[aria-disabled="true"],[inert]');
    const clean = value => (value || "").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"");
    const dialogs = all(document,'[role="dialog"],[data-testid="sheetDialog"]');
    // 失败回执随附的页面证据:只读采集,不作判定依据。下次再失败时
    // 从回执就能读出页面实况,不靠后到快照反推。
    const pageState=()=>({
      readyState:document.readyState,
      visibility:document.visibilityState,
      innerWidth:window.innerWidth,
      primary_column:all(document,'[data-testid="primaryColumn"]').length,
      mains:all(document,"main").length,
      dialogs:dialogs.length,
      buttons:all(document,'button,[role="button"]').length,
      editable:all(document,'[contenteditable="true"]').length,
      file_inputs:all(document,'input[type="file"]').length,
      retry_control:all(document,'button,[role="button"]').some(el=>/重试|retry|try again|再試|再试/i.test((el.getAttribute("aria-label")||"")+" "+(el.textContent||"").slice(0,80))),
      error_copy:document.body?/出了点问题|something went wrong/i.test((document.body.innerText||"").slice(0,3000)):false,
    });
    if (location.origin!==origin) return report("wrong_origin");
    // 12-20 testid 灭绝：testid 标题/正文容器锚不再可靠，main h1/h2 改按
    // article 作用域排除——文章标题/正文是内容不是停点信号；role=alert 与
    // dialog 标题不受 article 排除影响（弹层信号仍全量捕获）。
    const notContent=el=>!el.closest('[contenteditable],[data-testid="twitterArticleRichTextView"],[data-testid="twitterArticleTitle"],[data-block="true"]');
    const signals=[
      ...all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2').filter(notContent),
      ...all(document,'main h1,main h2').filter(el=>notContent(el)&&!el.closest('article')),
    ].map(el=>label(el).toLowerCase());
    const stop = reason => report("access_stop",{stop:reason,observed_at:new Date().toISOString()});
    if (/^\/i\/flow\/(?:login|signup)(?:\/|$)/.test(location.pathname) ||
        all(document,'input[autocomplete="current-password"]').length ||
        signals.some(t=>/^(?:log in to x|sign in to x|登录 x|登入 x)[.!。]?$/.test(t))) return stop("login_required");
    if (/^\/(?:account\/access|i\/flow\/challenge)(?:\/|$)/.test(location.pathname) ||
        all(document,'iframe[src*="arkoselabs"],iframe[src*="hcaptcha.com"],iframe[src*="recaptcha"]').length ||
        signals.some(t=>/^(?:verify your identity|verify you are human|complete the security check|验证你的身份|完成安全验证)[.!。]?$/.test(t))) return stop("challenge");
    if (signals.some(t=>/^(?:rate limit exceeded|too many requests|请求过于频繁)[.!。]?$/.test(t))) return stop("rate_limit");
    if (signals.some(t=>/^(?:forbidden|access denied|访问被拒绝)[.!。]?$/.test(t))) return stop("access_denied");
    if (location.href!==exact) return report("wrong_object");
    if (document.readyState==="loading") return report("loading",{page_state:pageState()});
    const marker=()=>globalThis.ymtArticleAction;
    const owns=(kind,stage)=>marker()?.operation===input.operation&&marker().url===exact&&
      marker().kind===kind&&marker().stage===stage;
    const mark=(kind,stage,data={})=>{
      globalThis.ymtArticleAction={kind,stage,operation:input.operation,url:exact,...data};
    };
    const attach=(target,file,inline=false,beforeDispatch=null)=>{
      if (!(target instanceof HTMLInputElement)||target.disabled||(!inline&&target.multiple)||!target.files||target.files.length||!file)
        return report("file_input_unconfirmed");
      const raw=Uint8Array.from(atob(file.data),ch=>ch.charCodeAt(0));
      const transfer=new DataTransfer();
      transfer.items.add(new File([raw],file.name,{type:file.mime}));
      if(transfer.files.length!==1)return report("file_input_unconfirmed");
      if(beforeDispatch)beforeDispatch();
      target.files=transfer.files;
      target.dispatchEvent(new Event("input",{bubbles:true}));
      target.dispatchEvent(new Event("change",{bubbles:true}));
      return report("dispatched");
    };
    const publish=/^(?:Publish|发布|發佈|發布)$/i;
    // 发布控件的就绪诊断:只读还原 X 自己给的禁用原因。aria-describedby
    // 指向的提示元素、title 属性、控件邻近容器里的保存/校验状态文案,
    // 全部原样上交,不作判定依据——判定仍只认原生 disabled 状态本身,
    // 绝不去除禁用、绝不模拟底层投递。
    const describedHints=el=>((el?.getAttribute("aria-describedby")||"").trim().split(/\s+/).filter(Boolean)
      .map(id=>{const t=document.getElementById(id);return t?(t.innerText||t.textContent||"").trim().replace(/\s+/g," ").slice(0,160):null})
      .filter(Boolean));
    const publishDiagnostics=()=>{
      const btns=all(document,'button,[role="button"]').filter(el=>publish.test(label(el))).slice(0,4);
      return btns.map(el=>({
        label:label(el).slice(0,40),testid:el.getAttribute("data-testid"),
        in_editor:typeof editor!=="undefined"&&!!editor&&editor.contains(el),
        disabled:el.disabled===true,aria_disabled:el.getAttribute("aria-disabled"),
        inert:!!el.closest("[inert]"),title_attr:(el.getAttribute("title")||"").slice(0,120),
        aria_describedby:(el.getAttribute("aria-describedby")||"").slice(0,120),
        described_hints:describedHints(el),
        nearby_hint:(el.parentElement?(el.parentElement.parentElement||el.parentElement).innerText||"":"")
          .replace(/\s+/g," ").trim().slice(0,200),
      }));
    };
    const statusLinks=()=>[...new Set(all(document,'[data-testid="toast"] a[href],[role="status"] a[href],[role="alert"] a[href],[aria-live] a[href]')
      .map(a=>a.href).filter(href=>/^https:\/\/x\.com\/ymtuanlive\/status\/[0-9]{15,20}$/.test(href)))];
    const onTime=()=>Number.isFinite(Date.parse(input.expires_at))&&Date.now()<Date.parse(input.expires_at);
    if (input.action==="publish_outcome"||input.action==="publish_confirm") {
      if (!owns("publish","opened")&&!owns("publish","confirmed"))return report("publish_session_unconfirmed");
      const post=statusLinks().filter(href=>!marker().baseline.includes(href));
      if (post.length===1)return report("post_candidate",{url:post[0]});
      if(input.action!=="publish_confirm"||!owns("publish","opened"))return report("result_pending");
      if(!onTime())return report("window_elapsed");
      const outer=dialogs.filter(el=>!dialogs.some(other=>other!==el&&el.contains(other)));
      const confirmation=outer.length===1?outer[0]:null;
      const prompt=confirmation&&[
        confirmation.getAttribute("aria-label"),
        ...all(confirmation,'h1,h2,[role="heading"],[data-testid="confirmationSheetDialogTitle"]').map(label),
      ].find(t=>/^(?:Publish(?: your| this)? Article\??|发布(?:这篇)?文章[？?]?|發[佈布](?:這篇)?文章[？?]?)$/i.test(t||""));
      const controls=prompt?all(confirmation,'button,[role="button"]').filter(el=>enabled(el)&&publish.test(label(el))):[];
      if(controls.length!==1)return report("result_pending");
      const {baseline}=marker();
      mark("publish","confirmed",{baseline});
      controls[0].click();return report("confirmation_dispatched");
    }
    if (input.action==="crop_cover" && dialogs.length) {
      if(!owns("cover","input_sent"))return report("crop_not_owned");
      // 12-20 testid 灭绝重建：applyButton→dialog/sheet 作用域内 Apply/应用/套用
      // label exactly-1（写入路径，testid 候选与 label 候选并集去重后计数）。
      const applyLabel=/^(?:Apply|应用|套用)$/i;
      const applyScope='[role="dialog"] button,[role="dialog"] [role="button"],[data-testid="sheetDialog"] button,[data-testid="sheetDialog"] [role="button"],button[data-testid="applyButton"]';
      const cropDiag=()=>({dialogs:dialogs.length,
        appliers:all(document,applyScope).filter(el=>applyLabel.test(label(el))).length,
        crop_images:all(document,'img').filter(i=>/^(?:blob:https:\/\/x\.com\/|data:image\/)/.test(i.src)).length});
      const appliers=all(document,applyScope).filter(el=>applyLabel.test(label(el)));
      const crop=appliers.length===1&&enabled(appliers[0])?appliers[0]:null;
      const shell=crop?crop.closest('[role="dialog"],[data-testid="sheetDialog"]'):null;
      const imgs=shell?all(shell,"img").filter(i=>/^(?:blob:https:\/\/x\.com\/|data:image\/)/.test(i.src)):[];
      const img=imgs.length===1?imgs[0]:null;
      if (!crop||!shell||!img?.complete||!img.naturalWidth)
        return report("crop_unconfirmed",{crop_diag:cropDiag(),page_state:pageState()});
      mark("cover","crop_sent");
      crop.click();return report("dispatched");
    }
    const modalSelector='[role="dialog"],[data-testid="sheetDialog"]';
    const pickerResume=input.resume_picker===true&&["stream_picker_state","stream_picker_dismiss","inline_file"].includes(input.action);
    if(input.action==="inline_upload_state"){
      if(!owns("inline","input_sent")||marker().after!==input.after)return report("inline_upload_state_unbound");
      const roots=dialogs.filter(d=>!dialogs.some(parent=>d!==parent&&parent.contains(d)));
      const insert=roots.filter(d=>[label(d),...all(d,'[role="heading"],h1,h2,h3').map(label)]
        .some(t=>/^(?:Insert|插入)$/i.test(t)));
      const controls=insert.flatMap(d=>all(d,'button,[role="button"]').filter(n=>/^(?:Insert|插入)$/i.test(label(n))));
      const signalNodes=new Set([...all(document,'[role="alert"],[role="status"],[aria-live],[data-testid="toast"]'),
        ...insert.flatMap(d=>all(d,"p,span"))]);
      const samples=[...signalNodes].map(label).filter(x=>x.length&&x.length<=160);
      const reason=/^(?:(?:this|the) )?(?:file|image|media) (?:is |was )?too large|(?:maximum|exceeds?).{0,35}file size|(?:图片|文件|媒[体體])(?:过大|過大|大小超出|大小超過)/i;
      const format=/unsupported (?:file|image|media) (?:type|format)|(?:file|image|media) (?:type|format) (?:is )?not supported|不支[持援](?:此|该|該)?(?:图片|檔案|文件|媒体)?(?:类型|類型|格式)/i;
      const failure=/^(?:failed to upload (?:this |the )?(?:image|file|media)|(?:image|file|media) upload failed|(?:媒体|圖片|图片|檔案|文件)上传失败|(?:媒體|圖片|檔案)上傳失敗)[.!。]?$/i;
      const busy=/^(?:正在上传媒体|正在处理媒体|正在上傳媒體|正在處理媒體|Uploading media|Processing media)(?:\b|[ .…。]|$)/i;
      const platform=samples.some(t=>reason.test(t))?"file_too_large":samples.some(t=>format.test(t))?"unsupported_format":
        samples.some(t=>failure.test(t))?"explicit_upload_failure":null;
      return report("inline_upload_state",{uploading:samples.some(t=>busy.test(t)),platform,
        insert_dialogs:insert.length,insert_controls:controls.length,insert_enabled:controls.filter(enabled).length,root_dialogs:roots.length});
    }
    function inlineField(){
      const roots=dialogs.filter(d=>!dialogs.some(parent=>d!==parent&&parent.contains(d)));
      const shell=roots.length===1?roots[0]:null;
      const controls=all(shell,'button,[role="button"],label').filter(el=>enabled(el)&&
        /^(?:添加照片或视频|新增相片或影片|Add photos or video)$/i.test(label(el)));
      const control=controls.length===1?controls[0]:null;
      const fields=[...(shell?.querySelectorAll('input[type="file"]')||[])];
      const field=fields.length===1?fields[0]:null;
      const controlSheet=control?.closest(modalSelector);
      const inputSheet=field?.closest(modalSelector);
      const accept=field?.accept.split(",").map(v=>v.trim().toLowerCase()).filter(Boolean)||[];
      const associated=!!(controlSheet&&inputSheet&&(controlSheet.contains(inputSheet)||inputSheet.contains(controlSheet))&&
          (!control.hasAttribute("for")||control.control===field));
      const safe=!!(field&&associated&&enabled(field)&&accept.some(v=>v.startsWith("image/"))&&field.files?.length===0);
      return {safe,shell,field,diag:{dialogs:dialogs.length,dialog_roots:roots.length,upload_controls:controls.length,
        file_inputs:fields.length,associated,multiple:field?.multiple??null,selected:field?.files?.length??null,
        image_accept:accept.some(v=>v.startsWith("image/")),enabled:field?enabled(field):null}};
    }
    const picked=pickerResume||input.action==="inline_file"?inlineField():null;
    const pickerStatus=()=>owns("inline","picker_opened")&&marker().after===input.after?"owned":
      marker()==null?"marker_absent":"unexpected_marker";
    function sendInline(){
      const res=attach(picked.field,input.file,true,()=>mark("inline","input_sent",{after:input.after}));
      return {...res,picker_evidence:picked.diag};
    }
    if (pickerResume) {
      if(!picked.safe)return report("file_input_unconfirmed",{picker_evidence:picked.diag});
      // A modal can aria-hide the editor page. Snapshot its rendered, frozen
      // text without touching any background controls while the picker is open.
      readUnderPicker=true;
    }
    if (!pickerResume&&(input.action==="inline_picker"||input.action==="inline_file")) {
      const choosing=input.action==="inline_picker";
      if(!owns("inline",choosing?"opened":"picker_opened")||marker().after!==input.after)
        return report("inline_session_unconfirmed");
      if(choosing) {
        const menu=only(document,'[role="menu"]');
        const controls=all(menu,'button,[role="menuitem"]').filter(el=>enabled(el)&&/^(?:Media|媒体|媒體)$/i.test(label(el)));
        if(controls.length!==1)return report("inline_menu_unconfirmed");
        mark("inline","picker_opened",{after:input.after});
        controls[0].click();return report("dispatched");
      }
      if(!picked.safe)return report("file_input_unconfirmed",{picker_evidence:picked.diag});
      return sendInline();
    }
    const primary=only(document,'[data-testid="primaryColumn"]') || only(document,"main") || only(document,'[role="main"]');
    if (!primary) return report("controls_missing",{page_state:pageState()});

    const knownId = img => {
      if (!(img instanceof HTMLImageElement) || !img.complete || !img.naturalWidth) return null;
      const source=img.currentSrc || img.src;
      return source.match(/^https:\/\/pbs\.twimg\.com\/media\/([a-zA-Z0-9_-]+)(?:[.?:]|$)/)?.[1] || null;
    };
    const localBlob=n=>n instanceof HTMLImageElement&&/^blob:https:\/\/x\.com\//.test(n.currentSrc||n.src);
    function samplePixels(img,width,height) {
      try{
        const canvas=document.createElement("canvas");
        canvas.width=width;canvas.height=height;
        const ctx=canvas.getContext("2d",{willReadFrequently:true});
        ctx.imageSmoothingQuality="high";
        ctx.fillStyle="#fff";ctx.fillRect(0,0,width,height);ctx.drawImage(img,0,0,width,height);
        return ctx.getImageData(0,0,width,height).data;
      }catch{return null;}
    }
    function blobKey(img) {
      // The editor's same-draft pixel witness is not a CDN identifier.
      const sample=samplePixels(img,24,24);
      if(!sample)return null;
      let hash=2166136261;
      for(const channel of sample)hash=Math.imul(hash^channel,16777619);
      return "DraftPixels_"+img.naturalWidth+"_"+img.naturalHeight+"_"+(hash>>>0);
    }
    const imageState = img => {
      const loaded=!!img?.complete && img.naturalWidth>0;
      return {id:knownId(img)||(loaded&&input.stream_visual===true&&input.scene!=="public"&&localBlob(img)?blobKey(img):null),loaded};
    };
    function visualMedia(node,wantedId) {
      const observed=imageState(node);
      if(!(node instanceof HTMLImageElement)||!observed.loaded||observed.id!==wantedId)
        return report("article_visual_media_changed");
      const width=node.naturalWidth,height=node.naturalHeight;
      if(localBlob(node)){
        const pixels=samplePixels(node,96,64);
        return pixels?report("article_visual_media_blob",{media:{id:observed.id,width,height,pixels:btoa(String.fromCharCode(...pixels))}}):
          report("article_visual_media_pixels_unavailable");
      }
      if(!knownId(node))return report("article_visual_media_origin_unconfirmed");
      const url=new URL(node.currentSrc||node.src);
      if(url.origin!=="https://pbs.twimg.com"||url.username||url.password||url.hash||
         !/^\/media\/[A-Za-z0-9_-]+(?:[.:][A-Za-z0-9_-]+)*$/.test(url.pathname)||
         [...url.searchParams].some(([k,v])=>!["format","name"].includes(k)||!/^[A-Za-z0-9_:-]{1,40}$/.test(v)))
        return report("article_visual_media_origin_unconfirmed");
      return report("article_visual_media_cdn",{media:{id:observed.id,width,height,url:url.href}});
    }
    const precedes = (a,b) => !a.contains(b) && !!(a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING);
    // 身份证明已迁 identity-proof.js（12-20 testid 灭绝重建）：源码经
    // input.identity_src 传入页内 eval 取回（executeScript 不序列化闭包，
    // 单源无副本）。verdict:confirmed→返回本号；wrong→返回矛盾 handle；
    // uncertain/unconfirmed→null。逐项记账存 account.proof 随失败回执上交。
    const account = () => {
      let proof;
      try{
        if(input.identity_proof&&typeof input.identity_proof==="object"&&typeof input.identity_proof.verdict==="string")proof=input.identity_proof;
        else{const fn=(0,eval)("("+(input.identity_src||"")+")");
        proof=fn(input.account,exact)||{verdict:"unconfirmed"};}
      }catch(e){proof={verdict:"unconfirmed",error:String(e&&e.message||e).slice(0,80)};}
      account.proof=proof;
      if(proof.verdict==="confirmed")return input.account;
      if(proof.verdict==="wrong")return proof.wrong_handle||"@__identity_mismatch__";
      return null;
    };
    account.proof=null;
    if(input.scene==="profile") {
      const handle=account();
      if(handle!==input.account)return report(handle?"wrong_account":"account_unconfirmed",{identity_proof:account.proof});
      const profile=origin+"/"+input.account.slice(1), title=input.material?.title;
      const intent=Date.parse(input.lookup?.intent_at), end=Date.parse(input.lookup?.window_end);
      if(exact!==profile||!title||!Number.isFinite(intent))return report("profile_target_unconfirmed");
      // 12-20 testid 灭绝重建：tweet/User-Name/quoteTweet 全灭。行=article
      // （job46 实证幸存，嵌套引用卡排除）；作者=行内 canonical profile 链接；
      // 标题=行级精确（innerText 按行取等值）；时钟=time[datetime] 优先，
      // 缺席时 status 锚 snowflake 反解（与 intent/end 窗口同一判据）。
      const rowSel='article[data-testid="tweet"],article';
      const rows=all(primary,rowSel).filter(r=>!r.parentElement?.closest('article'));
      if(input.action==="profile_scroll") {
        if(!rows.length)return report("profile_end");
        const before=scrollY;
        scrollBy(0,Math.max(1,Math.floor(innerHeight*.85)));
        return report(scrollY===before?"profile_end":"profile_advanced");
      }
      const matches=new Map();
      for(const row of rows) {
        const own=n=>n.closest('article')===row&&!n.closest('[data-testid="quoteTweet"],[data-testid="quote_tweet"],div[role="link"]');
        if(!all(row,'a[href]').some(a=>own(a)&&a.href===profile))continue;
        if(!all(row,'span,div,h1,h2,h3,p').some(n=>own(n)&&!n.querySelector('article,[data-testid="quoteTweet"],[data-testid="quote_tweet"],div[role="link"]')&&
           clean(n.innerText).split("\n").map(v=>v.trim()).includes(title)))continue;
        const times=all(row,'a[href] time[datetime]').filter(own);
        let url=null,at=NaN,published=null,fromTime=false;
        if(times.length===1){
          url=times[0].closest("a").href;at=Date.parse(times[0].dateTime);published=times[0].dateTime;fromTime=true;
        }else{
          const links=all(row,'a[href]').filter(a=>own(a)&&a.href.startsWith(profile+"/status/"));
          if(links.length===1){
            url=links[0].href;
            const sid=url.slice(profile.length+8);
            if(/^[1-9][0-9]{14,19}$/.test(sid)){
              at=Number((BigInt(sid)>>22n)+1288834974657n);
              published=new Date(at).toISOString();
            }
          }
        }
        if(!url||!Number.isFinite(at)||at>Date.now())continue;
        const id=url.startsWith(profile+"/status/")?url.slice(profile.length+8):"";
        if(!/^[1-9][0-9]{14,19}$/.test(id))continue;
        const stamp=Number((BigInt(id)>>22n)+1288834974657n);
        if(stamp<intent-2000||stamp>Date.now()||Number.isFinite(end)&&stamp>end)continue;
        if(fromTime&&Math.abs(at-stamp)>=60000)continue;
        matches.set(url,{url,published_at:published});
      }
      if(matches.size>1)return report("profile_match_ambiguous");
      if(matches.size===1)return report("profile_candidate",{candidate:matches.values().next().value});
      return report(rows.length?"profile_post_not_rendered":"loading");
    }
    if(input.scene==="create_home") {
      const handle=account();
      if(handle!==input.account)return report(handle?"wrong_account":"account_unconfirmed",{identity_proof:account.proof});
      const busy=all(primary,'[aria-busy="true"],[role="progressbar"],[data-testid*="skeleton" i]').length>0;
      if(document.readyState!=="complete"||busy)return report("loading");
      const links=all(primary,"a[href]").filter(a=>/^https:\/\/x\.com\/compose\/articles\/edit\/[0-9]{15,20}$/.test(a.href));
      const ids=[...new Set(links.map(a=>a.href.split("/").at(-1)))].sort();
      const heading=all(primary,'h1,h2,[role="heading"]').some(el=>/^(?:articles|drafts|文章|草稿|草稿箱)$/i.test(label(el)));
      const buttons=all(primary,'button,[role="button"]').filter(el=>enabled(el)&&
        !el.closest('[role="dialog"],article,[role="listitem"],a')&&
        /^(?:create|write|撰写|撰寫|创建|創建|新建)$/i.test(label(el)));
      if (dialogs.length||buttons.length!==1||(!heading&&!ids.length))return report("create_control_unconfirmed");
      const normalized=value=>clean(value).normalize("NFC").replace(/\s+/g," ").trim();
      const wanted=normalized(input.title);
      const ambiguous=links.some(link=>{
        const labels=[link.getAttribute("aria-label"),...(link.innerText||"").split("\n")];
        for(let p=link.parentElement,depth=0;p&&p!==primary&&depth<3;p=p.parentElement,depth++) {
          const children=all(p,"a[href]").filter(a=>/^https:\/\/x\.com\/compose\/articles\/edit\/[0-9]{15,20}$/.test(a.href));
          if(children.some(a=>a.href!==link.href))break;
          labels.push(...all(p,'h2,h3,h4,[role="heading"],[data-testid*="title" i]').map(label));
        }
        return wanted && labels.some(v=>normalized(v)===wanted);
      });
      if(ambiguous)return report("existing_title_requires_reconciliation");
      if (input.action==="create_once") {
        if(!Array.isArray(input.baseline)||input.baseline.length!==ids.length||
           !ids.every((id,i)=>id===input.baseline[i])||globalThis.ymtArticleCreation)
          return report("create_baseline_changed");
        globalThis.ymtArticleCreation={operation:input.operation,home:exact};
        buttons[0].click();
        return report("dispatched");
      }
      return report("create_home_ready",{observed:{url:exact,account:handle,observed_at:new Date().toISOString(),
        prior_draft_ids:ids,create_ready:true}});
    }
    const bodyRows=editor=>{
      const draft=all(editor,"[data-block='true']").filter(el=>!el.parentElement?.closest("[data-block='true']"));
      if (draft.length) return draft;
      const leaf=all(editor,"h2,h3,p,li,hr,div").filter(el=>
        (el.localName!=="div" || (el.parentElement===editor && !el.querySelector("h2,h3,p,li,hr"))) &&
        !el.parentElement?.closest("h2,h3,p,li"));
      return leaf.length ? leaf : [...editor.children].filter(el=>visible(el)&&el.matches("div"));
    };
    const snapshot = body => {
      const rows=bodyRows(body);
      const blocks=[],anchors=[];
      for (const node of rows.length?rows:[body]) {
        const hr=node.matches("hr")||(!clean(node.innerText).trim()&&!!node.querySelector("hr"));
        if (hr) { blocks.push({kind:"hr",text:""}); anchors.push(node); continue; }
        const raw=clean(node.innerText), text=raw.trim();
        if (!text || node.querySelector("img,video")) continue;
        const heading=node.closest("h2,h3") || only(node,"h2,h3");
        const item=node.closest("li") || only(node,"li");
        const list=item?.closest("ol,ul");
        const kind=heading&&body.contains(heading)?heading.localName:list&&body.contains(list)?list.localName:"p";
        const marks=all(node,"a[href],strong,b,code,em,i").map(mark=>{
          const range=document.createRange();
          range.setStart(node,0);
          range.setEndBefore(mark);
          const start=clean(range.toString()).length-(raw.length-raw.trimStart().length);
          const end=start+clean(mark.textContent).length;
          return mark.localName==="a" ? {kind:"link",start,end,href:mark.getAttribute("href")} :
            {kind:mark.matches("code")?"code":mark.matches("em,i")?"em":"strong",start,end};
        });
        anchors.push(node); blocks.push({kind,text,...(marks.length?{marks}:{})});
      }
      const mediaNodes=all(body,"img,video");
      const images=mediaNodes.map(img=>({after:anchors.filter(row=>precedes(row,img)).length,...imageState(img)}));
      return {blocks,images,anchors,rows,mediaNodes};
    };
    const sameBlocks = (observed,wanted) => !!Array.isArray(wanted) && observed.length===wanted.length &&
      observed.every((a,i)=>a.kind===wanted[i].kind&&a.text===wanted[i].text&&(a.marks||[]).length===(wanted[i].marks||[]).length&&
        (a.marks||[]).every((m,j)=>["kind","start","end","href"].every(k=>m[k]===wanted[i].marks[j][k])));
    const layoutResidue=(body,found)=>{
      const draft=[...body.querySelectorAll("[data-block='true']")].filter(n=>!n.parentElement?.closest("[data-block='true']"));
      const empty=n=>!n.matches("hr")&&!n.querySelector("img,video,hr")&&!clean(n.textContent||"").trim();
      const breakRows=[...body.querySelectorAll("br")].map(n=>n.parentElement.closest("p,blockquote,h2,h3,li,pre,div"))
        .filter(n=>n&&n!==body&&body.contains(n));
      const rows=draft.length?draft:[...new Set([...found.rows,...body.querySelectorAll("p,blockquote,h2,h3,li,pre"),...breakRows])];
      const blanks=rows.filter(n=>empty(n)&&!n.querySelector("p,blockquote,h2,h3,li,pre"));
      return {empty_rows:blanks.length,empty_quotes:[...body.querySelectorAll("blockquote")].filter(empty).length,
        blank_at_end:draft.length?blanks.length===1&&draft.at(-1)===blanks[0]:null,
        model_rows:draft.length||null};
    };
    const sameMedia = (actual,prior) => (!actual&&!prior) || (!!actual&&!!prior&&actual.id!==null&&
      actual.id===prior.id&&actual.loaded===true&&actual.after===prior.after);
    const publicBody = input.scene==="public" || input.scene==="preview";
    if (publicBody) {
      // 12-20 testid 灭绝重建：twitterArticleRichTextView→内容锚定（material
      // 在手时逐候选 snapshot 全等块签名，取最紧容器）→结构兜底（作用域内
      // 最长叶容器）。viewer 拿错只会让 blocks 对不上→下游 unconfirmed，
      // fail closed 不会误判。
      const articleViewer=()=>{
        const legacy=only(primary,'[data-testid="twitterArticleRichTextView"]');
        if(legacy)return legacy;
        const cards=all(primary,'article').filter(r=>!r.parentElement?.closest('article'));
        const scopes=cards.length?cards:[primary];
        const cands=[];
        for(const scope of scopes)for(const el of scope.querySelectorAll('div,section,article'))
          if(visible(el)&&(el.innerText||"").trim().length>=20)cands.push(el);
        const pack=input.material;
        if(pack?.blocks?.length){
          const hits=cands.filter(el=>{try{const snap=snapshot(el);return snap.blocks.length>0&&blocksEquivalent(snap.blocks,pack.blocks);}catch{return false;}});
          if(hits.length){hits.sort((a,b)=>(a.innerText||"").length-(b.innerText||"").length);return hits[0];}
        }
        const leaves=cands.filter(el=>!cands.some(o=>o!==el&&el.contains(o)));
        const pool=leaves.length?leaves:cands;
        pool.sort((a,b)=>(b.innerText||"").length-(a.innerText||"").length);
        return pool[0]||null;
      };
      const viewer=articleViewer();
      if (!viewer) return report("article_body_unconfirmed");
      const found=snapshot(viewer);
      const {blocks,images}=found;
      const before=node=>precedes(node,viewer);
      const covers=all(primary,'img[src^="https://pbs.twimg.com/media/"]').filter(before);
      if (input.scene==="preview") {
        const handle=account();
        if (handle!==input.account) return report(handle?"wrong_account":"account_unconfirmed",{identity_proof:account.proof});
        if(input.action==="article_preview_cover_probe"){
          const probeImgs=all(document,'img').slice(0,64).map(n=>{
            const rect=n.getBoundingClientRect();
            return {testid:n.getAttribute('data-testid')||n.closest('[data-testid]')?.getAttribute('data-testid')||null,
              alt:(n.getAttribute('alt')||"").slice(0,80),
              aria_hidden:n.getAttribute('aria-hidden')===true||n.closest('[aria-hidden="true"]')!==null,
              current:(n.currentSrc||"").slice(0,240),
              declared:(n.getAttribute('src')||"").slice(0,240),
              complete:n.complete===true,natural:[n.naturalWidth||0,n.naturalHeight||0],
              in_view:rect.bottom>0&&rect.top<innerHeight,
              precedes_viewer:precedes(n,viewer)};
          });
          const bgCandidates=all(document,'div,section,figure,span,a').filter(el=>{
            const bg=getComputedStyle(el).backgroundImage||"";
            return bg&&bg!=="none";
          }).slice(0,16).map(el=>({testid:el.getAttribute('data-testid')||el.closest('[data-testid]')?.getAttribute('data-testid')||null,
            tag:el.localName,background:(getComputedStyle(el).backgroundImage||"").slice(0,240),
            precedes_viewer:precedes(el,viewer)}));
          const testids=[...new Set(all(document,'[data-testid]').map(el=>el.getAttribute('data-testid')))].filter(Boolean).slice(0,120);
          return report("probe_result",{probe:{testids,images:probeImgs,backgrounds:bgCandidates,
            cover_testid_present:!!document.querySelector('[data-testid="articleCoverImage"],[data-testid="articleCoverImageContainer"]'),
            covers_detected:covers.length,
            cover_src_kind:covers[0]?(covers[0].currentSrc||"").slice(0,120):null,
            body_text_head:clean(viewer.innerText||"").slice(0,160)}});
        }
        if (covers.length>1) return report("cover_ambiguous");
        if(input.action==="article_readback_reveal"||input.action==="article_media_visual"){
          const pack=input.material,i=input.media_index;
          const bodyExact=pack&&normText(viewer.innerText)===normText(pack.blocks.map(b=>b.text).join("\n"))&&
            !bodyDifference(blocks,pack.blocks,true);
          const target=i===-1&&pack?.cover?covers[0]:i>=0&&images.length===pack?.images.length?found.mediaNodes[i]:null;
          if(!bodyExact||!(target instanceof HTMLImageElement))return report("readback_media_scope_unconfirmed");
          if(input.action==="article_media_visual"){
            if(i!==-1&&images[i]?.after!==pack.images[i]?.after)return report("article_visual_media_position_unconfirmed");
            return visualMedia(target,input.media_id);
          }
          target.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
          return report("readback_media_revealed");
        }
        return report("observed",{rendered_body:viewer.innerText,
          ...(input.stream_layout?{slot_layout:layoutResidue(viewer,found)}:{}),observed:{url:exact, account:handle,draft_id:input.draft_id,
          observed_at:new Date().toISOString(),title:"",blocks,cover:covers[0]?imageState(covers[0]):null,images}});
      }
      // 标题定位沿用旧系统先例(scripts--x_article_publish.py.retired:804/
      // 1002 按审定标题在可见区域精确定位):优先用审定标题文本在正文之前的
      // 可见区域精确匹配,而不是数泛型标题——X 预览/公开页的标题区在
      // data-testid、role、嵌套结构上多变,泛型计数会把版式抖动误判成
      // 「标题改了」。审定文本匹配不到才退回结构性单候选;两个候选都落空
      // 时报错必须带证据:候选数、是否有审定文本、精确命中数,不能只报
      // 「不是恰好一个」。内容核对本身一字不放宽:assertExpected 仍逐字
      // 对比读到的标题与审定稿。
      const titleNodes=()=>all(primary,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]')
        .filter(before).filter(el=>!all(el,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]').length);
      const candidates=titleNodes();
      const wantTitle=typeof input.material?.title==="string"?input.material.title:null;
      // 统一精确扫描对齐旧系统先例:playwright 的 get_by_text(exact=True) 不认
      // 标签——标题渲染成 span/div/p 纯文本时同样能命中。扫描先按 textContent
      // 归一化等长做廉价预筛,只对预筛通过的节点核算 innerText,再剔除自身
      // 也含命中节点的祖先(取最内层,与 get_by_text 语义一致)。textContent
      // 归一化不做大小写折叠:标题逐字一致是硬校验,折叠反而是放宽。
      const exactScan=(want=>{
        if(!want)return [];
        const pool=primary.querySelectorAll("h1,h2,h3,span,div,p,[role=heading],[data-testid=twitterArticleTitle]");
        const hits=[];
        for(const el of pool){
          if(!visible(el)||!before(el))continue;
          const tc=clean(el.textContent||"").trim();
          if(tc!==want)continue;
          const it=clean(el.innerText);
          if(it.trim()!==want&&!it.split("\n").map(v=>v.trim()).includes(want))continue;
          hits.push(el);
        }
        return hits.filter(el=>!hits.some(other=>other!==el&&el.contains(other)));
      })(wantTitle);
      let titleNode=null,via=null;
      if (wantTitle){
        const exactHits=exactScan;
        // 专用 testid 里的审定文本优先于其他命中——它就是 X 的标题区
        const testidHits=exactHits.filter(el=>el.dataset?.testid==="twitterArticleTitle"||el.closest('[data-testid="twitterArticleTitle"]'));
        const hitKind=el=>{
          const ln=(el.localName||"").toLowerCase();
          return el.dataset?.testid==="twitterArticleTitle"||el.closest('[data-testid="twitterArticleTitle"]')?"testid":
            (ln==="h1"||ln==="h2"||ln==="h3"||el.getAttribute("role")==="heading")?"heading":"plaintext";
        };
        if (testidHits.length>=1){titleNode=testidHits[0];via="approved_text_testid";}
        else if (exactHits.length===1){titleNode=exactHits[0];via="approved_text_"+hitKind(exactHits[0]);}
        else if (exactHits.length===0&&candidates.length===1){titleNode=candidates[0];via="structural_single";}
        if (!titleNode) return report("article_title_unconfirmed",{title_evidence:{
          candidate_count:candidates.length,approved_title_supplied:true,
          exact_match_count:exactHits.length,testid_match_count:testidHits.length,
          exact_match_kinds:exactHits.slice(0,6).map(hitKind),
          candidate_texts:candidates.slice(0,4).map(el=>clean(el.innerText).trim().slice(0,60)),
          page_state:pageState()}});
      }else{
        if (candidates.length!==1) return report("article_title_unconfirmed",{title_evidence:{
          candidate_count:candidates.length,approved_title_supplied:false,page_state:pageState()}});
        titleNode=candidates[0];via="structural_single";
      }
      const title=clean(titleNode.innerText).trim();
      // 12-20 testid 灭绝重建：tweet/quoteTweet→article 顶层行+role=link 引用卡
      // 排除；time[datetime] 缺席时 status 锚 snowflake 反解 published_at。
      const cardSel='article[data-testid="tweet"],article';
      const topCards=all(primary,cardSel).filter(r=>!r.parentElement?.closest('article'));
      const viewerCard=viewer.closest('article');
      const card=viewerCard&&topCards.includes(viewerCard)?viewerCard:(topCards.length===1?topCards[0]:null);
      const scope=card||primary;
      const own=node=>!node.closest('[data-testid="quoteTweet"],[data-testid="quote_tweet"],div[role="link"]')&&
        (card?node.closest('article')===card:before(node)&&!node.closest('article'));
      const ownAuthor=a=>a.origin===origin&&a.pathname.toLowerCase()==="/"+input.account.slice(1).toLowerCase()&&!a.search&&!a.hash;
      const authorLinks=all(scope,"a[href]").filter(a=>own(a)&&!viewer.contains(a)&&ownAuthor(a));
      const stampTimes=all(scope,"time[datetime]").filter(el=>{
        if(!own(el)||viewer.contains(el))return false;
        const link=el.closest("a[href]");
        return !!link&&own(link)&&link.origin===origin&&link.pathname.toLowerCase()===location.pathname.toLowerCase()&&!link.search&&!link.hash;
      });
      let stampCount=stampTimes.length,publishedAt=stampTimes.length===1?stampTimes[0].dateTime:null;
      if(stampTimes.length!==1){
        const links=all(scope,"a[href]").filter(a=>{
          if(!own(a)||viewer.contains(a))return false;
          return a.origin===origin&&a.pathname.toLowerCase()===location.pathname.toLowerCase()&&!a.search&&!a.hash;
        });
        if(links.length===1){
          const m=links[0].pathname.match(/\/status\/([0-9]{15,20})$/i);
          if(m){stampCount=1;publishedAt=new Date(Number((BigInt(m[1])>>22n)+1288834974657n)).toISOString();}
        }
      }
      if (!authorLinks.length||stampCount!==1||!publishedAt)
        return report("public_identity_unconfirmed",{page_state:{...pageState(),public_identity:{
          same_post_card:scope===card,author_links:authorLinks.length,time_links:stampCount,
          time_valid:stampCount===1&&!!publishedAt
        }}});
      return report("observed",{observed:{url:exact,account:input.account,published_at:publishedAt,title,blocks,
        media:{cover_count:covers.length,cover_id:covers.length===1?knownId(covers[0]):null,
          inline:images.map(({id,after})=>({id,after}))}}});
    }

    const handle=account();
    if (handle!==input.account) return report(handle?"wrong_account":"account_unconfirmed",{identity_proof:account.proof});
    // 12-20 testid 灭绝重建：composer/articleBody/DraftEditor/longform/articleTitle
    // 全灭。编辑器=contenteditable 叶，data-block/DraftEditor 签名优先 exactly-1，
    // 无签名时唯一叶 contenteditable；多候选无签名→null 判存疑。
    // 标题=legacy textarea/input/testid 并联 → aria-label/placeholder 含 title
    // 语义的非编辑器 contenteditable exactly-1 → 剩余唯一 contenteditable 兜底。
    const ces=all(primary,'[contenteditable="true"]');
    const ceLeaves=ces.filter(el=>!ces.some(o=>o!==el&&el.contains(o)));
    const ceSigned=ceLeaves.filter(el=>el.querySelector('[data-block="true"]')||/DraftEditor/.test(String(el.className||"")));
    const editor=ceSigned.length===1?ceSigned[0]:(ceSigned.length===0&&ceLeaves.length===1?ceLeaves[0]:null);
    const titles=all(primary,'textarea[placeholder="Add title"],textarea[placeholder="Add a title"],input[placeholder="Add a title"],textarea[placeholder="添加标题"],textarea[placeholder="新增標題"],input[placeholder="添加标题"],[data-testid="articleTitle"]');
    let titleField=titles.length===1?titles[0]:null;
    if(!titleField){
      const labeled=ces.filter(el=>el!==editor&&!(editor&&editor.contains(el))&&
        /title|标题|標題/i.test(String(el.getAttribute("aria-label")||"")+String(el.getAttribute("placeholder")||"")));
      if(labeled.length===1)titleField=labeled[0];
      else if(editor){
        const rest=ces.filter(el=>el!==editor&&!editor.contains(el));
        if(rest.length===1)titleField=rest[0];
      }
    }
    if (!editor||!titleField) return report("editor_controls_unconfirmed",{title_found:!!titleField,body_candidates:ceLeaves.length,page_state:pageState()});
    const title=clean(typeof titleField.value==="string"?titleField.value:titleField.innerText).trim();
    const found=snapshot(editor);
    const {blocks,images,anchors,rows}=found;
    const modelRows=()=>[...editor.querySelectorAll("[data-block='true']")]
      .filter(node=>!node.parentElement?.closest("[data-block='true']"));
    const modelInventory=()=>{
      const rows=modelRows();
      if(!textOK||blocks.length!==49||rows.length<49||rows.length>128)return null;
      const approved=new Map(anchors.map((node,i)=>[node,i+1]));
      const marks=rows.map(n=>approved.get(n)||null);
      if(marks.filter(Boolean).some((n,i)=>n!==i+1)||marks.filter(Boolean).length!==49)return null;
      const next=Array(rows.length).fill(null);
      let adjacent=null;
      for(let i=rows.length-1;i>=0;i--){
        next[i]=adjacent;
        if(marks[i])adjacent=marks[i];
      }
      let previous=null;
      return rows.map((n,i)=>{
        const number=marks[i];
        const row={row:i+1,approved_block:number,previous_approved:previous,next_approved:next[i],
          visible:visible(n),kind:number?blocks[number-1].kind:n.querySelector("img,video,hr")?"media":
            clean(n.textContent||"").trim()?"unmapped_text":"empty"};
        if(number)previous=number;
        return row;
      });
    };
    const orderedModelGap=(anchor,nextAnchor)=>{
      const draftRows=modelRows();
      const left=draftRows.indexOf(anchor),right=draftRows.indexOf(nextAnchor);
      const ordered=left>=0&&right>left;
      const gap=ordered?draftRows.slice(left+1,right):[];
      const observedGap=gap.slice(0,8).map(node=>({
        visible:visible(node),has_text:!!clean(node.innerText||node.textContent).trim(),
        has_media:!!node.querySelector("img,video,hr"),same_parent:node.parentElement===anchor.parentElement
      }));
      const one=gap.length===1?observedGap[0]:null;
      const modelGapState=!ordered?"model_order_unconfirmed":!gap.length?"no_model_gap":
        !one?"multiple_model_rows":!one.visible?"model_row_not_visible":
        one.has_text||one.has_media?"model_row_occupied":"unique_model_blank";
      return {slot:modelGapState==="unique_model_blank"?gap[0]:null,
        evidence:{state:modelGapState,positions:ordered?[left,right]:null,gap_count:ordered?gap.length:null,observed:observedGap}};
    };
    const coverControl=all(primary,'button,[role="button"]').filter(el=>
      /^(?:Add photos? or videos?|添加照片或视频|新增相片或影片)$/i.test(label(el))&&!editor.contains(el)&&(!pickerResume||!picked.shell.contains(el)));
    const coverSelectors='img[src^="https://pbs.twimg.com/media/"],[data-testid="articleCoverImage"] img,[data-testid="articleCoverImageContainer"] img';
    const covers=all(primary,coverSelectors+(input.stream_visual===true?',img[src^="blob:https://x.com/"]':''))
      .filter(img=>precedes(img,editor));
    if (covers.length>1) return report("cover_ambiguous");
    const cover=covers[0]?imageState(covers[0]):null;
    // A missing cover area does not prove that the draft is empty.
    const coverKnown=!!cover || coverControl.length===1;
    const observed={url:exact,draft_id:input.draft_id,account:handle,observed_at:new Date().toISOString(),
      title,blocks,cover,images};
    const pack=input.material;
    const textOK=pack && title===pack.title && blocksEquivalent(blocks,pack.blocks);
    if(pickerResume){
      const status=pickerStatus();
      const residue=layoutResidue(editor,found);
      if(input.after!==pack?.images?.[0]?.after||!coverKnown||cover||images.length||
         title!==pack.title||!blocksEquivalent(blocks,pack.blocks.slice(0,input.after))||
         residue.empty_rows!==0||residue.empty_quotes!==0||status==="unexpected_marker")
        return report("article_stream_picker_context_changed",{picker_evidence:{...picked.diag,marker:status,
          blocks:blocks.length,cover:!!cover,cover_known:coverKnown,inline_count:images.length,
          title_matches:title===pack?.title,body_matches:!!pack&&blocksEquivalent(blocks,pack.blocks.slice(0,input.after)),
          empty_rows:residue.empty_rows,empty_quotes:residue.empty_quotes}});
      if(input.action==="stream_picker_state")
        return report("observed",{observed,marker:status,picker_evidence:picked.diag});
      if(input.action==="inline_file")
        return status==="owned"?sendInline():report("inline_session_unconfirmed",{picker_evidence:picked.diag});
      if(status!=="marker_absent")return report("inline_session_unconfirmed",{picker_evidence:picked.diag});
      readUnderPicker=false;
      const close=all(picked.shell,'button,[role="button"]').filter(el=>enabled(el)&&/^(?:关闭|關閉|Close)$/i.test(label(el)));
      if(close.length!==1)return report("article_stream_picker_close_unconfirmed",{picker_evidence:picked.diag});
      close[0].click();
      return report("dispatched",{picker_evidence:picked.diag});
    }
    const sourceKind=value=>{
      if(!value)return "none";
      if(/^blob:https:\/\/x\.com\//.test(value))return "local_preview";
      if(/^https:\/\/pbs\.twimg\.com\/media\//.test(value))return "cdn";
      if(/^https:\/\/pbs\.twimg\.com\//.test(value))return "cdn_other_path";
      if(/^https:\/\/x\.com\//.test(value))return "x_other_path";
      if(/^data:/.test(value))return "data";
      return "other";
    };
    const mediaDiag=n=>{
      if(!(n instanceof HTMLImageElement))return {kind:n?.localName||null};
      const rect=n.getBoundingClientRect();
      return {kind:"img",current:sourceKind(n.currentSrc),declared:sourceKind(n.getAttribute("src")),
        has_srcset:n.hasAttribute("srcset"),loading:n.getAttribute("loading")==="lazy"?"lazy":null,
        complete:n.complete,width:n.naturalWidth,height:n.naturalHeight,id:knownId(n),
        in_view:rect.bottom>0&&rect.top<innerHeight&&rect.right>0&&rect.left<innerWidth};
    };
    if(input.action==="article_media_visual"){
      const i=input.media_index, end=input.prefix_blocks;
      const target=i===-1&&pack?.cover&&end===pack.blocks.length?covers[0]:
        i>=0&&images.length===input.media_count&&images[i]?.after===pack?.images[i]?.after?found.mediaNodes[i]:null;
      const clause=!pack||!Number.isSafeInteger(end)||end<1||end>pack.blocks.length?"packet":
        !coverKnown?"cover_state":dialogs.length?"dialog_open":title!==pack.title?"title":
        !blocksEquivalent(blocks,pack.blocks.slice(0,end))?"prefix":!(target instanceof HTMLImageElement)?"anchor_or_count":null;
      if(clause)return report("article_visual_media_scope_unconfirmed",{scope_evidence:{
        clause,dialogs:dialogs.length,cover_known:coverKnown,blocks:blocks.length,inline_count:images.length,
        expected_after:i===-1?null:pack?.images[i]?.after??null,actual_after:i===-1?null:images[i]?.after??null}});
      return visualMedia(target,input.media_id);
    }
    if(input.action==="article_readback_reveal"){
      const i=input.media_index,target=i===-1&&pack?.cover?covers[0]:
        i>=0&&images.length===pack?.images.length&&images[i]?.after===pack.images[i]?.after?found.mediaNodes[i]:null;
      if(!textOK||dialogs.length||!(target instanceof HTMLImageElement))
        return report("readback_media_scope_unconfirmed");
      target.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      return report("readback_media_revealed");
    }
    if(input.action==="stream_media_reveal"){
      const i=input.media_index,n=found.mediaNodes[i],after=input.after;
      if(!Number.isSafeInteger(i)||i<0||i>=pack?.images?.length||pack.images[i].after!==after||
         !coverKnown||cover||dialogs.length||title!==pack.title||
         !blocksEquivalent(blocks,pack.blocks.slice(0,after))||images.length!==i+1||
         images[i]?.after!==after||!(n instanceof HTMLImageElement)||
         images.slice(0,i).some((m,j)=>!sameMedia(m,input.prior?.[j])))
        return report("stream_media_reveal_scope_unconfirmed");
      const before=mediaDiag(n);
      if(!before.in_view)n.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      return report("stream_media_revealed",{before,after:mediaDiag(n)});
    }
    const saveIndicator=()=>{
      const labels=new Set(all(primary,'[role="status"],[aria-live]').filter(el=>!editor.contains(el)).map(el=>label(el))
        .flatMap(value=>/^(?:saving(?:[. …]+)?|保存中[. …]*)$/i.test(value)?["saving"]:
          /^(?:saved|all changes saved|已保存|所有更改已保存)$/i.test(value)?["saved_label"]:[]));
      return labels.size===1?[...labels][0]:labels.size?"ambiguous":"not_shown";
    };
    if (input.action==="read") {
      let editor_snapshot;
      if(input.editorSnapshot){
        const anchor=anchors[2]||null, next=anchor?.nextElementSibling||null;
        const model=!!next&&rows.includes(next)&&next.matches("[data-block='true']");
        const adjacent=!!anchor&&rows[rows.indexOf(anchor)+1]===next;
        const media=!!next?.querySelector("img,video,hr");
        const empty=model&&visible(next)&&!clean(next.innerText).trim()&&!media;
        editor_snapshot={cover_count:cover?1:0,
          cover_dimensions:cover&&covers[0]?[covers[0].naturalWidth,covers[0].naturalHeight]:null,
          after_3:{has_anchor:!!anchor,anchor_in_model:!!anchor&&anchor.matches("[data-block='true']"),
            physical_next:!!next,next_in_model:model,consecutive_in_model:adjacent,
            next_visible:!!next&&visible(next),next_contains_media:media,next_empty:empty,
            blank_slot_observed:!!anchor&&anchor.matches("[data-block='true']")&&adjacent&&empty,
            ...(input.editorSnapshot==="ordered"?{ordered_model:orderedModelGap(anchor,anchors[3]).evidence}:{})},
          ...(input.modelInventory?{model_inventory:modelInventory()}: {})};
      }
      return report("observed",{observed,cover_known:coverKnown,editor_snapshot,publish_controls:publishDiagnostics(),
      ...(input.stream_layout?{slot_layout:layoutResidue(editor,found),save_indicator:saveIndicator(),
        stream_media:{sources:found.mediaNodes.map(n=>sourceKind(n.currentSrc||n.src)),
          assets:found.mediaNodes.slice(0,32).map(mediaDiag),cover_asset:covers.length===1?mediaDiag(covers[0]):null,
          uploading:[...all(document,'[role="status"],[role="alert"],[aria-live],[data-testid="toast"]'),...all(primary,"span")].some(n=>
            /^(?:正在上传媒体|正在处理媒体|正在上傳媒體|正在處理媒體|Uploading media|Processing media)(?:\b|[ .…。]|$)/i.test(label(n)))},
        editor_ready:document.readyState==="complete"&&!editor.closest('[aria-busy="true"]')&&
          !titleField.closest('[aria-busy="true"]')&&!all(editor,'[role="progressbar"],[aria-busy="true"]').length}:{}),
      cover_crop_open:dialogs.some(d=>all(d,'button,[role="button"]').filter(el=>enabled(el)&&
        /^(?:Apply|应用|套用)$/i.test(label(el))).length===1),
      dialogs_open:dialogs.length,
      creation_marker:globalThis.ymtArticleCreation?.operation===input.operation&&
        globalThis.ymtArticleCreation?.home===origin+"/compose/articles",
      draft_state:title||blocks.length||cover||images.length?"existing":coverKnown?"empty":"unconfirmed"});
    }

    const mk=(tag,text)=>{const node=document.createElement(tag);if(text!==undefined)node.textContent=text;return node;};
    const focusRow=(row,end=true)=>{
      if (!row||!editor.contains(row)&&row!==editor) return false;
      editor.focus({preventScroll:true});
      const range=document.createRange();
      range.selectNodeContents(row);
      range.collapse(!end);
      const selection=document.getSelection();
      selection.removeAllRanges(); selection.addRange(range);
      return document.activeElement===editor&&selection.isCollapsed&&row.contains(selection.focusNode);
    };
    const lastTextLeaf=row=>{
      if(!row||!editor.contains(row))return null;
      const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
      let tail=null;
      for(let n=walker.nextNode();n;n=walker.nextNode()){
        if(clean(n.data).trim()&&visible(n.parentElement)&&
           !n.parentElement.closest('[contenteditable="false"],[aria-hidden="true"]'))tail=n;
      }
      return tail;
    };
    const focusTextEnd=(row,move=true,trace=null,nativeLeafBoundary=false)=>{
      const refused=reason=>{if(trace)trace.reason=reason;return false;};
      if(!row||!editor.contains(row))return refused("row_outside_editor");
      const tail=lastTextLeaf(row);
      if(!tail)return refused("visible_text_leaf_missing");
      const rest=document.createRange();
      rest.selectNodeContents(row);rest.setStart(tail,tail.length);
      if(clean(rest.toString()).trim())return refused("nonempty_text_after_leaf");
      if(row.matches("[data-block='true']")&&!row.contains(tail.parentElement.closest("[data-offset-key]")))return refused("leaf_offset_key_missing");
      const selection=document.getSelection();
      if(move){
        editor.focus({preventScroll:true});
        selection.collapse(tail,tail.length);
      }
      if(document.activeElement!==editor)return refused("editor_not_focused");
      if(selection.rangeCount!==1||!selection.isCollapsed)return refused("selection_not_single_caret");
      if(selection.focusNode!==tail||selection.anchorNode!==tail){
        const caret=selection.focusNode, leaf=tail.parentElement.closest('[data-offset-key]');
        // Native Chromium may spell the same final leaf end as an element
        // offset. Never accept an arbitrary editor/row wrapper or a JS guess.
        if(nativeLeafBoundary&&caret instanceof Element&&leaf&&leaf!==row&&leaf.contains(caret)&&caret.contains(tail)&&
           selection.focusOffset===caret.childNodes.length&&selection.anchorNode===caret&&selection.anchorOffset===selection.focusOffset){
          const remaining=document.createRange();remaining.selectNodeContents(row);remaining.setStart(caret,selection.focusOffset);
          if(!clean(remaining.toString()).trim())return true;
        }
        return refused(row.contains(caret)?"caret_not_last_text_leaf":"caret_not_in_tail_row");
      }
      if(selection.focusOffset!==tail.length||selection.anchorOffset!==tail.length)return refused("caret_not_at_leaf_end");
      return true;
    };
    if (["slot_repair_probe","slot_repair_focus","slot_repair_caret"].includes(input.action)) {
      const coverMatches=!!cover&&cover.loaded===true&&cover.id===input.repair_cover_id;
      const model=orderedModelGap(anchors[2],anchors[3]).evidence;
      const signature=modelRows().map(n=>({
        id:n.getAttribute("data-offset-key")||n.querySelector("[data-offset-key]")?.getAttribute("data-offset-key")||null,
        text:n.textContent||"",media:n.querySelectorAll("img,video,hr").length,visible:visible(n)
      }));
      const base={model,signature,observed,blocks:blocks.length,title_matches:!!textOK,
        cover_matches:coverMatches,cover_count:cover?1:0,inline_count:images.length,dialogs:dialogs.length};
      if(input.action==="slot_repair_probe")return report("slot_repair_observed",base);
      if(input.repair_after!==3||!textOK||blocks.length!==49||!coverMatches||images.length||dialogs.length||
        model.state!=="no_model_gap"||model.gap_count!==0)
        return report("slot_repair_preconditions_changed",base);
      return report(focusTextEnd(anchors[2],input.action==="slot_repair_focus")?
        "slot_repair_caret_exact":"slot_repair_caret_unconfirmed",base);
    }
    if(["stream_media_open","stream_tail_target","stream_tail_position"].includes(input.action)){
      const model=modelRows(),caret={},row=anchors.at(-1);
      const clause=!pack?"approved_package_missing":dialogs.length?"dialog_open":title!==pack.title?"title_changed":
        !blocksEquivalent(blocks,pack.blocks.slice(0,input.after))?"approved_prefix_changed":
        images.length!==input.media_count?"image_count_changed":
        !input.prior||!sameMedia(cover,input.prior.cover)||!images.every((img,i)=>sameMedia(img,input.prior.images[i]))?"media_changed":
        !row||row!==model.at(-1)?"approved_anchor_not_final_model_row":null;
      const blocked=clause=>report("article_stream_tail_unconfirmed",{stream_tail:{clause,after:input.after,
        observed_blocks:blocks.length,model_rows:model.length,inline_count:images.length,dialog_count:dialogs.length,
        editor_focused:document.activeElement===editor,save_indicator:saveIndicator()}});
      if(clause)return blocked(clause);
      if(input.action==="stream_tail_target"){
        const tail=lastTextLeaf(row), container=tail?.parentElement, leaf=container?.closest('[data-offset-key]');
        if(!tail?.length||!leaf||leaf===row||!row.contains(leaf)||container.closest('a[href],button,[role=button],[contenteditable=false]'))
          return blocked("native_tail_target_unconfirmed");
        const range=document.createRange();
        const last=[...tail.data].at(-1);
        range.setStart(tail,tail.length-last.length);range.setEnd(tail,tail.length);
        const geometry=()=>{
          const box=range.getBoundingClientRect();
          const x=box.right-Math.min(1,box.width/4), y=box.top+box.height/2;
          if(!box.width||!box.height||x<0||x>=innerWidth||y<0||y>=innerHeight)return null;
          const hit=document.elementFromPoint(x,y);
          return hit&&leaf.contains(hit)&&!hit.closest('a[href],button,[role=button],[contenteditable=false]')?{x,y}:null;
        };
        let point=geometry();
        if(!point){container.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});point=geometry();}
        return point?report("stream_tail_target",{point}):blocked("native_tail_target_unconfirmed");
      }
      const exactCaret=focusTextEnd(row,false,caret,input.native_tail===true);
      if(input.action==="stream_tail_position"){
        const selection=getSelection(),leaf=lastTextLeaf(row)?.parentElement?.closest('[data-offset-key]');
        if(exactCaret)return report("stream_tail_exact");
        if(document.activeElement===editor&&selection?.isCollapsed&&leaf?.contains(selection.focusNode))return report("stream_tail_same_leaf");
        return blocked(caret.reason);
      }
      if(!exactCaret)return blocked(caret.reason);
      const controls=all(primary,'button,[role="button"]').filter(el=>enabled(el)&&
        /^(?:Add media content|添加媒体内容|新增媒體內容)$/i.test(label(el)));
      if(controls.length!==1)return report("article_stream_control_unavailable");
      mark("inline","opened",{after:input.after});
      controls[0].click();
      return report("dispatched");
    }
      // 粘贴片段构建器:text/stream_paste 与 repair_tail 共用同一实现——
    // 同一 builder 才有同一保真语义(富文本标记/链接/列表/引用逐块一致)。
    // 返回 {fragment,error}:error 非空表示有暂不支持的块/标记形状,调用方
    // 必须响亮拒绝,绝不降级粘贴。
    const buildFragment=(from,to,initialOffset)=>{
      const fragment=mk("div");
      let list;
      for (let i=from;i<to;i++) {
        const block=pack.blocks[i];
        if (!["p","h2","h3","ul","ol","hr"].includes(block.kind)) return {error:"unsupported_rich_block"};
        let node;
        if (block.kind==="ul"||block.kind==="ol") {
          if (list?.localName!==block.kind) { list=mk(block.kind);fragment.append(list); }
          node=mk("li");list.append(node);
        } else {
          list=null;node=mk(block.kind);fragment.append(node);
        }
        let at=i===from?(initialOffset||0):0;
        const spans=[{node,end:block.text.length,kind:null}];
        for (const mark of block.marks||[]) {
          while(spans.length>1&&mark.start>=spans.at(-1).end){
            const done=spans.pop();done.node.append(document.createTextNode(block.text.slice(at,done.end)));at=done.end;
          }
          const parent=spans.at(-1);
          if (!["link","strong","em","code"].includes(mark.kind)||!Number.isSafeInteger(mark.start)||!Number.isSafeInteger(mark.end)||
              mark.start<at||mark.end<=mark.start||mark.end>parent.end||parent.kind&&(parent.kind!=="strong"||mark.kind!=="code"))
            return {error:"unsupported_rich_mark"};
          parent.node.append(document.createTextNode(block.text.slice(at,mark.start)));
          const entry=mk(mark.kind==="link"?"a":mark.kind);
          if (mark.kind==="link") {
            if (!/^https?:\/\//.test(mark.href)) return {error:"unsupported_rich_link"};
            entry.setAttribute("href",mark.href);
          }
          parent.node.append(entry);spans.push({node:entry,end:mark.end,kind:mark.kind});at=mark.start;
        }
        while(spans.length>1){const done=spans.pop();done.node.append(document.createTextNode(block.text.slice(at,done.end)));at=done.end;}
        if(block.kind!=="hr")node.append(document.createTextNode(block.text.slice(at)));
      }
      return {fragment};
    };
    if (["text","stream_paste","stream_spacer_target","stream_spacer_position"].includes(input.action)) {
      const stream=input.action!=="text";
      const last=stream?input.end:pack?.blocks.length;
      const start=stream?input.start:0;
      if(stream){
        const model=modelRows(), shape=layoutResidue(editor,found);
        const blank=model.at(-1);
        const formatted="blockquote,h2,h3,ol,ul,li,pre,figure";
        if(!pack||!Number.isInteger(start)||!Number.isInteger(last)||start<0||start>=last||last>pack.blocks.length||
          dialogs.length||cover||!coverKnown||typeof titleField.value!=="string"||titleField.disabled||titleField.readOnly||
          title!==(start?pack.title:"")||!blocksEquivalent(blocks,pack.blocks.slice(0,start))||
          images.length!==input.media_count||!input.prior||
          !images.every((img,i)=>sameMedia(img,input.prior.images[i]))||
          shape.empty_rows!==1||shape.empty_quotes!==0||!shape.blank_at_end||
          blank?.closest(formatted)||blank?.querySelector(formatted)||
          model.length!==start+images.length+1)
          return report("article_stream_spacer_unconfirmed",{slot_layout:shape});
        if(input.action==="stream_spacer_target"){
          if(!start)return report("article_stream_spacer_unconfirmed");
          const point=()=>{
            const box=blank.getBoundingClientRect(),x=box.left+Math.min(4,box.width/2),y=(box.top+box.bottom)/2;
            if(!box.width||!box.height||x<0||x>=innerWidth||y<0||y>=innerHeight)return null;
            const hit=document.elementFromPoint(x,y);
            return hit&&blank.contains(hit)&&!hit.closest('button,a[href],[role="button"],[contenteditable=false]')?{x,y}:null;
          };
          let hit=point();
          if(!hit){blank.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});hit=point();}
          return hit?report("stream_tail_target",{point:hit}):report("article_stream_spacer_target_unconfirmed");
        }
        if(input.action==="stream_spacer_position"){
          const sel=document.getSelection();
          return report(start&&document.activeElement===editor&&sel?.isCollapsed&&sel.rangeCount===1&&
            blank.contains(sel.anchorNode)&&blank.contains(sel.focusNode)?"stream_tail_exact":"article_stream_spacer_caret_unconfirmed");
        }
      }
      if (!stream&&textOK) return report("already_matches");
      if (!pack||dialogs.length||!stream&&images.length||cover||!coverKnown||
          typeof titleField.value!=="string"||titleField.disabled||titleField.readOnly) return report("text_not_safe");
      let missing=start;
      while (!stream&&missing<blocks.length && sameBlocks(blocks.slice(0,missing+1),pack.blocks.slice(0,missing+1))) missing++;
      const trailing=blocks[missing], expected=pack.blocks[missing];
      const canFinishPartial=trailing?.kind==="p" && expected?.kind==="p" && !trailing.marks?.length &&
        !expected.marks?.length && expected.text.startsWith(trailing.text);
      if (!pack.title.startsWith(titleField.value) || missing<blocks.length &&
          (missing!==blocks.length-1 || !canFinishPartial)) return report("draft_not_approved_prefix");
      const existingTail=trailing && canFinishPartial ? trailing.text : "";
      const rawTail=anchors.at(-1)||editor;
      if(stream){
        const blank=modelRows().at(-1);
        if(start){
          // The picker must leave its own native selection in its trailing
          // paragraph. Do not use a Range or send a key to correct the caret.
          const s=document.getSelection();
          if(document.activeElement!==editor||!s?.isCollapsed||!blank.contains(s.focusNode))
            return report("article_stream_spacer_caret_unconfirmed");
        }else if(!focusRow(blank,false))return report("draft_caret_unconfirmed");
      }else if (missing!==pack.blocks.length && !focusRow(existingTail?rawTail:rows.at(-1)||rawTail))
        return report("draft_caret_unconfirmed");
      // Existing complete prefix may only be followed from a distinct blank row.
      // An unowned nonblank or styled tail is never overwritten.
      if (!stream&&!existingTail && missing>0 && missing<pack.blocks.length &&
          (rows.at(-1)===rawTail || clean(rows.at(-1)?.innerText).trim())) return report("blank_suffix_slot_unconfirmed");
      const built=buildFragment(missing,last,existingTail.length);
      if(built.error)return report(built.error);
      const fragment=built.fragment;
      if (fragment.childNodes.length) {
        const transfer=new DataTransfer();
        transfer.setData("text/html",fragment.innerHTML);
        transfer.setData("text/plain",fragment.innerText || pack.blocks.slice(missing,last).map(b=>b.text).join("\n\n"));
        editor.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true}));
      }
      if (titleField.value!==pack.title) {
        const proto=titleField instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto,"value").set.call(titleField,pack.title);
        titleField.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:pack.title}));
      }
      return report("dispatched");
    }

    // 冻稿尾恢复(article-frozen-tail-repair-v1):草稿前 N 块/九图/封面与冻稿
    // 精确一致,末尾恰有一段且仅一段由外部误输入造成的错误文本(协议给出
    // 原文)。唯一合法写=选中该错误段并以冻稿 N..end 片段一次粘贴替换,
    // 此前的全部内容逐字节不动。签名任何一项不符即响亮拒绝零写;
    // 草稿已经完整时服务端根本不该派这个动作(调用方也不会调)。
    // 冻稿尾/改题恢复(article-frozen-tail-repair-v1 + article-frozen-title-repair-v1):
    // 改题包带 previous_title 时草稿标题允许是旧题或新题之一,其余内容必须与
    // 冻稿逐块一致——旧/新版只许差标题。正文三种形状:完整(零写)、旧题+完整
    // 正文(仅改题)、前 N 块+唯一错误尾(选段一次粘贴替换)。唯一合法写=标题
    // 输入框的原生 setter+input 事件(沿用建稿同一机制)与错误尾的粘贴替换,
    // 此前全部内容逐字节不动。签名任何一项不符即响亮拒绝零写。
    if (input.action==="repair_tail") {
      const repair=input.repair||{};
      const start=repair.prefix_blocks, stray=repair.stray_text, prevTitle=repair.previous_title;
      if (!pack||!Number.isSafeInteger(start)||start<1||typeof stray!=="string"||!stray.length) return report("article_repair_spec_invalid");
      if (prevTitle!==undefined&&(typeof prevTitle!=="string"||!prevTitle.length||prevTitle===pack.title)) return report("article_repair_spec_invalid");
      const sig=()=>({blocks:blocks.length,expected_blocks:pack.blocks.length,
        title_match:title===pack.title,previous_title_match:prevTitle?title===prevTitle:null,
        stray_tail:blocks.at(-1)?.text?.trim().slice(0,80)});
      const titleOk=title===pack.title||(prevTitle&&title===prevTitle);
      if (!titleOk||pack.blocks.length<=start) return report("article_frozen_tail_signature_mismatch",sig());
      const bodyComplete=blocksEquivalent(blocks,pack.blocks);
      if (!bodyComplete) {
        if (blocks.length!==start+1) return report("article_frozen_tail_signature_mismatch",sig());
        if (!blocksEquivalent(blocks.slice(0,start),pack.blocks.slice(0,start))) return report("article_frozen_tail_signature_mismatch",sig());
        const strayBlock=blocks[start];
        if (!strayBlock||strayBlock.kind!=="p"||strayBlock.text.trim()!==stray) return report("article_frozen_tail_signature_mismatch",sig());
        if (strayBlock.marks?.length) return report("article_frozen_tail_signature_mismatch",sig());
      }
      if (bodyComplete&&title===pack.title) return report("already_saved");
      if (dialogs.length||!coverKnown||!cover||!cover.loaded) return report("article_repair_media_unconfirmed",sig());
      if (images.length!==pack.images.length||!images.every((img,i)=>img.loaded&&img.after===pack.images[i].after))
        return report("article_repair_media_unconfirmed",sig());
      if (typeof titleField.value!=="string"||titleField.disabled||titleField.readOnly) return report("article_repair_media_unconfirmed",sig());
      if (!bodyComplete) {
        const strayRow=anchors[start];
        if (!strayRow||!editor.contains(strayRow)||strayRow.querySelector("img,video,hr,figure,blockquote,ul,ol,pre"))
          return report("article_frozen_tail_signature_mismatch",sig());
        editor.focus({preventScroll:true});
        const range=document.createRange();
        range.selectNodeContents(strayRow);
        const selection=document.getSelection();
        selection.removeAllRanges();selection.addRange(range);
        if(document.activeElement!==editor||selection.rangeCount!==1||selection.isCollapsed) return report("article_repair_caret_unconfirmed");
        if(selection.toString().trim()!==stray) return report("article_frozen_tail_signature_mismatch",sig());
        const built=buildFragment(start,pack.blocks.length,0);
        if(built.error)return report(built.error);
        if(!built.fragment.childNodes.length)return report("article_repair_spec_invalid");
        const transfer=new DataTransfer();
        transfer.setData("text/html",built.fragment.innerHTML);
        transfer.setData("text/plain",pack.blocks.slice(start).map(b=>b.text).join("\n\n"));
        editor.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true}));
      }
      if (prevTitle&&title!==pack.title) {
        const proto=titleField instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto,"value").set.call(titleField,pack.title);
        titleField.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:pack.title}));
      }
      return report("dispatched");
    }

    // ── 正文顺序手术(article-frozen-tail-order-v1)的页内只读/写动作 ──────
    // 形状依据 CTO 原生树实证:错位粘贴块 65..83 在文首,第 84 块与第 1 块
    // 合并为一个原生段(84 全文后无分隔接块 1 全文),随后块 2..64,末尾杂行。
    // 手术是移动不是纯删:Phase A 用可信选区删除 [文档头, 合并行内块1开头),
    // 原块 1 因删除止于其开头前而完整保留,正文 1..64 复序;Phase B 在杂行
    // 上用原生焦点核实后的选区粘贴冻稿尾 65..84 还原末尾。禁止再次使用
    // 合成 Range+同步 paste(模型选区不同步是事故根源)。
    if (input.action==="repair_order_prepare") {
      const repair=input.repair||{};
      if(!pack||repair.misordered_tail!==true)return report("article_repair_spec_invalid");
      if(blocksEquivalent(blocks,pack.blocks)&&title===pack.title)return report("already_aligned");
      const sig=()=>({blocks:blocks.length,expected:84,title_match:title===pack.title,
        first:(blocks[0]?.text||"").slice(0,40),merged_head:(blocks[19]?.text||"").slice(0,40),
        tail:(blocks.at(-1)?.text||"").trim().slice(0,80)});
      const failShape=()=>report("article_tail_order_signature_mismatch",sig());
      if(title!==pack.title)return failShape();
      if(blocks.length!==84)return failShape();
      if(!blocksEquivalent(blocks.slice(0,19),pack.blocks.slice(64,83)))return failShape();
      const merged=blocks[19],b84=pack.blocks[83],b1=pack.blocks[0];
      if(!merged||merged.kind!=="p")return failShape();
      const expectMerged=b84.text+b1.text;
      if(merged.text!==expectMerged)return failShape();
      if(!blocksEquivalent(blocks.slice(20,83),pack.blocks.slice(1,64)))return failShape();
      const strayRow=blocks[83];
      if(!strayRow||strayRow.kind!=="p"||strayRow.text.trim()!==repair.stray_text||strayRow.marks?.length)return failShape();
      if(dialogs.length||!coverKnown||!cover||!cover.loaded)return report("article_repair_media_unconfirmed",sig());
      if(images.length!==pack.images.length||!images.every(img=>img.loaded))return report("article_repair_media_unconfirmed",sig());
      return report("repair_order_ready",{boundary_len:[...b84.text].length,
        merged_head:b84.text.slice(0,30),merged_tail_start:b1.text.slice(0,30)});
    }

    if (input.action==="repair_order_target") {
      // 合并行内块1开头字符处的可信点击坐标:Range 框住边界后第一个字符,
      // elementFromPoint 命中必须在合并行内,与 stream_tail_target 同纪律。
      if(anchors.length<84)return report("repair_order_target_unconfirmed");
      const mergedRow=anchors[19];
      if(!mergedRow||!editor.contains(mergedRow))return report("repair_order_target_unconfirmed");
      const b84len=input.boundary_len;
      if(!Number.isSafeInteger(b84len)||b84len<1)return report("repair_order_target_unconfirmed");
      const walker=document.createTreeWalker(mergedRow,NodeFilter.SHOW_TEXT);
      let node,acc=0,target=null,tOffset=0;
      while((node=walker.nextNode())){
        const cps=[...node.data],len=cps.length;
        if(acc+len>b84len){
          target=node;
          // 码点偏移转 UTF-16 单元:切片按码点取前 k 个字符后量其串长。
          const k=b84len-acc;
          tOffset=cps.slice(0,k).join("").length;
          break;
        }
        acc+=len;
      }
      if(!target)return report("repair_order_target_unconfirmed");
      const range=document.createRange();
      try{
        range.setStart(target,Math.min(tOffset,target.length));
        range.setEnd(target,Math.min(target.length,tOffset+1));
      }catch(e){return report("repair_order_target_unconfirmed");}
      const geometry=()=>{
        const rect=range.getBoundingClientRect();
        if(!rect||(!rect.width&&!rect.height))return null;
        const x=rect.left+Math.min(2,rect.width/2),y=rect.top+rect.height/2;
        if(x<0||x>=innerWidth||y<0||y>=innerHeight)return null;
        const hit=document.elementFromPoint(x,y);
        return hit&&mergedRow.contains(hit)&&!hit.closest('a[href],button,[role=button],[contenteditable=false]')?{x,y}:null;
      };
      let point=geometry();
      if(!point){mergedRow.scrollIntoView({block:"center",behavior:"instant"});point=geometry();}
      return point?report("repair_order_target",{point}):report("repair_order_target_unconfirmed");
    }

    if (input.action==="repair_order_caret") {
      // 读 DOM 选区在合并行拼接文本中的逻辑偏移。
      const sel=document.getSelection();
      const base={collapsed:sel?.isCollapsed??null,focused:document.activeElement===editor};
      if(anchors.length<84)return report("repair_order_caret",{...base,offset:null,in_leaf:false});
      const mergedRow=anchors[19];
      if(!sel||sel.rangeCount!==1||!mergedRow)return report("repair_order_caret",{...base,offset:null,in_leaf:false});
      const node=sel.focusNode;
      if(!node||!mergedRow.contains(node))return report("repair_order_caret",{...base,offset:null,in_leaf:false});
      // 拼接 mergedRow 内 focusNode 之前的全部文本长度
      const walker=document.createTreeWalker(mergedRow,NodeFilter.SHOW_TEXT);
      let acc=0,n2,found=false;
      const focusText=node.nodeType===Node.TEXT_NODE?node:null;
      while((n2=walker.nextNode())){
        if(n2===focusText){acc+=[...n2.data.slice(0,sel.focusOffset)].length;found=true;break;}
        acc+=[...n2.data].length;
      }
      if(!found){
        // focus 在元素节点上:退化处理,用 Range 比较
        try{
          const r=document.createRange();r.selectNodeContents(mergedRow);r.setEnd(node,sel.focusOffset);
          acc=[...r.toString()].length;found=true;
        }catch(e){}
      }
      return report("repair_order_caret",{...base,offset:found?acc:null,in_leaf:found,
        boundary:input.boundary_len??null});
    }

    if (input.action==="repair_order_selection") {
      // 核验选区端点:cut 前 focus 在合并行边界,anchor 在文档起点;
      // 或杂行阶段选区文本恰为 stray。
      const sel=document.getSelection();
      if(!sel||sel.rangeCount!==1)return report("repair_order_selection",{ok:false,why:"no_selection"});
      const rowsM=modelRows();
      // 方向语义:向后扩选(Shift+Ctrl+Home)时 anchor 留在原 caret(合并行),
      // focus 移到文档起点。两端位置都报,调用方按真实方向核验。
      const mergedRow=anchors.length>=84?anchors[19]:null;
      const firstRow=anchors[0];
      const inMerged=n=>!!(mergedRow&&n&&mergedRow.contains(n));
      const atStart=(n,off)=>!!(firstRow&&n&&firstRow.contains(n)&&off===0);
      const text=sel.toString();
      // 九图未入选是 Backspace 前置硬条件:任一图片节点与选区相交即覆盖,
      // intersectsNode 对边界保守,宁误报不放过。
      let coversImages=null,rangeIntersectError=null;
      try{
        const range=sel.getRangeAt(0);
        const imgs=[...editor.querySelectorAll("img")];
        coversImages=imgs.some(img=>range.intersectsNode(img));
      }catch(e){rangeIntersectError=String(e);}
      return report("repair_order_selection",{ok:true,collapsed:sel.isCollapsed,
        anchor_in_merged:inMerged(sel.anchorNode),focus_in_merged:inMerged(sel.focusNode),
        anchor_at_start:atStart(sel.anchorNode,sel.anchorOffset),
        focus_at_start:atStart(sel.focusNode,sel.focusOffset),
        anchor_offset:sel.anchorOffset,focus_offset:sel.focusOffset,
        length:[...text].length,head:text.slice(0,30),tail:text.slice(-30),
        covers_images:coversImages,range_error:rangeIntersectError,
        stray_match:text.trim()===(input.stray||""),
        focused:document.activeElement===editor});
    }

    if (input.action==="repair_order_verify") {
      // Phase A 后:正文 1..64 复序+末尾杂行;或术后全对齐。
      const phase=input.phase;
      if(blocksEquivalent(blocks,pack.blocks)&&title===pack.title){
        const imgOk=images.length===pack.images.length&&images.every((img,i)=>img.after===pack.images[i].after);
        return report("repair_order_aligned",{images_positional:imgOk});
      }
      if(phase==="prefix_cut"){
        const sig=()=>({blocks:blocks.length,first:(blocks[0]?.text||"").slice(0,40),
          tail:(blocks.at(-1)?.text||"").trim().slice(0,40)});
        if(blocks.length!==65)return report("repair_order_verify_failed",{phase,...sig()});
        if(!blocksEquivalent(blocks.slice(0,64),pack.blocks.slice(0,64)))return report("repair_order_verify_failed",{phase,...sig()});
        const strayRow=blocks[64];
        if(!strayRow||strayRow.kind!=="p"||strayRow.text.trim()!==input.stray)return report("repair_order_verify_failed",{phase,...sig()});
        const imgOk=images.length===pack.images.length&&images.every((img,i)=>img.after===pack.images[i].after);
        return report("repair_order_prefix_restored",{images_positional:imgOk});
      }
      return report("repair_order_verify_failed",{phase,blocks:blocks.length});
    }

    if (input.action==="repair_order_stray_target") {
      // 杂行最后一个真实叶字符处的可信点击坐标:与 nativeTail/stream_tail_target
      // 同一几何纪律——Range 框住末尾字符,elementFromPoint 命中必须在杂行叶内,
      // 绝不落在链接/按钮/不可编辑子树上,必要时滚动后重取。
      const row=anchors.at(-1);
      if(!row||!editor.contains(row))return report("repair_order_target_unconfirmed");
      if(row.querySelector("img,video,hr,figure,blockquote,ul,ol,pre"))return report("repair_order_target_unconfirmed");
      const tail=lastTextLeaf(row), container=tail?.parentElement, leaf=container?.closest("[data-offset-key]");
      if(!tail?.length||!leaf||leaf===row||!row.contains(leaf)||container.closest('a[href],button,[role=button],[contenteditable=false]'))
        return report("repair_order_target_unconfirmed");
      const range=document.createRange();
      const last=[...tail.data].at(-1);
      try{range.setStart(tail,tail.length-last.length);range.setEnd(tail,tail.length);}catch(e){return report("repair_order_target_unconfirmed");}
      const geometry=()=>{
        const box=range.getBoundingClientRect();
        if(!box||(!box.width&&!box.height))return null;
        const x=box.right-Math.min(1,box.width/4),y=box.top+box.height/2;
        if(x<0||x>=innerWidth||y<0||y>=innerHeight)return null;
        const hit=document.elementFromPoint(x,y);
        return hit&&leaf.contains(hit)&&!hit.closest('a[href],button,[role=button],[contenteditable=false]')?{x,y}:null;
      };
      // 双重测量稳定(page 同步环境,跨帧稳定在 transport 层做两次瞄准比对):
      // 强制重排后重测,两次一致且命中叶内才算;不一致滚动后重试三轮。
      let point=null;
      for(let f=0;f<3&&!point;f++){
        const p1=geometry();
        if(p1){void editor.offsetHeight;const p2=geometry();
          if(p2&&Math.abs(p2.x-p1.x)<0.5&&Math.abs(p2.y-p1.y)<0.5)point=p2;}
        if(!point)container.scrollIntoView({block:"nearest",inline:"nearest",behavior:"instant"});
      }
      return point?report("repair_order_stray_target",{point}):report("repair_order_target_unconfirmed");
    }

    if (input.action==="repair_order_focus") {
      // 显式聚焦编辑器:后台标签或失焦窗口里合成点击不会更新 activeElement。
      // preventScroll 防止焦点引起的滚动破坏已瞄准坐标。
      try{editor.focus({preventScroll:true});}catch(e){}
      return report("repair_order_focus",{focused:document.activeElement===editor,
        active:document.activeElement?.tagName||null});
    }

    if (input.action==="repair_order_click_readback") {
      // 单击后的真实读回:activeElement、DOM 选区所在行、行文本头。
      // 判定点击落在哪里——杂行内/编辑器内其他行/编辑器外,调用方据此恢复。
      const sel=document.getSelection();
      const inEditor=document.activeElement===editor||(sel?.focusNode&&editor.contains(sel.focusNode));
      let rowIndex=null,rowText=null,inStray=false;
      if(sel&&sel.rangeCount&&sel.focusNode&&editor.contains(sel.focusNode)){
        const idx=anchors.findIndex(a=>a.contains(sel.focusNode));
        if(idx>=0){rowIndex=idx;rowText=(blocks[idx]?.text||"").slice(0,30);
          inStray=idx===anchors.length-1&&(blocks[idx]?.text||"").trim()===(input.stray||"");}
      }
      const point=input.point;
      let hit=null;
      if(point&&Number.isFinite(point.x)){
        const el=document.elementFromPoint(point.x,point.y);
        hit=el?{tag:el.tagName,in_editor:!!editor.contains(el),text:(el.innerText||"").slice(0,24)}:null;
      }
      return report("repair_order_click_readback",{
        focused:document.activeElement===editor,in_editor:!!inEditor,
        row_index:rowIndex,row_text:rowText,in_stray:inStray,hit,
        stray_rows:anchors.length});
    }

    if (input.action==="repair_order_stray_caret") {
      // 读 DOM 选区在杂行拼接文本中的码点偏移,只认杂行叶内、编辑器聚焦。
      const sel=document.getSelection();
      const base={collapsed:sel?.isCollapsed??null,focused:document.activeElement===editor};
      const row=anchors.at(-1);
      if(!row||!sel||sel.rangeCount!==1)return report("repair_order_stray_caret",{...base,offset:null,in_leaf:false});
      const node=sel.focusNode;
      if(!node||!row.contains(node))return report("repair_order_stray_caret",{...base,offset:null,in_leaf:false});
      const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
      let acc=0,n2,found=false;
      const focusText=node.nodeType===Node.TEXT_NODE?node:null;
      while((n2=walker.nextNode())){
        if(n2===focusText){acc+=[...n2.data.slice(0,sel.focusOffset)].length;found=true;break;}
        acc+=[...n2.data].length;
      }
      if(!found){
        try{
          const r=document.createRange();r.selectNodeContents(row);r.setEnd(node,sel.focusOffset);
          acc=[...r.toString()].length;found=true;
        }catch(e){}
      }
      return report("repair_order_stray_caret",{...base,offset:found?acc:null,in_leaf:found,
        expected:[...(input.stray||"")].length});
    }

    if (input.action==="repair_order_paste") {
      // 原生焦点核实后的粘贴:DOM 选区必须覆盖杂行全部文本且仅此,
      // 编辑器聚焦,然后粘贴冻稿尾片段替换选区——与事故的合成 Range 不同,
      // 这里的选区由可信键步建立,Draft 模型已原生同步。
      // 保护与 repair_tail 同级:标题/前缀形状/媒体/封面/弹窗/输入框逐项核验,
      // 任何一项不符零写响亮拒绝。
      const repair=input.repair||{};
      if(!pack)return report("approved_package_missing");
      const sig=()=>({blocks:blocks.length,expected:65,title_match:title===pack.title,
        first:(blocks[0]?.text||"").slice(0,40),tail:(blocks.at(-1)?.text||"").trim().slice(0,40)});
      if(title!==pack.title)return report("article_frozen_tail_signature_mismatch",sig());
      if(blocks.length!==65)return report("article_frozen_tail_signature_mismatch",sig());
      if(!blocksEquivalent(blocks.slice(0,64),pack.blocks.slice(0,64)))return report("article_frozen_tail_signature_mismatch",sig());
      const strayBlock=blocks[64];
      if(!strayBlock||strayBlock.kind!=="p"||strayBlock.text.trim()!==repair.stray_text||strayBlock.marks?.length)
        return report("article_frozen_tail_signature_mismatch",sig());
      if(dialogs.length||!coverKnown||!cover||!cover.loaded)return report("article_repair_media_unconfirmed",sig());
      if(images.length!==pack.images.length||!images.every((img,i)=>img.loaded&&img.after===pack.images[i].after))
        return report("article_repair_media_unconfirmed",sig());
      if(typeof titleField.value!=="string"||titleField.disabled||titleField.readOnly)return report("article_repair_media_unconfirmed",sig());
      const sel=document.getSelection();
      const failSel=why=>report("article_repair_caret_unconfirmed",{why});
      if(!sel||sel.rangeCount!==1||sel.isCollapsed)return failSel("no_selection");
      if(document.activeElement!==editor||!editor.contains(sel.focusNode))return failSel("focus_outside");
      const strayRow=anchors[64];
      if(!strayRow||!strayRow.contains(sel.focusNode)||!strayRow.contains(sel.anchorNode))return failSel("outside_stray_row");
      if(strayRow.querySelector("img,video,hr,figure,blockquote,ul,ol,pre"))return failSel("row_not_plain");
      if(sel.toString().trim()!==repair.stray_text)return failSel("selection_not_stray");
      const built=buildFragment(64,pack.blocks.length,0);
      if(built.error)return report(built.error);
      if(!built.fragment.childNodes.length)return report("article_repair_spec_invalid");
      const transfer=new DataTransfer();
      transfer.setData("text/html",built.fragment.innerHTML);
      transfer.setData("text/plain",pack.blocks.slice(64).map(b=>b.text).join("\n\n"));
      editor.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true}));
      return report("dispatched");
    }

    if (!textOK) return report("article_text_unconfirmed");
    const prior=input.prior;
    if (prior && (!sameMedia(cover,prior.cover) || images.length!==prior.images.length ||
        !images.every((img,i)=>sameMedia(img,prior.images[i])))) return report("article_media_changed");
    if (input.action==="cover_file") {
      if (cover||dialogs.length||coverControl.length!==1) return report("cover_slot_unconfirmed");
      // 12-20 testid 灭绝重建：fileInput→testid 优先，缺席时同容器 accept*=image
      // 兜底，再缺席时文档级 accept*=image exactly-1；多候选 attach(null) 判缺。
      const fileScopes=[coverControl[0].parentElement,coverControl[0].closest('form,section,article,[role="dialog"]')||document,document];
      let fields=[];
      for(const scope of fileScopes){
        if(!scope)continue;
        const hits=[...scope.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')];
        const use=hits.length?hits:[...scope.querySelectorAll('input[type="file"][accept*="image"]')];
        if(use.length){fields=use;break;}
      }
      mark("cover","input_sent");
      return attach(fields.length===1?fields[0]:null,input.file);
    }
    if (input.action==="crop_cover") {
      if (cover?.id) return report("already_saved");
      return report("crop_unconfirmed");
    }

    if (["inline_focus","inline_slot","inline_open"].includes(input.action)) {
      const after=input.after, anchor=anchors[after-1];
      const ordered=input.structured_only&&anchors[after]?orderedModelGap(anchor,anchors[after]):null;
      const slot=ordered?ordered.slot:rows[rows.indexOf(anchor)+1];
      if (!anchor||images.some(r=>r.after===after)) return report("inline_position_unconfirmed");
      const isEmpty=e=>!!e&&visible(e)&&!clean(e.innerText).trim()&&!e.querySelector("img,video,hr");
      const physicalNext=anchor.nextElementSibling;
      const draftRow=anchor.matches("[data-block='true']");
      const blank=ordered?ordered.evidence.state==="unique_model_blank":
        isEmpty(slot)&&(!(draftRow||input.structured_only)||draftRow&&slot===physicalNext&&slot.matches("[data-block='true']"));
      const slot_state={draft_row:draftRow,next_empty:isEmpty(physicalNext),next_in_model:!!physicalNext&&rows.includes(physicalNext),
        anchor_breaks:anchor.querySelectorAll("br").length,rows:rows.length,
        ...(ordered?{ordered_model:ordered.evidence}:{})};
      if (dialogs.length) return report("inline_focus_unconfirmed",{slot_state});
      if (input.action==="inline_slot") return report(blank?"blank_slot_observed":"inline_slot_waiting",{slot_state});
      if (input.action==="inline_focus") {
        if((input.slot_only||input.structured_only)&&!blank)return report("inline_slot_unconfirmed",{slot_state});
        if (!(blank?focusRow(slot,false):focusTextEnd(anchor))) return report("inline_focus_unconfirmed",{slot_state});
        return report(blank?"blank_slot":"enter_needed",{slot_state});
      }
      if (!blank) return report("inline_slot_unconfirmed",{slot_state});
      if (input.action==="inline_open") {
        if (dialogs.length||!slot.contains(document.getSelection()?.focusNode)) return report("inline_slot_unconfirmed");
        const controls=all(primary,'button,[role="button"]').filter(el=>enabled(el)&&
          /^(?:Add media content|添加媒体内容|新增媒體內容)$/i.test(label(el)));
        if(controls.length!==1)return report("inline_control_unconfirmed");
        mark("inline","opened",{after});
        controls[0].click();return report("dispatched");
      }
    }
    if (input.action==="publish_ready" || input.action==="publish") {
      // 失败回执随附的控件证据:只读采集,不作判定依据(见 pageState 注释)。
      const controlCandidates=()=>all(document,'button,[role="button"]').slice(0,120).map(el=>({
        label:label(el).slice(0,40),testid:el.getAttribute("data-testid"),
        in_editor:!!editor&&editor.contains(el),
        disabled:el.disabled===true||!!el.closest('[aria-disabled="true"],[inert]')})).filter(c=>c.label||c.testid).slice(0,40);
      const controlEvidence=()=>({control_candidates:controlCandidates(),publish_controls:publishDiagnostics(),dialogs:dialogs.length});
      if (dialogs.length || !input.prior) return report("publish_control_unconfirmed",{controls:controlEvidence()});
      const controls=all(primary,'button,[role="button"]').filter(el=>!editor.contains(el)&&enabled(el)&&publish.test(label(el)));
      if (controls.length!==1) return report("publish_control_unconfirmed",{controls:controlEvidence()});
      if(input.action==="publish_ready") return report("publish_ready");
      if(!onTime())return report("window_elapsed");
      if(owns("publish","opened")||owns("publish","confirmed"))return report("publish_already_attempted");
      mark("publish","opened",{baseline:statusLinks()});
      controls[0].click();return report("dispatched");
    }
    return report("unsupported_page_action");
  }

  function expected(packet) {
    const id=packet?.draft_id;
    if (!ID.test(id || "") || packet.editor!==EDIT+id || packet.account!==ACCOUNT) fail("article_grant_identity_invalid");
    return {url:packet.editor, draft_id:id, account:ACCOUNT, material:packet.material,operation:packet.operation,
      stream_visual:packet.material?.markdown_stream===true};
  }
  let creationSession;
  function browserSession() {
    creationSession ||= (async()=>{
      const key="article-creation-session";
      let id=(await chrome.storage.session.get(key))[key];
      if(!TOKEN.test(id||"")) {
        id=Array.from(crypto.getRandomValues(new Uint8Array(24)),b=>b.toString(16).padStart(2,"0")).join("");
        await chrome.storage.session.set({[key]:id});
      }
      return id;
    })();
    return creationSession;
  }
  const draftFromUrl=url=>typeof url==="string" && url.startsWith(EDIT) && ID.test(url.slice(EDIT.length)) ?
    url.slice(EDIT.length):null;
  const creationKey=operation=>"article-created-observation:"+operation;
  const streamTask=task=>Number.isSafeInteger(task)&&task>0;
  const streamBirth=id=>"article-stream-birth:"+id;

  async function bindCreation(packet,observed,adapter,trialTask=null) {
    const reply=await adapter.post({step:"bind_created",operation:packet.operation,observed});
    if(reply?.packet?.execution!=="reuse_draft" || reply.packet.draft_id!==observed.draft_id ||
       reply.packet.editor!==observed.url)fail("article_create_binding_unconfirmed");
    if(packet.markdown_stream===true&&streamTask(trialTask))await chrome.storage.local.set({[streamBirth(observed.draft_id)]:{
      task:trialTask,editor:observed.url,revision:packet.revision,fingerprint:packet.fingerprint
    }});
    return {status:"draft_bound",draft_id:reply.packet.draft_id,editor:reply.packet.editor};
  }

  async function observeCreated(packet,tabId,baseline,adapter,dispatchedHere,trialTask=null) {
    if(baseline?.tab_id!==tabId||baseline.browser_session!==await browserSession())fail("article_creation_original_tab_required");
    for(let i=0;i<24;i++) {
      const tab=await chrome.tabs.get(tabId);
      const id=draftFromUrl(tab.url);
      if(id) {
        if(baseline.prior_draft_ids.includes(id))fail("article_creation_returned_old_draft");
        const url=EDIT+id;
        const current=await runner(tabId,{url,draft_id:id,account:ACCOUNT,operation:packet.operation},adapter)
          .wait(r=>r.status==="observed"&&r.cover_known,null,true);
        if(current.observed.title||current.observed.blocks.length||current.observed.cover||current.observed.images.length)
          fail("article_created_draft_not_empty");
        const inSameDocument=current.documentId===baseline.document_id&&current.creation_marker;
        if(!inSameDocument&&!dispatchedHere)fail("article_creation_transition_unconfirmed");
        if(!inSameDocument&&current.documentId===baseline.document_id)fail("article_creation_marker_missing");
        const observed={...current.observed,cover_known:current.cover_known,tab_id:tabId,
          browser_session:baseline.browser_session,home_document_id:baseline.document_id,
          document_id:current.documentId,continuity:inSameDocument?"same_document_marker":"observed_transition"};
        await chrome.storage.local.set({[creationKey(packet.operation)]:observed});
        return bindCreation(packet,observed,adapter,dispatchedHere?trialTask:null);
      }
      if(tab.url!==HOME) {
        // Check an actual same-site login/challenge stop; never follow it.
        const seen=await runner(tabId,{url:HOME,account:ACCOUNT,operation:packet.operation,scene:"create_home"},adapter).inspect();
        if(seen.status==="wrong_origin")fail("article_creation_left_original_tab");
      }
      await pause(500);
    }
    fail("article_creation_editor_not_observed");
  }

  async function stableCreateHome(view,first) {
    let previous=first;
    for(let i=0;i<8;i++) {
      await pause(500);
      const current=await view.change("read",{},first.documentId,["create_home_ready"]);
      if(equal(current.observed.prior_draft_ids,previous.observed.prior_draft_ids))return current;
      previous=current;
    }
    fail("article_creation_baseline_changed");
  }

  async function createDraft(packet,tabId,adapter,markPending,trialTask) {
    if(packet.execution!=="observe_create_home"||packet.home!==HOME||packet.account!==ACCOUNT||
       typeof packet.title!=="string"||!packet.title.trim())fail("article_create_plan_invalid");
    const tab=await chrome.tabs.get(tabId);
    if(tab.url!==HOME) {
      if(tab.url!=="about:blank"||typeof adapter.navigate!=="function")fail("article_create_home_tab_required");
      await guard(adapter,{tabId,url:HOME,operation:packet.operation,action:"navigate_create_draft"});
      await adapter.navigate(tabId,HOME,{reloadIfSame:false});
    }
    const input={url:HOME,scene:"create_home",account:ACCOUNT,title:packet.title,operation:packet.operation};
    const view=runner(tabId,input,adapter);
    const first=await view.wait(r=>r.status==="create_home_ready",null,true);
    const latest=await stableCreateHome(view,first);
    const observed={...latest.observed,tab_id:tabId,browser_session:await browserSession(),document_id:latest.documentId};
    markPending(); // A response lost after commit never returns a new click grant.
    const reply=await adapter.post({step:"begin_create",operation:packet.operation,observed});
    const authorized=reply?.packet;
    if(authorized?.execution!=="create_once"||authorized.operation!==packet.operation||authorized.home!==HOME||
       authorized.account!==ACCOUNT||authorized.revision!==packet.revision||authorized.fingerprint!==packet.fingerprint||
       !equal(authorized.baseline,observed))fail("article_create_intent_unconfirmed");
    await view.change("create_once",{baseline:observed.prior_draft_ids},latest.documentId);
    return observeCreated(authorized,tabId,observed,adapter,true,trialTask);
  }

  async function reconcileCreate(packet,tabId,adapter) {
    if(packet.execution!=="reconcile_create_only"||packet.home!==HOME||packet.account!==ACCOUNT||
       !Array.isArray(packet.baseline?.prior_draft_ids))fail("article_reconcile_plan_invalid");
    const key=creationKey(packet.operation);
    const original=(await chrome.storage.local.get(key))[key];
    if(original && original.browser_session===packet.baseline.browser_session &&
       original.tab_id===packet.baseline.tab_id && original.home_document_id===packet.baseline.document_id) {
      return bindCreation(packet,original,adapter);
    }
    return observeCreated(packet,tabId,packet.baseline,adapter,false);
  }
  function requireOperation(packet) {
    if (!TOKEN.test(packet.operation||"") || !SHA.test(packet.fingerprint||"") ||
        !Number.isSafeInteger(packet.revision) || packet.revision<1) fail("article_operation_invalid");
  }
  const isPost=url=>typeof url==="string" && url.startsWith(POST) && ID.test(url.slice(POST.length));
  const pureAsciiDomain=s=>typeof s==="string"&&s.length<=253&&s.includes(".")&&
    s.split(".").every(part=>part.length>=1&&part.length<=63&&/^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(part))&&
    /^[A-Za-z]{2,}$/.test(s.split(".").at(-1));
  // X's editor linkifies bare domain-looking text on paste, even inside code
  // spans, and keeps any path the text carries. Such a link is the platform's
  // own decoration, not pasted content: the href must be exactly "//"+label and
  // the label a pure ASCII public domain with an optional plain URL path.
  const bareHostPath=s=>{
    if(typeof s!=="string"||s.length>253)return false;
    const slash=s.indexOf("/");
    const host=slash<0?s:s.slice(0,slash),path=slash<0?"":s.slice(slash+1);
    if(!pureAsciiDomain(host))return false;
    if(path&&(path.includes("..")||/[^A-Za-z0-9\-._~!$&'()*+,;=:@%/?]/.test(path)||/[.,;:!?)\]]$/.test(path)))return false;
    return true;
  };
  const platformAutoLink=(label,href)=>bareHostPath(label)&&href==="//"+label;
const stable=obs=>Object.fromEntries(Object.entries(obs).filter(([key])=>key!=="observed_at"));
  const base64=bytes=>{
    let out="";
    for(let i=0;i<bytes.length;i+=0x8000)out+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
    return btoa(out);
  };
  async function fileFor(material,adapter) {
    const ext={"image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[material?.mime];
    const pattern=/^\/api\/days\/\d{4}-\d{2}-\d{2}\/media\/[A-Za-z0-9_-]+\/([a-f0-9]{64})$/;
    const found=material?.href?.match(pattern);
    if (!ext||!found||found[1]!==material.id||!SHA.test(material.id)) fail("article_source_path_invalid");
    const supplied=await adapter.media(material.href);
    if (!(supplied instanceof ArrayBuffer)&&!(supplied instanceof Uint8Array)) fail("article_source_bytes_missing");
    const bytes=supplied instanceof Uint8Array?supplied:new Uint8Array(supplied);
    if (!bytes.length||bytes.length>4*1024*1024) fail("article_source_bytes_invalid");
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),v=>v.toString(16).padStart(2,"0")).join("");
    if (digest!==material.id) fail("article_source_sha_mismatch");
    return {mime:material.mime,name:"article-"+digest+"."+ext,data:base64(bytes),source_sha:digest};
  }

  const localMediaId=id=>typeof id==="string"&&/^DraftPixels_\d+_\d+_\d+$/.test(id);
  const ARTICLE_COVER_ASPECT=1600/640;
  async function decodedPixels(bytes,mime=null,withReference=false,aspect=null) {
    const bitmap=await createImageBitmap(new Blob([bytes],mime?{type:mime}:{}),{premultiplyAlpha:"none"});
    try{
      const w=bitmap.width,h=bitmap.height;
      if(w<1||h<1||w*h>24_000_000)fail("article_visual_media_size_invalid");
      const sw=aspect===null?w:Math.min(w,h*aspect), sh=aspect===null?h:Math.min(h,w/aspect);
      const canvas=new OffscreenCanvas(96,64),ctx=canvas.getContext("2d",{willReadFrequently:true});
      ctx.imageSmoothingQuality="high";
      const draw=background=>{
        ctx.clearRect(0,0,96,64);
        if(background){ctx.fillStyle=background;ctx.fillRect(0,0,96,64);}
        ctx.drawImage(bitmap,(w-sw)/2,(h-sh)/2,sw,sh,0,0,96,64);
        return ctx.getImageData(0,0,96,64).data;
      };
      const pixels=draw("#fff");
      const reference=[{name:"white",pixels}];
      if(withReference){
        const alpha=draw(null);
        // X can preserve alpha or flatten transparent PNGs. Compare the
        // approved source on both standard backgrounds and its own RGB.
        if(alpha.some((ch,i)=>i%4===3&&ch!==255))
          reference.push({name:"black",pixels:draw("#000")},{name:"source_rgb",pixels:alpha});
      }
      return {width:sw,height:sh,pixels,reference};
    }finally{bitmap.close();}
  }
  async function compareFrozenMedia(v,doc,params,file,adapter,settle=null) {
    let proven=null,diagnostic=null;
    const until=Date.now()+(settle?20000:1);
    do{
      if(settle){
        diagnostic=await settle();
        if(diagnostic?.platform)throw Object.assign(Error("article_inline_platform_upload_rejected"),{evidence:diagnostic});
      }
      proven=await v.inspect("article_media_visual",params,doc);
      if(proven.media||!settle||!["article_visual_media_scope_unconfirmed","article_visual_media_changed",
         "article_visual_media_pixels_unavailable","controls_missing","editor_controls_unconfirmed","loading"].includes(proven.status))break;
      await pause(500);
    }while(Date.now()<until);
    if(!proven?.media&&settle)throw Object.assign(Error("article_visual_media_read_unconfirmed"),{
      evidence:{file_dispatched:true,status:proven?.status??null,scope:proven?.scope_evidence??null,upload:diagnostic}});
    const m=proven.media;
    if(!m||m.id!==params.media_id)fail(proven.status||"article_visual_media_unavailable");
    let actual;
    if(proven.status==="article_visual_media_blob"&&localMediaId(m.id)){
      actual={width:m.width,height:m.height,pixels:Uint8Array.from(atob(m.pixels),ch=>ch.charCodeAt(0))};
    }else if(proven.status==="article_visual_media_cdn"&&!localMediaId(m.id)&&typeof adapter.readVisualCdn==="function"){
      actual=await decodedPixels(await adapter.readVisualCdn(m.url));
    }else fail("article_visual_media_unavailable");
    const bytes=Uint8Array.from(atob(file.data),ch=>ch.charCodeAt(0));
    const source=await decodedPixels(bytes,file.mime,true);
    if(actual.pixels.length!==source.pixels.length||actual.pixels.length!==96*64*4||
       !Number.isFinite(actual.width/actual.height))fail("article_visual_media_pixels_invalid");
    const ratio=actual.width/actual.height;
    const compare=({width,height,reference},transform)=>{
      const aspect_delta=Math.abs(ratio-width/height);
      const candidates=reference.map(({name,pixels})=>{
        let sum=0;
        for(let i=0;i<actual.pixels.length;i++)if(i%4!==3)sum+=Math.abs(actual.pixels[i]-pixels[i]);
        return {reference:name,rgb_mean_delta:sum/(96*64*3)};
      });
      return {aspect_delta,transform,...candidates.sort((a,b)=>a.rgb_mean_delta-b.rgb_mean_delta)[0]};
    };
    const full=compare(source,"original");
    if(full.aspect_delta<=0.05&&full.rgb_mean_delta<=9)return {id:m.id,...full};
    let crop=null;
    if(params.media_index===-1&&full.aspect_delta>0.05&&Math.abs(ratio-ARTICLE_COVER_ASPECT)<=0.01){
      crop=compare(await decodedPixels(bytes,file.mime,true,ARTICLE_COVER_ASPECT),"default_center_cover_1600x640");
      if(crop.rgb_mean_delta<=9)return {id:m.id,...crop};
    }
    throw Object.assign(Error("article_visual_media_mismatch"),{
      evidence:{media_index:params.media_index,actual_size:[actual.width,actual.height],source_size:[source.width,source.height],
        ...full,...(crop?{center_crop:crop}:{})}});
  }

  function runner(tabId,input,adapter) {
    const scope={tabId,url:input.url,operation:input.operation};
    return {
      async inspect(action="read",attributes={},documentId=null) {
        await guard(adapter,{...scope,action,...(attributes.expires_at?{expires_at:attributes.expires_at}:{})});
        const target=documentId?{tabId,documentIds:[documentId]}:{tabId,frameIds:[0]};
        let identity_proof=null;
        try{
          const [pr]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:globalThis.YangmaoIdentityProof.inPage,args:[input.account,input.url]});
          if(pr&&pr.result&&typeof pr.result==="object")identity_proof=pr.result;
        }catch(e){}
        const [entry]=await chrome.scripting.executeScript({target,func:page,
          args:[{...input,action,...attributes,identity_src:globalThis.YangmaoIdentityProof?.source||"",identity_proof}]});
        if(!entry?.result||entry.frameId!==0||!entry.documentId||documentId&&documentId!==entry.documentId)
          fail("article_document_unconfirmed");
        const r=entry.result;
        if(r.stop) throw Object.assign(new Error("article_access_stop"),{observation:r});
        return {...r, documentId:entry.documentId};
      },
      async wait(predicate,documentId=null,afterNavigation=false,rounds=24) {
        let r;
        for(let i=0;i<rounds;i++) {
          r=await this.inspect("read",{},documentId);
          if(predicate(r))return r;
          if(r.status==="wrong_account"||!afterNavigation&&["wrong_origin","wrong_object"].includes(r.status))break;
          await pause(500);
        }
        const reason=r?.status==="observed"?"article_readback_unconfirmed":r?.status||"article_unavailable";
        const failure=new Error(reason);
        if(r?.page_state)failure.evidence={status:r.status,page_state:r.page_state};
        throw failure;
      },
      async change(action,attributes,doc,allowed=["dispatched"]) {
        const r=await this.inspect(action,attributes,doc);
        if(!allowed.includes(r.status)){
          if(action==="stream_media_open"&&r.stream_tail)
            throw Object.assign(new Error(r.status),{evidence:{stream_tail:r.stream_tail}});
          // 页面随失败状态上交的只读证据(控件诊断/页面实况)原样透传,
          // 否则 submit 链路拿到的只是裸状态码,诊断被静默丢弃。
          const evidence={};
          if(r.controls)evidence.controls=r.controls;
          if(r.page_state)evidence.page_state=r.page_state;
          if(r.picker_evidence)evidence.picker=r.picker_evidence;
          throw Object.assign(new Error(r.status),Object.keys(evidence).length?{evidence}:{});
        }
        return r;
      },
      async whenReady(action,attributes,doc,waiting) {
        let r=null;
        for(let i=0;i<16;i++) {
          r=await this.inspect(action,attributes,doc);
          if(r.status==="dispatched") return r;
          if(r.status!==waiting)
            throw Object.assign(new Error(r.status),r.picker_evidence?{evidence:{picker:r.picker_evidence}}:{});
          await pause(400);
        }
        throw Object.assign(new Error(waiting),r?.picker_evidence?{evidence:{picker:r.picker_evidence}}:{});
      }
    };
  }

  const normText=s=>s.replace(/\u200b/g,"").trim().replace(/\s+/gu," ");
  function bodyDifference(actual,expected,preview=false) {
    function project(blocks) {
      if(!Array.isArray(blocks))return null;
      const texts=[],links=[];
      let prefix="";
      for(const [i,b] of blocks.entries()){
        if(!b||typeof b.text!=="string"||b.marks!=null&&!Array.isArray(b.marks))return null;
        if(b.kind==="image")continue;
        const text=b.text;
        texts.push(normText(text));
        for(const m of b.marks||[]){
          if(m.kind!=="link")continue;
          if(!Number.isInteger(m.start)||!Number.isInteger(m.end)||m.start<0||m.end<=m.start||
             m.end>text.length||typeof m.href!=="string"||!m.href)return null;
          const label=text.slice(m.start,m.end);
          // Include the normalized position: identical labels at different places are distinct links.
          links.push({key:JSON.stringify([preview?null:i,normText((preview?prefix:"")+text.slice(0,m.start)),normText(label),m.href]),self:label===m.href,block:i+1,start:m.start,end:m.end,label:label.slice(0,120),href:m.href});
        }
        if(preview)prefix+=text+"\n";
      }
      return {texts,links};
    }
    const a=project(actual),e=project(expected);
    if(!a||!e)return {clause:"invalid_blocks_or_link_range"};
    const i=Array.from({length:Math.max(a.texts.length,e.texts.length)},(_,k)=>k).find(k=>a.texts[k]!==e.texts[k]);
    if(preview?normText(a.texts.join("\n"))!==normText(e.texts.join("\n")):i!==undefined)
      return {clause:"body_text",block:(i??0)+1,observed_blocks:a.texts.length,expected_blocks:e.texts.length};
    const remaining=[...a.links];
    for(const link of e.links){
      const j=remaining.findIndex(other=>other.key===link.key);
      if(j<0)return {clause:"approved_link_missing_or_changed",block:link.block};
      remaining.splice(j,1);
    }
    const redirect=remaining.find(link=>!link.self&&!platformAutoLink(link.label,link.href));
    return redirect?{clause:"additional_redirect",block:redirect.block,detail:{block:redirect.block,start:redirect.start,end:redirect.end,label:redirect.label,href:(h=>{try{const u=new URL(h);return (u.origin+u.pathname).slice(0,160)}catch{return typeof h==="string"?h.split(/[?#]/)[0].slice(0,160):null}})(redirect.href)}}:null;
  }
  const blocksEquivalent=(a,b)=>bodyDifference(a,b)===null;
  function assertExpected(obs,material,checkTitle=true,renderedBody=null) {
    const diff=checkTitle&&obs.title!==material.title?{clause:"title"}:
      !checkTitle&&(typeof renderedBody!=="string"||normText(renderedBody)!==normText(material.blocks.filter(b=>b.kind!=="image").map(b=>b.text).join("\n")))?{clause:"rendered_preview_text"}:
      bodyDifference(obs.blocks,material.blocks,!checkTitle);
    if(diff)throw Object.assign(new Error("article_text_not_equal"),{evidence:diff});
  }
  // 媒体就绪门:X 的预览/重开页用 <img> 渲染封面与正文图,图片本体异步
  // 加载。元素已上树不等于字节载完——img.complete/naturalWidth 未就位时
  // knownId 拿不到媒体 ID,若此刻把观察交给服务端,verify_editor 必然以
  // 「原稿封面缺失或身份未核齐」拒收(旧实现先例:
  // scripts--x_article_publish.py.retired:826-837 对每张媒体 scroll+wait
  // 最多 20 秒才确认)。这扇门管两件事:凡已上树的媒体元素必须字节载完
  // 且媒体 ID 可读;审定应有的媒体必须挂载——应有封面而 cover=null 不是
  // 「就绪可交服务端」,是「还没挂载,继续等」。元素多余或已载完但 ID
  // 不符不在此判死:身份裁决权在服务端 verify_editor,原样上交落成正式
  // 拒绝回执。页面注入读本身不能等,等待由模块流的有界循环承担(24 轮
  // ×500ms);始终不挂载或不载完时如实收场,留应有/实见/载完计数与等待
  // 时长,不冒充已核。mediaReady 与 mediaStats 同一份规则,前者判就绪、
  // 后者留证据,绝不两套口径。
  const mediaReady=(obs,material)=>{
    if(!obs||!material)return false;
    const ready=m=>!!m&&m.loaded===true&&typeof m.id==="string"&&m.id.length>0;
    if(obs.cover&&!ready(obs.cover))return false;
    const needCover=typeof material.cover?.id==="string"&&material.cover.id.length>0;
    if(needCover&&!obs.cover)return false;
    const want=Array.isArray(material.images)?material.images.length:0;
    const got=Array.isArray(obs.images)?obs.images:[];
    if(got.length<want)return false;
    return got.every(ready);
  };
  const mediaStats=(obs,material)=>{
    const ready=m=>!!m&&m.loaded===true&&typeof m.id==="string"&&m.id.length>0;
    const got=Array.isArray(obs?.images)?obs.images:[];
    return {
      cover_expected:typeof material?.cover?.id==="string"&&material.cover.id.length>0,
      cover_seen:!!obs?.cover,cover_ready:ready(obs?.cover),
      inline_expected:Array.isArray(material?.images)?material.images.length:0,
      inline_seen:got.length,inline_ready:got.filter(ready).length,
    };
  };
  function layoutMediaProof(obs,journal) {
    const issues=[];
    const idOf=m=>typeof m?.id==="string"&&/^[a-zA-Z0-9_-]{1,100}$/.test(m.id)?m.id:null;
    const inlines=obs.images;
    const want=journal.images;
    const media=(value,tracked)=>value?{id:idOf(value),
      ...(Number.isInteger(value.after)?{after:value.after}:{}),
      ...(!tracked?{loaded:value.loaded===true}:{})}:null;
    const add=(area,kind,index=null)=>issues.push({area,kind,...(index!==null?{index}:{})});
    const compare=(actual,tracked,area,index=null)=>{
      if(!actual&&!tracked)return;
      if(!tracked){add(area,"unexpected_media",index);return;}
      if(!actual){add(area,"media_not_mounted",index);return;}
      if(index!==null&&actual.after!==tracked.after)add(area,"anchor_changed",index);
      if(!idOf(actual))add(area,"identity_not_rendered",index);
      else if(actual.id!==tracked.id&&actual.id!==tracked.local_id)add(area,"identity_changed",index);
      if(actual.loaded!==true)add(area,"not_loaded",index);
    };
    compare(obs.cover,journal.cover,"cover");
    if(inlines.length!==want.length)add("inline",inlines.length>want.length?"unexpected_media":"media_not_mounted");
    for(let i=0;i<Math.min(inlines.length,want.length);i++)compare(inlines[i],want[i],"inline",i);
    return {observed_at:obs.observed_at||null,
      cover:{observed:media(obs.cover,false),journal:media(journal.cover,true)},
      inline:{observed_count:inlines.length,journal_count:want.length,
        observed:inlines.slice(0,32).map(m=>media(m,false)),journal:want.slice(0,32).map(m=>media(m,true))},
      issues:issues.slice(0,32),waiting:issues.length>0&&issues.every(x=>
        ["media_not_mounted","identity_not_rendered","not_loaded"].includes(x.kind))};
  }

  function attachProof(obs,journal,diagnostic=null) {
    const check=layoutMediaProof(obs,journal);
    if(check.issues.length){
      const reason=check.issues.every(x=>x.kind==="anchor_changed")?
        "article_inline_position_changed":"article_untracked_media";
      throw Object.assign(Error(reason),{evidence:diagnostic?{...diagnostic,final:check}:check});
    }
    const withProof=(media,saved)=>({...media,id:saved.id,source_sha:saved.source_sha});
    return {...obs,cover:obs.cover?withProof(obs.cover,journal.cover):null,
      images:obs.images.map((img,i)=>withProof(img,journal.images[i]))};
  }

  async function readSavedLayoutMedia(first,journal,material,view,doc) {
    const initial=layoutMediaProof(first.observed,journal);
    if(!initial.waiting){
      attachProof(first.observed,journal);
      return first;
    }
    let last=first,lastStatus=first.status,reads=1;
    for(let i=0;i<8;i++){
      await pause(500);
      const current=await view.inspect("read",{},doc);
      reads++;lastStatus=current.status;
      if(["wrong_account","wrong_object","wrong_origin"].includes(current.status))fail(current.status);
      if(current.status!=="observed")continue;
      assertExpected(current.observed,material);
      last=current;
      if(!layoutMediaProof(last.observed,journal).waiting)break;
    }
    attachProof(last.observed,journal,{first:initial,reprobes:reads-1,last_read_status:lastStatus});
    return last;
  }

  function assertNoStreamResidue(r){
    const x=r?.slot_layout;
    if(!x||x.empty_rows!==0||x.empty_quotes!==0){
      const err=new Error("article_stream_layout_residue");err.evidence={layout:x??null};throw err;
    }
  }
  const transientStreamMedia=error=>["article_visual_media_changed","article_visual_media_scope_unconfirmed",
    "article_visual_media_pixels_unavailable","article_visual_media_read_unconfirmed",
    "controls_missing","editor_controls_unconfirmed","loading"].includes(error?.message);
  async function verifyStreamReferences(packet,view,doc,observed,journal,adapter,
    {prefix=observed.blocks.length,inline=observed.images.length,cover=false,onlyChanged=true,settle=null}={}){
    const photos=observed.images.slice(0,inline);
    const specs=packet.material.images;
    if(photos.length!==inline||photos.some((m,j)=>!m?.loaded||!m.id||m.after!==specs[j]?.after)||
       cover&&(!observed.cover?.loaded||!observed.cover.id||!packet.material.cover))
      fail("article_stream_media_position_unconfirmed");
    async function track(m,spec,old,index){
      if(onlyChanged&&old?.source_sha===spec.id&&(m.id===old.id||m.id===old.local_id))return old;
      const file=await fileFor(spec,adapter);
      const visual=await compareFrozenMedia(view,doc,{
        media_index:index,media_id:m.id,prefix_blocks:prefix,media_count:observed.images.length
      },file,adapter,settle);
      return {id:m.id,source_sha:spec.id,...(index>=0?{after:spec.after}:{}),
        ...(localMediaId(m.id)?{local_id:m.id,visual}:{})};
    }
    const images=[];
    for(const [j,m] of photos.entries())images.push(await track(m,specs[j],journal.images[j],j));
    return {images,cover:cover?await track(observed.cover,packet.material.cover,journal.cover,-1):null};
  }
  async function streamBody(packet,tabId,view,doc,journal,save,adapter,setPhase,r,hasFirstPrefix=false,originalPicker=false,startImage=0){
    const material=packet.material;
    const count=(obs,n,images)=>obs.title===material.title&&
      blocksEquivalent(obs.blocks,material.blocks.slice(0,n))&&obs.images.length===images&&
      obs.images.every((m,i)=>m.id&&m.loaded&&m.after===material.images[i].after);
    // An image at true end would leave a paragraph with no approved text to
    // consume it; a non-text anchor cannot prove the editor's own tail selection.
    let start=startImage?material.images[startImage-1].after:0, justReopened=startImage>0;
    for(let i=startImage;i<=material.images.length;i++){
      const item=material.images[i],end=item?.after??material.blocks.length;
      if(i===startImage&&hasFirstPrefix){
        if(r.status!=="observed"||!count(r.observed,end,i))fail("article_stream_resume_prefix_changed");
      }else{
        setPhase("stream_paste:"+end);
        journal.pending="stream_paste:"+end;await save();
        const paste={start,end,media_count:i,prior:r.observed};
        try{await view.change("stream_paste",paste,doc);}
        catch(error){
          if(!justReopened||error.message!=="article_stream_spacer_caret_unconfirmed"||
             typeof adapter.nativeTail!=="function")throw error;
          const placed=await adapter.nativeTail(doc,()=>view.inspect("stream_spacer_target",paste,doc),
            ()=>view.inspect("stream_spacer_position",paste,doc));
          if(placed?.status!=="stream_tail_exact")throw error;
          await view.change("stream_paste",paste,doc);
        }
        justReopened=false;
        r=await view.wait(v=>v.status==="observed"&&count(v.observed,end,i),doc,false,50);
      }
      const atPicker=!i&&originalPicker;
      if(!atPicker)assertNoStreamResidue(await view.inspect("read",{stream_layout:true},doc));
      if(!item)break;
      setPhase("stream_media:"+end);
      const prior=r.observed, file=await fileFor(item,adapter);
      const arg={after:end,media_count:i,prior};
      journal.pending="stream_media:"+end;await save();
      if(!atPicker){
        try{await view.change("stream_media_open",arg,doc);}
        catch(error){
          const issue=error.evidence?.stream_tail?.clause;
          if(typeof adapter.nativeTail!=="function"||!["editor_not_focused","selection_not_single_caret","caret_not_last_text_leaf",
            "caret_not_in_tail_row","caret_not_at_leaf_end"].includes(issue))throw error;
          const position=()=>view.inspect("stream_tail_position",{...arg,native_tail:true},doc);
          const aim=()=>view.inspect("stream_tail_target",arg,doc);
          const placed=await adapter.nativeTail(doc,aim,position);
          if(placed?.status!=="stream_tail_exact"){
            if(placed?.stream_tail)error.evidence={stream_tail:placed.stream_tail};
            throw error;
          }
          await view.change("stream_media_open",{...arg,native_tail:true},doc);
        }
        await view.whenReady("inline_picker",arg,doc,"inline_menu_unconfirmed");
      }
      if(!i&&packet.resume_picker){
        journal.picker_resume.input_started_at=new Date().toISOString();
        await save();
      }
      const sent=await view.whenReady("inline_file",{...arg,file,resume_picker:atPicker},doc,"file_input_unconfirmed");
      journal.inline_dispatch={after:end,source_sha:file.source_sha,document_id:doc,at:new Date().toISOString()};
      await save();
      if(!i&&packet.resume_picker){
        journal.picker_resume.field=sent.picker_evidence;
        await save();
      }
      let imageReady=false,lastRead=null,upload=null,scopeFailure=null;
      const observeUpload=async()=>{
        const q=await view.inspect("inline_upload_state",{after:end},doc);
        if(q.status==="inline_upload_state"){
          upload={platform:q.platform,uploading:q.uploading,insert_dialogs:q.insert_dialogs,
            insert_controls:q.insert_controls,insert_enabled:q.insert_enabled,root_dialogs:q.root_dialogs};
          if(q.platform)throw Object.assign(Error("article_inline_platform_upload_rejected"),{
            evidence:{file_dispatched:true,upload}});
        }
        return upload;
      };
      const exactPrefix=o=>o.title===material.title&&blocksEquivalent(o.blocks,material.blocks.slice(0,end))&&!o.cover;
      const exactPositions=o=>o.images.every((m,j)=>m.after===material.images[j]?.after);
      const checkPrior=o=>o.images.slice(0,i).length===i&&o.images.slice(0,i).every((m,j)=>
        m.after===material.images[j].after&&m.id&&m.loaded);
      const loadedImage=o=>o.images.length===i+1&&o.images[i].after===end&&o.images[i].loaded&&!!o.images[i].id;
      const safeEditor=v=>v?.status==="observed"&&v.cover_known&&!v.dialogs_open&&v.stream_media?.uploading===false&&
        exactPrefix(v.observed)&&checkPrior(v.observed)&&[i,i+1].includes(v.observed.images.length)&&
        (v.observed.images.length===i||v.observed.images[i].after===end);
      const savedEditor=v=>v?.status==="observed"&&v.cover_known&&!v.dialogs_open&&v.stream_media?.uploading===false&&
        exactPrefix(v.observed)&&loadedImage(v.observed)&&v.observed.images.every((m,j)=>
          m.loaded&&m.id&&m.after===material.images[j].after)&&v.slot_layout?.empty_rows===1&&
        v.slot_layout.empty_quotes===0&&v.slot_layout.blank_at_end===true;
      const until=Date.now()+60000;
      let quietFrom=null,seenCandidate=false,reads=0;
      while(Date.now()<until){
        await observeUpload();
        const next=await view.inspect("read",{stream_layout:true},doc);
        reads++;
        lastRead={status:next.status,inline_count:next.observed?.images.length??null,
          expected_after:end,actual_after:next.observed?.images[i]?.after??null,
          loaded:next.observed?.images[i]?.loaded??null,source:next.stream_media?.sources[i]??null,
          uploading:next.stream_media?.uploading??null};
        if(next.status==="observed"){
          const o=next.observed;
          if(o.cover||o.images.length>i+1||!exactPositions(o))throw Object.assign(Error("article_existing_media_changed"),{
            evidence:{clause:o.cover?"unexpected_cover":o.images.length>i+1?"excess_media":"anchor_changed",
              file_dispatched:true,expected_after:end,expected_anchors:material.images.slice(0,i+1).map(m=>m.after),
              actual_anchors:o.images.map(m=>m.after)}});
          if(o.images[i]?.after===end)seenCandidate=true;
          if(savedEditor(next)&&!upload?.uploading){
            try{
              const resolved=await verifyStreamReferences(packet,view,doc,o,journal,adapter,{prefix:end,settle:observeUpload});
              const again=await view.inspect("read",{stream_layout:true},doc);
              if(savedEditor(again)&&equal(stable(again.observed),stable(o))){
                journal.images=resolved.images;r=again;imageReady=true;break;
              }
              scopeFailure={clause:"changed_after_visual_read"};
            }catch(error){
              if(!transientStreamMedia(error))throw error;
              scopeFailure={reason:error.message,...error.evidence};
            }
          }
          if(safeEditor(next)&&!upload?.uploading&&!loadedImage(o)){
            quietFrom??=Date.now();
            if(seenCandidate&&Date.now()-quietFrom>=2400&&typeof adapter.reopenStreamMedia==="function")break;
          }else quietFrom=null;
        }else if(["wrong_account","wrong_origin","wrong_object"].includes(next.status))fail(next.status);
        await pause(500);
      }
      if(!imageReady&&typeof adapter.reopenStreamMedia==="function"){
        const relevant=await observeUpload();
        const current=await view.inspect("read",{stream_layout:true},doc);
        if(!relevant?.uploading&&safeEditor(current)){
          const verifiedRead=async(tab,document,guard)=>{
            const v=tab===tabId?view:runner(tab,expected(packet),{guard});
            let snapshot, priorStable=null;
            const shown=new Set();
            for(let n=0;n<50;n++){
              snapshot=await v.inspect("read",{stream_layout:true},document);
              if(savedEditor(snapshot)){
                if(priorStable&&equal(stable(priorStable.observed),stable(snapshot.observed)))break;
                priorStable=snapshot;
              }else{
                priorStable=null;
                if(snapshot.status==="observed"&&snapshot.observed.images.length===i+1&&
                   snapshot.observed.images[i]?.after===end&&!shown.has(i)){
                  const hit=await v.inspect("stream_media_reveal",{after:end,media_index:i,prior:snapshot.observed.images.slice(0,i)},document);
                  if(hit.status==="stream_media_revealed")shown.add(i);
                }
              }
              if(["wrong_account","wrong_origin","wrong_object"].includes(snapshot.status))fail(snapshot.status);
              if(n===49)return null;
              await pause(500);
            }
            const verified=await verifyStreamReferences(packet,v,document,snapshot.observed,journal,adapter,
              {prefix:end,onlyChanged:false});
            const again=await v.inspect("read",{stream_layout:true},document);
            if(!savedEditor(again)||!equal(stable(again.observed),stable(snapshot.observed)))return null;
            return {...again,saved_media_verified:verified.images};
          };
          const fresh=await adapter.reopenStreamMedia(doc,verifiedRead,async()=>{
            const q=await observeUpload();
            const viewNow=await view.inspect("read",{stream_layout:true},doc);
            if(q?.uploading||!safeEditor(viewNow))return false;
            try{
              await verifyStreamReferences(packet,view,doc,viewNow.observed,journal,adapter,
                {prefix:end,inline:i});
            }catch(error){
              if(!transientStreamMedia(error))throw error;
              return false;
            }
            return true;
          });
          if(fresh&&fresh.documentId!==doc&&savedEditor(fresh)&&fresh.saved_media_verified?.length===i+1){
            doc=fresh.documentId;r=fresh;justReopened=true;imageReady=true;
            journal.stream_workspace.document_id=doc;
            journal.images=fresh.saved_media_verified;
            journal.reconciled=[...(journal.reconciled||[]),{pending:"stream_media:"+end,resolution:"verified_from_independent_saved_draft",
              at:fresh.observed.observed_at,document_id:doc}];
          }
        }
      }
      if(!imageReady)throw Object.assign(Error("article_visual_media_read_unconfirmed"),{
        evidence:{picker:sent.picker_evidence??null,file_dispatched:true,reads,last_read:lastRead,scope:scopeFailure,upload}});
      journal.pending=null;delete journal.inline_dispatch;await save();
      start=end;
    }
    journal.text=true;journal.pending=null;await save();
    return {readback:r,documentId:doc};
  }
  async function layoutPhased(packet,tabId,view,adapter,setPhase,trialTask) {
    const coverOnly=packet.execution==="legacy_cover_only";
    if(packet.execution!=="adapter_required"&&!coverOnly)fail("article_layout_read_only_packet");
    const material=packet.material;
    if(!material?.title||!Array.isArray(material.blocks)||!material.blocks.length||!Array.isArray(material.images)||
       material.images.some((m,i)=>!Number.isInteger(m.after)||m.after<1||m.after>material.blocks.length||
         (i>0&&m.after<=material.images[i-1].after))) fail("article_layout_material_invalid");
    const key="article-layout:"+packet.operation;
    const record=(await chrome.storage.local.get(key))[key];
    const journal=record||{draft_id:packet.draft_id,fingerprint:packet.fingerprint,text:false,cover:null,images:[],pending:null};
    if(journal.draft_id!==packet.draft_id||journal.fingerprint!==packet.fingerprint)fail("article_layout_record_mismatch");
    const save=()=>chrome.storage.local.set({[key]:journal});
    const pickup=packet.resume_picker,saved=packet.resume_persisted,checkpoint=packet.resume_checkpoint;
    const firstAnchor=material.images[0]?.after;
    if(pickup&&(!material.markdown_stream||!record?.stream_layout||record.stream_complete||!record.stream_resume||
       record.stream_resume.after!==firstAnchor||record.pending!=="stream_media:"+firstAnchor||
       record.text||record.cover||!Array.isArray(record.images)||record.images.length||record.picker_resume||
       ![2,3].includes(pickup.prior_attempt)||pickup.after!==firstAnchor||pickup.tab_id!==tabId||
       record.stream_workspace?.tab_id!==tabId||record.stream_workspace.document_id!==pickup.document_id||
       record.stream_workspace.editor!==packet.editor))
      fail("article_stream_picker_journal_unconfirmed");
    let before=pickup?await view.inspect("stream_picker_state",{after:firstAnchor,resume_picker:true},pickup.document_id):
      await view.wait(r=>r.status==="observed"&&r.cover_known);
    let doc=before.documentId;
    if(checkpoint?.after===-1){
      setPhase("stream_cover_readback");
      return finalizeSavedStreamCover(packet,tabId,view,doc,journal,save,adapter);
    }
    let stream=false;
    const resumeState=packet.resume_layout?.stream_state;
    let streamPrefix=false,originalPicker=false,startImage=0;
    if(checkpoint){
      const anchor=checkpoint.after, index=material.images.findIndex(m=>m.after===anchor);
      const laterSavedCheckpoint=checkpoint.use_saved_only===true&&record?.last_checkpoint?.decision==="saved_side_verified_no_reupload";
      setPhase("stream_checkpoint:"+anchor);
      if(!material.markdown_stream||!record?.stream_layout||record.stream_complete||record.text||record.cover||
         index<0||record.checkpoint_replacement_intent?.after===anchor||record.images?.length!==index||record.pending!=="stream_media:"+anchor||
         !record.stream_workspace||record.stream_workspace.document_id!==checkpoint.original_document_id||
         doc===checkpoint.original_document_id||checkpoint.source_sha!==material.images[index].id||
         laterSavedCheckpoint&&(!record.inline_dispatch||record.last_checkpoint.after>=anchor)||
         record.inline_dispatch&&(record.inline_dispatch.after!==anchor||
            record.inline_dispatch.document_id!==checkpoint.original_document_id||
            record.inline_dispatch.source_sha!==checkpoint.source_sha)||
         record.images.some((m,i)=>m.after!==material.images[i]?.after||m.source_sha!==material.images[i]?.id))
        throw Object.assign(Error("article_stream_checkpoint_journal_unconfirmed"),{evidence:{
          slot:anchor,expected_prior_media:index,journal_media:record?.images?.length??null,
          pending:record?.pending??null,original_document_matches:record?.stream_workspace?.document_id===checkpoint.original_document_id,
          independent_document:doc!==checkpoint.original_document_id,replacement_already_authorized:record?.checkpoint_replacement_intent?.after===anchor}});
      const unknown="unknown_do_not_reupload";
      const identity=r=>r.observed.images.map(m=>[m.after,m.id]);
      const shape=r=>{
        if(r?.status!=="observed"||!r.cover_known||r.observed.cover||r.dialogs_open||
           r.stream_media?.uploading!==false||
           r.observed.title!==material.title||!blocksEquivalent(r.observed.blocks,material.blocks.slice(0,anchor))||
           !r.observed.images.every((m,i)=>m.loaded&&m.id&&m.after===material.images[i]?.after)||
           r.slot_layout?.empty_quotes!==0)return null;
        if(r.observed.images.length===index+1&&r.slot_layout.empty_rows===1&&r.slot_layout.blank_at_end===true)return "with_asset";
        if(r.observed.images.length===index&&r.slot_layout.empty_rows===0&&r.slot_layout.model_rows===anchor+index)return "without_asset";
        return null;
      };
      const collect=async(v,document,canScroll)=>{
        let stableRead=null,reads=0,last=null,lastKind=null;
        const revealed=new Set();
        const until=Date.now()+30000;
        while(Date.now()<until){
          last=await v.inspect("read",{stream_layout:true},document);reads++;
          const kind=shape(last);
          if(kind&&stableRead&&lastKind===kind&&equal(stable(stableRead.observed),stable(last.observed)))
            return {kind,readback:last,reads};
          stableRead=kind?last:null;lastKind=kind;
          if(last.status==="observed"){
            const o=last.observed;
            if(o.cover||o.title&&o.title!==material.title||o.blocks.length>anchor||
               !blocksEquivalent(o.blocks,material.blocks.slice(0,o.blocks.length))||
               o.images.length>index+1||o.images.some((m,i)=>m.after!==material.images[i]?.after))break;
            if(canScroll&&o.images.length===index+1&&o.images.at(-1)?.after===anchor&&
               (!o.images[index].id||!o.images[index].loaded)&&!revealed.has(index)){
              const shown=await v.inspect("stream_media_reveal",{after:anchor,media_index:index,prior:o.images.slice(0,index)},document);
              if(shown.status==="stream_media_revealed")revealed.add(index);
            }
          }
          if(["wrong_account","wrong_origin","wrong_object"].includes(last.status))break;
          await pause(700);
        }
        return {kind:null,readback:last,reads};
      };
      const details=x=>({document_id:x?.readback?.documentId??null,readings:x?.reads??0,shape:x?.kind??null,
        blocks:x?.readback?.observed?.blocks.length??null,inline:x?.readback?.observed?.images.map(m=>m.after)??null,
        uploading:x?.readback?.stream_media?.uploading??null,dialogs:x?.readback?.dialogs_open??null,
        slot:x?.readback?.slot_layout??null,
        ...(x?.readback?.observed?{difference:bodyDifference(x.readback.observed.blocks,material.blocks.slice(0,anchor))}:{}),
        ...(x?.readback?.observed?.blocks?.length?{first_links:(x.readback.observed.blocks.slice(0,anchor).flatMap((b,bi)=>(b.marks||[]).filter(m=>m.kind==="link").map(m=>({block:bi+1,label:b.text.slice(m.start,m.end).slice(0,60),href:m.href}))))}:null)});
      const savedOnly=checkpoint.use_saved_only===true;
      if(savedOnly&&checkpoint.allow_missing_once!==false)fail("article_checkpoint_conflicting_authorization");
      if(!savedOnly&&typeof adapter.readCheckpointOriginal!=="function")fail("article_checkpoint_original_read_unavailable");
      const fresh=await collect(view,doc,true);
      if(savedOnly&&fresh.kind!=="with_asset")
        throw Object.assign(Error("article_checkpoint_saved_side_unconfirmed"),{evidence:{
          pending_asset:unknown,expected_after:anchor,original:"left_untouched",independent:details(fresh)}});
      async function verifyAsset(v,document,entry,i,confirmed){
        const spec=material.images[i],data=await fileFor(spec,adapter);
        const evidence=await compareFrozenMedia(v,document,{
          media_index:i,media_id:entry.id,prefix_blocks:anchor,media_count:confirmed.observed.images.length},data,adapter);
        return {after:spec.after,id:entry.id,source_sha:spec.id,
          ...(localMediaId(entry.id)?{local_id:entry.id,visual:evidence}:{})};
      }
      const original=savedOnly?null:await adapter.readCheckpointOriginal(async(tab,document,guard)=>{
        const old=runner(tab,expected(packet),{guard});
        const observed=await collect(old,document,false);
        const assets=[];
        if(observed.kind)for(const [i,item] of observed.readback.observed.images.entries())
          assets.push(await verifyAsset(old,document,item,i,observed.readback));
        const again=await old.inspect("read",{stream_layout:true},document);
        const stable=observed.kind&&shape(again)===observed.kind&&equal(identity(again),identity(observed.readback));
        return {...observed,kind:stable?observed.kind:null,assets};
      });
      if(!savedOnly&&(!fresh.kind||!original?.kind||fresh.kind!==original.kind))
        throw Object.assign(Error("article_stream_checkpoint_not_proven_saved"),{evidence:{
          pending_asset:unknown,expected_after:anchor,original:details(original),independent:details(fresh)}});
      if(fresh.kind==="without_asset"&&checkpoint.allow_missing_once!==true)
        throw Object.assign(Error("article_stream_checkpoint_missing_not_authorized"),{evidence:{
          pending_asset:"absent_in_both_views",expected_after:anchor,original:details(original),independent:details(fresh)}});
      const verified=[];
      for(const [i,item] of fresh.readback.observed.images.entries())
        verified.push(await verifyAsset(view,doc,item,i,fresh.readback));
      const final=await view.inspect("read",{stream_layout:true},doc);
      if(shape(final)!==fresh.kind||!equal(identity(final),identity(fresh.readback))||
         original&&!original.assets.every((m,i)=>m.source_sha===verified[i]?.source_sha))
        fail("article_stream_checkpoint_changed_before_use");
      const missing=fresh.kind==="without_asset";
      journal.images=verified;journal.pending=null;delete journal.inline_dispatch;
      journal.last_checkpoint={after:anchor,decision:missing?"confirmed_missing_replacement_once":
        savedOnly?"saved_side_verified_no_reupload":"already_saved_no_reupload",
        original:savedOnly?"left_untouched":details(original),independent:details(fresh),at:final.observed.observed_at,prior_attempt:checkpoint.prior_attempt};
      if(missing){
        journal.checkpoint_replacement_intent={after:anchor,source_sha:checkpoint.source_sha,at:new Date().toISOString(),
          original_document_id:checkpoint.original_document_id,document_id:doc};
        streamPrefix=true;
      }
      before=final;stream=true;startImage=missing?index:index+1;
    }else if(saved){
      setPhase("stream_saved_prefix:"+firstAnchor);
      if(!material.markdown_stream||!record?.stream_layout||record.stream_complete||!record.stream_resume||
         record.pending!=="stream_media:"+firstAnchor||record.text||record.cover||record.images?.length!==0||
         !record.picker_resume?.field||!record.picker_resume.input_started_at||record.persisted_resume||
         saved.prior_attempt!==4||saved.after!==firstAnchor||saved.source_sha!==material.images[0]?.id||
         !saved.original_document_id||doc===saved.original_document_id||
         record.stream_workspace?.document_id!==saved.original_document_id)
        fail("article_stream_saved_prefix_journal_unconfirmed");
      const shape=r=>r?.status==="observed"&&r.cover_known&&!r.observed.cover&&!r.dialogs_open&&
        r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks.slice(0,firstAnchor))&&
        r.observed.images.length===1&&r.observed.images[0].after===firstAnchor&&r.slot_layout?.empty_rows===1&&
        r.slot_layout.empty_quotes===0&&r.slot_layout.blank_at_end===true;
      const exact=r=>shape(r)&&r.observed.images[0].loaded&&/^[A-Za-z0-9_-]{1,100}$/.test(r.observed.images[0].id||"");
      let first=null,revealed=null,reads=0,hydrationReads=0,confirmed=false,seenShape=false;
      const hydratedBy=Date.now()+25000;
      let assetsBy=null;
      while(Date.now()<(assetsBy??hydratedBy)){
        before=await view.inspect("read",{stream_layout:true},doc);reads++;
        if(["wrong_account","wrong_origin","wrong_object"].includes(before.status))fail(before.status);
        if(!shape(before)){
          const o=before.observed;
          const placeholder=!seenShape&&(["loading","controls_missing","editor_controls_unconfirmed","account_unconfirmed"].includes(before.status)||
            before.status==="observed"&&!o.cover&&!before.dialogs_open&&
            (o.title===""||o.title===material.title)&&o.blocks.length<=firstAnchor&&
            blocksEquivalent(o.blocks,material.blocks.slice(0,o.blocks.length))&&
            (!o.images.length||o.images.length===1&&o.images[0].after===firstAnchor));
          if(!placeholder)break;
          ++hydrationReads;await pause(500);continue;
        }
        seenShape=true;assetsBy??=Date.now()+20000;
        if(exact(before)&&first&&equal(stable(first.observed),stable(before.observed))){confirmed=true;break;}
        first=exact(before)?before:null;
        if(!first&&!revealed){
          revealed=await view.inspect("stream_media_reveal",{after:firstAnchor,media_index:0,prior:[]},doc);
          if(revealed.status!=="stream_media_revealed")break;
        }
        await pause(500);
      }
      if(!confirmed)throw Object.assign(Error("article_stream_saved_prefix_unconfirmed"),{evidence:{
        observed_blocks:before.observed?.blocks.length??null,inline_count:before.observed?.images.length??null,
        inline_after:before.observed?.images[0]?.after??null,inline_id:before.observed?.images[0]?.id??null,
        title_matches:before.observed?.title===material.title,slot:before.slot_layout??null,
        reads,hydration_reads:hydrationReads,revealed,asset:before.stream_media?.assets[0]??null}});
      journal.persisted_resume={after:firstAnchor,id:before.observed.images[0].id,previous:record.stream_workspace,
        document_id:doc,at:before.observed.observed_at};
      const firstId=before.observed.images[0].id;
      const visual=localMediaId(firstId)?await compareFrozenMedia(view,doc,{
        media_index:0,media_id:firstId,prefix_blocks:firstAnchor,media_count:1},
        await fileFor(material.images[0],adapter),adapter):null;
      journal.images.push({after:firstAnchor,id:firstId,source_sha:saved.source_sha,
        ...(visual?{local_id:firstId,visual}:{})});
      journal.pending=null;stream=true;startImage=1;
    }else if(pickup){
      setPhase("stream_media:"+firstAnchor);
      const exact=r=>r?.status==="observed"&&r.observed.title===material.title&&
        blocksEquivalent(r.observed.blocks,material.blocks.slice(0,firstAnchor))&&!r.observed.cover&&!r.observed.images.length;
      if(!exact(before))throw Object.assign(new Error(before.status),{evidence:{picker:before.picker_evidence??null}});
      if(before.marker==="marker_absent"){
        // A worker reload can clear the original marker. Close only an empty
        // approved chooser; then re-establish the native tail without retyping.
        await view.whenReady("stream_picker_dismiss",{after:firstAnchor,resume_picker:true},doc,"file_input_unconfirmed");
        before=await view.wait(r=>exact(r)&&r.cover_known&&r.dialogs_open===0,doc);
        assertNoStreamResidue(await view.inspect("read",{stream_layout:true},doc));
      }else if(before.marker==="owned"){originalPicker=true;}
      else fail("inline_session_unconfirmed");
      journal.picker_resume={at:new Date().toISOString(),original_open:originalPicker};
      stream=true;streamPrefix=true;
    }else if(resumeState==="saved_body_cover"){
      if(resumeState!=="saved_body_cover"||!material.markdown_stream||!material.cover||
         !record?.stream_layout||record.stream_complete||
         record.pending!=="stream_paste:"+material.blocks.length||record.text||record.cover||
         !Array.isArray(record.images)||record.images.length!==material.images.length||
         packet.resume_layout.prior_attempt!==1||packet.resume_layout.after!==material.blocks.length)
        fail("article_saved_body_journal_unconfirmed");
      return await savedBodyCoverLayout(packet,tabId,view,doc,journal,save,adapter,setPhase);
    }else if(resumeState==="saved_media_readback"){
      if(!material.markdown_stream||!material.cover||
         !record?.stream_layout||record.stream_complete||
         record.pending!=="preview_media_identity"||
         !record.cover||!Array.isArray(record.images)||record.images.length!==material.images.length||
         !record.images.every((m,i)=>m.after===material.images[i].after&&m.source_sha===material.images[i].id)||
         !Number.isSafeInteger(packet.resume_layout.prior_attempt)||packet.resume_layout.prior_attempt<2||
         packet.resume_layout.after!==material.blocks.length)
        fail("article_saved_media_journal_unconfirmed");
      return await savedMediaReadback(packet,tabId,view,doc,journal,save,adapter,setPhase);
    }else if(resumeState!==undefined){
      const after=material.images[0]?.after;
      if(!["empty","prefix"].includes(resumeState)||!material.markdown_stream||!record?.stream_layout||record.stream_complete||record.stream_resume||
         record.pending!=="stream_media:"+after||record.text||record.cover||!Array.isArray(record.images)||record.images.length||
         packet.resume_layout.prior_attempt!==1||packet.resume_layout.after!==after)
        fail("article_stream_resume_journal_unconfirmed");
      const expectedState=r=>r?.status==="observed"&&r.cover_known&&!r.cover_crop_open&&!r.dialogs_open&&!r.observed.cover&&!r.observed.images.length&&
        (resumeState==="empty"?r.draft_state==="empty"&&r.observed.title===""&&!r.observed.blocks.length:
         r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks.slice(0,after)));
      if(!expectedState(before))fail("article_stream_resume_state_changed");
      await pause(800);
      before=await view.inspect("read",{stream_layout:true},doc);
      if(!expectedState(before)||before.editor_ready!==true)fail("article_stream_resume_state_changed");
      if(resumeState==="prefix")assertNoStreamResidue(before);
      else if(before.slot_layout?.model_rows!==1||!before.slot_layout?.blank_at_end||before.slot_layout?.empty_quotes!==0)
        fail("article_stream_resume_blank_model_unconfirmed");
      journal.stream_resume={mode:resumeState,after,at:new Date().toISOString()};
      stream=true;streamPrefix=resumeState==="prefix";
    }else if(record?.stream_layout===true&&!record.stream_complete)
      fail("article_stream_layout_reconciliation_required");
    if(material.markdown_stream===true&&streamTask(trialTask)&&!record&&!coverOnly&&!packet.resume_layout&&material.images.length&&before.draft_state==="empty"&&
       material.images.every(m=>{
         const kind=material.blocks[m.after-1]?.kind;
         return m.after<material.blocks.length&&!!material.blocks[m.after-1]?.text&&
           !(["ol","ul"].includes(kind)&&material.blocks[m.after]?.kind===kind);
       })){
      const key=streamBirth(packet.draft_id), birth=(await chrome.storage.local.get(key))[key];
      stream=birth?.task===trialTask&&birth.editor===packet.editor&&birth.revision===packet.revision&&birth.fingerprint===packet.fingerprint;
    }
    if(packet.resume_layout&&!stream){
      const after=packet.resume_layout.after;
      const next=material.images[journal.images.length];
      if(packet.resume_layout.prior_attempt!==1||!record||!journal.text||journal.pending!=="inline:"+after||
         next?.after!==after||Boolean(journal.cover)!==Boolean(material.cover)||
         (journal.cover&&journal.cover.source_sha!==material.cover.id)||
         journal.images.some((saved,i)=>saved.after!==material.images[i]?.after||saved.source_sha!==material.images[i]?.id))
        fail("article_inline_resume_progress_unconfirmed");
      assertExpected(before.observed,material);
      before=await readSavedLayoutMedia(before,journal,material,view,doc);
      const slot=await view.inspect("inline_slot",{after,prior:before.observed,structured_only:true},doc);
      if(slot.status!=="blank_slot_observed"){
        const error=new Error("article_inline_resume_slot_missing");
        error.phase="inline:"+after;
        error.evidence={after,slot_status:slot.status,slot_state:slot.slot_state||null};
        throw error;
      }
      // Even if the slot disappears before focus, the failed anchor may never
      // receive another Enter. Existing media is checked again by the normal
      // layout reconciliation before opening any picker.
      journal.inline_enter_after=after;
      await save();
    }
    // 上一尝试的写动作效果未知不能只凭账判死：预备阶段被拦下的尝试从未碰过
    // 文件控件，一律判死会把原单永久卡死。这里不为上一尝试归因，只按当前
    // 编辑器的实证分流——封面槽明示为空且稳定才清零续办；裁切待决、可见图
    // 缺上传身份链、状态无法证明，都记 distinct 失败保留现场。绝不重传未知
    // 状态，也不把审定 SHA 贴到没有上传身份链的可见图上。
    if(journal.pending&&!stream){
      setPhase("pending_reconcile");
      const pendingKind=journal.pending;
      if(before.observed.title!==material.title||!blocksEquivalent(before.observed.blocks,material.blocks))
        fail("article_text_not_equal");
      const evidenceOf=(r,resolution)=>({pending:pendingKind,resolution,
        cover_crop_open:!!r?.cover_crop_open,dialogs_open:typeof r?.dialogs_open==="number"?r.dialogs_open:null,
        cover_seen:!!r?.observed?.cover,cover_id:r?.observed?.cover?.id??null,
        inline_seen:(r?.observed?.images||[]).length});
      const failWith=(code,r,resolution)=>{const err=new Error(code);err.evidence=evidenceOf(r,resolution);throw err;};
      const reread=async()=>{
        await pause(700);
        const again=await view.inspect("read",{},doc);
        return again.status==="observed"?again:null;
      };
      const recordResolution=resolution=>{
        journal.reconciled=[...(journal.reconciled||[]),{pending:pendingKind,resolution,at:new Date().toISOString()}];
      };
      if(pendingKind==="cover"){
        if(journal.cover)fail("article_layout_journal_inconsistent");
        if(before.cover_crop_open)failWith("article_layout_crop_unsettled",before,"crop_pending");
        if(before.observed.cover)failWith("article_layout_cover_unaccounted",before,"visible_cover_without_upload_chain");
        const emptyNow=(before.dialogs_open||0)===0;
        if(!emptyNow)failWith("article_layout_cover_state_unproven",before,"slot_not_proven_empty");
        const again=await reread();
        const stable=again&&again.cover_known===true&&!again.observed.cover&&!again.cover_crop_open&&
          (again.dialogs_open||0)===0&&
          again.observed.title===material.title&&blocksEquivalent(again.observed.blocks,material.blocks);
        if(!stable)failWith("article_layout_cover_state_unproven",again||before,"slot_state_unstable");
        recordResolution("proven_empty_slot");
        journal.pending=null;await save();
      }else if(typeof pendingKind==="string"&&pendingKind.startsWith("inline:")){
        const after=Number(pendingKind.slice(7));
        const idx=journal.images.length;
        if(!Number.isInteger(after)||!material.images[idx]||material.images[idx].after!==after)
          fail("article_layout_journal_inconsistent");
        if(before.observed.images.length>idx)failWith("article_layout_inline_unaccounted",before,"visible_inline_without_upload_chain");
        if((before.dialogs_open||0)>0)failWith("article_layout_inline_unsettled",before,"picker_or_dialog_pending");
        const again=await reread();
        const stable=again&&again.observed.images.length===idx&&(again.dialogs_open||0)===0&&
          again.observed.title===material.title&&blocksEquivalent(again.observed.blocks,material.blocks);
        if(!stable)failWith("article_layout_inline_state_unproven",again||before,"inline_state_unstable");
        attachProof(before.observed,journal);
        attachProof(again.observed,journal);
        // An old provisional marker does not record whether Enter was sent.
        if(!Object.hasOwn(journal,"inline_enter_after"))journal.inline_enter_after=after;
        recordResolution("proven_not_inserted");
        journal.pending=null;await save();
      }else{
        fail("article_layout_previous_effect_unknown");
      }
    }
    if(coverOnly) {
      assertExpected(before.observed,material);
      if(!material.cover||material.images.length||before.observed.images.length)
        fail("legacy_cover_no_longer_proven_missing");
      journal.text=true;
      await save();
    }
    if (before.observed.cover || before.observed.images.length) attachProof(before.observed,journal);
    setPhase("text");
    if(stream){
      journal.stream_layout=true;
      journal.stream_workspace={tab_id:tabId,document_id:doc,editor:packet.editor};
      await save();
      const continued=await streamBody(packet,tabId,view,doc,journal,save,adapter,setPhase,before,streamPrefix,originalPicker,startImage);
      before=continued.readback;doc=continued.documentId;
    }
    if(!journal.text) {
      // Persist the attempt before sending to the editor. An interrupted paste
      // can only be reconciled against what the editor now visibly contains.
      journal.text=true;await save();
      await view.change("text",{},doc,["dispatched","already_matches"]);
    }
    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks);
    let r=await view.wait(exactText,doc,false,stream?50:24);
    setPhase("cover");
    if(stream){
      if(!r.cover_known||r.dialogs_open||r.observed.cover||r.observed.images.length!==material.images.length)
        fail("article_stream_cover_preconditions_changed");
      const verified=await verifyStreamReferences(packet,view,doc,r.observed,journal,adapter);
      const same=await view.inspect("read",{stream_layout:true},doc);
      if(!exactText(same)||!same.cover_known||same.dialogs_open||!equal(stable(same.observed),stable(r.observed)))
        fail("article_stream_cover_preconditions_changed");
      journal.images=verified.images;r=same;await save();
    }
    if(material.cover&&!r.observed.cover) {
      if(journal.cover)fail("article_saved_cover_missing");
      const file=await fileFor(material.cover,adapter);
      journal.pending="cover";await save();
      await view.change("cover_file",{file,prior:r.observed},doc);
      // 裁切循环的结果必须留证：没被识别的裁切不能被最后的 read 失败盖掉。
      // cropResolved 为假时 read 等待的失败按 crop 未结案重新归类——modal 开着
      // 时底层编辑器被 aria-hidden,read 只会报 controls_missing,那不是真因。
      let cropOutcome=null,cropResolved=false,cropRounds=0;
      for(let i=0;i<(stream?40:16);i++) {
        cropRounds++;
        try{
          cropOutcome=await view.inspect("crop_cover",{},doc);
        }catch(err){throw err}
        if(["dispatched","already_saved"].includes(cropOutcome.status)){cropResolved=true;break;}
        await pause(500);
      }
      let resolvedCover=null;
      try{
        if(!stream||typeof adapter.reopenStreamMedia!=="function"){
          r=await view.wait(v=>exactText(v)&&!!v.observed.cover?.id&&v.observed.cover.loaded,doc,false,stream?60:24);
        }else{
          const sameInline=v=>exactText(v)&&v.observed.images.length===journal.images.length&&
            v.observed.images.every((m,i)=>m.loaded&&m.id&&m.after===journal.images[i].after);
          const quiet=v=>sameInline(v)&&v.cover_known&&!v.dialogs_open&&v.stream_media?.uploading===false;
          const durable=v=>quiet(v)&&v.observed.cover?.loaded&&!!v.observed.cover.id;
          const verify=async(v,document,first,onlyChanged)=>{
            const matched=await verifyStreamReferences(packet,v,document,first.observed,journal,adapter,{cover:true,onlyChanged});
            const again=await v.inspect("read",{stream_layout:true},document);
            return durable(again)&&equal(stable(again.observed),stable(first.observed))?{...again,
              saved_media_verified:matched.images,saved_cover_verified:matched.cover}:null;
          };
          let ready=null,last=null,quietFrom=null;
          const until=Date.now()+30000;
          while(Date.now()<until){
            last=await view.inspect("read",{stream_layout:true},doc);
            if(durable(last)){
              try{ready=await verify(view,doc,last,true);}catch(error){if(!transientStreamMedia(error))throw error;}
              if(ready)break;
            }
            if(["wrong_account","wrong_origin","wrong_object"].includes(last.status))fail(last.status);
            if(cropResolved&&quiet(last)){
              quietFrom??=Date.now();
              if(Date.now()-quietFrom>=2400){
                const fresh=await adapter.reopenStreamMedia(doc,async(tab,document,guard)=>{
                  const v=tab===tabId?view:runner(tab,expected(packet),{guard});
                  let revealed=false;
                  for(let n=0;n<40;n++){
                    const reading=await v.inspect("read",{stream_layout:true},document);
                    if(durable(reading)){
                      try{const proof=await verify(v,document,reading,false);if(proof)return proof;}
                      catch(error){if(!transientStreamMedia(error))throw error;}
                    }
                    if(["wrong_account","wrong_origin","wrong_object"].includes(reading.status))fail(reading.status);
                    if(!revealed&&sameInline(reading)&&reading.observed.cover){
                      const hit=await v.inspect("article_readback_reveal",{media_index:-1},document);
                      revealed=hit.status==="readback_media_revealed";
                    }
                    await pause(500);
                  }
                  return null;
                },async()=>{
                  const before=await view.inspect("read",{stream_layout:true},doc);
                  if(!quiet(before))return false;
                  try{await verifyStreamReferences(packet,view,doc,before.observed,journal,adapter);}
                  catch(error){if(!transientStreamMedia(error))throw error;return false;}
                  return true;
                });
                if(fresh&&durable(fresh)&&fresh.documentId!==doc){
                  doc=fresh.documentId;journal.stream_workspace.document_id=doc;ready=fresh;
                }
                break;
              }
            }else quietFrom=null;
            await pause(500);
          }
          if(!ready)throw Object.assign(Error("article_cover_persistence_unconfirmed"),{
            evidence:{last_status:last?.status??null,media:last?.stream_media?.cover_asset??null,
              uploads_resolved:last?.stream_media?.uploading===false}});
          journal.images=ready.saved_media_verified;
          resolvedCover=ready.saved_cover_verified;r=ready;
        }
      }catch(err){
        if(!cropResolved&&(err.message==="controls_missing"||err.message==="article_readback_unconfirmed")){
          const wrapped=new Error("article_layout_crop_unrecognized");
          wrapped.evidence={...(err.evidence||{}),
            crop_rounds:cropRounds,crop_last_status:cropOutcome?.status||null,
            crop_diag:cropOutcome?.crop_diag||null,masked_reason:err.message};
          wrapped.phase=err.phase;
          throw wrapped;
        }
        throw err;
      }
      const coverId=r.observed.cover.id;
      const visual=!resolvedCover&&stream&&localMediaId(coverId)?await compareFrozenMedia(view,doc,{
        media_index:-1,media_id:coverId,prefix_blocks:material.blocks.length,media_count:material.images.length},
        file,adapter):null;
      journal.cover=resolvedCover??{id:coverId,source_sha:file.source_sha,...(visual?{local_id:coverId,visual}:{})};
      journal.pending=null;await save();
    }
    for(let i=0;i<material.images.length;i++) {
      const item=material.images[i];
      setPhase("inline:"+item.after);
      if(journal.images[i])continue;
      const earlier=r.observed;
      attachProof(earlier,journal);
      const file=await fileFor(item,adapter);
      journal.pending="inline:"+item.after;
      journal.inline_enter_after??=null;
      await save();
      const arg={after:item.after,prior:earlier,...(packet.resume_layout?.after===item.after?{structured_only:true}:{})};
      const focus=await view.change("inline_focus",arg,doc,["blank_slot","enter_needed"]);
      if(focus.status==="enter_needed") {
        const previouslySent=journal.inline_enter_after===item.after;
        if(!previouslySent) {
          await guard(adapter,{tabId,url:packet.editor,operation:packet.operation,action:"native_enter"});
          if(typeof adapter.enter!=="function")fail("article_native_input_unavailable");
          journal.inline_enter_after=item.after;await save();
          await adapter.enter(tabId,doc);
        }
        let last,ready=false,probes=0;
        for(;probes<12;probes++){
          last=await view.inspect("inline_slot",arg,doc);
          if(last.status==="blank_slot_observed"){ready=true;break;}
          if(last.status!=="inline_slot_waiting")break;
          if(probes<11)await pause(150);
        }
        if(!ready){
          const err=new Error(last?.status==="inline_slot_waiting"?"article_inline_blank_not_committed":
            (last?.status||"inline_slot_unconfirmed"));
          err.evidence={after:item.after,probes:Math.min(probes+1,12),native_enter_already_recorded:previouslySent,
            slot_state:last?.slot_state||null};
          throw err;
        }
        await view.change("inline_focus",{...arg,slot_only:true},doc,["blank_slot"]);
      }
      await view.change("inline_open",arg,doc);
      await view.whenReady("inline_picker",arg,doc,"inline_menu_unconfirmed");
      await view.whenReady("inline_file",{...arg,file},doc,"file_input_unconfirmed");
      r=await view.wait(v=>exactText(v)&&v.observed.images.length===i+1&&
        v.observed.images[i].after===item.after&&!!v.observed.images[i].id&&v.observed.images[i].loaded,doc);
      if(!equal(r.observed.images.slice(0,i),earlier.images)||!equal(r.observed.cover,earlier.cover))
        fail("article_existing_media_changed");
      journal.images.push({after:item.after,id:r.observed.images[i].id,source_sha:file.source_sha});
      journal.pending=null;journal.inline_enter_after=null;await save();
    }
    setPhase("final_verify");
    if (!!r.observed.cover!==!!material.cover||r.observed.images.length!==material.images.length) fail("article_media_incomplete");
    assertExpected(r.observed,material);
    if(journal.stream_layout)assertNoStreamResidue(await view.inspect("read",{stream_layout:true},doc));
    if(stream&&(journal.cover||journal.images.length)){
      journal.pending="preview_media_identity";await save();
      await bindStreamCanonicalMedia(packet,adapter,journal,doc);
      journal.pending=null;await save();
    }
    const observed=attachProof(r.observed,journal);
    if([observed.cover,...observed.images].some(m=>localMediaId(m?.id)))fail("article_canonical_media_unconfirmed");
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    if(stream){journal.stream_complete=true;await save();}
    return {observed,reconciled:journal.reconciled||[],...(stream?{stream_layout:true}:{}),
      ...(journal.media_bridge?{media_bridge:journal.media_bridge}:{}),
      ...(journal.last_checkpoint?{last_checkpoint:journal.last_checkpoint}:{}),
      ...(journal.picker_resume?.field?{picker_resume:{original_open:journal.picker_resume.original_open,
        field:journal.picker_resume.field}}:{}),
      ...(journal.persisted_resume?{persisted_resume:{after:journal.persisted_resume.after,id:journal.persisted_resume.id,
        document_id:journal.persisted_resume.document_id}}:{})};
  }


  // saved_body_cover (saved-body-cover-v1): the draft's body and inline images
  // are already saved server-side from the interrupted first attempt. Never
  // paste text or re-upload inline media here; verify what is saved pixel by
  // pixel, then upload only the cover and finish with the ordinary readback.
  async function savedBodyCoverLayout(packet,tabId,view,doc,journal,save,adapter,setPhase) {
    const material=packet.material;
    const evidence={mode:"saved_body_cover",verified_images:[],autolink_allowance:[]};
    setPhase("saved_body_verify");
    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks);
    const slotsOk=obs=>obs.images.length===material.images.length&&material.images.every((m,i)=>
      obs.images[i]&&obs.images[i].loaded&&obs.images[i].id&&obs.images[i].after===m.after);
    const ready=r=>r&&r.status==="observed"&&r.cover_known===true&&(r.dialogs_open||0)===0&&
      r.stream_media?.uploading===false&&!r.observed.cover&&exactText(r)&&slotsOk(r.observed);
    let r=null,last=null,lastStatus=null,revealed={},stableHit=false;
    const until=Date.now()+45000;
    while(Date.now()<until){
      last=await view.inspect("read",{stream_layout:true},doc);
      lastStatus=last.status;
      if(["wrong_account","wrong_origin","wrong_object","loading"].includes(last.status))fail(last.status);
      if(last.status==="observed"&&ready(last)){
        await pause(500);
        const again=await view.inspect("read",{stream_layout:true},doc);
        if(again.status==="observed"&&ready(again)&&equal(stable(again.observed),stable(last.observed))){
          r=again;stableHit=true;break;
        }
      }
      if(last.status==="observed"&&!last.observed.cover&&exactText(last)&&
         last.observed.images.length===material.images.length){
        for(const [i,m] of material.images.entries()){
          const slot=last.observed.images[i];
          if(slot&&slot.after===m.after&&!slot.loaded&&!revealed[i]){
            revealed[i]=true;
            try{await view.inspect("article_readback_reveal",{media_index:i},doc);}catch(e){/* best-effort lazy-load nudge */}
          }
        }
      }
      await pause(500);
    }
    if(!r)throw Object.assign(Error("article_saved_body_unconfirmed"),{evidence:{
      ...evidence,last_status:lastStatus,stable:stableHit,revealed:Object.keys(revealed).map(Number),
      last_read:last&&last.status==="observed"?{title:last.observed.title,blocks:last.observed.blocks.length,
        images:last.observed.images.length,cover:!!last.observed.cover}:null}});
    if(lastStatus==="observed"&&!exactText(r)){
      const diff=bodyDifference(r.observed.blocks,material.blocks);
      throw Object.assign(Error("article_saved_body_unconfirmed"),{evidence:{...evidence,clause:"body_compare",difference:diff??null}});
    }
    // Pixel-proof every already-saved inline image against its frozen source.
    // A mismatch is terminal evidence: no cover upload, no retry.
    const journalImages=[];
    for(let i=0;i<material.images.length;i++){
      const slot=r.observed.images[i];
      const file=await fileFor(material.images[i],adapter);
      const visual=await compareFrozenMedia(view,doc,{
        media_index:i,media_id:slot.id,prefix_blocks:material.blocks.length,
        media_count:material.images.length},file,adapter);
      evidence.verified_images.push({index:i,after:material.images[i].after,
        media_id:slot.id,status:visual.status,phash_delta:visual.phash_delta??null,
        edge_delta:visual.edge_delta??null});
      journalImages.push({after:material.images[i].after,id:slot.id,source_sha:material.images[i].id,
        ...(localMediaId(slot.id)?{local_id:slot.id,visual}:{})});
    }
    journal.images=journalImages;await save();

    setPhase("cover");
    let resolvedCover=null;
    if(!r.observed.cover){
      const file=await fileFor(material.cover,adapter);
      journal.pending="cover";await save();
      await view.change("cover_file",{file,prior:r.observed},doc);
      let cropOutcome=null,cropResolved=false;
      for(let i=0;i<40;i++){
        cropOutcome=await view.inspect("crop_cover",{},doc);
        if(["dispatched","already_saved"].includes(cropOutcome.status)){cropResolved=true;break;}
        await pause(500);
      }
      try{
        const sameInline=v=>exactText(v)&&v.observed.images.length===journal.images.length&&
          v.observed.images.every((m,i)=>m.loaded&&m.id&&m.after===journal.images[i].after);
        const quiet=v=>sameInline(v)&&v.cover_known&&!v.dialogs_open&&v.stream_media?.uploading===false;
        const durable=v=>quiet(v)&&v.observed.cover?.loaded&&!!v.observed.cover.id;
        const verify=async(v,document,first,onlyChanged)=>{
          const matched=await verifyStreamReferences(packet,v,document,first.observed,journal,adapter,{cover:true,onlyChanged});
          const again=await v.inspect("read",{stream_layout:true},document);
          return durable(again)&&equal(stable(again.observed),stable(first.observed))?{...again,
            saved_media_verified:matched.images,saved_cover_verified:matched.cover}:null;
        };
        let readyCover=null,last=null,quietFrom=null;
        const coverUntil=Date.now()+30000;
        while(Date.now()<coverUntil){
          last=await view.inspect("read",{stream_layout:true},doc);
          if(durable(last)){
            try{readyCover=await verify(view,doc,last,true);}catch(error){if(!transientStreamMedia(error))throw error;}
            if(readyCover)break;
          }
          if(["wrong_account","wrong_origin","wrong_object"].includes(last.status))fail(last.status);
          if(cropResolved&&quiet(last)){
            quietFrom??=Date.now();
            if(Date.now()-quietFrom>=2400){
              const fresh=await adapter.reopenStreamMedia(doc,async(tab,document,guard)=>{
                const v=tab===tabId?view:runner(tab,expected(packet),{guard});
                let revealedCover=false;
                for(let n=0;n<40;n++){
                  const reading=await v.inspect("read",{stream_layout:true},document);
                  if(durable(reading)){
                    try{const proof=await verify(v,document,reading,false);if(proof)return proof;}
                    catch(error){if(!transientStreamMedia(error))throw error;}
                  }
                  if(["wrong_account","wrong_origin","wrong_object"].includes(reading.status))fail(reading.status);
                  if(!revealedCover&&sameInline(reading)&&reading.observed.cover){
                    const hit=await v.inspect("article_readback_reveal",{media_index:-1},document);
                    revealedCover=hit.status==="readback_media_revealed";
                  }
                  await pause(500);
                }
                return null;
              },async()=>{
                const before=await view.inspect("read",{stream_layout:true},doc);
                if(!quiet(before))return false;
                try{await verifyStreamReferences(packet,view,doc,before.observed,journal,adapter);}
                catch(error){if(!transientStreamMedia(error))throw error;return false;}
                return true;
              });
              if(fresh&&durable(fresh)&&fresh.documentId!==doc){
                doc=fresh.documentId;journal.stream_workspace.document_id=doc;readyCover=fresh;
              }
              break;
            }
          }else quietFrom=null;
          await pause(500);
        }
        if(!readyCover)throw Object.assign(Error("article_cover_persistence_unconfirmed"),{
          evidence:{last_status:last?.status??null,media:last?.stream_media?.cover_asset??null,
            uploads_resolved:last?.stream_media?.uploading===false}});
        journal.images=readyCover.saved_media_verified;
        resolvedCover=readyCover.saved_cover_verified;r=readyCover;
      }catch(err){
        if(!cropResolved&&(err.message==="controls_missing"||err.message==="article_readback_unconfirmed")){
          const wrapped=new Error("article_layout_crop_unrecognized");
          wrapped.evidence={...(err.evidence||{}),crop_rounds:40,
            crop_diag:cropOutcome?.crop_diag||null,masked_reason:err.message};
          wrapped.phase=err.phase;
          throw wrapped;
        }
        throw err;
      }
      const coverId=r.observed.cover.id;
      const visual=!resolvedCover&&localMediaId(coverId)?await compareFrozenMedia(view,doc,{
        media_index:-1,media_id:coverId,prefix_blocks:material.blocks.length,media_count:material.images.length},
        file,adapter):null;
      journal.cover=resolvedCover??{id:coverId,source_sha:file.source_sha,...(visual?{local_id:coverId,visual}:{})};
      journal.pending=null;await save();
    }

    setPhase("final_verify");
    if(!r.observed.cover||r.observed.images.length!==material.images.length)fail("article_media_incomplete");
    assertExpected(r.observed,material);
    assertNoStreamResidue(await view.inspect("read",{stream_layout:true},doc));
    if(journal.cover||journal.images.length){
      journal.pending="preview_media_identity";await save();
      await bindStreamCanonicalMedia(packet,adapter,journal,doc);
      journal.pending=null;await save();
    }
    const observed=attachProof(r.observed,journal);
    if([observed.cover,...observed.images].some(m=>localMediaId(m?.id)))fail("article_canonical_media_unconfirmed");
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    journal.stream_complete=true;
    journal.saved_body_cover={
      at:new Date().toISOString(),
      verified_images:evidence.verified_images.length,
      cover_source_sha:journal.cover?.source_sha??null};
    await save();
    return {observed,reconciled:journal.reconciled||[],stream_layout:true,saved_body_cover:true,
      ...(journal.media_bridge?{media_bridge:journal.media_bridge}:{})};
  }

  // saved_media_readback: strictly read-only continuation after attempt 2 died at
  // the canonical preview binding. Reopen the bound private draft and verify that
  // the already-saved cover and inline images are still present server-side,
  // pixel-matched against their frozen sources. No uploads, no pasting, no writes
  // of any kind. A missing cover is terminal negative evidence, not a retry cue.
  async function savedMediaReadback(packet,tabId,view,doc,journal,save,adapter,setPhase) {
    const material=packet.material;
    const evidence={mode:"saved_media_readback",verified_images:[],preview_probe:null,reopen:null,pre_state:null};
    setPhase("saved_media_verify");
    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks);
    const slotsOk=obs=>obs.images.length===material.images.length&&material.images.every((m,i)=>
      obs.images[i]&&obs.images[i].loaded&&obs.images[i].id&&obs.images[i].after===m.after);
    const ready=r=>r&&r.status==="observed"&&r.cover_known===true&&(r.dialogs_open||0)===0&&
      r.stream_media?.uploading===false&&r.observed.cover?.loaded&&!!r.observed.cover.id&&exactText(r)&&slotsOk(r.observed);
    const readLoop=async(v,document)=>{
      let last=null,lastStatus=null,reads=0;
      const until=Date.now()+40000;
      while(Date.now()<until){
        last=await v.inspect("read",{stream_layout:true},document);reads++;
        lastStatus=last.status;
        if(["wrong_account","wrong_origin","wrong_object","loading"].includes(last.status))fail(last.status);
        if(last.status==="observed"&&ready(last)){
          await pause(500);
          const again=await v.inspect("read",{stream_layout:true},document);
          if(again.status==="observed"&&ready(again)&&equal(stable(again.observed),stable(last.observed)))
            return {reading:again,reads};
        }
        if(last.status==="observed"&&exactText(last)&&last.observed.images.length===material.images.length){
          for(const [i,m] of material.images.entries()){
            const slot=last.observed.images[i];
            if(slot&&slot.after===m.after&&!slot.loaded){
              try{await v.inspect("article_readback_reveal",{media_index:i},document);}catch(e){/* lazy-load nudge only */}
            }
          }
          if(last.observed.cover&&!last.observed.cover.loaded){
            try{await v.inspect("article_readback_reveal",{media_index:-1},document);}catch(e){/* lazy-load nudge only */}
          }
        }
        await pause(500);
      }
      throw Object.assign(Error("article_saved_media_unconfirmed"),{evidence:{
        ...evidence,reads,last_status:lastStatus,
        last_read:last&&last.status==="observed"?{title:last.observed.title,blocks:last.observed.blocks.length,
          images:last.observed.images.length,cover:!!last.observed.cover,cover_loaded:last.observed.cover?.loaded===true,
          cover_id:last.observed.cover?.id??null}:null}});
    };
    const verify=async(v,document,reading)=>{
      // Pixel-verify every inline image and the cover against frozen sources.
      // Mismatch is terminal evidence; nothing is re-uploaded at any point.
      const matched=await verifyStreamReferences(packet,v,document,reading.observed,journal,adapter,{cover:true,onlyChanged:false});
      return {...reading,documentId:document,saved_media_verified:matched.images,saved_cover_verified:matched.cover};
    };

    // Snapshot the original tab once for the negative-evidence record before any reopen.
    try{
      const pre=await view.inspect("read",{stream_layout:true},doc);
      evidence.pre_state=pre.status==="observed"?{title:pre.observed.title,blocks:pre.observed.blocks.length,
        images:pre.observed.images.length,cover:!!pre.observed.cover,cover_loaded:pre.observed.cover?.loaded===true,
        cover_id:pre.observed.cover?.id??null}:{status:pre.status};
    }catch(e){evidence.pre_state={status:"read_error"};}

    // Editor-reopen pass: reopenStreamMedia probes the draft in a fresh window,
    // reloads the bound tab in place, and re-reads it. The reloaded document is
    // the persistence witness: media that failed to persist server-side does not
    // come back. identity() inside the adapter compares frozen source hashes,
    // which are invariant across reloads.
    let fresh=null;
    try{
      fresh=await adapter.reopenStreamMedia(doc,async(tab,document,guard)=>{
        const v=tab===tabId?view:runner(tab,expected(packet),{guard});
        const hit=await readLoop(v,document);
        try{return await verify(v,document,hit.reading);}
        catch(error){if(!transientStreamMedia(error))throw error;return null;}
      },async()=>{
        const before=await view.inspect("read",{stream_layout:true},doc);
        if(!ready(before))return false;
        try{await verifyStreamReferences(packet,view,doc,before.observed,journal,adapter,{cover:true,onlyChanged:true});}
        catch(error){if(!transientStreamMedia(error))throw error;return false;}
        return true;
      });
    }catch(error){
      if(error?.evidence)error.evidence={...evidence,...error.evidence};
      else if(error instanceof Error)error.evidence={...evidence};
      throw error;
    }
    if(!fresh||typeof fresh.documentId!=="string"||!fresh.saved_cover_verified||!Array.isArray(fresh.saved_media_verified))
      throw Object.assign(Error("article_saved_media_unconfirmed"),{evidence:{...evidence,clause:"reopen_unconfirmed"}});
    evidence.reopen={document_changed:fresh.documentId!==doc};
    if(fresh.documentId!==doc){doc=fresh.documentId;journal.stream_workspace.document_id=doc;}
    journal.images=fresh.saved_media_verified;
    journal.cover=fresh.saved_cover_verified;
    await save();
    for(let i=0;i<material.images.length;i++){
      evidence.verified_images.push({index:i,after:material.images[i].after,
        media_id:journal.images[i].id,pixel_verified:true});
    }

    if(!exactText(fresh)){
      const diff=bodyDifference(fresh.observed.blocks,material.blocks);
      throw Object.assign(Error("article_saved_body_unconfirmed"),{evidence:{...evidence,clause:"body_compare",difference:diff??null}});
    }

    // Canonical identity pass in the private preview: inline images render there
    // with CDN identities. Pixel-verify each one in place against its frozen
    // source and record the canonical mapping, exactly like the original preview
    // binding. The cover is only locked when it is genuinely located and
    // pixel-verified; if the preview does not render it, no identity is invented
    // and the receipt carries the real probe plus reopen evidence instead.
    setPhase("preview_canonical");
    const media=[{index:-1,saved:journal.cover,spec:material.cover},
      ...journal.images.map((saved,index)=>({index,saved,spec:material.images[index]}))];
    for(const m of media){
      if(!m.spec||m.saved.source_sha!==m.spec.id)fail("article_visual_media_unattributed");
    }
    const reference=[];
    for(const m of media)reference.push(await fileFor(m.spec,adapter));
    let bridge=null;
    if(typeof adapter.layoutPreview==="function"){
      try{
        bridge=await adapter.layoutPreview(doc,async(tab,documentId,guard)=>{
          const v=runner(tab,{...expected(packet),url:packet.editor+"/preview",scene:"preview",stream_layout:true},{guard});
          let last=null,ready=null,probeSeen=null;
          const shown=new Set(),deadline=Date.now()+45000;
          let reads=0;
          while(Date.now()<deadline){
            last=await v.inspect("read",{},documentId);reads++;
            if(["wrong_account","wrong_object","wrong_origin"].includes(last.status))fail(last.status);
            if(last.status==="observed"){
              const o=last.observed;
              const inlineReady=o.images.length===material.images.length&&
                o.images.every((m,x)=>m.after===material.images[x].after&&m.loaded&&m.id&&!localMediaId(m.id));
              const textReady=normText(last.rendered_body||"")===normText(material.blocks.map(b=>b.text).join("\n"))&&
                bodyDifference(o.blocks,material.blocks,true)===null;
              if(inlineReady&&textReady){
                if(o.cover?.loaded&&o.cover.id&&!localMediaId(o.cover.id)){ready=last;break;}
                // collect probe facts while waiting on the cover candidate
                if(!probeSeen||reads%8===0){
                  try{
                    const hit=await v.inspect("article_preview_cover_probe",{},documentId);
                    if(hit.status==="probe_result")probeSeen=hit.probe;
                  }catch(e){/* probe is evidence-only */}
                }
                const coverShown=o.cover&&(!o.cover.loaded||!o.cover.id||localMediaId(o.cover.id));
                if(coverShown&&!shown.has(-1)){
                  const hit=await v.inspect("article_readback_reveal",{media_index:-1},documentId);
                  if(hit.status==="readback_media_revealed")shown.add(-1);
                }
              }
            }
            await pause(500);
          }
          if(!ready){
            // Cover canonically unverifiable in this preview: verify the inline
            // images that did render so the receipt carries real per-image proof,
            // then stop before locking any uncertain identity.
            const o=last?.status==="observed"?last.observed:null;
            const partial={cover_canonical:false,reads,probe:probeSeen,
              media:o?mediaStats(o,material):null,
              inline_verified:[],preview_only:true};
            if(o&&o.images.length===material.images.length&&
               o.images.every((m,x)=>m.after===material.images[x].after&&m.loaded&&m.id&&!localMediaId(m.id))){
              for(const m of media){
                if(m.index<0)continue;
                const slot=o.images[m.index];
                try{
                  const check=await compareFrozenMedia(v,documentId,{media_index:m.index,media_id:slot.id},reference[m.index+1],adapter);
                  partial.inline_verified.push({index:m.index,id:slot.id,aspect_delta:check.aspect_delta,rgb_mean_delta:check.rgb_mean_delta,transform:check.transform});
                }catch(error){
                  partial.inline_verified.push({index:m.index,id:slot.id,verify_error:error.message});
                }
              }
            }
            return {document_id:documentId,partial};
          }
          const mappings=[];
          for(let n=0;n<media.length;n++){
            const {index}=media[n],m=index<0?ready.observed.cover:ready.observed.images[index];
            const check=await compareFrozenMedia(v,documentId,{media_index:index,media_id:m.id},reference[n],adapter);
            mappings.push({index,id:m.id,aspect_delta:check.aspect_delta,rgb_mean_delta:check.rgb_mean_delta,transform:check.transform});
          }
          const probeFinal=probeSeen||null;
          return {document_id:documentId,at:ready.observed.observed_at,mappings,probe:probeFinal};
        });
      }catch(error){
        if(error?.evidence)error.evidence={...evidence,...error.evidence};
        throw error;
      }
    }
    if(!bridge||bridge.document_id===doc)
      throw Object.assign(Error("article_saved_media_preview_unconfirmed"),{evidence:{...evidence,clause:"preview_binding"}});

    if(bridge.partial){
      // Honest negative: cover never became canonically verifiable in the preview.
      // Do not post the layout readback and do not lock uncertain identities;
      // the server receives reopen proof plus per-image verification and probe facts.
      throw Object.assign(Error("article_saved_media_cover_canonical_unconfirmed"),{evidence:{
        ...evidence,preview_only:true,partial:{
          cover_canonical:false,reads:bridge.partial.reads,
          media:bridge.partial.media??null,
          inline_verified:bridge.partial.inline_verified,
          probe:bridge.partial.probe??null}}});
    }

    if(!Array.isArray(bridge.mappings)||bridge.mappings.length!==media.length)
      throw Object.assign(Error("article_saved_media_preview_unconfirmed"),{evidence:{...evidence,clause:"mapping_incomplete"}});
    evidence.preview_probe=bridge.probe??null;
    bridge.mappings.forEach((m,x)=>{const entry=media[x].saved;if(entry.id!==m.id)entry.local_id=entry.id;entry.id=m.id;});
    journal.media_bridge={document_id:bridge.document_id,at:bridge.at,mappings:bridge.mappings};
    journal.images=media.slice(1).map(m=>m.saved);
    journal.cover=media[0].saved;
    await save();

    const observed=attachProof(fresh.observed,journal);

    const coverIsLocal=localMediaId(observed.cover?.id)||!!journal.cover?.local_id;
    evidence.cover_persistence=coverIsLocal?"reopen_witness_only":"cdn_identity";
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    journal.pending=null;
    journal.stream_complete=true;
    journal.saved_media_readback={
      at:new Date().toISOString(),
      verified_images:evidence.verified_images.length,
      cover_id:journal.cover?.id??null,
      cover_persistence:evidence.cover_persistence,
      reopen:evidence.reopen,
      no_writes:true,prior_attempt:packet.resume_layout.prior_attempt};
    await save();
    return {observed,reconciled:journal.reconciled||[],stream_layout:true,saved_media_readback:true,
      ...(journal.media_bridge?{media_bridge:journal.media_bridge}:{})};
  }

  async function finalizeSavedStreamCover(packet,tabId,view,doc,journal,save,adapter) {
    const {material,resume_checkpoint:grant}=packet;
    if(!material.markdown_stream||!material.cover||grant.use_saved_only!==true||grant.allow_missing_once!==false||
       grant.source_sha!==material.cover.id||!journal.stream_layout||!journal.text||journal.stream_complete||
       journal.pending!=="cover"||journal.cover||journal.inline_dispatch||journal.images?.length!==material.images.length||
       !journal.images.every((m,i)=>m.after===material.images[i].after&&m.source_sha===material.images[i].id)||
       journal.stream_workspace?.document_id!==grant.original_document_id||journal.stream_workspace.tab_id!==grant.original_tab_id||
       journal.stream_workspace.editor!==packet.editor||
       doc===grant.original_document_id||tabId===grant.original_tab_id||
       journal.last_checkpoint?.after!==material.images.at(-1)?.after||
       journal.last_checkpoint?.decision!=="saved_side_verified_no_reupload")
      fail("article_saved_cover_journal_unconfirmed");
    const sameText=o=>o.title===material.title&&blocksEquivalent(o.blocks,material.blocks);
    const exact=v=>v?.status==="observed"&&v.cover_known&&!v.dialogs_open&&v.stream_media?.uploading===false&&
      sameText(v.observed)&&v.observed.images.length===material.images.length&&
      v.observed.images.every((m,i)=>m.loaded&&m.id&&m.after===material.images[i].after)&&
      v.observed.cover?.loaded&&!!v.observed.cover.id&&v.slot_layout?.empty_rows===0&&v.slot_layout.empty_quotes===0;
    let last=null,ready=null,reads=0,revealed=false;
    const until=Date.now()+45000;
    while(Date.now()<until){
      const current=await view.inspect("read",{stream_layout:true},doc);reads++;
      if(exact(current)&&exact(last)&&equal(stable(last.observed),stable(current.observed))){ready=current;break;}
      if(["wrong_account","wrong_origin","wrong_object"].includes(current.status))fail(current.status);
      const o=current.observed;
      if(o&&o.blocks.length===material.blocks.length&&(!sameText(o)||o.images.some((m,i)=>m.after!==material.images[i]?.after)))
        fail("article_saved_cover_body_or_positions_changed");
      if(!revealed&&o?.cover&&sameText(o)&&(!o.cover.id||!o.cover.loaded)){
        const hit=await view.inspect("article_readback_reveal",{media_index:-1},doc);
        revealed=hit.status==="readback_media_revealed";
      }
      last=current;await pause(500);
    }
    if(!ready)throw Object.assign(Error("article_saved_cover_unconfirmed"),{evidence:{reads,
      status:last?.status??null,blocks:last?.observed?.blocks.length??null,uploads:last?.stream_media?.uploading??null,
      ...mediaStats(last?.observed,material)}});
    const matching=await verifyStreamReferences(packet,view,doc,ready.observed,journal,adapter,{cover:true,onlyChanged:false});
    const final=await view.inspect("read",{stream_layout:true},doc);
    if(!exact(final)||!equal(stable(final.observed),stable(ready.observed)))fail("article_saved_cover_changed_before_use");
    journal.images=matching.images;journal.cover=matching.cover;
    await bindStreamCanonicalMedia(packet,adapter,journal,doc);
    const observed=attachProof(final.observed,journal);
    if([observed.cover,...observed.images].some(m=>localMediaId(m?.id)))fail("article_canonical_media_unconfirmed");
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    journal.pending=null;journal.stream_complete=true;
    journal.stream_workspace={tab_id:tabId,document_id:doc,editor:packet.editor};
    journal.saved_cover_readback={layout_only:true,no_editor_writes:true,prior_attempt:grant.prior_attempt,
      at:observed.observed_at,document_id:doc,working_tab_left_untouched:true,reads};
    await save();
    return {observed,reconciled:journal.reconciled||[],stream_layout:true,media_bridge:journal.media_bridge,last_checkpoint:journal.last_checkpoint,
      saved_cover_readback:journal.saved_cover_readback};
  }

  async function bindStreamCanonicalMedia(packet,adapter,journal,workingDocument) {
    if(typeof adapter.layoutPreview!=="function")fail("article_canonical_preview_unavailable");
    const material=packet.material;
    const url=packet.editor+"/preview";
    const media=[...(journal.cover?[{index:-1,saved:journal.cover,spec:material.cover}]:[]),
      ...journal.images.map((saved,index)=>({index,saved,spec:material.images[index]}))];
    setIdentityEvidence(media);
    const reference=[];
    for(const m of media)reference.push(await fileFor(m.spec,adapter));
    const result=await adapter.layoutPreview(workingDocument,async(tab,documentId,guard)=>{
      const view=runner(tab,{...expected(packet),url,scene:"preview",stream_layout:true},{guard});
      let ready=null,last=null;
      const shown=new Set(),deadline=Date.now()+45000;
      let reads=0;
      while(Date.now()<deadline){
        last=await view.inspect("read",{},documentId);reads++;
        if(["wrong_account","wrong_object","wrong_origin"].includes(last.status))fail(last.status);
        if(last.status==="observed"){
          const o=last.observed;
          const complete=o.images.length===material.images.length&&!!o.cover===!!material.cover&&
            o.images.every((m,i)=>m.after===material.images[i].after)&&
            normText(last.rendered_body||"")===normText(material.blocks.map(b=>b.text).join("\n"))&&
            bodyDifference(o.blocks,material.blocks,true)===null;
          if(complete){
            assertNoStreamResidue(last);
            const ids=[...(o.cover?[o.cover]:[]),...o.images];
            if(ids.every(m=>m.loaded&&m.id&&!localMediaId(m.id))&&new Set(ids.map(m=>m.id)).size===ids.length){
              ready=last;break;
            }
            const next=media.find(x=>{
              const m=x.index<0?o.cover:o.images[x.index];
              return !shown.has(x.index)&&m&&(!m.loaded||!m.id||localMediaId(m.id));
            });
            if(next){
              const hit=await view.inspect("article_readback_reveal",{media_index:next.index},documentId);
              if(hit.status==="readback_media_revealed")shown.add(next.index);
            }
          }
        }
        await pause(500);
      }
      if(!ready)throw Object.assign(Error("article_canonical_preview_unconfirmed"),{evidence:{
        preview_only:true,reads,media:mediaStats(last?.observed,material),revealed:[...shown]}});
      const mappings=[];
      for(let n=0;n<media.length;n++){
        const {index}=media[n],m=index<0?ready.observed.cover:ready.observed.images[index];
        const check=await compareFrozenMedia(view,documentId,{media_index:index,media_id:m.id},reference[n],adapter);
        mappings.push({index,id:m.id,aspect_delta:check.aspect_delta,rgb_mean_delta:check.rgb_mean_delta,transform:check.transform});
      }
      return {document_id:documentId,at:ready.observed.observed_at,mappings};
    });
    if(!result||result.document_id===workingDocument||result.mappings.length!==media.length)
      fail("article_canonical_preview_unconfirmed");
    result.mappings.forEach((m,i)=>{const entry=media[i].saved;if(entry.id!==m.id)entry.local_id=entry.id;entry.id=m.id;});
    journal.media_bridge=result;

    function setIdentityEvidence(items) {
      if(items.some(({saved,spec})=>!spec||saved.source_sha!==spec.id||
         localMediaId(saved.id)&&(saved.local_id!==saved.id||!saved.visual)))
        fail("article_visual_media_unattributed");
    }
  }

  // 装版失败回执按真实阶段区分:initial_read 是编辑器控件就位前的预备
  // 读取,text/cover/inline/final_verify 各对应实际写入或校验区域。
  // 阶段只是诊断证据;是否可续办由服务端按包型与实读对账决定,
  // 不从这里反推零写入。
  async function layout(packet,tabId,view,adapter,trialTask) {
    let phase="initial_read";
    try {
      return await layoutPhased(packet,tabId,view,adapter,name=>{phase=name;},trialTask);
    } catch(error) {
      if(error&&typeof error==="object"&&error.phase===undefined)error.phase=phase;
      throw error;
    }
  }

  async function repairEditorSlot(grant,input,adapter) {
    const {packet,tabId,documentId:doc}=grant;
    const repair=packet.slot_repair;
    if(!doc||packet.execution!=="editor_slot_once"||packet.revision!==2||
        repair?.after!==3||!/^[a-zA-Z0-9_-]{1,100}$/.test(repair.cover_id||"")||
        input.material.blocks.length!==49||input.material.images[0]?.after!==3)
      fail("article_slot_repair_scope_unconfirmed");
    const view=runner(tabId,{...input,repair_cover_id:repair.cover_id,repair_after:3},adapter);
    const proof=r=>({at:r.observed?.observed_at||null,gap:r.model||null,blocks:r.blocks??null,
      title_and_text_match:r.title_matches===true,cover_matches:r.cover_matches===true,
      inline_count:r.inline_count??null,model_rows:r.signature?.length??null});
    const ok=r=>r.status==="slot_repair_observed"&&r.title_matches&&r.blocks===49&&r.cover_matches&&
      r.inline_count===0&&r.dialogs===0&&r.model?.positions&&r.signature?.length>=49;
    const sameModel=(a,b)=>equal(a.model,b.model)&&equal(a.signature,b.signature)&&equal(stable(a.observed),stable(b.observed));
    const probe=()=>view.inspect("slot_repair_probe",{},doc);
    let before=null,after=null,intentRequested=false,intentReceived=false,keyDispatched=false;
    const receipt=(status,reason=null)=>({status,reason,evidence:{after_block:3,document_id:doc,original:before?proof(before):null,
      readback:after?proof(after):null,intent_requested:intentRequested,intent_acknowledged:intentReceived,key_dispatched:keyDispatched}});
    try{
      let prior=null;
      for(let i=0;i<12;i++){
        before=await probe();
        if(["wrong_account","wrong_origin","wrong_object"].includes(before.status))return receipt("not_completed",before.status);
        if(ok(before)&&prior&&sameModel(before,prior))break;
        prior=ok(before)?before:null;
        if(i===11)return receipt("not_completed","article_slot_original_unconfirmed");
        await pause(500);
      }
      if(before.model.state==="unique_model_blank")return receipt("slot_already_present");
      if(before.model.state!=="no_model_gap"||before.model.gap_count!==0)
        return receipt("not_completed","article_slot_geometry_unconfirmed");
      const focus=await view.inspect("slot_repair_focus",{},doc);
      if(focus.status!=="slot_repair_caret_exact"||!sameModel(before,focus))
        return receipt("not_completed","article_slot_caret_unconfirmed");
      if(typeof adapter.enterRepair!=="function"||typeof adapter.post!=="function")
        return receipt("not_completed","article_slot_native_unavailable");
      const checkCaret=async()=>{
        const exact=await view.inspect("slot_repair_caret",{},doc);
        return exact.status==="slot_repair_caret_exact"&&sameModel(before,exact);
      };
      if(!await checkCaret())return receipt("not_completed","article_slot_caret_unconfirmed");
      intentRequested=true;
      const permit=await adapter.post({step:"claim_editor_slot_insert",operation:packet.operation,
        document_id:doc,cover_id:repair.cover_id});
      if(permit?.submission?.slot_insert_granted!==true)return receipt("not_completed","article_slot_intent_unconfirmed");
      intentReceived=true;
      const sent=await adapter.enterRepair(tabId,doc,checkCaret);
      keyDispatched=sent?.dispatched===true;
      if(!keyDispatched)return receipt("not_completed","article_slot_dispatch_unconfirmed");
      let verified=null;
      for(let i=0;i<12;i++){
        after=await probe();
        if(!ok(after)||!equal(stable(before.observed),stable(after.observed)))
          return receipt("not_completed","article_slot_original_changed");
        const cut=before.model.positions[1];
        const rows=after.signature;
        const added=rows[cut];
        const onlyBlank=after.model.state==="unique_model_blank"&&after.model.gap_count===1&&
          after.model.positions[0]===before.model.positions[0]&&after.model.positions[1]===cut+1&&
          rows.length===before.signature.length+1&&!!added&&!added.media&&
          !added.text.replace(/​/g,"").trim()&&
          equal(before.signature,[...rows.slice(0,cut),...rows.slice(cut+1)]);
        if(onlyBlank&&verified&&sameModel(verified,after))return receipt("slot_inserted_verified");
        if(!onlyBlank&&!sameModel(before,after))return receipt("not_completed","article_slot_unexpected_model_change");
        verified=onlyBlank?after:null;
        await pause(400);
      }
      return receipt("not_completed","article_slot_after_unconfirmed");
    }catch(e){
      if(e.observation?.stop){
        const o=e.observation;
        let recorded=false;
        try{await adapter.post({step:"record_stop",operation:packet.operation,reason:o.stop,observed_at:o.observed_at});recorded=true;}catch{}
        return {...receipt("access_stop",o.stop),stop:o.stop,stop_recorded:recorded};
      }
      return receipt("not_completed",String(e?.message||e).slice(0,180));
    }
  }

  async function run(grant,adapter) {
    const {action,tabId,packet,publicUrl}=grant||{};
    if (!ACTIONS.has(action)||!Number.isInteger(tabId)||tabId<0||typeof adapter?.guard!=="function")
      fail("article_grant_invalid");
    const creation=action==="create_draft"||action==="reconcile_create";
    const input=creation?null:expected(packet);
    if(action!=="observe_draft")requireOperation(packet);
    if(active.has(tabId)||(packet.operation&&activeOperations.has(packet.operation)))fail("article_tab_busy");
    active.add(tabId);
    if(packet.operation)activeOperations.add(packet.operation);
    let intent=false, hadSubmit=false, creationPending=action==="reconcile_create";
    try {
      if(action==="observe_draft") {
        const r=await runner(tabId,input,adapter).wait(v=>v.status==="observed",grant.documentId??null);
        return {status:"observed",observed:r.observed,cover_known:r.cover_known,draft_state:r.draft_state};
      }
      if(action==="editor_slot_repair")return await repairEditorSlot(grant,input,adapter);
      if(action==="editor_snapshot"||action==="editor_snapshot_ordered") {
        const ordered=action==="editor_snapshot_ordered";
        if(packet.execution!=="editor_snapshot_read_only"||!grant.documentId)fail("article_snapshot_scope_unconfirmed");
        const repairAt=packet.after_slot_repair_at;
        const inventory=typeof repairAt==="string";
        if(inventory&&(!ordered||packet.revision!==2||!Number.isFinite(Date.parse(repairAt))))
          fail("article_model_inventory_scope_unconfirmed");
        const view=runner(tabId,{...input,editorSnapshot:ordered?"ordered":true,modelInventory:inventory},adapter);
        const doc=grant.documentId;
        const first=await view.wait(r=>r.status==="observed",doc);
        let last=first,reads=1;
        const ready=r=>r.cover_known&&(!input.material.cover||r.observed.cover?.loaded)&&
          (!r.observed.cover||r.observed.cover.loaded)&&r.observed.images.every(m=>m.loaded)&&
          r.observed.title===input.material.title&&blocksEquivalent(r.observed.blocks,input.material.blocks);
        const geometry=r=>inventory?r.editor_snapshot?.model_inventory:r.editor_snapshot?.after_3?.ordered_model;
        let previous=ordered&&ready(first)?geometry(first):null,geometryStable=false;
        for(let i=0;i<8&&(!ready(last)||ordered&&!geometryStable);i++){
          await pause(500);
          const current=await view.inspect("read",{},doc);
          if(["wrong_account","wrong_object","wrong_origin"].includes(current.status))fail(current.status);
          reads++;
          if(current.status==="observed"){
            const model=ordered&&ready(current)?geometry(current):null;
            geometryStable=!!model&&!!previous&&equal(previous,model);
            previous=model;
            last=current;
          } else {
            previous=null;
            geometryStable=false;
          }
        }
        const observed=last.observed;
        const k="article-layout:"+packet.operation;
        const saved=(await chrome.storage.local.get(k).catch(()=>({})))[k];
        const j=saved?.draft_id===packet.draft_id&&saved.fingerprint===packet.fingerprint?saved:null;
        const id=m=>typeof m?.id==="string"&&/^[A-Za-z0-9_-]{1,100}$/.test(m.id)?m.id:null;
        const proof=(m,s)=>m?{id:id(m),loaded:m.loaded===true,
          ...(Number.isInteger(m.after)?{after:m.after}:{}),
          journal_matches:!!id(m)&&m.id===s?.id&&m.after===s.after}:null;
        return {status:"editor_snapshot_observed",evidence:{
          from:first.observed.observed_at,until:observed.observed_at,reads,
          document_id:doc,editor:observed.url,account:observed.account,draft_id:observed.draft_id,
          revision:packet.revision,fingerprint:packet.fingerprint,title_present:!!observed.title,
          title_matches:observed.title===input.material.title,expected_blocks:input.material.blocks.length,
          observed_blocks:observed.blocks.length,
          text_matches:blocksEquivalent(observed.blocks,input.material.blocks),
          ...(!inventory?{text_difference:bodyDifference(observed.blocks,input.material.blocks)}:
            {model_inventory:{after_slot_repair_at:repairAt,stable:geometryStable,
              rows:geometryStable?last.editor_snapshot.model_inventory:[]}}),
          cover_known:last.cover_known,cover_count:last.editor_snapshot.cover_count,
          cover_dimensions:last.editor_snapshot.cover_dimensions,cover:proof(observed.cover,j?.cover),
          journal_cover_id:id(j?.cover),journal_pending:j?.pending??null,
          journal_inline_count:Array.isArray(j?.images)?j.images.length:null,
          inline_count:observed.images.length,inline:observed.images.slice(0,32).map((img,i)=>proof(img,j?.images?.[i])),
          after_3:{...last.editor_snapshot.after_3,...(ordered?{ordered_model_stable:geometryStable}:{})}}};
      }
      if(typeof adapter.post!=="function")fail("article_receipt_adapter_missing");
      if(action==="create_draft")return await createDraft(packet,tabId,adapter,()=>{creationPending=true;},grant.task);
      if(action==="reconcile_create")return await reconcileCreate(packet,tabId,adapter);
      if(action==="layout") {
        const done=await layout(packet,tabId,runner(tabId,{...input,stream_layout:input.stream_visual},adapter),adapter,grant.task);
        return {status:"layout_observed",observed:done.observed,...(done.stream_layout?{save_proof:"awaiting_independent_reopen"}:{}),
          ...(done.reconciled.length?{reconciled:done.reconciled}:{}),...(done.picker_resume?{picker_resume:done.picker_resume}:{}),
          ...(done.persisted_resume?{persisted_resume:done.persisted_resume}:{}),
          ...(done.media_bridge?{media_bridge:done.media_bridge}:{}),...(done.last_checkpoint?{last_checkpoint:done.last_checkpoint}:{}),
          ...(done.saved_cover_readback?{saved_cover_readback:done.saved_cover_readback}:{})};
      }
      if(action==="submit_due") {
        // The original clock only offers this action once the task is due.
        // Claim commits the single intent before the page gets a write action.
        const view=runner(tabId,input,adapter);
        // Hydration gate (article-submit-hydration-v1): the editor reopens before
        // X finishes rendering the article body — status observed + cover_known
        // was observed passing with 0/84 blocks, so the original wait alone is
        // not enough. Hold claim_scheduled until the same account, same draft,
        // title, all expected blocks with strict link comparison, and every
        // required media slot are fully hydrated and identical across two
        // consecutive reads. Never treat a partial reading as the article and
        // never claim twice; if hydration never completes the job fails loudly
        // here, before any intent is posted.
        const exactTextH=r=>r.status==="observed"&&r.observed.title===input.material.title&&blocksEquivalent(r.observed.blocks,input.material.blocks);
        const slotsOkH=obs=>obs.images.length===input.material.images.length&&input.material.images.every((m,i)=>
          obs.images[i]&&obs.images[i].loaded&&obs.images[i].id&&obs.images[i].after===m.after);
        const hydrated=r=>r.status==="observed"&&r.cover_known===true&&(r.dialogs_open||0)===0&&
          r.observed.cover?.loaded&&exactTextH(r)&&slotsOkH(r.observed);
        const nudge=async r=>{
          if(!exactTextH(r))return;
          for(const [i,m] of input.material.images.entries()){
            const slot=r.observed.images[i];
            if(slot&&slot.after===m.after&&!slot.loaded){
              try{await view.inspect("article_readback_reveal",{media_index:i},before_doc);}catch(e){/* lazy-load nudge only */}
            }
          }
          if(r.observed.cover&&!r.observed.cover.loaded){
            try{await view.inspect("article_readback_reveal",{media_index:-1},before_doc);}catch(e){/* lazy-load nudge only */}
          }
        };
        // 冻稿尾恢复优先(article-frozen-tail-repair-v1):服务端已用 attempt3
        // 原收据核实签名后才派本动作。草稿若已完整(claim 水合判据同口径)
        // 则恢复本身零写直接跳过;签名不符响亮拒写,绝不动其他内容。
        // 恢复粘贴后照常进水合闸:同一文档内连读两次全等+保存证据才算数,
        // 一次粘贴写坏了也过不了闸,闸外永远到不了 claim。
        const repairSpec=packet.repair_frozen_tail;
        // 改题复签包(previous_fingerprint)的 journal/桥沿旧指纹冻结稿建立:
        // 本单两处指纹都属同一冻稿,旧指纹核对只用于已建立的本地证据链,
        // 服务端版本核对照旧只认 packet.fingerprint 新签版。
        const fpAccepted=fp=>fp===packet.fingerprint||(repairSpec?.previous_fingerprint&&fp===repairSpec.previous_fingerprint);
        let before=null,lastH=null,readsH=0,before_doc=null;
        if(repairSpec){
          const isCont=repairSpec.saved_tail_continuation===true;
          const prevOk=repairSpec.misordered_tail===true
            ?(isCont?repairSpec.previous_attempt>=5:repairSpec.previous_attempt===4)
            :repairSpec.previous_attempt===3;
          if(repairSpec.prefix_blocks!==64||repairSpec.stray_text!=="chrome://extensions"||!prevOk)
            throw Object.assign(new Error("article_repair_packet_unconfirmed"),{evidence:{repair:repairSpec}});
          if((repairSpec.previous_title!==undefined||repairSpec.previous_fingerprint!==undefined)&&(
             typeof repairSpec.previous_title!=="string"||!repairSpec.previous_title.length||
             repairSpec.previous_title===input.material.title||
             typeof repairSpec.previous_fingerprint!=="string"||repairSpec.previous_fingerprint===packet.fingerprint))
            throw Object.assign(new Error("article_repair_packet_unconfirmed"),{evidence:{repair:repairSpec}});
          // 冷开编辑器单次读取可能还在水合中:签名未现前给有界等待,
          // 但错误账号/来源永不等待。只要读到 observed(无论完整还是签名形)
          // 立即定型;一直读不到就以最后状态响亮收场,绝不盲写。
          let probe=null;
          const titleMatches=r=>r.observed.title===input.material.title||
            (repairSpec.previous_title&&r.observed.title===repairSpec.previous_title);
          const titleOnlyOf=r=>repairSpec.previous_title&&r?.status==="observed"&&
            r.observed.title===repairSpec.previous_title&&
            blocksEquivalent(r.observed.blocks,input.material.blocks);
          const sigOf=r=>r?.status==="observed"&&titleMatches(r)&&
            r.observed.blocks.length===repairSpec.prefix_blocks+1&&
            blocksEquivalent(r.observed.blocks.slice(0,repairSpec.prefix_blocks),input.material.blocks.slice(0,repairSpec.prefix_blocks))&&
            r.observed.blocks[repairSpec.prefix_blocks]?.text.trim()===repairSpec.stray_text;
          // 错位形状(article-frozen-tail-order-v1):粘贴块 65..83 在文首、
          // 块 84 与块 1 合并为一个原生段、随后块 2..64、末尾杂行。
          // 签名精确到每块文本,任何一项不符都不是修复输入,响亮拒写。
          const misSigOf=r=>{
            if(repairSpec.misordered_tail!==true||r?.status!=="observed"||!titleMatches(r))return false;
            const obs=r.observed.blocks,m=input.material.blocks;
            if(obs.length!==84)return false;
            if(!blocksEquivalent(obs.slice(0,19),m.slice(64,83)))return false;
            if(obs[19]?.kind!=="p"||obs[19].text!==m[83].text+m[0].text)return false;
            if(!blocksEquivalent(obs.slice(20,83),m.slice(1,64)))return false;
            return obs[83]?.kind==="p"&&obs[83].text.trim()===repairSpec.stray_text&&!obs[83].marks?.length;
          };
          // 中间形态(65 槽):已保存 1..64 + 末尾杂行,错位前缀不在。
          // 签名同样精确到每块文本与杂行;positional 九图另行核对。
          const midSigOf=r=>{
            if(repairSpec.misordered_tail!==true||r?.status!=="observed"||!titleMatches(r))return false;
            const obs=r.observed.blocks,m=input.material.blocks;
            if(obs.length!==65)return false;
            if(!blocksEquivalent(obs.slice(0,64),m.slice(0,64)))return false;
            if(obs[64]?.kind!=="p"||obs[64].text.trim()!==repairSpec.stray_text||obs[64].marks?.length)return false;
            return input.material.images.every((im,i)=>
              r.observed.images[i]&&r.observed.images[i].after===im.after&&r.observed.images[i].id);
          };
          for(let i=0;i<30;i++){
            probe=await view.inspect("read",{});readsH++;
            if(["wrong_account","wrong_origin","wrong_object"].includes(probe.status))fail(probe.status);
            // 冷开编辑器先读到 0 块是常态:只有读到完整稿或修复签名才算定型,
            // 裸 observed(0 块)绝不作为签名不符的证据,继续等真实内容出现。
            // 旧题+完整正文(仅改题形状)也是可定型的修复输入,不算水合完成。
            if(probe.status==="observed"&&(hydrated(probe)||sigOf(probe)||misSigOf(probe)||midSigOf(probe)||titleOnlyOf(probe)))break;
            if(i<29)await pause(1000);
          }
          if(probe.status!=="observed")
            throw Object.assign(new Error(probe.status||"article_unavailable"),{evidence:{status:probe.status||"unavailable",page_state:probe.page_state??null}});
          const preSig=sigOf(probe);
          const preMisSig=misSigOf(probe);
          const preMidSig=midSigOf(probe);
          if(probe.status==="observed"&&hydrated(probe)){
            before=probe;before_doc=probe.documentId; // 原稿已完整:恢复零写,直接带水合证据进闸
          }else if(probe.status==="observed"&&(preMisSig||preMidSig)){
            // ── 正文顺序手术状态机(移动语义,原生输入通道) ─────────────────
            // 形状路由(重开后保存态签名决定,绝不据失败回执猜):
            //   完整 84 错位形 → A+B;65 槽中间形 → 仅 B,且必须是显式续办;
            //   其他形状在前面已被拒(aligned 走 hydrated 零写分支)。
            // Phase A 删错位前缀后必须等到 saved_label 持久化证据+重读签名
            // 成中间形才进 Phase B——上次教训:编辑器内存态不等于 X 已保存。
            // Phase B 不推测杂行位置(Ctrl+End 会落进尾部空段):原生点击
            // 杂行最后一个真实叶字符(Range 几何+命中校验),caret 偏移核验后
            // Home/Shift+End 精确选中杂行,双端核验再贴冻稿尾 65..84。
            if(typeof adapter.repairOrder!=="function")
              throw Object.assign(new Error("article_tail_order_adapter_missing"));
            const needsPhaseA=preMisSig;
            if(!needsPhaseA&&repairSpec.saved_tail_continuation!==true)
              throw Object.assign(new Error("article_tail_order_continuation_shape_refused"),
                {evidence:{shape:"mid",continuation:repairSpec.saved_tail_continuation===true}});
            const repairDoc=probe.documentId;
            const aim=async phase=>{
              const action=phase==="B"?"repair_order_stray_target":"repair_order_target";
              const t=await view.inspect(action,
                phase==="B"?{stray:repairSpec.stray_text}:{boundary_len:[...input.material.blocks[83].text].length},repairDoc);
              const ok=phase==="B"?"repair_order_stray_target":"repair_order_target";
              return t?.status===ok?{status:ok,point:t.point}:{status:t?.status||"repair_order_target_unconfirmed"};
            };
            const perform=async exec=>{
              if(needsPhaseA){
                // ── Phase A:定位合并行内块84/块1边界,删 [文档头, 边界) ──
                await exec.click();
                await exec.wait(400);
                let posOk=false;
                for(let round=0;round<12&&!posOk;round++){
                  const cp=await view.inspect("repair_order_caret",{boundary_len:[...input.material.blocks[83].text].length},repairDoc);
                  if(cp?.offset==null||cp.in_leaf!==true||cp.focused!==true)return {status:"repair_order_failed",reason:"caret_unconfirmed",probe:{offset:cp?.offset??null,in_leaf:cp?.in_leaf??null,focused:cp?.focused??null}};
                  const diff=[...input.material.blocks[83].text].length-cp.offset;
                  if(diff===0){posOk=true;break;}
                  if(Math.abs(diff)>12)return {status:"repair_order_failed",reason:"offset_too_far",probe:{offset:cp.offset,diff}};
                  await exec.key(diff>0?"ArrowRight":"ArrowLeft",0,Math.abs(diff));
                  await exec.wait(250);
                }
                if(!posOk)return {status:"repair_order_failed",reason:"position_not_exact"};
                await exec.key("Home",10);
                await exec.wait(300);
                const sel=await view.inspect("repair_order_selection",{},repairDoc);
                if(!sel?.anchor_in_merged||!sel?.focus_at_start||sel?.covers_images!==false)
                  return {status:"repair_order_failed",reason:"selection_unconfirmed",probe:{anchor_in_merged:sel?.anchor_in_merged??null,focus_at_start:sel?.focus_at_start??null,covers_images:sel?.covers_images??null}};
                await exec.cut();
                await exec.wait(1200);
                // Phase A→B 闸(修正见证语义,A/B 是同一次编辑,不要求中间形独立持久化):
                // 同一文档内连续两次稳定读取精确 midSig(65槽签名+九图positional)、
                // 封面就位、无对话框即进 B。saved_label 缺席不拦,保存错误(dialogs)仍拦。
                // 绝不把中间读数记录为已持久化——真正持久见证在下游预览/重开读回。
                let midReady=false,lastProbe=null,prevStable=null;
                const persistDeadline=Date.now()+90000;
                while(Date.now()<persistDeadline&&!midReady){
                  const rp=await view.inspect("read",{stream_layout:true},repairDoc);
                  lastProbe=rp;
                  if(rp?.status==="observed"&&(rp.dialogs_open||0)>0)
                    return {status:"repair_order_failed",reason:"save_error_dialog_open",
                      probe:{blocks:rp.observed?.blocks?.length??null}};
                  if(rp?.status==="observed"&&midSigOf(rp)&&rp.observed?.cover?.loaded){
                    const sigKey=JSON.stringify(stable(rp.observed));
                    if(prevStable===sigKey)midReady=true;
                    prevStable=sigKey;
                  }else prevStable=null;
                  if(!midReady)await exec.wait(1000);
                }
                if(!midReady)
                  return {status:"repair_order_failed",reason:"prefix_cut_stable_unconfirmed",
                    probe:{save_indicator:lastProbe?.save_indicator??null,blocks:lastProbe?.observed?.blocks?.length??null}};
                // ── 重新瞄准 Phase B:杂行位置在 A 之后变了 ──
                try{await exec.repick("B");}
                catch(e){return {status:"repair_order_failed",reason:String(e.message||e)};}
              }
              // ── Phase B:杂行原生定位 ─────────────────────────────────
              // 焦点是 caret 的前提:先显式聚焦编辑器,再点击;每次点击后
              // 用真实读回(activeElement/选区所在行/命中摘要)判定落点,
              // 落在杂行但偏移不对用方向键微调,落在其他行重新瞄准点击,
              // 最多三轮,绝不靠 Ctrl+End 一类推测键。
              const foc=await view.change("repair_order_focus",{},repairDoc,["repair_order_focus"]);
              if(foc?.focused!==true)
                return {status:"repair_order_failed",reason:"editor_focus_unconfirmed",probe:{active:foc?.active??null}};
              const nstray=[...repairSpec.stray_text].length;
              let posB=false,inStrayRow=false;
              for(let tryNo=0;tryNo<3&&!posB;tryNo++){
                if(!inStrayRow){
                  await exec.click();
                  await exec.wait(450);
                }
                // 点击后真实读回:落点判据全在这一份
                const rb=await view.inspect("repair_order_click_readback",{stray:repairSpec.stray_text},repairDoc);
                if(rb?.focused!==true)return {status:"repair_order_failed",reason:"click_focus_lost",probe:{row_index:rb?.row_index??null,hit:rb?.hit??null}};
                if(rb?.in_stray!==true){
                  if(rb?.in_editor!==true)return {status:"repair_order_failed",reason:"click_outside_editor",probe:{hit:rb?.hit??null}};
                  inStrayRow=false;
                  if(tryNo===2)return {status:"repair_order_failed",reason:"click_never_reached_stray",probe:{row_index:rb?.row_index??null,row_text:rb?.row_text??null}};
                  continue; // 落在编辑器内其他行:重新瞄准点击
                }
                inStrayRow=true;
                // caret 环:杂行内精确到末尾
                for(let round=0;round<12&&!posB;round++){
                  const cp=await view.inspect("repair_order_stray_caret",{stray:repairSpec.stray_text},repairDoc);
                  if(cp?.offset==null||cp.in_leaf!==true||cp.focused!==true)return {status:"repair_order_failed",reason:"stray_caret_unconfirmed",probe:{offset:cp?.offset??null,in_leaf:cp?.in_leaf??null,focused:cp?.focused??null}};
                  const diff=nstray-cp.offset;
                  if(diff===0){posB=true;break;}
                  if(Math.abs(diff)>12)return {status:"repair_order_failed",reason:"stray_offset_too_far",probe:{offset:cp.offset,diff}};
                  await exec.key(diff>0?"ArrowRight":"ArrowLeft",0,Math.abs(diff));
                  await exec.wait(250);
                }
              }
              if(!posB)return {status:"repair_order_failed",reason:"stray_position_not_exact"};
              // 精确选中杂行:Home 到行首(杂行独占一段),Shift+End 到行尾
              await exec.key("Home",0);
              await exec.wait(250);
              await exec.key("End",8);
              await exec.wait(300);
              const sel2=await view.inspect("repair_order_selection",{stray:repairSpec.stray_text},repairDoc);
              if(sel2?.stray_match!==true||sel2?.covers_images===true)
                return {status:"repair_order_failed",reason:"stray_selection_unconfirmed",probe:{stray_match:sel2?.stray_match??null,length:sel2?.length??null,covers_images:sel2?.covers_images??null}};
              // 粘贴冻稿尾(页内动作核验 DOM 选区覆盖杂行且不含图片后派发)
              const pasted=await view.change("repair_order_paste",
                {repair:{prefix_blocks:64,stray_text:repairSpec.stray_text,misordered_tail:true}},repairDoc);
              if(pasted.status!=="dispatched")
                return {status:"repair_order_failed",reason:pasted.status||"paste_rejected"};
              return {status:"repair_order_dispatched"};
            };
            const surgery=await adapter.repairOrder(repairDoc,aim,perform,needsPhaseA?"A":"B");
            if(surgery?.status!=="repair_order_dispatched")
              throw Object.assign(new Error("article_tail_order_surgery_failed"),{evidence:{surgery}});
          }else if(probe.status==="observed"){
            const sigOk=preSig||titleOnlyOf(probe);
            if(!sigOk)
              throw Object.assign(new Error("article_frozen_tail_signature_mismatch"),{
                evidence:{status:"observed",blocks:probe.observed.blocks.length,
                  title_matches:probe.observed.title===input.material.title,
                  previous_title_matches:repairSpec.previous_title?probe.observed.title===repairSpec.previous_title:null,
                  expected_blocks:input.material.blocks.length,stray_tail:probe.observed.blocks.at(-1)?.text?.trim().slice(0,80),
                  page_state:probe.page_state??null}});
            const rep=await view.change("repair_tail",
              {repair:{prefix_blocks:repairSpec.prefix_blocks,stray_text:repairSpec.stray_text,
                ...(repairSpec.previous_title!==undefined?{previous_title:repairSpec.previous_title}:{})}},probe.documentId);
            if(rep.status!=="dispatched")throw Object.assign(new Error(rep.status),{evidence:{status:rep.status}});
          }else{
            throw Object.assign(new Error(probe.status||"article_unavailable"),{evidence:{status:probe.status||"unavailable"}});
          }
        }
        const repairedJustNow=!!repairSpec&&!before;
        const deadlineH=Date.now()+(before?4000:90000);
        let savedEvidence=repairedJustNow?null:"not_applicable";
        while(Date.now()<deadlineH){
          lastH=await view.inspect("read",repairedJustNow?{stream_layout:true}:{});readsH++;
          if(repairedJustNow&&lastH.status==="observed"&&lastH.save_indicator==="saved_label"&&savedEvidence===null)savedEvidence="saved_label";
          before_doc=lastH.documentId;
          if(["wrong_account","wrong_origin","wrong_object"].includes(lastH.status))fail(lastH.status);
          if(hydrated(lastH)){
            await pause(500);
            const againH=await view.inspect("read",{});readsH++;
            if(hydrated(againH)&&equal(stable(againH.observed),stable(lastH.observed))){
              before=againH;
              break;
            }
          }
          try{await nudge(lastH);}catch(e){/* nudge failure never blocks the wait itself */}
          await pause(500);
        }
        if(!before)
          throw Object.assign(new Error(lastH?.status==="observed"?"article_submit_editor_hydration_unconfirmed":(lastH?.status||"article_unavailable")),{
            evidence:{status:lastH?.status||"unavailable",waited_ms:Date.now()-(deadlineH-90000),reads:readsH,
              last_read:lastH?.status==="observed"?{title:!!lastH.observed.title,blocks:lastH.observed.blocks.length,
                expected_blocks:input.material.blocks.length,inline:lastH.observed.images.length,
                cover:!!lastH.observed.cover,cover_loaded:lastH.observed.cover?.loaded===true,
                ...mediaStats(lastH.observed,input.material)}:null,
              ...(lastH?.page_state?{page_state:lastH.page_state}:{})}});
        if(repairedJustNow&&repairSpec?.misordered_tail!==true&&savedEvidence!=="saved_label"){
          // 保存标志晚到是平台常态(防抖+网络回写):水合完成后另给有界等待,
          // 只在整窗耗尽仍无 saved_label 时才响亮收场。
          // misordered 顺序手术不适用此闸:持久见证是下游预览+重开读回
          // (两份都 hard-require 精确全文,存不上就读不回来),saved_label
          // 的缺席不再拦截;明确保存出错(dialogs)在水合闸已拦。
          const deadlineS=Date.now()+20000;
          while(Date.now()<deadlineS&&savedEvidence!=="saved_label"){
            const saveRead=await view.inspect("read",{stream_layout:true},before.documentId);readsH++;
            if(saveRead.status==="observed"&&saveRead.save_indicator==="saved_label")savedEvidence="saved_label";
            else await pause(1000);
          }
        }
        if(repairedJustNow&&repairSpec?.misordered_tail!==true&&savedEvidence!=="saved_label")
          throw Object.assign(new Error("article_repair_save_unconfirmed"),{
            evidence:{status:"observed",save_indicator:lastH?.save_indicator??null,
              note:"repaired content hydrated but the editor never showed a saved state within the bounded wait"}});
        assertExpected(before.observed,input.material);
        const key="article-layout:"+packet.operation;
        const j=(await chrome.storage.local.get(key).catch(()=>({})))[key];
        const journalOk=x=>x?.draft_id===packet.draft_id&&fpAccepted(x.fingerprint);
        const observed=j?.media_bridge&&journalOk(j)?
          attachProof(before.observed,j):before.observed;
        if([observed.cover,...observed.images].some(m=>localMediaId(m?.id)))fail("article_canonical_media_unconfirmed");
        // 改题复签包(article-frozen-title-repair-v1):claim 须附三份新版实读观察,
        // 分别是对齐后的原编辑器、私有预览、关闭预览后重开的原编辑器。预览与重开
        // 沿用既有适配器私有入口,重开会把原标签 documentId 换掉——之后的一切
        // 页面动作(publish/confirm)必须在新文档上,缺口或文档未换一律在 claim 前退出。
        let revisionReadbacks=null;
        if(repairSpec?.previous_fingerprint){
          revisionReadbacks={layout:observed};
          if(typeof adapter.layoutPreview!=="function")fail("article_readback_adapter_missing");
          const preview=await adapter.layoutPreview(before.documentId,async(tab,documentId,rdguard)=>{
            const pv=runner(tab,{...expected(packet),url:packet.editor+"/preview",scene:"preview",stream_layout:true},{guard:rdguard});
            let pl=null;
            for(let i=0;i<90;i++){
              pl=await pv.inspect("read",{},documentId);
              if(["wrong_account","wrong_object","wrong_origin"].includes(pl.status))fail(pl.status);
              if(pl.status==="observed"){
                const o=pl.observed;
                const textOk=normText(pl.rendered_body||"")===normText(input.material.blocks.map(b=>b.text).join("\n"))&&
                  bodyDifference(o.blocks,input.material.blocks,true)===null;
                const inlineOk=o.images.length===input.material.images.length&&
                  o.images.every((m,x)=>m.after===input.material.images[x].after&&m.loaded&&m.id&&!localMediaId(m.id));
                // 封面迟到保护(原单实证封面晚于九图):与既有 private_preview 同款
                // mediaReady 就绪 + 封面 canonical 才算数,否则继续轮询不提前返回。
                const coverOk=mediaReady(o,input.material)&&typeof o.cover?.id==="string"&&o.cover.id.length>0&&!localMediaId(o.cover.id);
                if(textOk&&inlineOk&&coverOk)return {observed:o,documentId};
              }
              await pause(500);
            }
            throw Object.assign(new Error("article_revision_preview_unconfirmed"),{evidence:{
              status:pl?.status||"unavailable",blocks:pl?.observed?.blocks?.length??null,
              inline:pl?.observed?.images?.length??null}});
          });
          if(!preview?.observed)fail("article_revision_preview_unconfirmed");
          revisionReadbacks.preview=preview.observed;
          // 重开原编辑器(documentId 会换):就绪读数即第三份观察,之后的提交走新文档。
          let reopenedDoc=null;
          if(typeof adapter.reopenStreamMedia!=="function")fail("article_readback_adapter_missing");
          const reopened=await adapter.reopenStreamMedia(before.documentId,async(tab,documentId,rdguard)=>{
            const rv=tab===tabId?view:runner(tab,expected(packet),{guard:rdguard});
            let rr=null;
            for(let i=0;i<90;i++){
              rr=await rv.inspect("read",{stream_layout:true},documentId);
              if(["wrong_account","wrong_object","wrong_origin"].includes(rr.status))fail(rr.status);
              if(rr.status==="observed"&&exactTextH(rr)&&slotsOkH(rr.observed)&&
                 rr.observed.cover?.loaded&&(rr.dialogs_open||0)===0){
                reopenedDoc=documentId;
                return {observed:rr.observed};
              }
              await pause(500);
            }
            throw Object.assign(new Error("article_revision_reopen_unconfirmed"),{evidence:{
              status:rr?.status||"unavailable",blocks:rr?.observed?.blocks?.length??null}});
          },async()=>{
            const chk=await view.inspect("read",{stream_layout:true},before.documentId);
            return chk.status==="observed"&&exactTextH(chk)&&slotsOkH(chk.observed);
          });
          if(!reopened?.observed||!reopenedDoc||reopenedDoc===before.documentId)
            fail("article_revision_reopen_unconfirmed");
          // 重开后的身份桥:新本地 id 必须仍可核回 journal 证据链,否则 claim 前就停。
          const reopenedObserved=j?.media_bridge&&journalOk(j)?attachProof(reopened.observed,j):reopened.observed;
          revisionReadbacks.reopened=reopenedObserved;
          before={...before,documentId:reopenedDoc,observed:reopened.observed};
          before_doc=reopenedDoc;
        }
        // 控件水合与正文水合不同步;改题包重开后连文档都换了,原生 Publish 控件
        // 必须在重开后的主标签上确认就绪才进 claim——服务端以 reopened 观察验真,
        // claim.observed 因时序取三份中最后的 reopened。publish_control_unconfirmed
        // 视为迟到继续轮询,其余状态照旧立刻拒绝;始终等不到就响亮收场。
        {
          let readyState=null,controlWaitError=null;
          for(let i=0;i<30;i++){
            try{readyState=await view.change("publish_ready",{prior:before.observed},before.documentId,["publish_ready"]);controlWaitError=null;break;}
            catch(e){
              controlWaitError=e;
              if(e?.message!=="publish_control_unconfirmed")throw e;
              if(i<29)await pause(1000);
            }
          }
          if(!readyState&&controlWaitError)throw controlWaitError;
          await pause(500);
          const stableControl=await view.inspect("publish_ready",{prior:before.observed},before.documentId);
          if(stableControl.status!=="publish_ready")
            throw Object.assign(new Error("article_submit_control_unstable"),{evidence:{status:stableControl.status,page_state:stableControl.page_state??null}});
        }
        const command={step:"claim_scheduled",operation:packet.operation,
          observed:revisionReadbacks?.reopened??observed,
          ...(revisionReadbacks?{revision_readbacks:revisionReadbacks}:{})};
        hadSubmit=true; // A lost claim response is unknown; never repeat automatically.
        const grantReply=await adapter.post(command);
        if(grantReply?.submission?.state==="not_submitted"&&grantReply.submission.intent_recorded===false&&!grantReply.packet)
          return {status:"not_submitted",intent_confirmed:false,reason:grantReply.submission.reason};
        if(grantReply?.submission?.state==="reconcile_only"&&grantReply.submission.intent_recorded===true&&!grantReply.packet)
          return {status:"awaiting_public_readback",intent_confirmed:true,reason:grantReply.submission.reason};
        const single=grantReply?.packet;
        if(single?.execution!=="scheduled_browser_submit"||single.operation!==packet.operation||single.editor!==packet.editor||
           single.fingerprint!==packet.fingerprint||single.revision!==packet.revision||!equal(single.material,input.material))
          fail("article_submit_grant_mismatch");
        intent=true;
        await view.change("publish",{prior:before.observed,expires_at:single.expires_at},before.documentId);
        let confirmedDialog=false,candidate=null;
        for(let i=0;i<18;i++) {
          const r=await view.inspect(confirmedDialog?"publish_outcome":"publish_confirm",
            {expires_at:single.expires_at},before.documentId);
          if(r.status==="confirmation_dispatched")confirmedDialog=true;
          else if(r.status==="post_candidate"){candidate=r.url;break;}
          else if(r.status!=="result_pending")break;
          await pause(500);
        }
        return {status:"awaiting_public_readback",intent_at:single.intent_at,draft_id:packet.draft_id,
          public_url_candidate:candidate};
      }
      if (typeof adapter.navigate!=="function")fail("article_navigation_adapter_missing");
      if(action==="observe_profile") {
        const lookup=packet.profile_lookup;
        if(lookup?.url!==PROFILE||!Number.isFinite(Date.parse(lookup.intent_at)))fail("profile_target_unconfirmed");
        const profile=runner(tabId,{...input,url:PROFILE,scene:"profile",lookup},adapter);
        let found, document=null;
        for(let screen=0;screen<6;screen++){
          for(let i=0;i<6;i++){
            found=await profile.inspect("read",{},document);
            document=found.documentId;
            if(!["loading","account_unconfirmed","controls_missing"].includes(found.status))break;
            if(i<5)await pause(400);
          }
          if(found.status==="profile_candidate")break;
          if(found.status!=="profile_post_not_rendered"||screen===5)break;
          if((await profile.inspect("profile_scroll",{},document)).status!=="profile_advanced")break;
          await pause(400);
        }
        if(found.status!=="profile_candidate")return {status:"awaiting_public_readback",reason:found.status};
        const candidate=found.candidate;
        if(!isPost(candidate?.url)||!Number.isFinite(Date.parse(candidate.published_at)))fail("profile_target_unconfirmed");
        await adapter.navigate(tabId,candidate.url,{profileCandidate:candidate.url});
        const post=runner(tabId,{...input,url:candidate.url,scene:"public"},adapter);
        const r=await post.wait(value=>value.status==="observed",null,true);
        if(Date.parse(r.observed.published_at)!==Date.parse(candidate.published_at))fail("profile_public_time_changed");
        await adapter.post({step:"read_public",operation:packet.operation,observed:r.observed});
        return {status:"public_observed",source:"profile",observed:r.observed};
      }
      const scene=action==="observe_public"?"public":action==="private_preview"?"preview":null;
      const url=scene==="public"?(isPost(publicUrl)?publicUrl:fail("article_public_url_invalid")):
        scene==="preview"?packet.editor+"/preview":packet.editor;
      await guard(adapter,{tabId,url,operation:packet.operation,action:"navigate_"+action});
      let oldDocument=null;
      if (action==="reopen_draft") {
        const [entry]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},func:()=>{
          return location.href;
        }});
        if (!entry?.documentId || ![packet.editor,packet.editor+"/preview"].includes(entry.result))
          fail("article_previous_document_unconfirmed");
        oldDocument=entry.documentId;
      }
      await adapter.navigate(tabId,url,{reloadIfSame:action==="reopen_draft"});
      // 预览/重开是只读回读:正文体渲染与媒体挂载都比 tabs.complete 慢,
      // 读到的每一次观察都要先过媒体就绪门才允许上变服务端。等待循环沿用
      // runner 的 inspect(每轮都过 guard 与停点),只把「就绪与否」的判断
      // 与证据留在模块里:就绪只发生在最后一次读取,服务端永远只看到挂载
      // 完整且字节载完的观察,或者根本收不到——早前缺图/未载完的中间态
      // 不会上门。超时如实收场:应有/实见/载完计数与等待时长随回执保留,
      // 停点与账号错位依旧立即中止,确定性正文不符由服务端核验裁决。
      const mediaGated=scene==="preview"||action==="reopen_draft";
      let r=null,journal=null,readbackView=null,mediaReverified=null;
      if(mediaGated){
        const key="article-layout:"+packet.operation;
        journal=(await chrome.storage.local.get(key).catch(()=>({})))[key];
        const stream=journal?.stream_layout===true&&journal.draft_id===packet.draft_id&&journal.fingerprint===packet.fingerprint;
        const view=runner(tabId,{...input,url,scene,...(stream?{stream_layout:true}:{})},adapter);
        readbackView=view;
        const started=Date.now();
        let last=null,rounds=0,readDocument=null;
        const revealed=new Set(), until=Date.now()+(stream?45000:12000);
        while(Date.now()<until){
          rounds++;
          last=await view.inspect("read",{},readDocument);
          if(last.status==="wrong_account")break;
          if(last.status==="observed"&&last.documentId!==oldDocument){
            readDocument??=last.documentId;
            const textComplete=scene==="preview"?
              normText(last.rendered_body||"")===normText(input.material.blocks.map(b=>b.text).join("\n")):
              last.observed.title===input.material.title&&last.observed.blocks.length===input.material.blocks.length;
            if(mediaReady(last.observed,input.material)&&(!stream||textComplete)){r=last;break;}
            if(stream&&textComplete){
              const missing=[];
              if(input.material.cover&&last.observed.cover&&!last.observed.cover.id)missing.push(-1);
              if(last.observed.images.length===input.material.images.length)
                last.observed.images.forEach((img,i)=>{if(!img.id||!img.loaded)missing.push(i);});
              const next=missing.find(i=>!revealed.has(i));
              if(next!==undefined){
                const hit=await view.inspect("article_readback_reveal",{media_index:next},readDocument);
                if(hit.status==="readback_media_revealed")revealed.add(next);
              }
            }
          }
          await pause(500);
        }
        if(r&&stream)assertNoStreamResidue(r);
        if(!r){
          const stats=mediaStats(last?.observed,input.material);
          const err=new Error(last?.status==="observed"?"article_media_readback_unconfirmed":(last?.status||"article_unavailable"));
          err.evidence={status:last?.status||"unavailable",waited_ms:Date.now()-started,rounds,
            ...stats,media_revealed:[...revealed],...(last?.page_state?{page_state:last.page_state}:{})};
          throw err;
        }
      }else{
        r=await runner(tabId,{...input,url,scene},adapter)
          .wait(v=>v.status==="observed"&&v.documentId!==oldDocument,null,true);
      }
      assertExpected(r.observed,input.material,scene!=="preview",r.rendered_body);
      if(scene==="preview"&&[r.observed.cover,...r.observed.images].some(m=>localMediaId(m?.id)))
        fail("article_canonical_preview_unconfirmed");
      if(action==="reopen_draft"&&input.stream_visual&&journal?.media_bridge&&journal.draft_id===packet.draft_id&&
         journal.fingerprint===packet.fingerprint){
        const check=layoutMediaProof(r.observed,journal);
        if(check.issues.some(x=>x.kind==="identity_changed")&&check.issues.every(x=>x.kind==="identity_changed")){
          await verifyStreamReferences(packet,readbackView,r.documentId,r.observed,journal,adapter,{cover:!!journal.cover});
          const again=await readbackView.inspect("read",{},r.documentId);
          if(again.status!=="observed"||!equal(stable(again.observed),stable(r.observed)))
            fail("article_reopened_media_changed_during_readback");
          assertNoStreamResidue(again);
          mediaReverified=check.issues.map(x=>({area:x.area,index:x.index??null}));
          journal={...journal,images:journal.images.map((m,i)=>({...m,local_id:again.observed.images[i].id})),
            cover:journal.cover&&{...journal.cover,local_id:again.observed.cover.id}};
          r=again;
        }
      }
      const observed=action==="reopen_draft"&&journal?.media_bridge&&journal.draft_id===packet.draft_id&&
        journal.fingerprint===packet.fingerprint?attachProof(r.observed,journal):r.observed;
      if(mediaGated&&[observed.cover,...observed.images].some(m=>localMediaId(m?.id)))fail("article_canonical_media_unconfirmed");
      const command=scene==="public"?{step:"read_public",operation:packet.operation,observed}:
        {step:"readback",operation:packet.operation,phase:scene==="preview"?"private_preview":"reopened",observed};
      await adapter.post(command);
      return {status:scene==="public"?"public_observed":command.phase+"_observed",observed,
        ...(mediaReverified?{editor_media_reverified:mediaReverified}:{})};
    } catch(error) {
      if(error.observation?.stop) {
        const o=error.observation;
        if(TOKEN.test(packet.operation||"")&&typeof adapter.post==="function") {
          try {await adapter.post({step:"record_stop",operation:packet.operation,reason:o.stop,observed_at:o.observed_at});}
          catch { return {status:"access_stop",stop:o.stop,stop_recorded:false,submission_pending:hadSubmit,creation_pending:creationPending}; }
        }
        return {status:"access_stop",stop:o.stop,submission_pending:hadSubmit,creation_pending:creationPending};
      }
      return {status:hadSubmit?"awaiting_public_readback":creationPending?"draft_creation_pending":"not_completed",
        intent_confirmed:intent,reason:error.message,
        ...(error.phase?{phase:error.phase}:{}),...(error.evidence?{evidence:error.evidence}:{})};
    } finally {
      active.delete(tabId);
      if(packet.operation)activeOperations.delete(packet.operation);
    }
  }

  globalThis.YangmaoArticles=Object.freeze({protocol:"article_workbench_v1",publicIdentityRecheck:true,layoutResume:"article-inline-slot-v1",
    streamLayoutResume:"article-markdown-stream-resume-v1",pickerLayoutResume:"article-inline-picker-resume-v1",savedBodyCover:"saved-body-cover-v1",frozenTailRepair:"article-frozen-tail-repair-v1",frozenTitleRepair:"article-frozen-title-repair-v1",frozenTailOrder:"article-frozen-tail-order-v1",frozenTailOrderResume:"article-frozen-tail-order-resume-v1",savedMediaReadback:"saved-media-readback-v1",submitHydration:"article-submit-hydration-v1",submitControlReady:"article-submit-control-ready-v1",streamMediaPersistence:"article-stream-persistence-v1",savedMediaVisibility:"article-stream-visible-media-v1",savedEditorHydration:"article-stream-editor-hydration-v1",streamVisualMedia:"article-stream-visual-media-v1",streamCheckpoint:"article-stream-saved-checkpoint-v1",streamPersistedSide:"article-stream-persisted-side-v3",editorSnapshot:"article-editor-read-only-v1",editorSnapshotOrdered:"article-editor-order-v1",editorModelInventory:"article-editor-model-inventory-v1",editorSlotRepair:"article-editor-slot-once-v1",run});
})();
