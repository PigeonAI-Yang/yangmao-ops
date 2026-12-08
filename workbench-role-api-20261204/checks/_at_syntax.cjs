// X 长文 · 日常 Chrome 传输层（classic service worker，globalThis.YangmaoArticleTransport）。
// 与 x-list-transport.js 同构：服务端是唯一业务时钟与授权来源，本模块只把
// 派发的单张动作交给 YangmaoArticles.run 执行并回执。模块不注册消息/定时器,
// 不推断授权,不缓存执行包重放。写动作（layout/submit_due）服务端一次派发
// 即止,本模块丢了回执绝不自动重做。
(() => {
  const origin = "http://127.0.0.1:8774";
  const endpoint = origin + "/api/article-transport";
  const mediaEndpoint = origin + "/api/article-transport/media/";

  function create({engine, version, pairingToken, stops, waiting, reloading}) {
    let busy = false;

    async function call(token, body) {
      const response = await fetch(endpoint, {method:"POST", headers:{
        "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
      }, body:JSON.stringify(body)});
      if (!response.ok) throw new Error("article_transport_http_" + response.status);
      return response.json();
    }

    async function readLegacy(token, job) {
      const {task,day,actor,action,packet}=job;
      if (!Number.isSafeInteger(task)||!day||!actor||packet?.execution!=="legacy_read_only"||
          !/^[a-f0-9]{48}$/.test(packet.operation)||!/^\d{15,20}$/.test(packet.draft_id)||
          packet.account!=="@ymtuanlive"||packet.editor!=="https://x.com/compose/articles/edit/"+packet.draft_id) return;
      const ledger=globalThis.YangmaoTabLedger, deadline=Date.parse(packet.expires_at);
      const request=command=>call(token,{action:"command",run_action:action,day,task,actor,command:{
        ...command,operation:packet.operation}});
      const check=async()=>{
        if(!Number.isFinite(deadline)||Date.now()>=deadline)throw Error("legacy_readback_expired");
        const {packet:current}=await request({step:"check_legacy_readback"});
        if(current?.execution!=="legacy_read_only"||current.operation!==packet.operation||
           current.editor!==packet.editor||current.revision!==packet.revision||current.fingerprint!==packet.fingerprint)
          throw Error("legacy_readback_changed");
      };
      const belongs=check=>check?.mine&&check.entry.lane==="x-article"&&
        check.entry.key===packet.operation&&check.entry.window_id===windowId;
      // 获准过渡页提升到函数级:finally 的孤儿回收也要用它——在 try 内声明
      // 会让 finally 读它时 ReferenceError 并被 catch 吞掉,回收静默失效。
      const waitingPage="http://127.0.0.1:8774/browser-extension";
      let tabId=null,windowId=null,documentId=null,tracking=false;
      let result={status:"not_completed",reason:"legacy_readback_not_started"};
      try {
        await check();
        if(!ledger)throw Error("legacy_readback_tab_ledger_unavailable");
        // 获准过渡页:与名单已验通道同一本机页面,在扩展 host 权限内,
        // url 全程可见——不可见即非本页,绝不用 url undefined 当空白证据。
        const win=await chrome.windows.create({type:"normal",url:waitingPage,focused:false,incognito:false});
        if(win?.incognito||!Number.isSafeInteger(win?.id))throw Error("legacy_readback_window_unconfirmed");
        windowId=win.id;
        // 原页身份认定:等唯一原标签在精确地址 complete,并注入同一文档核到
        // 该地址与 documentId。在此之前本标签什么都不是——不导航、不登记、
        // 不关窗。多标签共存或超时不能证明归属时,中止并保持窗口原状。
        let tab=null,pageDocument=null,lastShape=null;
        for(let round=0;round<24;round++) {
          const tabs=await chrome.tabs.query({windowId}).catch(()=>[]);
          if(tabs.length>1){lastShape={count:tabs.length,url:tabs[0]?.url??null};break;}
          const only=tabs[0];
          if(only&&!only.incognito&&Number.isSafeInteger(only.id)&&
             only.url===waitingPage&&only.status==="complete"&&!only.pendingUrl){
            const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
              func:()=>location.href}).catch(()=>[null]);
            if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage){
              tab=only;pageDocument=probe.documentId;break;
            }
          }
          lastShape={count:tabs.length,url:only?.url??null,status:only?.status??null};
          await waiting(250);
        }
        if(!tab)throw Error("legacy_readback_tab_unconfirmed:"+
          JSON.stringify(lastShape||{count:0,url:null,status:null}).slice(0,110));
        tabId=tab.id;
        await ledger.open(tabId,{lane:"x-article",key:packet.operation,url:waitingPage,windowId,
          documentId:pageDocument,retention:"in_progress"});
        await ledger.use(tabId);
        tracking=true;
        stops.set(tabId,null);
        await check();
        const before=await ledger.verifyMine(tabId);
        if(!belongs(before)||before.entry.document_id!==pageDocument||before.tab.pendingUrl||
           stops.get(tabId)?.reason)
          throw Error("legacy_readback_tab_changed");
        await chrome.tabs.update(tabId,{url:packet.editor});
        const until=Math.min(deadline,Date.now()+25000);
        while(Date.now()<until) {
          if(stops.get(tabId)?.reason)throw Error("legacy_readback_access_stop");
          const live=await chrome.tabs.get(tabId);
          if(live.incognito||live.windowId!==windowId)throw Error("legacy_readback_tab_changed");
          if(live.url===packet.editor&&live.status==="complete"&&!live.pendingUrl){
            const [snapshot]=await chrome.scripting.executeScript({target:{tabId,frameIds:[0]},
              func:()=>location.href});
            if(snapshot?.frameId!==0||typeof snapshot.documentId!=="string"||snapshot.result!==packet.editor)
              throw Error("legacy_readback_document_unconfirmed");
            documentId=snapshot.documentId;
            await ledger.annotate(tabId,{url:packet.editor,document_id:documentId});
            break;
          }
          await waiting(350);
        }
        if(!documentId)throw Error("legacy_readback_navigation_incomplete");
        await check();
        const guard=async(scope)=>{
          if(Date.now()>=deadline||scope.tabId!==tabId||scope.url!==packet.editor||scope.action!=="read"||
             stops.get(tabId)?.reason)return false;
          const current=await ledger.verifyMine(tabId);
          return Boolean(belongs(current)&&current.entry.url===packet.editor&&
            current.entry.document_id===documentId&&!current.tab.pendingUrl);
        };
        const report=await globalThis.YangmaoArticles.run(
          {action:"observe_draft",tabId,documentId,packet},{guard,post:command=>{
            if(command.step!=="record_stop")throw Error("legacy_readback_is_read_only");
            return request(command);
          }});
        if(report?.status!=="observed") {
          result=report||result;
          return;
        }
        if(!await guard({action:"read",tabId,url:packet.editor}))throw Error("legacy_readback_document_changed");
        const media=(item)=>({...item,id:typeof item.id==="string"?item.id:""});
        const observed={...report.observed,cover:report.observed.cover?media(report.observed.cover):null,
          images:report.observed.images.map(media)};
        const receipt=await request({step:"finish_legacy_readback",observed,cover_known:report.cover_known===true});
        result={status:receipt.submission?.status||"not_verified",bound:receipt.submission?.draft_id===packet.draft_id};
      } catch(error) {
        result={status:"not_completed",reason:String(error?.message||error).slice(0,160)};
      } finally {
        const stop=tabId===null?null:stops.get(tabId);
        if(stop?.reason) {
          const reason=({401:"login_required",403:"access_denied",429:"rate_limit"})[stop.http_status];
          let recorded=false;
          if(reason&&stop.network?.observed_at){
            try{await request({step:"record_stop",reason,observed_at:stop.network.observed_at,http_status:stop.http_status});
              recorded=true;}catch{}
          }
          result={status:"access_stop",stop:reason||stop.reason,stop_recorded:recorded};
        }
        if(tracking){
          try{
            await ledger.release(tabId);
            if(belongs(await ledger.verifyMine(tabId))){
              if(result.bound&&!stop?.reason&&documentId){
                const closed=await ledger.closeOwned(tabId);
                if(!closed?.closed&&belongs(await ledger.verifyMine(tabId)))
                  await ledger.retain(tabId,closed?.reason||"legacy_readback_close_unconfirmed");
              }else await ledger.retain(tabId,result.stop||result.reason||"legacy_readback_unconfirmed");
            }
          }catch{}
        }
        // 登记前失败的窗口:只有「唯一标签精确停在过渡页、已加载完成、且注入
        // 同一文档核到同一本机地址」才证明这个标签还是本单未使用的自产物,
        // 此时只收这一张标签,不动窗口——窗口里后续可能已有操作者内容。
        // pendingUrl 不作证据:仅凭 pending/url 文本尤其正导航外站时不能证明
        // 同一本机文档。url 不可见、探测失败、已离开、多标签或归属不明,
        // 一律原样保留;不可见不是空白证据,也不关整窗。
        if(!tracking&&windowId!==null){
          try{
            const current=await chrome.windows.get(windowId,{populate:true}).catch(()=>null);
            const only=current?.tabs?.length===1?current.tabs[0]:null;
            if(current&&!current.incognito&&only&&!only.incognito&&
               Number.isSafeInteger(only.id)&&only.url===waitingPage&&
               only.status==="complete"&&!only.pendingUrl){
              const [probe]=await chrome.scripting.executeScript({target:{tabId:only.id,frameIds:[0]},
                func:()=>location.href}).catch(()=>[null]);
              if(probe?.frameId===0&&typeof probe.documentId==="string"&&probe.result===waitingPage)
                await chrome.tabs.remove(only.id).catch(()=>{});
            }
          }catch{}
        }
        if(tabId!==null)stops.delete(tabId);
        try{await call(token,{action:"report",operation:packet.operation,run_action:action,task,result});}catch{}
      }
    }

    // 一次性受控 Enter:只在已定位的原稿图位、同一文档时插入一个普通换行。
    async function enter(tabId, documentId, editorUrl, stopped) {
      if (!documentId || stopped()) throw new Error("article_native_input_document_unconfirmed");
      await chrome.debugger.attach({tabId}, "1.3");
      try {
        const [scope] = await chrome.scripting.executeScript({target:{tabId,documentIds:[documentId]},func:(url)=>{
          const focus = document.activeElement, selection = getSelection();
          return location.href === url && focus?.isContentEditable && selection?.rangeCount === 1 &&
            selection.isCollapsed && focus.contains(selection.anchorNode);
        },args:[editorUrl]});
        if (scope?.documentId !== documentId || scope.result !== true || stopped()) {
          throw new Error("article_native_input_document_unconfirmed");
        }
        await chrome.debugger.sendCommand({tabId}, "Input.dispatchKeyEvent",
          {type:"keyDown", key:"Enter", code:"Enter", windowsVirtualKeyCode:13,
           nativeVirtualKeyCode:13, text:"\r", modifiers:0});
        await chrome.debugger.sendCommand({tabId}, "Input.dispatchKeyEvent",
          {type:"keyUp", key:"Enter", code:"Enter", windowsVirtualKeyCode:13,
           nativeVirtualKeyCode:13, modifiers:0});
        return {dispatched:true};
      } finally {
        try { await chrome.debugger.detach({tabId}); } catch {}
      }
    }

    async function runJob(token, job) {
      const {task, day, actor, action, packet, public_url} = job;
      if (!Number.isSafeInteger(task) || !day || !actor || !packet?.operation) return;
      const creating = action === "create_draft";
      const reconciling = action === "reconcile_create";
      const creation = creating || reconciling;
      const home = "https://x.com/compose/articles";
      if (creation && packet.home !== home) return;
      const deadline = Date.parse(packet.expires_at || "") || (Date.now() + 30 * 60000);
      // 链式动作没有 expires_at（不是时钟件），给传输层自己的最长执行保险：
      // 单动作 30 分钟,超时即弃,结果未知如实上报。写动作服务端不重派。
      const hardDeadline = Number.isFinite(Date.parse(packet.expires_at || "")) ? deadline : Date.now() + 30 * 60000;
      let win = null, tabId = null, ownsWindow = false;
      let result = {status:"not_completed", reason:"transport_not_started"};
      const assertTime = () => {
        if (Date.now() >= hardDeadline) throw new Error("article_transport_window_closed");
      };
      const networkStop = () => {
        const entry = tabId == null ? null : stops.get(tabId);
        return entry?.reason ? entry : null;
      };
      try {
        if (reconciling) {
          const original = packet.baseline?.tab_id;
          if (!Number.isSafeInteger(original)) throw new Error("article_creation_original_tab_required");
          const tab = await chrome.tabs.get(original);
          if (!tab || tab.incognito || !Number.isSafeInteger(tab.windowId) || tab.id !== original) {
            throw new Error("article_creation_original_tab_required");
          }
          tabId = original;
          win = {id:tab.windowId};
          if (stops.get(tabId)?.reason) throw new Error("article_access_stop_network");
        } else {
          const created = await chrome.windows.create({type:"normal", url:"about:blank", focused:false, incognito:false});
          if (!created || created.incognito || !Number.isSafeInteger(created.id)) throw new Error("normal_chrome_window_unavailable");
          win = created;
          ownsWindow = true;
          const [tab, ...other] = await chrome.tabs.query({windowId:win.id});
          if (other.length || !tab?.active || tab.incognito || !Number.isSafeInteger(tab.id)) {
            throw new Error("article_transport_tab_unavailable");
          }
          tabId = tab.id;
        }
        stops.set(tabId, null);

        async function guard(scope) {
          assertTime();
          if (!scope || scope.tabId !== tabId) return false;
          if (networkStop()) return false;
          try {
            const current = await chrome.tabs.get(tabId);
            if (current.incognito || current.windowId !== win.id) return false;
            if (creation) {
              const seenEditor = /^https:\/\/x\.com\/compose\/articles\/edit\/\d{8,32}$/;
              return (scope.url === home || seenEditor.test(scope.url)) &&
                (current.url === home || (creating && current.url === "about:blank") || seenEditor.test(current.url));
            }
            // 动作生命周期内允许 editor/preview/public 之间的既定导航,
            // 不许落到其它对象。URL 核对由模块自己的 wrong_object 精确判定。
            const own = [packet.editor, packet.editor + "/preview", public_url].filter(Boolean);
            if (current.url && current.url !== "about:blank" && !own.some(u => current.url === u || current.url.startsWith(u + "?") || current.url.startsWith(u + "#"))) {
              // observe_draft 阶段之外,read 动作允许中间加载态;导航中 pendingUrl 算本对象
              const pendingOk = current.pendingUrl && own.some(u => current.pendingUrl === u || current.pendingUrl.startsWith(u + "?"));
              if (!pendingOk) return false;
            }
          } catch { return false; }
          // 发布类动作前核稿件当前审定版与最后时限:版本翻版或过期立即停止,
          // 服务端 claim_scheduled 还会原子复核,这里是传输层的提前停手。
          // 装版写相位与发布写相位同名单:文字、封面、正文图、原生换行。
          if (["text","cover_file","crop_cover","inline_open","inline_picker","inline_file","native_enter",
               "publish","publish_ready","publish_confirm","publish_outcome"].includes(scope.action)) {
            if (scope.expires_at && Date.now() >= Date.parse(scope.expires_at)) return false;
            try {
              const reply = await post({step:"inspect", operation:packet.operation});
              const rp = reply?.packet;
              if (!rp || rp.revision !== packet.revision || rp.fingerprint !== packet.fingerprint) return false;
            } catch { return false; }
          }
          return true;
        }

        async function post(command) {
          assertTime();
          const response = await fetch(endpoint, {method:"POST", headers:{
            "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
          }, body:JSON.stringify({action:"command", run_action:action, day, task, actor, command})});
          // 只有 HTTP 成功才返回后端 JSON;409/拒绝不推断含义,原样抛错,
          // 由模块把 unknown 保持为待核。
          if (!response.ok) throw new Error("article_workbench_refused_" + response.status);
          return response.json();
        }

        async function navigate(id, url, opts = {}) {
          assertTime();
          if (id !== tabId) throw new Error("article_transport_tab_changed");
          const allowed = creation ? (creating ? [home] : []) : [packet.editor, packet.editor + "/preview", public_url].filter(Boolean);
          if (!allowed.includes(url)) throw new Error("article_transport_navigation_refused");
          const before = await chrome.tabs.get(id);
          const needReload = opts.reloadIfSame || before.url !== url;
          if (networkStop()) throw new Error("article_access_stop_network");
          if (needReload) await chrome.tabs.update(id, {url});
          const until = Math.min(hardDeadline, Date.now() + 25000);
          while (Date.now() < until) {
            if (networkStop()) throw new Error("article_access_stop_network");
            const current = await chrome.tabs.get(id);
            if (current.incognito || current.windowId !== win.id) throw new Error("article_transport_tab_changed");
            if (current.status === "complete" && current.url === url && (!current.pendingUrl || current.pendingUrl === current.url)) {
              return;
            }
            await waiting(350);
          }
          throw new Error("article_transport_navigation_incomplete");
        }

        async function media(href) {
          assertTime();
          // href 形状 /api/days/:day/media/:fact/:id,换成配对窄口。
          const match = /^\/api\/days\/(\d{4}-\d{2}-\d{2})\/media\/([^/]+)\/([a-f0-9]{64})$/.exec(href || "");
          if (!match || match[1] !== day || action !== "layout") throw new Error("article_media_address_invalid");
          const scope = new URLSearchParams({task:String(task),operation:packet.operation});
          const response = await fetch(mediaEndpoint + match[1] + "/" + match[2] + "/" + match[3] + "?" + scope,
            {headers:{"X-YM-Extension-Pairing":token}});
          if (!response.ok) throw new Error("article_media_unavailable_" + response.status);
          return response.arrayBuffer();
        }

        // 模块的动作要从正确对象开始:reopen 需要原编辑器已在标签上,
        // 其余写/读动作从原编辑地址起步。导航本身由适配层确认账号。
        if (creation || action === "observe_public") {
          // observe_public 由模块自己 navigate,不需要预导航。
        } else {
          const startUrl = action === "reopen_draft" ? packet.editor + "/preview" : packet.editor;
          await navigate(tabId, startUrl);
          // 账号核对:首页 identity 只适用于 /home;编辑页的身份与停点由
          // 模块 page() 自己在 read 相位判定。这里只核对主文档级网络停点。
          if (networkStop()) throw new Error("article_access_stop_network");
        }

        const grant = {action, tabId, packet, publicUrl: public_url};
        result = await globalThis.YangmaoArticles.run(grant,
          {guard, post, navigate, media, enter:async(id,documentId)=>{
            if (action !== "layout" || id !== tabId || !await guard({tabId,action:"native_enter"})) {
              throw new Error("article_native_input_document_unconfirmed");
            }
            return enter(tabId, documentId, packet.editor, ()=>Boolean(networkStop())||Date.now()>=hardDeadline);
          }});
      } catch (error) {
        result = {status:"transport_failed", reason:String(error?.message || error).slice(0, 200)};
      } finally {
        const observed = networkStop();
        if (observed) {
          const reason = ({401:"login_required", 403:"access_denied", 429:"rate_limit"})[observed.http_status];
          const observed_at = observed.network?.observed_at;
          let stopRecorded = false;
          if (reason && observed_at) {
            try {
              // 访问停点已经发生；归档它不受同一业务执行窗口截止约束。
              const response = await fetch(endpoint, {method:"POST", signal:AbortSignal.timeout(4000), headers:{
                "Content-Type":"application/json", "X-YM-Extension-Pairing":token,
              }, body:JSON.stringify({action:"command", run_action:action, day, task, actor, command:{
                step:"record_stop", operation:packet.operation, reason, observed_at, http_status:observed.http_status,
              }})});
              stopRecorded = response.ok;
            } catch {}
          }
          result = {...result, status:"access_stop", stop:reason || observed.reason,
            stop_recorded:stopRecorded, network:observed};
        }
        // 无论成败,回执后关闭本动作专窗：草稿在云端,关闭不丢内容;
        // 窗口不跨动作复用,每次都重新证明到达正确对象。
        if (ownsWindow && win && Number.isSafeInteger(win.id) && (!creating || result.status === "draft_bound")) {
          try { await chrome.windows.remove(win.id); } catch {}
        }
        if (tabId !== null) stops.delete(tabId);
      }
      // 回执是传输义务,失败也只能下次再报——服务端写动作不重派,
      // 未回的结果就是未知,不自动重做。
      try {
        await call(token, {action:"report", operation:packet.operation, run_action:action, task, result});
      } catch {}
    }

    async function poll() {
      if (engine() !== "chrome" || busy || reloading()) return;
      busy = true;
      try {
        const token = await pairingToken();
        if (!token) return;
        const next = await call(token, {action:"next",engine:"chrome",version,capability:"article-transport-v1",legacy_readback:true});
        const job = next?.job;
        if (!job || reloading()) return;
        if(job.action==="read_legacy_draft"){await readLegacy(token,job);return;}
        if (!["create_draft", "reconcile_create", "layout", "private_preview", "reopen_draft", "submit_due", "observe_public"].includes(job.action)) return;
        await runJob(token, job);
      } finally {
        busy = false;
      }
    }

    return {poll, busy:() => busy};
  }

  globalThis.YangmaoArticleTransport = {create};
})();
