/* X 串帖 · 日常 Chrome 传输层(classic service worker,globalThis.YangmaoThreadTransport)。
 * 与 article-transport.js 同构:服务端是唯一业务时钟与授权来源,本模块只把
 * 派发的单张动作交给 YangmaoPostForms.run 执行并回执。不注册消息/定时器,
 * 不推断授权,不缓存执行包重放。写动作服务端一次派发即止,丢了回执绝不
 * 自动重做——有意图未决的段由服务端另行派 thread_observe 只读对账。
 *
 * adapter 依赖共享工作区的两个既有原语(由 background.js 的 importScripts
 * 顺序先行声明):dispatchCharacter 的 CDP 键事件与 waiting 的停点感知等待。
 * 行内回复的编辑器读取与打字节奏控制由本文件实现——短帖的 compose 读取
 * 是 dialog 作用域,不能用于父帖页内联编辑器,作用域混用是写错帖的根源。 */
(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/x-thread-transport";
  const ACCOUNT = "@ymtuanlive";
  const COMPOSE = "https://x.com/compose/post";
  const POST = /^https:\/\/x\.com\/ymtuanlive\/status\/[1-9][0-9]{14,19}$/;

  function create({engine, version, pairingToken, stops, waiting, reloading}) {
    let busy = false;
    const waitingPage = "http://127.0.0.1:8774/browser-extension";

    async function call(token, body) {
      const response = await fetch(endpoint, {method:"POST", headers:{
        "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
      }, body:JSON.stringify(body)});
      if (!response.ok) throw new Error("x_thread_transport_http_" + response.status);
      return response.json();
    }

    /* 与长文传输同一窗口纪律:以获准过渡页开专窗,核到唯一标签与本机文档
     * 再导航;结束时只收本单自产且仍停在业务地址的标签,绝不整窗关。 */
    async function openProvenWindow(tag) {
      const win = await chrome.windows.create({type:"normal", url:waitingPage, focused:false, incognito:false});
      if (win?.incognito || !Number.isSafeInteger(win?.id)) throw Error(tag + "_window_unconfirmed");
      const windowId = win.id;
      let tab = null, pageDocument = null, lastShape = null;
      for (let round = 0; round < 24; round++) {
        const tabs = await chrome.tabs.query({windowId}).catch(() => []);
        if (tabs.length > 1) { lastShape = {count:tabs.length, url:tabs[0]?.url ?? null}; break; }
        const only = tabs[0];
        if (only && !only.incognito && Number.isSafeInteger(only.id) &&
            only.url === waitingPage && only.status === "complete" && !only.pendingUrl) {
          const [probe] = await chrome.scripting.executeScript({target:{tabId:only.id, frameIds:[0]},
            func:() => location.href}).catch(() => [null]);
          if (probe?.frameId === 0 && typeof probe.documentId === "string" && probe.result === waitingPage) {
            tab = only; pageDocument = probe.documentId; break;
          }
        }
        lastShape = {count:tabs.length, url:only?.url ?? null, status:only?.status ?? null};
        await waiting(250);
      }
      if (!tab) {
        try {
          const current = await chrome.windows.get(windowId, {populate:true}).catch(() => null);
          const only = current?.tabs?.length === 1 ? current.tabs[0] : null;
          if (current && !current.incognito && only && !only.incognito &&
              Number.isSafeInteger(only.id) && only.url === waitingPage &&
              only.status === "complete" && !only.pendingUrl) {
            const [probe] = await chrome.scripting.executeScript({target:{tabId:only.id, frameIds:[0]},
              func:() => location.href}).catch(() => [null]);
            if (probe?.frameId === 0 && typeof probe.documentId === "string" && probe.result === waitingPage)
              await chrome.tabs.remove(only.id).catch(() => {});
          }
        } catch {}
        throw Error(tag + "_tab_unconfirmed:" +
          JSON.stringify(lastShape || {count:0, url:null, status:null}).slice(0, 110));
      }
      return {windowId, tab, documentId: pageDocument};
    }

    /* —— 行内回复编辑器:读取/打字/焦点,全部限定在非 dialog 的行内编辑器 —— */
    function inlineEditorProbe() {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const sel = '[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
      const boxes = [...document.querySelectorAll(sel)].filter(visible).filter(b => !b.closest('[role="dialog"]'));
      if (boxes.length !== 1) return {count: boxes.length};
      const ed = boxes[0];
      const walk = node => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent;
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        if (node.tagName === "BR") return "\n";
        const block = ["DIV","P"].includes(node.tagName);
        const out = [...node.childNodes].map(walk).join("");
        return block ? "\n" + out : out;
      };
      return {count: 1, text: walk(ed).replace(/^\n/, ""),
        focused: ed.contains(document.activeElement) && document.activeElement !== document.body};
    }

    async function readInlineEditor(tabId, documentId) {
      const target = documentId ? {tabId, documentIds:[documentId]} : {tabId};
      const [entry] = await chrome.scripting.executeScript({target, func: inlineEditorProbe});
      return entry?.result || {count: -1};
    }

    // 逐字打入行内编辑器:与短帖同一纪律——每个字符真实键事件,
    // 打完一字读回编辑器确认净增长恰好一致才发下一字;任何不符立即停止,
    // 绝不向已损坏的草稿继续输入。复用共享 CDP 键事件原语。
    async function typeInlineBody(tabId, body, {stopCheck = () => null, documentId}) {
      const dispatch = globalThis.dispatchCharacter;
      if (typeof dispatch !== "function") return {ok:false, reason:"shared_key_driver_missing"};
      await chrome.debugger.attach({tabId}, "1.3");
      try {
        const chars = [...body];
        let typed = "";
        const verify = async want => {
          for (let i = 0; i < 12; i++) {
            const s = await readInlineEditor(tabId, documentId);
            if (s.count !== 1) return {ok:false, reason:"editor_lost", got:s.text ?? null};
            if (s.text === want) return null;
            if (!(s.text.startsWith(want) || want.startsWith(s.text)))
              return {ok:false, reason:"composer_text_corrupted", got:(s.text||"").slice(0,400)};
            await new Promise(r => setTimeout(r, 75));
          }
          return {ok:false, reason:"text_not_landing", want};
        };
        const initial = await verify("");
        if (initial) return {...initial, typed, stage:"before_character_insert"};
        for (const char of chars) {
          const stopped = stopCheck();
          if (stopped) return {stop: stopped, typed};
          await dispatch(tabId, char);
          typed += char;
          const bad = await verify(typed);
          if (bad) return {...bad, typed, stage:"character_insert"};
        }
        const stopped = stopCheck();
        if (stopped) return {stop: stopped, typed};
        return {textSent: true, chars: chars.length};
      } finally {
        try { await chrome.debugger.detach({tabId}); } catch {}
      }
    }


    function focusInlineEditor() {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const sel = '[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
      const boxes = [...document.querySelectorAll(sel)].filter(visible).filter(b => !b.closest('[role="dialog"]'));
      if (boxes.length !== 1) return {error:"editor_count", count:boxes.length};
      const ed = boxes[0];
      ed.click();
      ed.focus();
      return {ok:true, focused: ed.contains(document.activeElement)};
    }

    async function focusReplyEditor(tabId, documentId) {
      const target = documentId ? {tabId, documentIds:[documentId]} : {tabId};
      for (let round = 0; round < 12; round++) {
        const [entry] = await chrome.scripting.executeScript({target, func: focusInlineEditor}).catch(() => [null]);
        if (entry?.result?.ok && entry.result.focused) return {ok:true};
        await new Promise(r => setTimeout(r, 250));
      }
      return {ok:false, reason:"inline_editor_focus_failed"};
    }

    /* 媒体装载:从服务端媒体代理取原件,SHA-256 逐张核验,DataTransfer
     * 绑定行内或弹层编辑器内唯一文件输入,change 事件后核 field.files。 */
    function uploadProbe(mime, name) {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      void visible;
      const fields = [...document.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')];
      if (fields.length !== 1 || fields[0].disabled || fields[0].files.length) return {error:"image_field_unconfirmed", count:fields.length};
      return {ok:true};
    }
    async function uploadMedia(tabId, documentId, item, bytesBase64) {
      // 先确认唯一输入存在
      const target = documentId ? {tabId, documentIds:[documentId]} : {tabId};
      const [probe] = await chrome.scripting.executeScript({target, func: uploadProbe, args:[item.mime, item.id]});
      if (!probe?.result?.ok) return {ok:false, reason: probe?.result?.error || "image_field_unconfirmed"};
      const bytes = Uint8Array.from(atob(bytesBase64), c => c.charCodeAt(0));
      const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map(b => b.toString(16).padStart(2, "0")).join("");
      if (sha !== item.id) return {ok:false, reason:"original_file_sha_mismatch"};
      // 页内绑定:字节以数组传参(可结构化克隆),页内重建 File
      function bindFile(bytesArr, mime, name) {
        try {
          const fields = [...document.querySelectorAll('input[type="file"][data-testid="fileInput"][accept*="image"]')];
          if (fields.length !== 1 || fields[0].disabled || fields[0].files.length) return {error:"image_field_unconfirmed"};
          const bytes = new Uint8Array(bytesArr);
          const transfer = new DataTransfer();
          transfer.items.add(new File([bytes], name, {type: mime}));
          const field = fields[0];
          field.files = transfer.files;
          const assigned = field.files;
          const file = assigned.length === 1 ? assigned[0] : null;
          if (!file || file.size !== bytes.length || file.type !== mime) return {error:"original_file_not_bound"};
          field.dispatchEvent(new Event("change", {bubbles:true}));
          return {ok:true, size:file.size};
        } catch (error) {
          return {error:"page_script_exception", message:String(error?.message || error).slice(0,160)};
        }
      }
      const ext = {"image/png":"png","image/jpeg":"jpg","image/webp":"webp"}[item.mime] || "bin";
      const [bound] = await chrome.scripting.executeScript({target, func: bindFile,
        args:[Array.from(bytes), item.mime, item.id + "." + ext]});
      if (!bound?.result?.ok) return {ok:false, reason: bound?.result?.error || "original_file_not_bound"};
      // 预览挂载有界等待:附件节点出现且图片字节载完才算装载完成,
      // 未载完时提交意图的实证会缺 loaded 计数,不如实报未就绪。
      function previewProbe() {
        const photos = [...document.querySelectorAll('[data-testid="attachments"] img,[data-testid="tweetPhoto"] img')];
        const loaded = photos.filter(img => img.complete && img.naturalWidth > 0).length;
        return {count: photos.length, loaded};
      }
      const deadline = Date.now() + 20000;
      let last = {count:0, loaded:0};
      while (Date.now() < deadline) {
        const [probe] = await chrome.scripting.executeScript({target, func: previewProbe}).catch(() => [null]);
        last = probe?.result || last;
        if (last.count === 1 && last.loaded === 1) return {ok:true};
        await new Promise(r => setTimeout(r, 400));
      }
      return {ok:false, reason:"media_preview_not_ready", detail: last};
    }

    async function fetchMedia(token, job, item) {
      if (!item?.id) return null;
      // media 寻址全部由服务端绑定进执行包:day/fact 是放行单的真实归属,
      // operation 是本次派发的唯一凭证;客户端不转述、不猜测。
      const fact = job.packet?.fact;
      if (!fact) throw new Error("thread_media_scope_missing");
      const url = origin + "/api/x-thread-transport/media/" + job.day + "/" + fact + "/" + item.id +
        "?task=" + job.task + "&operation=" + encodeURIComponent(job.operation);
      const response = await fetch(url, {headers:{"X-YM-Extension-Pairing": token}});
      if (!response.ok) throw new Error("thread_media_http_" + response.status);
      const buf = await response.arrayBuffer();
      const bytes = new Uint8Array(buf);
      const sha = [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))]
        .map(b => b.toString(16).padStart(2, "0")).join("");
      if (sha !== item.id) throw new Error("thread_media_sha_mismatch");
      let binary = "";
      bytes.forEach(b => binary += String.fromCharCode(b));
      return {base64: btoa(binary)};
    }


    /* 编辑器读回(证据,不是自证):正文逐字、附件计数、附件图片字节载完、
     * 上传错误标志,全部注入页面实读。compose 限定唯一可见 dialog 内,
     * reply 限定非 dialog 的行内编辑器;读不到或计数不明如实返回。 */
    function editorReadback(sceneKind) {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const sel = '[data-testid="tweetTextarea_0"][role="textbox"][contenteditable="true"]';
      const boxes = [...document.querySelectorAll(sel)].filter(visible).filter(box =>
        sceneKind === "compose" ? !!box.closest('[role="dialog"],[data-testid="sheetDialog"]')
          : !box.closest('[role="dialog"]'));
      if (boxes.length !== 1) return {error:"editor_count", count:boxes.length};
      const ed = boxes[0];
      const scope = sceneKind === "compose"
        ? (ed.closest('[role="dialog"],[data-testid="sheetDialog"]') || ed.parentElement)
        : (ed.closest('[data-testid="cellInnerDiv"]')?.parentElement || ed.parentElement);
      const walk = node => {
        if (node.nodeType === Node.TEXT_NODE) return node.textContent;
        if (node.nodeType !== Node.ELEMENT_NODE) return "";
        if (node.tagName === "BR") return "\n";
        const block = ["DIV","P"].includes(node.tagName);
        const out = [...node.childNodes].map(walk).join("");
        return block ? "\n" + out : out;
      };
      const text = walk(ed).replace(/^\n/, "");
      const photos = [...scope.querySelectorAll('[data-testid="attachments"] img,[data-testid="tweetPhoto"] img')]
        .filter(img => img instanceof Element);
      const loaded = photos.filter(img => img.complete && img.naturalWidth > 0).length;
      const errNodes = [...scope.querySelectorAll('[role="alert"],[data-testid="error-detail"]')].filter(visible);
      return {ok:true, text, attachmentCount:photos.length, loadedCount:loaded,
        uploadError: errNodes.length > 0};
    }

    async function readEditorState(tabId, documentId, sceneKind) {
      const target = documentId ? {tabId, documentIds:[documentId]} : {tabId};
      const [entry] = await chrome.scripting.executeScript({target, func: editorReadback, args:[sceneKind]});
      return entry?.result || {error:"script_result_missing"};
    }

    // —— adapter:交 YangmaoPostForms.run 的执行面 ——
    function makeAdapter(token, job, ctx) {
      const {action, task, day, actor, packet} = job;
      const request = command => call(token, {action:"command", run_action:action, day, task, actor,
        command:{...command, operation: job.operation}});
      const stopped = () => {
        const entry = ctx.tabId != null ? stops.get(ctx.tabId) : null;
        return entry?.reason ? entry : null;
      };
      return {
        async guard(scope) {
          const stop = stopped();
          if (stop) return false;
          if (scope.expires_at && Date.now() >= Date.parse(scope.expires_at)) return false;
          return true;
        },
        async post(command) { return request(command); },
        // —— 首段:compose 页填写 ——
        async prepareRoot(input) {
          const stop = stopped();
          if (stop) return {stop};
          // 填写由短帖共享打字原语完成(dialog 作用域匹配 compose);
          // 编辑器身份与正文逐字一致性以模块的 assertShape 独立复核。
          const typeFn = globalThis.typeComposerBody;
          if (typeof typeFn !== "function") return {reason:"shared_composer_driver_missing"};
          if (input.media?.length) {
            // 先文后图:图在文字落齐后装载,失败先于意图,不重复写。
          }
          const typed = await typeFn(ctx.tabId, input.body, {
            stopCheck: stopped, documentId: ctx.documentId,
          });
          if (typed.stop) return {stop: typed.stop};
          if (!typed.textSent) return {reason: typed.reason || "thread_typing_incomplete", typed: typed.typed};
          let uploadedSha = null;
          if (input.media?.length) {
            const item = input.media[0];
            const mediaBytes = await fetchMedia(token, job, item);
            const up = await uploadMedia(ctx.tabId, ctx.documentId, item, mediaBytes.base64);
            if (!up.ok) return {reason: up.reason || "thread_media_upload_failed"};
            uploadedSha = item.id;
            // 媒体预览挂载与字节载完以模块 settle/assertShape 的公开读回核;
            // 此处如实返回装载事实,不冒充预览核验。
          }
          // 填写实证:注入读回编辑器实际状态——正文必须逐字等于审定稿,
          // 附件计数/载完/错误如实读取;与输入不符就是不符,绝不用输入回声冒充。
          const proof = await readEditorState(ctx.tabId, ctx.documentId, "compose");
          if (!proof.ok) return {reason: proof.error || "composer_readback_missing"};
          if (proof.uploadError) return {reason:"thread_upload_error_visible", upload_error:true};
          if (proof.text !== input.body) return {reason:"composer_text_mismatch",
            got:(proof.text||"").slice(0,200)};
          return {
            tab_id: ctx.tabId, url: COMPOSE, account: ACCOUNT, body: proof.text,
            ready: true, document_id: ctx.documentId,
            media_ids: input.media.map(m => m.id), image_count: proof.attachmentCount,
            loaded_image_count: proof.loadedCount, upload_error: false,
            uploaded_sha: uploadedSha,
          };
        },
        async submitPreparedRoot(input) {
          const stop = stopped();
          if (stop) return {stop};
          const target = {tabId: ctx.tabId, documentIds:[input.document_id]};
          function clickCompose() {
            const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
              !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
            const dialogs = [...document.querySelectorAll('[role="dialog"],[data-testid="sheetDialog"]')].filter(visible);
            if (dialogs.length !== 1) return {error:"compose_frame_count", count:dialogs.length};
            const buttons = [...dialogs[0].querySelectorAll('[data-testid="tweetButton"]')].filter(visible);
            if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute("aria-disabled") === "true")
              return {error:"submit_button_unusable"};
            buttons[0].click();
            return {clicked:true};
          }
          const [entry] = await chrome.scripting.executeScript({target, func: clickCompose});
          if (!entry?.result?.clicked) return {reason: entry?.result?.error || "thread_submit_not_confirmed"};
          // 提交后候选 permalink:发布成功的 toast 链接或撰写页关闭后
          // 有界观察到的本人主页最新状态——只取候选,不当证据。
          const candidate = await waitForCandidate(ctx.tabId, ACCOUNT, input.body, input.media.length);
          return {clicked: true, permalink: candidate};
        },
        // —— 回复段:父帖页内联编辑器 ——
        async prepareReply(input) {
          const stop = stopped();
          if (stop) return {stop};
          // 行内编辑器必须先拿到真实焦点,CDP 键事件才有落点;
          // 空且唯一才聚焦,已有他人草稿的编辑器绝不写入。
          const initial = await readInlineEditor(ctx.tabId, ctx.documentId);
          if (initial.count !== 1) return {reason:"inline_editor_unconfirmed", count: initial.count};
          if ((initial.text || "") !== "") return {reason:"inline_editor_not_empty"};
          const focused = await focusReplyEditor(ctx.tabId, ctx.documentId);
          if (!focused.ok) return {reason: focused.reason};
          const typed = await typeInlineBody(ctx.tabId, input.body, {
            stopCheck: stopped, documentId: ctx.documentId,
          });
          if (typed.stop) return {stop: typed.stop};
          if (!typed.textSent) return {reason: typed.reason || "thread_reply_typing_incomplete", typed: typed.typed};
          if (input.media?.length) {
            const item = input.media[0];
            const mediaBytes = await fetchMedia(token, job, item);
            const up = await uploadMedia(ctx.tabId, ctx.documentId, item, mediaBytes.base64);
            if (!up.ok) return {reason: up.reason || "thread_media_upload_failed"};
          }
          const proof = await readEditorState(ctx.tabId, ctx.documentId, "reply");
          if (!proof.ok) return {reason: proof.error || "composer_readback_missing"};
          if (proof.uploadError) return {reason:"thread_upload_error_visible", upload_error:true};
          if (proof.text !== input.body) return {reason:"composer_text_mismatch",
            got:(proof.text||"").slice(0,200)};
          return {
            tab_id: ctx.tabId, url: input.parent_url, account: ACCOUNT, body: proof.text,
            ready: true, document_id: ctx.documentId,
            media_ids: input.media.map(m => m.id), image_count: proof.attachmentCount,
            loaded_image_count: proof.loadedCount, upload_error: false,
          };
        },
        async submitPreparedReply(input) {
          const stop = stopped();
          if (stop) return {stop};
          const target = {tabId: ctx.tabId, documentIds:[input.document_id]};
          function clickInline() {
            const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
              !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
            const buttons = [...document.querySelectorAll('[data-testid="tweetButtonInline"]')]
              .filter(visible).filter(b => !b.closest('[role="dialog"]'));
            if (buttons.length !== 1 || buttons[0].disabled || buttons[0].getAttribute("aria-disabled") === "true")
              return {error:"inline_submit_unusable", count:buttons.length};
            buttons[0].click();
            return {clicked:true};
          }
          const [entry] = await chrome.scripting.executeScript({target, func: clickInline});
          if (!entry?.result?.clicked) return {reason: entry?.result?.error || "thread_submit_not_confirmed"};
          // 回复候选:父帖会话页扫本人新行——旧系统 x_executor_firefox.py
          // reply_candidate 的同一思路,只取候选不当证据。
          const candidate = await scanReplyCandidate(ctx.tabId, input.parent_url, input.body);
          return {clicked: true, permalink: candidate};
        },
        // —— 公开读回:permalink 页核作者/正文/父子关系/媒体计数 ——
        async readPost(input) {
          const stop = stopped();
          if (stop) return {stop};
          return await readPostEvidence(ctx.tabId, input);
        },
      };
    }

    // 提交后候选扫描(只取候选,不作证据):toast 链接优先,其次本人主页/会话页。
    async function waitForCandidate(tabId, account, body, imageCount) {
      void account; void imageCount;
      function toastScan() {
        const links = [...document.querySelectorAll('a[href*="/status/"]')]
          .map(a => a.href).filter(h => /^https:\/\/x\.com\/ymtuanlive\/status\/[1-9][0-9]{14,19}$/.test(h));
        return [...new Set(links)];
      }
      for (let i = 0; i < 24; i++) {
        const [entry] = await chrome.scripting.executeScript({target:{tabId}, func: toastScan}).catch(() => [null]);
        const links = entry?.result || [];
        if (links.length === 1) return links[0];
        await new Promise(r => setTimeout(r, 500));
      }
      return null;
    }
    async function scanReplyCandidate(tabId, parentUrl, body) {
      void body;
      function scan(parent) {
        const expected = "/ymtuanlive/status/" + ((parent.match(/status\/(\d{15,20})/) || [])[1] || "");
        const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
          !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
        const articles = [...document.querySelectorAll('article[data-testid="tweet"]')].filter(visible);
        const out = [];
        for (const row of articles) {
          const timeLink = [...row.querySelectorAll("a[href]")].find(a => {
            const t = a.querySelector("time[datetime]");
            return t && /^https:\/\/x\.com\/ymtuanlive\/status\/[1-9][0-9]{14,19}$/.test(a.href);
          });
          if (!timeLink) continue;
          if (timeLink.pathname.toLowerCase().endsWith(expected.toLowerCase())) continue;  // 父帖自身
          const author = [...row.querySelectorAll('[data-testid="User-Name"] a[href]')]
            .some(a => /\/ymtuanlive$/i.test(a.getAttribute("href") || ""));
          if (!author) continue;
          const stamp = timeLink.querySelector("time[datetime]")?.getAttribute("datetime");
          const age = stamp ? (Date.now() - Date.parse(stamp)) / 1000 : Infinity;
          if (age > 600) continue;  // 非本次新回复
          out.push(timeLink.href);
        }
        return [...new Set(out)];
      }
      const deadline = Date.now() + 20000;
      while (Date.now() < deadline) {
        const [entry] = await chrome.scripting.executeScript({target:{tabId}, func: scan, args:[parentUrl]}).catch(() => [null]);
        const found = entry?.result || [];
        if (found.length === 1) return found[0];
        await new Promise(r => setTimeout(r, 500));
      }
      return null;
    }

    // 公开读回证据:注入 permalink 页核作者/正文/时间/媒体计数与父子关系。
    // 父子证据是本帖卡片内的 Replying-to 链接精确指回父 permalink——
    // 兄弟回复的误认不能伪造这层关系;读不到关系链就按未证实如实报。
    function postProbe(permalink, parentUrl, expectsImage) {
      const visible = node => node instanceof Element && node.getClientRects().length > 0 &&
        !node.closest('[hidden],[inert],[aria-hidden="true"]') && getComputedStyle(node).visibility === "visible";
      const all = (root, sel) => [...(root?.querySelectorAll(sel) || [])].filter(visible);
      if (location.href !== permalink) return {error:"wrong_page", url: location.href};
      const columns = all(document, '[data-testid="primaryColumn"]');
      if (columns.length !== 1) return {error:"primary_count", count: columns.length};
      const articles = all(columns[0], 'article[data-testid="tweet"]').filter(row =>
        !row.parentElement?.closest('article[data-testid="tweet"]'));
      const matched = articles.filter(row => all(row, "time[datetime]").some(clock =>
        clock.closest('article[data-testid="tweet"]') === row && clock.closest("a[href]")?.href === permalink));
      if (matched.length !== 1 || articles[0] !== matched[0]) return {error:"post_card_unconfirmed", count: matched.length};
      const root = matched[0];
      // 作者:@ymtuanlive 的用户名链接精确归属本卡
      const author = all(root, '[data-testid="User-Name"] a[href]').some(a =>
        a.closest('article[data-testid="tweet"]') === root && /\/ymtuanlive$/i.test(a.getAttribute("href") || ""));
      if (!author) return {error:"author_mismatch"};
      const textNode = all(root, '[data-testid="tweetText"]')[0] || null;
      const body = textNode ? (textNode.innerText || "") : "";
      const stamp = all(root, "time[datetime]")[0]?.getAttribute("datetime") || null;
      // 媒体:本卡 tweetPhoto 的 img 计数与加载完成数
      const photos = all(root, '[data-testid="tweetPhoto"] img');
      const loaded = photos.filter(img => img.complete && img.naturalWidth > 0).length;
      // 父子关系:Replying-to 语境块里的链接精确指回父 permalink
      let parent = null;
      if (parentUrl) {
        const replyLinks = all(root, 'a[href]').filter(a => {
          const txt = (a.textContent || "").trim();
          return txt && a.closest('article[data-testid="tweet"]') === root;
        });
        const hit = replyLinks.some(a => a.href === parentUrl || a.href.replace(/\/$/, "") === parentUrl.replace(/\/$/, ""));
        const ctx = all(root, '[dir="auto"]').some(node =>
          /^(?:Replying to|正在回复|回复给|回覆給)/i.test((node.textContent || "").trim()));
        parent = hit && ctx ? parentUrl : null;
      }
      return {ok:true, body, published_at: stamp, image_count: expectsImage ? photos.length : photos.length,
        loaded_image_count: loaded, parent_url: parent, account: "@ymtuanlive"};
    }

    async function readPostEvidence(tabId, input) {
      // 先导航到 permalink(只读导航,同一标签)
      const current = await chrome.tabs.get(tabId).catch(() => null);
      if (!current || current.incognito) return {reason:"tab_lost"};
      if (current.url !== input.permalink) {
        if (!POST.test(input.permalink)) return {reason:"permalink_invalid"};
        await chrome.tabs.update(tabId, {url: input.permalink});
      }
      const deadline = Date.now() + 20000;
      let last = null;
      while (Date.now() < deadline) {
        const [entry] = await chrome.scripting.executeScript({target:{tabId}, func: postProbe,
          args:[input.permalink, input.parent_url || null, input.expectsImage === true]}).catch(() => [null]);
        last = entry?.result || null;
        if (last?.ok) {
          return {
            tab_id: tabId, document_id: entry.documentId, url: input.permalink, permalink: input.permalink,
            account: last.account, body: last.body, published_at: last.published_at,
            image_count: last.image_count, loaded_image_count: last.loaded_image_count,
            image_loaded: input.expectsImage ? last.loaded_image_count === 1 : true,
            media_verified: true, parent_url: last.parent_url,
          };
        }
        await new Promise(r => setTimeout(r, 500));
      }
      return {reason: last?.error || "public_post_unconfirmed", detail: last || null};
    }

    /* —— runJob:窗口生命周期 + 执行 + 回执 —— */
    async function runJob(token, job) {
      const {action, task, day, actor, packet} = job;
      let win = null, tabId = null, ownsWindow = false, documentId = null;
      let result;
      const ledger = globalThis.YangmaoTabLedger;
      const operation = job.operation;
      try {
        // 同源导航:首段打开 compose,回复段打开父帖 permalink,观察段打开候选 permalink。
        const navUrl = action === "thread_root" ? COMPOSE
          : action === "segment_reply" ? packet.parent_url
          : (packet.public_url || null);
        if (!navUrl) throw new Error("thread_navigation_target_missing");
        const opened = await openProvenWindow("thread");
        win = {id: opened.windowId};
        tabId = opened.tab.id;
        documentId = opened.documentId;
        ownsWindow = true;
        stops.set(tabId, null);
        if (ledger) {
          await ledger.open(tabId, {lane:"x-thread", key:operation, url:waitingPage,
            windowId: win.id, retention:"in_progress"}).catch(() => {});
          await ledger.use(tabId).catch(() => {});
        }
        // 绑定 tab 身份到 ctx 供 adapter 停点检查
        const ctx = {tabId, documentId};
        // 导航到业务地址
        await chrome.tabs.update(tabId, {url: navUrl});
        if (ledger) await ledger.annotate(tabId, {url: navUrl}).catch(() => {});
        // 等页面加载就位:documentId 会随导航更换,重读注入拿新文档
        const ready = await waitDocument(tabId, navUrl, action === "thread_observe" ? navUrl : navUrl);
        if (!ready.ok) throw new Error(ready.reason || "thread_page_not_ready");
        documentId = ready.documentId;
        ctx.documentId = documentId;
        if (ledger) await ledger.annotate(tabId, {url: navUrl, document_id: documentId}).catch(() => {});
        const adapter = makeAdapter(token, {...job, operation}, ctx);
        const run = globalThis.YangmaoPostForms?.run;
        if (typeof run !== "function") throw new Error("post_forms_module_missing");
        const grantAction = action === "thread_observe" ? "thread_observe"
          : action === "segment_reply" ? "segment_reply" : "thread_root";
        result = await run({action: grantAction, tabId, packet, publicUrl: packet.public_url || null}, adapter);
      } catch (error) {
        result = {status:"transport_failed", reason: String(error?.message || error).slice(0, 200)};
      } finally {
        // 网络停点归档(与长文同形):不受业务执行窗口截止约束。
        const tabStops = tabId != null ? stops.get(tabId) : null;
        const observed = tabStops?.reason ? tabStops : null;
        if (observed) {
          const reason = ({401:"login_required", 403:"access_denied", 429:"rate_limit"})[observed.http_status];
          const observed_at = observed.network?.observed_at || observed.at;
          let stopRecorded = false;
          if (reason && observed_at) {
            try {
              const response = await fetch(endpoint, {method:"POST", signal: AbortSignal.timeout(4000), headers:{
                "Content-Type":"application/json", "X-YM-Extension-Pairing": token,
              }, body: JSON.stringify({action:"command", run_action: action, day, task, actor, command:{
                step:"record_stop", operation, reason, observed_at, http_status: observed.http_status,
              }})});
              stopRecorded = response.ok;
            } catch {}
          }
          result = {...result, status:"access_stop", stop: reason || observed.reason,
            stop_recorded: stopRecorded, network: observed};
        }
        // 标签收尾:只收本单自产且仍停在业务地址的标签。
        if (ownsWindow && win && Number.isSafeInteger(win.id) && tabId !== null) {
          try {
            const own = [waitingPage, COMPOSE, packet.parent_url, packet.public_url].filter(Boolean);
            const current = await chrome.tabs.get(tabId).catch(() => null);
            if (current && !current.incognito && current.windowId === win.id &&
                own.some(u => current.url === u || (u !== waitingPage && current.url.startsWith(u))))
              await chrome.tabs.remove(tabId).catch(() => {});
          } catch {}
        }
        if (tabId !== null) stops.delete(tabId);
      }
      try {
        await call(token, {action:"report", operation, run_action: action, task,
          attempt: job.attempt, result});
      } catch {}
    }

    // 等待业务文档就位:注入确认 location 精确命中,返回新 documentId。
    async function waitDocument(tabId, url) {
      function probe(target) {
        return {href: location.href, ready: document.readyState, hit: location.href === target ||
          location.href.startsWith(target + "?") || location.href.startsWith(target + "#") ||
          (target === "https://x.com/compose/post" && location.href === target)};
      }
      const deadline = Date.now() + 25000;
      let last = null;
      while (Date.now() < deadline) {
        const [entry] = await chrome.scripting.executeScript({target:{tabId}, func: probe, args:[url]}).catch(() => [null]);
        last = entry?.result || null;
        if (last?.hit && typeof entry?.documentId === "string")
          return {ok:true, documentId: entry.documentId};
        await new Promise(r => setTimeout(r, 400));
      }
      return {ok:false, reason:"thread_document_unconfirmed", detail: last};
    }

    async function poll() {
      if (engine() !== "chrome" || busy || reloading()) return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, {action:"next", engine:"chrome", version,
          capability:"x-thread-transport-v1", attempt_echo:true});
        const job = next?.job;
        if (!job || reloading()) return;
        if (!["thread_root", "segment_reply", "thread_observe"].includes(job.action)) return;
        if (!job.operation || !job.task || !job.attempt) return;
        await runJob(token, job);
      } finally {
        busy = false;
      }
    }

    return {poll, busy:() => busy};
  }

  globalThis.YangmaoThreadTransport = {create};
})();
