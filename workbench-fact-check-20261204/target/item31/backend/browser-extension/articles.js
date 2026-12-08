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
            links.push({key:JSON.stringify([preview?null:i,normText((preview?prefix:"")+text.slice(0,m.start)),normText(label),m.href]),self:label===m.href,block:i+1});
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
      const redirect=remaining.find(link=>!link.self);
      return redirect?{clause:"additional_redirect",block:redirect.block}:null;
    }
    const blocksEquivalent=(a,b)=>bodyDifference(a,b)===null;
    const report = (status, extra={}) => ({status, ...extra});
    const visible = el => el instanceof Element && el.getClientRects().length > 0 &&
      !el.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(el).visibility === "visible";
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
    const signals=all(document,'[role="alert"],[role="dialog"] h1,[role="dialog"] h2,main h1,main h2')
      .filter(el=>!el.closest('[contenteditable],[data-testid="twitterArticleRichTextView"],[data-testid="twitterArticleTitle"]'))
      .map(el=>label(el).toLowerCase());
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
    const attach=(target,file)=>{
      if (!(target instanceof HTMLInputElement)||target.disabled||target.multiple||!target.files||target.files.length||!file)
        return report("file_input_unconfirmed");
      const raw=Uint8Array.from(atob(file.data),ch=>ch.charCodeAt(0));
      const transfer=new DataTransfer();
      transfer.items.add(new File([raw],file.name,{type:file.mime}));
      target.files=transfer.files;
      target.dispatchEvent(new Event("input",{bubbles:true}));
      target.dispatchEvent(new Event("change",{bubbles:true}));
      return report("dispatched");
    };
    const publish=/^(?:Publish|发布|發佈|發布)$/i;
    const statusLinks=()=>[...new Set(all(document,'[data-testid="toast"] a[href],[role="status"] a[href]')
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
      const cropDiag=()=>({dialogs:dialogs.length,
        appliers:all(document,'button[data-testid="applyButton"]').length,
        crop_images:all(document,'img').filter(i=>/^(?:blob:https:\/\/x\.com\/|data:image\/)/.test(i.src)).length});
      const appliers=all(document,'button[data-testid="applyButton"]').filter(el=>
        /^(?:Apply|应用|套用)$/i.test(label(el)));
      const crop=appliers.length===1&&enabled(appliers[0])?appliers[0]:null;
      const shell=crop?crop.closest('[role="dialog"],[data-testid="sheetDialog"]'):null;
      const imgs=shell?all(shell,"img").filter(i=>/^(?:blob:https:\/\/x\.com\/|data:image\/)/.test(i.src)):[];
      const img=imgs.length===1?imgs[0]:null;
      if (!crop||!shell||!img?.complete||!img.naturalWidth)
        return report("crop_unconfirmed",{crop_diag:cropDiag(),page_state:pageState()});
      mark("cover","crop_sent");
      crop.click();return report("dispatched");
    }
    if (input.action==="inline_picker"||input.action==="inline_file") {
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
      const pickers=dialogs.filter(d=>all(d,'button[aria-label="添加照片或视频"],button[aria-label="Add photos or video"]').length===1);
      const fields=pickers.length===1?pickers[0].querySelectorAll('input[type="file"][accept*="image"]'):[];
      const field=fields.length===1?fields[0]:null;
      if (!field || field.disabled || field.multiple || !field.files || field.files.length)
        return report("file_input_unconfirmed");
      mark("inline","input_sent",{after:input.after});
      return attach(field,input.file);
    }
    const primary=only(document,'[data-testid="primaryColumn"]') || only(document,"main");
    if (!primary) return report("controls_missing",{page_state:pageState()});

    const knownId = img => {
      if (!(img instanceof HTMLImageElement) || !img.complete || !img.naturalWidth) return null;
      const source=img.currentSrc || img.src;
      return source.match(/^https:\/\/pbs\.twimg\.com\/media\/([a-zA-Z0-9_-]+)(?:[.?:]|$)/)?.[1] || null;
    };
    const imageState = img => ({id:knownId(img),loaded:!!img?.complete && img.naturalWidth>0});
    const precedes = (a,b) => !a.contains(b) && !!(a.compareDocumentPosition(b)&Node.DOCUMENT_POSITION_FOLLOWING);
    const account = () => {
      const switcher=only(document,'[data-testid="SideNav_AccountSwitcher_Button"]');
      if (!switcher) return null;
      const observed=new Set((switcher.innerText.match(/@[a-z0-9_]{1,15}(?![a-z0-9_])/gi)||[]).map(t=>t.toLowerCase()));
      const paths=all(document,'a[data-testid="AppTabBar_Profile_Link"]').flatMap(a=>{
        const path=a.href.match(/^https:\/\/x\.com\/([a-z0-9_]{1,15})$/i);
        return path ? ["@"+path[1].toLowerCase()] : [];
      });
      for (const path of paths) observed.add(path);
      return observed.size===1 ? [...observed][0] : null;
    };
    if(input.scene==="profile") {
      const handle=account();
      if(handle!==input.account)return report(handle?"wrong_account":"account_unconfirmed");
      const profile=origin+"/"+input.account.slice(1), title=input.material?.title;
      const intent=Date.parse(input.lookup?.intent_at), end=Date.parse(input.lookup?.window_end);
      if(exact!==profile||!title||!Number.isFinite(intent))return report("profile_target_unconfirmed");
      const selector='article[data-testid="tweet"]';
      const rows=all(primary,selector);
      if(input.action==="profile_scroll") {
        if(!rows.length)return report("profile_end");
        const before=scrollY;
        scrollBy(0,Math.max(1,Math.floor(innerHeight*.85)));
        return report(scrollY===before?"profile_end":"profile_advanced");
      }
      const matches=new Map();
      for(const row of rows) {
        const own=n=>n.closest(selector)===row&&!n.closest('[data-testid="quoteTweet"]');
        if(!all(row,'[data-testid="User-Name"] a[href]').some(a=>own(a)&&a.href===profile))continue;
        if(!all(row,'span,div,h1,h2,h3,p').some(n=>own(n)&&!n.querySelector('[data-testid="quoteTweet"],article')&&
           clean(n.innerText).trim()===title))continue;
        const stamps=all(row,'a[href] time[datetime]').filter(own);
        if(stamps.length!==1)continue;
        const url=stamps[0].closest("a").href, at=Date.parse(stamps[0].dateTime);
        const id=url.startsWith(profile+"/status/")?url.slice(profile.length+8):"";
        if(!/^[1-9][0-9]{14,19}$/.test(id)||!Number.isFinite(at)||at>Date.now())continue;
        const stamp=Number((BigInt(id)>>22n)+1288834974657n);
        if(stamp<intent-2000||stamp>Date.now()||Number.isFinite(end)&&stamp>end||Math.abs(at-stamp)>=60000)continue;
        matches.set(url,{url,published_at:stamps[0].dateTime});
      }
      if(matches.size>1)return report("profile_match_ambiguous");
      if(matches.size===1)return report("profile_candidate",{candidate:matches.values().next().value});
      return report(rows.length?"profile_post_not_rendered":"loading");
    }
    if(input.scene==="create_home") {
      const handle=account();
      if(handle!==input.account)return report(handle?"wrong_account":"account_unconfirmed");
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
      const images=all(body,"img,video").map(img=>({after:anchors.filter(row=>precedes(row,img)).length,...imageState(img)}));
      return {blocks,images,anchors,rows};
    };
    const sameBlocks = (observed,wanted) => !!Array.isArray(wanted) && observed.length===wanted.length &&
      observed.every((a,i)=>a.kind===wanted[i].kind&&a.text===wanted[i].text&&(a.marks||[]).length===(wanted[i].marks||[]).length&&
        (a.marks||[]).every((m,j)=>["kind","start","end","href"].every(k=>m[k]===wanted[i].marks[j][k])));
    const sameMedia = (actual,prior) => (!actual&&!prior) || (!!actual&&!!prior&&actual.id!==null&&
      actual.id===prior.id&&actual.loaded===true&&actual.after===prior.after);
    const publicBody = input.scene==="public" || input.scene==="preview";
    if (publicBody) {
      const viewer=only(primary,'[data-testid="twitterArticleRichTextView"]');
      if (!viewer) return report("article_body_unconfirmed");
      const {blocks,images}=snapshot(viewer);
      const before=node=>precedes(node,viewer);
      const covers=all(primary,'img[src^="https://pbs.twimg.com/media/"]').filter(before);
      if (input.scene==="preview") {
        const handle=account();
        if (handle!==input.account) return report(handle?"wrong_account":"account_unconfirmed");
        if (covers.length>1) return report("cover_ambiguous");
        return report("observed",{rendered_body:viewer.innerText,observed:{url:exact, account:handle,draft_id:input.draft_id,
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
          if(clean(el.innerText).trim()!==want)continue;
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
      const cardSelector='article[data-testid="tweet"]';
      const card=viewer.closest(cardSelector);
      const scope=card&&primary.contains(card)?card:primary;
      const own=node=>!node.closest('[data-testid="quoteTweet"]')&&
        (scope===card?node.closest(cardSelector)===card:before(node)&&!node.closest(cardSelector));
      const ownAuthor=a=>a.origin===origin&&a.pathname.toLowerCase()==="/"+input.account.slice(1).toLowerCase()&&!a.search&&!a.hash;
      const authorLinks=all(scope,"a[href]").filter(a=>own(a)&&!viewer.contains(a)&&ownAuthor(a));
      const stamps=all(scope,"time[datetime]").filter(el=>{
        if(!own(el)||viewer.contains(el))return false;
        const link=el.closest("a[href]");
        return !!link&&own(link)&&link.origin===origin&&link.pathname.toLowerCase()===location.pathname.toLowerCase()&&!link.search&&!link.hash;
      });
      if (!authorLinks.length||stamps.length!==1||!Number.isFinite(Date.parse(stamps[0].dateTime)))
        return report("public_identity_unconfirmed",{page_state:{...pageState(),public_identity:{
          same_post_card:scope===card,author_links:authorLinks.length,time_links:stamps.length,
          time_valid:stamps.length===1&&Number.isFinite(Date.parse(stamps[0].dateTime))
        }}});
      return report("observed",{observed:{url:exact,account:input.account,published_at:stamps[0].dateTime,title,blocks,
        media:{cover_count:covers.length,cover_id:covers.length===1?knownId(covers[0]):null,
          inline:images.map(({id,after})=>({id,after}))}}});
    }

    const handle=account();
    if (handle!==input.account) return report(handle?"wrong_account":"account_unconfirmed");
    const editors=all(primary,'[contenteditable="true"][data-testid="composer"],[contenteditable="true"][data-testid="articleBody"],.public-DraftEditor-content[contenteditable="true"],[contenteditable="true"][data-testid="longformRichTextComponent"]');
    const leaves=editors.filter(el=>!editors.some(other=>other!==el&&el.contains(other)));
    const editor=leaves.length===1?leaves[0]:null;
    const titles=all(primary,'textarea[placeholder="Add title"],textarea[placeholder="Add a title"],input[placeholder="Add a title"],textarea[placeholder="添加标题"],textarea[placeholder="新增標題"],input[placeholder="添加标题"],[data-testid="articleTitle"]');
    const titleField=titles.length===1?titles[0]:null;
    if (!editor||!titleField) return report("editor_controls_unconfirmed",{title_found:!!titleField,body_candidates:leaves.length,page_state:pageState()});
    const title=clean(typeof titleField.value==="string"?titleField.value:titleField.innerText).trim();
    const {blocks,images,anchors,rows}=snapshot(editor);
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
      /^(?:Add photos? or videos?|添加照片或视频|新增相片或影片)$/i.test(label(el))&&!editor.contains(el));
    const covers=all(primary,'img[src^="https://pbs.twimg.com/media/"],[data-testid="articleCoverImage"] img,[data-testid="articleCoverImageContainer"] img')
      .filter(img=>precedes(img,editor));
    if (covers.length>1) return report("cover_ambiguous");
    const cover=covers[0]?imageState(covers[0]):null;
    // A missing cover area does not prove that the draft is empty.
    const coverKnown=!!cover || coverControl.length===1;
    const observed={url:exact,draft_id:input.draft_id,account:handle,observed_at:new Date().toISOString(),
      title,blocks,cover,images};
    const pack=input.material;
    const textOK=pack && title===pack.title && blocksEquivalent(blocks,pack.blocks);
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
      return report("observed",{observed,cover_known:coverKnown,editor_snapshot,
      cover_crop_open:dialogs.some(d=>!!only(d,'button[data-testid="applyButton"]')),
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
    const focusTextEnd=(row,move=true)=>{
      if(!row||!editor.contains(row))return false;
      // A Range collapsed at the row wrapper is not a Draft leaf offset.
      const walker=document.createTreeWalker(row,NodeFilter.SHOW_TEXT);
      let tail=null;
      for(let n=walker.nextNode();n;n=walker.nextNode()){
        if(clean(n.data).trim()&&visible(n.parentElement)&&
           !n.parentElement.closest('[contenteditable="false"],[aria-hidden="true"]'))tail=n;
      }
      if(!tail)return false;
      const rest=document.createRange();
      rest.selectNodeContents(row);rest.setStart(tail,tail.length);
      if(clean(rest.toString()).trim())return false;
      if(row.matches("[data-block='true']")&&!row.contains(tail.parentElement.closest("[data-offset-key]")))return false;
      const selection=document.getSelection();
      if(move){
        editor.focus({preventScroll:true});
        selection.collapse(tail,tail.length);
      }
      return document.activeElement===editor&&selection.rangeCount===1&&selection.isCollapsed&&
        selection.focusNode===tail&&selection.anchorNode===tail&&selection.focusOffset===tail.length&&selection.anchorOffset===tail.length;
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
    if (input.action==="text") {
      if (textOK) return report("already_matches");
      if (!pack||dialogs.length||images.length||cover||!coverKnown||
          typeof titleField.value!=="string"||titleField.disabled||titleField.readOnly) return report("text_not_safe");
      let missing=0;
      while (missing<blocks.length && sameBlocks(blocks.slice(0,missing+1),pack.blocks.slice(0,missing+1))) missing++;
      const trailing=blocks[missing], expected=pack.blocks[missing];
      const canFinishPartial=trailing?.kind==="p" && expected?.kind==="p" && !trailing.marks?.length &&
        !expected.marks?.length && expected.text.startsWith(trailing.text);
      if (!pack.title.startsWith(titleField.value) || missing<blocks.length &&
          (missing!==blocks.length-1 || !canFinishPartial)) return report("draft_not_approved_prefix");
      const existingTail=trailing && canFinishPartial ? trailing.text : "";
      const rawTail=anchors.at(-1)||editor;
      if (missing!==pack.blocks.length && !focusRow(existingTail?rawTail:rows.at(-1)||rawTail))
        return report("draft_caret_unconfirmed");
      const fragment=mk("div");
      let list;
      for (let i=missing;i<pack.blocks.length;i++) {
        const block=pack.blocks[i];
        if (!["p","h2","h3","ul","ol","hr"].includes(block.kind)) return report("unsupported_rich_block");
        let node;
        if (block.kind==="ul"||block.kind==="ol") {
          if (list?.localName!==block.kind) { list=mk(block.kind);fragment.append(list); }
          node=mk("li");list.append(node);
        } else {
          list=null;node=mk(block.kind);fragment.append(node);
        }
        let at=i===missing?existingTail.length:0;
        for (const mark of block.marks||[]) {
          if (!["link","strong","em","code"].includes(mark.kind)||mark.start<at||mark.end<=mark.start||
              mark.end>block.text.length) return report("unsupported_rich_mark");
          node.append(document.createTextNode(block.text.slice(at,mark.start)));
          const entry=mk(mark.kind==="link"?"a":mark.kind,block.text.slice(mark.start,mark.end));
          if (mark.kind==="link") {
            if (!/^https?:\/\//.test(mark.href)) return report("unsupported_rich_link");
            entry.setAttribute("href",mark.href);
          }
          node.append(entry);at=mark.end;
        }
        if(block.kind!=="hr")node.append(document.createTextNode(block.text.slice(at)));
      }
      // Existing complete prefix may only be followed from a distinct blank row.
      // An unowned nonblank or styled tail is never overwritten.
      if (!existingTail && missing>0 && missing<pack.blocks.length &&
          (rows.at(-1)===rawTail || clean(rows.at(-1)?.innerText).trim())) return report("blank_suffix_slot_unconfirmed");
      if (fragment.childNodes.length) {
        const transfer=new DataTransfer();
        transfer.setData("text/html",fragment.innerHTML);
        transfer.setData("text/plain",fragment.innerText || pack.blocks.slice(missing).map(b=>b.text).join("\n\n"));
        editor.dispatchEvent(new ClipboardEvent("paste",{clipboardData:transfer,bubbles:true,cancelable:true,composed:true}));
      }
      if (titleField.value!==pack.title) {
        const proto=titleField instanceof HTMLTextAreaElement?HTMLTextAreaElement.prototype:HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(proto,"value").set.call(titleField,pack.title);
        titleField.dispatchEvent(new InputEvent("input",{bubbles:true,inputType:"insertText",data:pack.title}));
      }
      return report("dispatched");
    }

    if (!textOK) return report("article_text_unconfirmed");
    const prior=input.prior;
    if (prior && (!sameMedia(cover,prior.cover) || images.length!==prior.images.length ||
        !images.every((img,i)=>sameMedia(img,prior.images[i])))) return report("article_media_changed");
    if (input.action==="cover_file") {
      if (cover||dialogs.length||coverControl.length!==1) return report("cover_slot_unconfirmed");
      const fields=coverControl[0].parentElement.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]');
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
      if (dialogs.length || !input.prior) return report("publish_control_unconfirmed");
      const controls=all(primary,'button,[role="button"]').filter(el=>!editor.contains(el)&&enabled(el)&&publish.test(label(el)));
      if (controls.length!==1) return report("publish_control_unconfirmed");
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
    return {url:packet.editor, draft_id:id, account:ACCOUNT, material:packet.material,operation:packet.operation};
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

  async function bindCreation(packet,observed,adapter) {
    const reply=await adapter.post({step:"bind_created",operation:packet.operation,observed});
    if(reply?.packet?.execution!=="reuse_draft" || reply.packet.draft_id!==observed.draft_id ||
       reply.packet.editor!==observed.url)fail("article_create_binding_unconfirmed");
    return {status:"draft_bound",draft_id:reply.packet.draft_id,editor:reply.packet.editor};
  }

  async function observeCreated(packet,tabId,baseline,adapter,dispatchedHere) {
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
        return bindCreation(packet,observed,adapter);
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

  async function createDraft(packet,tabId,adapter,markPending) {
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
    const latest=await view.change("read",{},first.documentId,["create_home_ready"]);
    if(!equal(latest.observed.prior_draft_ids,first.observed.prior_draft_ids))fail("article_creation_baseline_changed");
    const observed={...latest.observed,tab_id:tabId,browser_session:await browserSession(),document_id:latest.documentId};
    markPending(); // A response lost after commit never returns a new click grant.
    const reply=await adapter.post({step:"begin_create",operation:packet.operation,observed});
    const authorized=reply?.packet;
    if(authorized?.execution!=="create_once"||authorized.operation!==packet.operation||authorized.home!==HOME||
       authorized.account!==ACCOUNT||authorized.revision!==packet.revision||authorized.fingerprint!==packet.fingerprint||
       !equal(authorized.baseline,observed))fail("article_create_intent_unconfirmed");
    await view.change("create_once",{baseline:observed.prior_draft_ids},latest.documentId);
    return observeCreated(authorized,tabId,observed,adapter,true);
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

  function runner(tabId,input,adapter) {
    const scope={tabId,url:input.url,operation:input.operation};
    return {
      async inspect(action="read",attributes={},documentId=null) {
        await guard(adapter,{...scope,action,...(attributes.expires_at?{expires_at:attributes.expires_at}:{})});
        const target=documentId?{tabId,documentIds:[documentId]}:{tabId,frameIds:[0]};
        const [entry]=await chrome.scripting.executeScript({target,func:page,args:[{...input,action,...attributes}]});
        if(!entry?.result||entry.frameId!==0||!entry.documentId||documentId&&documentId!==entry.documentId)
          fail("article_document_unconfirmed");
        const r=entry.result;
        if(r.stop) throw Object.assign(new Error("article_access_stop"),{observation:r});
        return {...r, documentId:entry.documentId};
      },
      async wait(predicate,documentId=null,afterNavigation=false) {
        let r;
        for(let i=0;i<24;i++) {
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
        if(!allowed.includes(r.status))fail(r.status);
        return r;
      },
      async whenReady(action,attributes,doc,waiting) {
        for(let i=0;i<16;i++) {
          const r=await this.inspect(action,attributes,doc);
          if(r.status==="dispatched") return r;
          if(r.status!==waiting)fail(r.status);
          await pause(400);
        }
        fail(waiting);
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
          links.push({key:JSON.stringify([preview?null:i,normText((preview?prefix:"")+text.slice(0,m.start)),normText(label),m.href]),self:label===m.href,block:i+1});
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
    const redirect=remaining.find(link=>!link.self);
    return redirect?{clause:"additional_redirect",block:redirect.block}:null;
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
      else if(actual.id!==tracked.id)add(area,"identity_changed",index);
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
    const withProof=(media,saved)=>({...media,source_sha:saved.source_sha});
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

  async function layoutPhased(packet,tabId,view,adapter,setPhase) {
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
    let before=await view.wait(r=>r.status==="observed"&&r.cover_known);
    const doc=before.documentId;
    if(packet.resume_layout){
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
    if(journal.pending){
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
    if(!journal.text) {
      // Persist the attempt before sending to the editor. An interrupted paste
      // can only be reconciled against what the editor now visibly contains.
      journal.text=true;await save();
      await view.change("text",{},doc,["dispatched","already_matches"]);
    }
    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&blocksEquivalent(r.observed.blocks,material.blocks);
    let r=await view.wait(exactText,doc);
    setPhase("cover");
    if(material.cover&&!r.observed.cover) {
      if(journal.cover)fail("article_saved_cover_missing");
      const file=await fileFor(material.cover,adapter);
      journal.pending="cover";await save();
      await view.change("cover_file",{file,prior:r.observed},doc);
      // 裁切循环的结果必须留证：没被识别的裁切不能被最后的 read 失败盖掉。
      // cropResolved 为假时 read 等待的失败按 crop 未结案重新归类——modal 开着
      // 时底层编辑器被 aria-hidden,read 只会报 controls_missing,那不是真因。
      let cropOutcome=null,cropResolved=false,cropRounds=0;
      for(let i=0;i<16;i++) {
        cropRounds++;
        try{
          cropOutcome=await view.inspect("crop_cover",{},doc);
        }catch(err){throw err}
        if(["dispatched","already_saved"].includes(cropOutcome.status)){cropResolved=true;break;}
        await pause(500);
      }
      try{
        r=await view.wait(v=>exactText(v)&&!!v.observed.cover?.id&&v.observed.cover.loaded,doc);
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
      journal.cover={id:r.observed.cover.id,source_sha:file.source_sha};journal.pending=null;await save();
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
    const observed=attachProof(r.observed,journal);
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    return {observed,reconciled:journal.reconciled||[]};
  }

  // 装版失败回执按真实阶段区分:initial_read 是编辑器控件就位前的预备
  // 读取,text/cover/inline/final_verify 各对应实际写入或校验区域。
  // 阶段只是诊断证据;是否可续办由服务端按包型与实读对账决定,
  // 不从这里反推零写入。
  async function layout(packet,tabId,view,adapter) {
    let phase="initial_read";
    try {
      return await layoutPhased(packet,tabId,view,adapter,name=>{phase=name;});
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
      if(action==="create_draft")return await createDraft(packet,tabId,adapter,()=>{creationPending=true;});
      if(action==="reconcile_create")return await reconcileCreate(packet,tabId,adapter);
      if(action==="layout") {
        const done=await layout(packet,tabId,runner(tabId,input,adapter),adapter);
        return {status:"layout_observed",observed:done.observed,
          ...(done.reconciled.length?{reconciled:done.reconciled}:{})};
      }
      if(action==="submit_due") {
        // The original clock only offers this action once the task is due.
        // Claim commits the single intent before the page gets a write action.
        const view=runner(tabId,input,adapter);
        const before=await view.wait(r=>r.status==="observed"&&r.cover_known);
        assertExpected(before.observed,input.material);
        await view.change("publish_ready",{prior:before.observed},before.documentId,["publish_ready"]);
        const command={step:"claim_scheduled",operation:packet.operation,observed:before.observed};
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
      let r=null;
      if(mediaGated){
        const view=runner(tabId,{...input,url,scene},adapter);
        const started=Date.now();
        let last=null,rounds=0;
        for(let round=0;round<24;round++){
          rounds=round+1;
          last=await view.inspect("read",{},null);
          if(last.status==="observed"&&mediaReady(last.observed,input.material)&&last.documentId!==oldDocument){r=last;break;}
          // 与 runner.wait(afterNavigation=true) 同规则:导航中的 wrong_origin/
          // wrong_object 是中间态,继续等;账号错位立即中止,继续读无意义。
          if(last.status==="wrong_account")break;
          if(round<23)await pause(500);
        }
        if(!r){
          const stats=mediaStats(last?.observed,input.material);
          const err=new Error(last?.status==="observed"?"article_media_readback_unconfirmed":(last?.status||"article_unavailable"));
          err.evidence={status:last?.status||"unavailable",waited_ms:Date.now()-started,rounds,
            ...stats,...(last?.page_state?{page_state:last.page_state}:{})};
          throw err;
        }
      }else{
        r=await runner(tabId,{...input,url,scene},adapter)
          .wait(v=>v.status==="observed"&&v.documentId!==oldDocument,null,true);
      }
      assertExpected(r.observed,input.material,scene!=="preview",r.rendered_body);
      const command=scene==="public"?{step:"read_public",operation:packet.operation,observed:r.observed}:
        {step:"readback",operation:packet.operation,phase:scene==="preview"?"private_preview":"reopened",observed:r.observed};
      await adapter.post(command);
      return {status:scene==="public"?"public_observed":command.phase+"_observed",observed:r.observed};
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

  globalThis.YangmaoArticles=Object.freeze({protocol:"article_workbench_v1",publicIdentityRecheck:true,layoutResume:"article-inline-slot-v1",editorSnapshot:"article-editor-read-only-v1",editorSnapshotOrdered:"article-editor-order-v1",editorModelInventory:"article-editor-model-inventory-v1",editorSlotRepair:"article-editor-slot-once-v1",run});
})();
