/* Classic extension worker module. The shared worker owns task delivery and tabs. */
(() => {
  const ACCOUNT = "@ymtuanlive";
  const BASE = "https://x.com";
  const HOME = BASE + "/compose/articles";
  const EDIT = BASE + "/compose/articles/edit/";
  const POST = BASE + "/ymtuanlive/status/";
  const ID = /^[0-9]{15,20}$/;
  const SHA = /^[a-f0-9]{64}$/;
  const TOKEN = /^[a-f0-9]{48}$/;
  const ACTIONS = new Set(["create_draft", "reconcile_create", "observe_draft", "layout", "private_preview", "reopen_draft", "submit_due", "observe_public"]);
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
    if (document.readyState==="loading") return report("loading");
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
      const crop=dialogs.length===1?only(dialogs[0],'button[data-testid="applyButton"]'):null;
      const img=crop?only(dialogs[0],"img"):null;
      if (!enabled(crop)||! /^(?:Apply|应用|套用)$/i.test(label(crop)) ||
          !img?.complete||!img.naturalWidth||! /^(?:blob:https:\/\/x\.com\/|data:image\/)/.test(img.src))
        return report("crop_unconfirmed");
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
    if (!primary) return report("controls_missing");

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
      const titles=all(primary,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]')
        .filter(before).filter(el=>!all(el,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]').length);
      if (titles.length!==1) return report("article_title_unconfirmed");
      const title=clean(titles[0].innerText).trim();
      const covers=all(primary,'img[src^="https://pbs.twimg.com/media/"]').filter(before);
      if (input.scene==="preview") {
        const handle=account();
        if (handle!==input.account) return report(handle?"wrong_account":"account_unconfirmed");
        if (covers.length>1) return report("cover_ambiguous");
        return report("observed",{observed:{url:exact, account:handle,draft_id:input.draft_id,
          observed_at:new Date().toISOString(),title,blocks,cover:covers[0]?imageState(covers[0]):null,images}});
      }
      const authors=all(primary,"a[href]").filter(before).some(a=>a.href===origin+"/"+input.account.slice(1));
      const stamps=all(primary,"time[datetime]").filter(before).filter(el=>el.closest("a[href]")?.href===exact);
      if (!authors || stamps.length!==1 || !Number.isFinite(Date.parse(stamps[0].dateTime))) return report("public_identity_unconfirmed");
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
    if (!editor||!titleField) return report("editor_controls_unconfirmed",{title_found:!!titleField,body_candidates:leaves.length});
    const title=clean(typeof titleField.value==="string"?titleField.value:titleField.innerText).trim();
    const {blocks,images,anchors,rows}=snapshot(editor);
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
    const textOK=pack && title===pack.title && sameBlocks(blocks,pack.blocks);
    if (input.action==="read") return report("observed",{observed,cover_known:coverKnown,
      creation_marker:globalThis.ymtArticleCreation?.operation===input.operation&&
        globalThis.ymtArticleCreation?.home===origin+"/compose/articles",
      draft_state:title||blocks.length||cover||images.length?"existing":coverKnown?"empty":"unconfirmed"});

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

    if (["inline_focus","inline_open"].includes(input.action)) {
      const after=input.after, anchor=anchors[after-1], slot=rows[rows.indexOf(anchor)+1];
      const blank=slot&&!clean(slot.innerText).trim()&&!slot.querySelector('img,video,hr');
      if (!anchor||images.some(r=>r.after===after)) return report("inline_position_unconfirmed");
      if (input.action==="inline_focus") {
        if (dialogs.length||!focusRow(blank?slot:anchor)) return report("inline_focus_unconfirmed");
        return report(blank?"blank_slot":"enter_needed");
      }
      if (!blank) return report("inline_slot_unconfirmed");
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
        fail(r?.status==="observed"?"article_readback_unconfirmed":r?.status||"article_unavailable");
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

  function assertExpected(obs,material) {
    if(obs.title!==material.title||!equal(obs.blocks,material.blocks))fail("article_text_not_equal");
  }
  function attachProof(obs,journal) {
    const withProof=(media,saved)=>{
      if (!media||!saved||!media.loaded||media.id!==saved.id)fail("article_untracked_media");
      return {...media,source_sha:saved.source_sha};
    };
    if (!!obs.cover!==!!journal.cover||obs.images.length!==journal.images.length)fail("article_untracked_media");
    return {...obs, cover:obs.cover?withProof(obs.cover,journal.cover):null,
      images:obs.images.map((img,i)=>{
        const saved=journal.images[i];
        if(img.after!==saved.after)fail("article_inline_position_changed");
        return withProof(img,saved);
      })};
  }

  async function layout(packet,tabId,view,adapter) {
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
    const before=await view.wait(r=>r.status==="observed"&&r.cover_known);
    const doc=before.documentId;
    if(journal.pending)fail("article_layout_previous_effect_unknown");
    if(coverOnly) {
      assertExpected(before.observed,material);
      if(!material.cover||material.images.length||before.observed.images.length||before.observed.cover||journal.cover)
        fail("legacy_cover_no_longer_proven_missing");
      journal.text=true;
      await save();
    }
    if (before.observed.cover || before.observed.images.length) attachProof(before.observed,journal);
    if(!journal.text) {
      // Persist the attempt before sending to the editor. An interrupted paste
      // can only be reconciled against what the editor now visibly contains.
      journal.text=true;await save();
      await view.change("text",{},doc,["dispatched","already_matches"]);
    }
    const exactText=r=>r.status==="observed"&&r.observed.title===material.title&&equal(r.observed.blocks,material.blocks);
    let r=await view.wait(exactText,doc);
    if(material.cover&&!r.observed.cover) {
      if(journal.cover)fail("article_saved_cover_missing");
      const file=await fileFor(material.cover,adapter);
      journal.pending="cover";await save();
      await view.change("cover_file",{file,prior:r.observed},doc);
      for(let i=0;i<16;i++) {
        const crop=await view.inspect("crop_cover",{},doc);
        if(["dispatched","already_saved"].includes(crop.status))break;
        await pause(500);
      }
      r=await view.wait(v=>exactText(v)&&!!v.observed.cover?.id&&v.observed.cover.loaded,doc);
      journal.cover={id:r.observed.cover.id,source_sha:file.source_sha};journal.pending=null;await save();
    }
    for(let i=0;i<material.images.length;i++) {
      const item=material.images[i];
      if(journal.images[i])continue;
      const earlier=r.observed;
      attachProof(earlier,journal);
      const file=await fileFor(item,adapter);
      journal.pending="inline:"+item.after;await save();
      const arg={after:item.after,prior:earlier};
      const focus=await view.change("inline_focus",arg,doc,["blank_slot","enter_needed"]);
      if(focus.status==="enter_needed") {
        await guard(adapter,{tabId,url:packet.editor,operation:packet.operation,action:"native_enter"});
        if(typeof adapter.enter!=="function")fail("article_native_input_unavailable");
        await adapter.enter(tabId,doc);
        await view.change("inline_focus",arg,doc,["blank_slot"]);
      }
      await view.change("inline_open",arg,doc);
      await view.whenReady("inline_picker",arg,doc,"inline_menu_unconfirmed");
      await view.whenReady("inline_file",{...arg,file},doc,"file_input_unconfirmed");
      r=await view.wait(v=>exactText(v)&&v.observed.images.length===i+1&&
        v.observed.images[i].after===item.after&&!!v.observed.images[i].id&&v.observed.images[i].loaded,doc);
      if(!equal(r.observed.images.slice(0,i),earlier.images)||!equal(r.observed.cover,earlier.cover))
        fail("article_existing_media_changed");
      journal.images.push({after:item.after,id:r.observed.images[i].id,source_sha:file.source_sha});
      journal.pending=null;await save();
    }
    if (!!r.observed.cover!==!!material.cover||r.observed.images.length!==material.images.length) fail("article_media_incomplete");
    assertExpected(r.observed,material);
    const observed=attachProof(r.observed,journal);
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    return observed;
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
      if(typeof adapter.post!=="function")fail("article_receipt_adapter_missing");
      if(action==="create_draft")return await createDraft(packet,tabId,adapter,()=>{creationPending=true;});
      if(action==="reconcile_create")return await reconcileCreate(packet,tabId,adapter);
      if(action==="layout") return {status:"layout_observed",observed:await layout(packet,tabId,runner(tabId,input,adapter),adapter)};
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
      const r=await runner(tabId,{...input,url,scene},adapter)
        .wait(v=>v.status==="observed"&&v.documentId!==oldDocument,null,true);
      assertExpected(r.observed,input.material);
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
        intent_confirmed:intent,reason:error.message};
    } finally {
      active.delete(tabId);
      if(packet.operation)activeOperations.delete(packet.operation);
    }
  }

  globalThis.YangmaoArticles=Object.freeze({protocol:"article_workbench_v1",run});
})();
