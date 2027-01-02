// 微信公众号草稿箱受管 Chrome 会话通道。
// 不模拟富文本打字：上传与保存全部在 mp.weixin.qq.com 页面上下文调用该站点自己的
// filetransfer/operate_appmsg 会话端点；保存后必须用草稿列表回读，失败即 fail-closed。
(() => {
  const ENDPOINT = "http://127.0.0.1:8774/api/wechat-mp/transport";
  const API_BASE = "http://127.0.0.1:8774";
  const MP_HOME = "https://mp.weixin.qq.com/";
  const LOGIN_PROBE_INTERVAL_MS = 10 * 60 * 1000;

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const errorText = (err) => String(err?.message || err || "");

  function mpSessionProbePage() {
    const href = location.href;
    const html = document.documentElement ? document.documentElement.innerHTML : "";
    const scriptText = [...document.scripts].map((s) => s.textContent || "").join("\n");
    const pick = (name) => {
      const patterns = [
        new RegExp('"' + name + '"\\s*:\\s*"([^"]+)"'),
        new RegExp(name + '\\s*:\\s*"([^"]+)"'),
        new RegExp(name + '\\s*=\\s*"([^"]+)"'),
        new RegExp("var\\s+" + name + '\\s*=\\s*"([^"]+)"'),
      ];
      for (const re of patterns) {
        const m = scriptText.match(re) || html.match(re);
        if (m) return m[1];
      }
      return "";
    };
    let data = null;
    try {
      const common = window.wx && (window.wx.commonData || window.wx.data);
      data = common && (common.data || common);
      if (typeof data === "string") data = JSON.parse(data);
    } catch {}
    data = data && typeof data === "object" ? data : {};
    let token = "";
    try { token = new URL(href).searchParams.get("token") || ""; } catch {}
    token = token || String(data.t || data.token || pick("t") || "");
    const userName = String(data.user_name || pick("user_name") || "");
    const nickName = String(data.nick_name || pick("nick_name") || "");
    const ticket = String(data.ticket || pick("ticket") || "");
    const svrTimeRaw = String(data.svr_time || data.time || pick("svr_time") || pick("time") || "");
    const svrTime = /^\d{9,11}$/.test(svrTimeRaw) ? svrTimeRaw : "";
    const loginText = document.body ? document.body.innerText.slice(0, 1200) : "";
    const loginWall = !token && (/扫码登录|微信扫码|登录二维码/.test(loginText) || /loginpage|login/.test(href));
    return {
      href,
      title: document.title || "",
      token,
      user_name: userName,
      nick_name: nickName,
      ticket,
      svr_time: svrTime,
      logged_in: Boolean(token),
      login_wall: loginWall,
    };
  }

  async function mpUploadAssetPage(args) {
    const bytes = Uint8Array.from(atob(args.base64), (ch) => ch.charCodeAt(0));
    const file = new File([bytes], args.name, { type: args.mime || "application/octet-stream", lastModified: Date.now() });
    const query = new URLSearchParams({
      action: "upload_material",
      f: "json",
      scene: "8",
      writetype: "doublewrite",
      groupid: "1",
      ticket_id: args.user_name,
      ticket: args.ticket,
      svr_time: String(args.svr_time || Math.floor(Date.now() / 1000)),
      token: args.token,
      lang: "zh_CN",
      seq: String(Date.now()),
      t: Math.random().toString(),
    });
    const url = "https://mp.weixin.qq.com/cgi-bin/filetransfer?" + query.toString();
    const form = new FormData();
    form.append("id", `p${Date.now()}`);
    form.append("name", args.name);
    form.append("type", file.type);
    form.append("lastModifiedDate", new Date(file.lastModified).toString());
    form.append("size", String(file.size));
    form.append("file", file, args.name);
    const response = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { Referer: location.href },
      body: form,
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const content = body && body.content;
    const fileId = typeof content === "string"
      ? content
      : (content && typeof content === "object"
        ? String(content.file_id || content.media_id || "")
        : String(body?.file_id || body?.media_id || ""));
    const cdnUrl = String(body?.cdn_url || (content && typeof content === "object" ? content.cdn_url || "" : "") || "");
    const ret = body?.ret ?? body?.base_resp?.ret ?? (body?.errcode ?? null);
    return {
      ok: response.ok && body && (ret == null || String(ret) === "0"),
      status: response.status,
      ret,
      file_id: fileId,
      cdn_url: cdnUrl,
      raw: text.slice(0, 700),
    };
  }

  async function mpOperateDraftPage(args) {
    const query = new URLSearchParams({
      t: "ajax-response",
      sub: args.appmsgid ? "update" : "create",
      type: "77",
      token: args.token,
      lang: "zh_CN",
      f: "json",
      ajax: "1",
    });
    const url = "https://mp.weixin.qq.com/cgi-bin/operate_appmsg?" + query.toString();
    const form = new URLSearchParams();
    // 与 Wechatsync 2026-12 的微信公众号适配器同形：封面使用 filetransfer
    // 返回的 MP 内部 file_id（不是官方 OpenAPI thumb_media_id），并补齐现代
    // 编辑器保存请求的习惯字段，避免后台按缺省值覆盖摘要或丢弃封面。
    const fields = {
      token: args.token,
      lang: "zh_CN",
      f: "json",
      ajax: "1",
      random: String(Math.random()),
      AppMsgId: args.appmsgid || "",
      count: "1",
      data_seq: "0",
      operate_from: "Chrome",
      isnew: "0",
      ad_video_transition0: "",
      can_reward0: "0",
      related_video0: "",
      is_video_recommend0: "-1",
      title0: args.title,
      author0: args.author || "",
      writerid0: "0",
      fileid0: args.cover_file_id || "",
      digest0: args.digest || "",
      auto_gen_digest0: args.digest ? "0" : "1",
      content0: args.html,
      sourceurl0: args.source_url || "",
      need_open_comment0: "0",
      only_fans_can_comment0: "0",
      cdn_url0: args.cover_cdn_url || "",
      cdn_235_1_url0: args.cover_cdn_url || "",
      cdn_1_1_url0: "",
      cdn_url_back0: args.cover_cdn_url || "",
      crop_list0: "",
      music_id0: "",
      video_id0: "",
      voteid0: "",
      voteismlt0: "",
      supervoteid0: "",
      cardid0: "",
      cardquantity0: "",
      cardlimit0: "",
      vid_type0: "",
      show_cover_pic0: "0",
      shortvideofileid0: "",
      copyright_type0: "0",
      releasefirst0: "",
      platform0: "",
      reprint_permit_type0: "",
      allow_reprint0: "",
      allow_reprint_modify0: "",
      original_article_type0: "",
      ori_white_list0: "",
      free_content0: "",
      fee0: "0",
      ad_id0: "",
      guide_words0: "",
      is_share_copyright0: "0",
      share_copyright_url0: "",
      source_article_type0: "",
      reprint_recommend_title0: "",
      reprint_recommend_content0: "",
      share_page_type0: "0",
      share_imageinfo0: "{\"list\":[]}",
      share_video_id0: "",
      dot0: "{}",
      share_voice_id0: "",
      insert_ad_mode0: "",
      categories_list0: "[]",
    };
    for (const [key, value] of Object.entries(fields)) form.append(key, value);
    const response = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: {
        "X-Requested-With": "XMLHttpRequest",
        "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
        Referer: location.href,
      },
      body: form.toString(),
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch {}
    const ret = body?.ret ?? body?.base_resp?.ret ?? null;
    const rawId = body?.appMsgId ?? body?.appmsgid ?? body?.app_id ?? body?.base_resp?.appMsgId ?? "";
    const appmsgid = String(rawId || args.appmsgid || "");
    return {
      ok: response.ok && body && String(ret) === "0" && Boolean(appmsgid),
      status: response.status,
      ret,
      appmsgid,
      raw: text.slice(0, 900),
    };
  }

  async function mpReadbackPage(args) {
    let allItems = [];
    let status = 0;
    let responseOk = false;
    let firstRaw = "";
    // 新版草稿箱 XHR 是 list_card；旧脚本/部分后台仍接受 list。两种都只读，
    // 先新后旧，避免后台小版本差异把真实草稿误判成不存在。
    for (const action of ["list_card", "list"]) {
      const collected = [];
      let actionUsable = false;
      for (let begin = 0; begin < 100; begin += 20) {
        const query = new URLSearchParams({
          action,
          type: "10",
          begin: String(begin),
          count: "20",
          f: "json",
          random: String(Math.random()).slice(2, 8),
          token: args.token,
          lang: "zh_CN",
        });
        const url = "https://mp.weixin.qq.com/cgi-bin/appmsg?" + query.toString();
        const response = await fetch(url, {
          credentials: "include",
          headers: { "X-Requested-With": "XMLHttpRequest", Referer: location.href },
        });
        status = response.status;
        const text = await response.text();
        if (!firstRaw) firstRaw = text.slice(0, 700);
        let body = null;
        try { body = JSON.parse(text); } catch {}
        const ret = body?.ret ?? body?.base_resp?.ret ?? 0;
        if (!response.ok || !body || String(ret) !== "0") break;
        actionUsable = true;
        responseOk = true;
        const collections = [
          body?.app_msg_info?.item,
          body?.app_msg_info?.items,
          body?.item,
          body?.items,
          body?.app_msg_list,
        ];
        const items = collections.find(Array.isArray) || [];
        collected.push(...items);
        const idOfPage = (item) => String(item?.app_id ?? item?.appmsgid ?? item?.appMsgId ?? item?.id ?? "");
        const firstOfPage = (item) => (Array.isArray(item?.multi_item) && item.multi_item[0]) || item || {};
        const titleOfPage = (item) => String(firstOfPage(item).title || item?.title || "");
        const hit = args.appmsgid
          ? items.some((candidate) => idOfPage(candidate) === String(args.appmsgid))
          : items.some((candidate) => titleOfPage(candidate) === args.title);
        if (hit || items.length < 20) break;
      }
      if (actionUsable) {
        allItems = collected;
        break;
      }
    }
    if (!responseOk) return {
      ok: false,
      status,
      shape_count: 0,
      found: false,
      appmsgid: "",
      title: "",
      title_matches: false,
      source_url: "",
      source_matches: false,
      cover_present: false,
      content_length: 0,
      content_images: 0,
      missing_images: Array.isArray(args.expected_cdn_urls) ? args.expected_cdn_urls : [],
      local_image_residue: [],
      raw: firstRaw,
    };
    const items = allItems;
    const idOf = (item) => String(item?.app_id ?? item?.appmsgid ?? item?.appMsgId ?? item?.id ?? "");
    const firstOf = (item) => (Array.isArray(item?.multi_item) && item.multi_item[0]) || item || {};
    const titleOf = (item) => String(firstOf(item).title || item?.title || "");
    let item = null;
    if (args.appmsgid) {
      item = items.find((candidate) => idOf(candidate) === String(args.appmsgid)) || null;
    }
    if (!item && args.title) {
      item = items.find((candidate) => titleOf(candidate) === args.title) || null;
    }
    const first = item ? firstOf(item) : {};
    const htmlish = (value) => typeof value === "string" && value.includes("<") ? value : "";
    const content = String(htmlish(first.content) || htmlish(first.free_content) || htmlish(item?.content) || htmlish(item?.free_content) || "");
    const source = String(first.source_url || first.sourceurl || item?.source_url || item?.sourceurl || "");
    const imgSrcs = [...content.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]);
    const expected = Array.isArray(args.expected_cdn_urls) ? args.expected_cdn_urls : [];
    const missing = expected.filter((src) => src && !content.includes(src));
    const local = imgSrcs.filter((src) => !/^https?:\/\//i.test(src));
    const cover = Boolean(
      first.cdn_url || first.cdn_url_back || first.cover || first.file_id || item?.cdn_url || item?.cover || item?.file_id
    );
    return {
      ok: responseOk,
      status,
      shape_count: items.length,
      found: Boolean(item),
      appmsgid: item ? idOf(item) : "",
      title: item ? titleOf(item) : "",
      title_matches: item ? titleOf(item) === args.title : false,
      source_url: source,
      source_matches: !args.source_url || !source || source === args.source_url,
      cover_present: cover,
      content_length: content.length,
      content_images: imgSrcs.length,
      missing_images: missing,
      local_image_residue: local,
      raw: firstRaw,
    };
  }

  function normalizeSession(raw) {
    const session = raw && typeof raw === "object" ? raw : {};
    return {
      href: typeof session.href === "string" ? session.href : "",
      token: typeof session.token === "string" ? session.token : "",
      user_name: typeof session.user_name === "string" ? session.user_name : "",
      nick_name: typeof session.nick_name === "string" ? session.nick_name : "",
      ticket: typeof session.ticket === "string" ? session.ticket : "",
      svr_time: typeof session.svr_time === "string" ? session.svr_time : "",
      logged_in: Boolean(session.token),
      login_wall: Boolean(session.login_wall),
    };
  }

  function buildEditorContextUrl(token) {
    const query = new URLSearchParams({
      t: "media/appmsg_edit_v2",
      action: "edit",
      isNew: "1",
      type: "77",
      createType: "0",
      token,
      lang: "zh_CN",
    });
    return "https://mp.weixin.qq.com/cgi-bin/appmsg?" + query.toString();
  }

  function buildDraftUrl(appmsgid, token) {
    const query = new URLSearchParams({
      t: "media/appmsg_edit",
      action: "edit",
      type: "77",
      appmsgid: String(appmsgid),
      token,
      lang: "zh_CN",
    });
    return "https://mp.weixin.qq.com/cgi-bin/appmsg?" + query.toString();
  }

  function replaceImageSources(html, replacements) {
    let out = String(html || "");
    for (const [src, cdn] of replacements) {
      out = out.split(src).join(cdn);
    }
    return out;
  }

  function bytesToHex(buffer) {
    return [...new Uint8Array(buffer)].map((b) => b.toString(16).padStart(2, "0")).join("");
  }

  function bytesToBase64(bytes) {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }

  async function executeInPage(tabId, func, args = []) {
    const response = await chrome.scripting.executeScript({
      target: { tabId },
      world: "MAIN",
      func,
      args,
    });
    if (!Array.isArray(response) || !response.length) throw new Error("公众号页面注入没有返回结果");
    if (response[0].error) throw new Error(String(response[0].error));
    return response[0].result;
  }

  async function probeInTab(tabId) {
    return normalizeSession(await executeInPage(tabId, mpSessionProbePage));
  }

  async function createMpTab(url = MP_HOME) {
    let normalWindows = [];
    if (chrome.windows?.getAll) {
      normalWindows = await chrome.windows.getAll({ windowTypes: ["normal"] }).catch(() => []);
    }
    if (!normalWindows.length && chrome.windows?.create) {
      const win = await chrome.windows.create({ url, focused: false, type: "normal" });
      if (win?.tabs?.[0]) return win.tabs[0];
      const tabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
      if (tabs[0]) return tabs[0];
      throw new Error("公众号窗口创建后没有找到标签页");
    }
    try {
      return await chrome.tabs.create({ url, active: false });
    } catch (err) {
      if (!/no current window/i.test(errorText(err))) throw err;
      const win = await chrome.windows.create({ url, focused: false, type: "normal" });
      if (win?.tabs?.[0]) return win.tabs[0];
      const tabs = await chrome.tabs.query({ windowId: win.id }).catch(() => []);
      if (tabs[0]) return tabs[0];
      throw new Error("公众号窗口创建后没有找到标签页");
    }
  }

  async function waitMpPage(tabId) {
    for (let i = 0; i < 30; i++) {
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (!tab) throw new Error("公众号标签页已关闭");
      if (/^https:\/\/mp\.weixin\.qq\.com\//.test(tab.url || "") && tab.status === "complete") return tab;
      await sleep(500);
    }
    throw new Error("公众号页面加载超时");
  }

  async function sha256Hex(buffer) {
    return bytesToHex(await crypto.subtle.digest("SHA-256", buffer));
  }

  function create({ pairingToken, reloading }) {
    let busy = false;
    let activeJobId = null;
    let lastError = null;
    let lastErrorAt = null;
    let lastLoginProbeAt = 0;
    let probingLogin = false;

    async function call(data) {
      const response = await fetch(ENDPOINT, {
        method: "POST",
        signal: AbortSignal.timeout(15000),
        headers: { "Content-Type": "application/json", "X-YM-Extension-Pairing": pairingToken },
        body: JSON.stringify(data),
      });
      if (!response.ok) {
        let detail = "";
        try { detail = (await response.json())?.error || ""; } catch {}
        const err = new Error(detail ? `wxmp_http_${response.status}: ${detail}` : `wxmp_http_${response.status}`);
        err.status = response.status;
        throw err;
      }
      return response.json();
    }

    function noteError(err) {
      lastError = errorText(err).slice(0, 240);
      lastErrorAt = new Date().toISOString();
    }

    async function ledgerOpen(tab, jobId) {
      const ledger = globalThis.YangmaoTabLedger;
      if (!ledger?.open) return;
      await ledger.open(tab.id, {
        lane: "wechat-mp",
        key: jobId,
        url: MP_HOME,
        windowId: tab.windowId,
        retention: "in_progress",
      }).catch(() => {});
      if (ledger.use) await ledger.use(tab.id).catch(() => {});
    }

    async function ledgerTerminal(tabId, state) {
      const ledger = globalThis.YangmaoTabLedger;
      if (!ledger?.annotate) return;
      await ledger.annotate(tabId, {
        retention: state === "login_required" ? "awaiting_manual" : "terminal",
        status: state,
      }).catch(() => {});
    }

    async function fetchAsset(asset) {
      const response = await fetch(API_BASE + asset.url, {
        headers: { "X-YM-Extension-Pairing": pairingToken },
        signal: AbortSignal.timeout(15000),
      });
      if (!response.ok) throw new Error(`读取公众号素材失败 HTTP ${response.status}: ${asset.key}`);
      const buffer = await response.arrayBuffer();
      const digest = await sha256Hex(buffer);
      if (digest !== asset.sha256) throw new Error(`公众号素材 SHA-256 不符：${asset.key}`);
      return buffer;
    }

    async function uploadOne(tabId, session, asset, buffer, index) {
      const base64 = bytesToBase64(new Uint8Array(buffer));
      const result = await executeInPage(tabId, mpUploadAssetPage, [{
        token: session.token,
        user_name: session.user_name,
        ticket: session.ticket,
        svr_time: session.svr_time,
        mime: asset.mime,
        name: `${asset.key}-${asset.sha256.slice(0, 12)}.${(asset.mime.split("/")[1] || "png").replace("jpeg", "jpg")}`,
        base64,
        index,
      }]);
      if (!result?.ok) {
        throw new Error(`素材上传失败 ${asset.key}: ret=${result?.ret ?? "?"} ${result?.raw || `HTTP ${result?.status || "?"}`}`);
      }
      return result;
    }

    async function readback(tabId, session, args) {
      return executeInPage(tabId, mpReadbackPage, [{
        token: session.token,
        title: args.title,
        appmsgid: args.appmsgid || "",
        source_url: args.source_url || "",
        expected_cdn_urls: args.expected_cdn_urls || [],
      }]);
    }

    async function finish(job, state, extra = {}) {
      await call({
        action: "finish",
        id: job.id,
        lease: job.lease,
        state,
        ...extra,
      });
    }

    async function runJob(job) {
      let tabId = null;
      let outcomeState = "failed";
      try {
        const tab = await createMpTab(MP_HOME);
        tabId = tab.id;
        await ledgerOpen(tab, job.id);
        await waitMpPage(tabId);
        await sleep(1000);
        let session = await probeInTab(tabId);
        if (!session.logged_in) {
          outcomeState = "login_required";
          await finish(job, "login_required", {
            error: "公众号登录态失效或未登录；请在受管 Chrome 打开的 mp.weixin.qq.com 页面扫码登录",
            login: { logged_in: false, href: session.href, login_wall: session.login_wall },
            receipt: { stage: "login", href: session.href },
          });
          return;
        }
        if (!session.ticket || !session.user_name) {
          await chrome.tabs.update(tabId, { url: buildEditorContextUrl(session.token) });
          await waitMpPage(tabId);
          await sleep(1500);
          session = await probeInTab(tabId);
        }
        if (!session.logged_in) {
          outcomeState = "login_required";
          await finish(job, "login_required", {
            error: "公众号编辑器上下文确认未登录；请在受管 Chrome 扫码登录",
            login: { logged_in: false, href: session.href, login_wall: session.login_wall },
            receipt: { stage: "editor_context", href: session.href },
          });
          return;
        }
        if (!session.ticket || !session.user_name) {
          throw new Error("公众号编辑器上下文缺少上传 ticket/user_name；页面结构可能变化");
        }

        await call({ action: "progress", id: job.id, lease: job.lease, message: "已确认公众号登录态，检查既有草稿防重" });
        const preflight = await readback(tabId, session, {
          title: job.title,
          appmsgid: job.existing_appmsgid || "",
          source_url: job.source_url || "",
          expected_cdn_urls: [],
        });
        let appmsgid = job.existing_appmsgid || "";
        if (!appmsgid && preflight.found && preflight.title_matches && preflight.source_matches && preflight.appmsgid) {
          appmsgid = preflight.appmsgid;
        }

        await call({ action: "progress", id: job.id, lease: job.lease, message: "上传公众号封面素材" });
        const coverBuffer = await fetchAsset(job.cover);
        const coverUpload = await uploadOne(tabId, session, job.cover, coverBuffer, 0);
        if (!coverUpload.file_id) throw new Error(`封面上传响应缺少 file_id：${coverUpload.raw || ""}`);

        const replacements = [];
        const cdnUrls = [];
        for (let i = 0; i < job.images.length; i++) {
          const asset = job.images[i];
          await call({ action: "progress", id: job.id, lease: job.lease, message: `上传正文图片 ${i + 1}/${job.images.length}` });
          const buffer = await fetchAsset(asset);
          const uploaded = await uploadOne(tabId, session, asset, buffer, i + 1);
          if (!uploaded.cdn_url) throw new Error(`正文图上传响应缺少 cdn_url：${asset.key}`);
          replacements.push([asset.src, uploaded.cdn_url]);
          cdnUrls.push(uploaded.cdn_url);
        }
        const html = replaceImageSources(job.html, replacements);
        const localLeft = [...html.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)]
          .map((m) => m[1])
          .filter((src) => !/^https?:\/\//i.test(src));
        if (localLeft.length) throw new Error(`正文仍有本地图片未替换：${localLeft.join(", ")}`);

        await call({ action: "progress", id: job.id, lease: job.lease, message: appmsgid ? "更新既有公众号草稿" : "创建公众号草稿" });
        const saved = await executeInPage(tabId, mpOperateDraftPage, [{
          token: session.token,
          appmsgid,
          title: job.title,
          author: job.author,
          digest: job.digest,
          html,
          source_url: job.source_url || "",
          cover_file_id: coverUpload.file_id,
          cover_cdn_url: coverUpload.cdn_url || "",
        }]);
        if (!saved?.ok) {
          throw new Error(`operate_appmsg 保存草稿失败 ret=${saved?.ret ?? "?"}：${saved?.raw || `HTTP ${saved?.status || "?"}`}`);
        }
        appmsgid = saved.appmsgid || appmsgid;
        if (!appmsgid) throw new Error("operate_appmsg 成功响应缺少 appmsgid");

        await call({ action: "progress", id: job.id, lease: job.lease, message: "回读公众号草稿箱核验标题、封面与正文图" });
        const back = await readback(tabId, session, {
          title: job.title,
          appmsgid,
          source_url: job.source_url || "",
          expected_cdn_urls: cdnUrls,
        });
        const receipt = {
          stage: "readback",
          cover_uploaded: true,
          cover_file_id: coverUpload.file_id,
          cover_cdn_url: coverUpload.cdn_url || "",
          inline_images_uploaded: cdnUrls.length,
          inline_image_urls: cdnUrls,
          readback: back,
        };
        const valid = back.found && back.title_matches && back.cover_present
          && Array.isArray(back.missing_images) && back.missing_images.length === 0
          && Array.isArray(back.local_image_residue) && back.local_image_residue.length === 0
          && (!back.source_url || !job.source_url || back.source_matches);
        if (!valid) {
          throw new Error(`公众号草稿回读校验失败：found=${back.found} title=${back.title_matches} cover=${back.cover_present} missing=${(back.missing_images || []).length}`);
        }
        outcomeState = "draft_ready";
        await finish(job, "draft_ready", {
          appmsgid,
          draft_url: buildDraftUrl(appmsgid, session.token),
          receipt,
        });
      } catch (err) {
        if (!["login_required", "draft_ready"].includes(outcomeState)) {
          noteError(err);
          await finish(job, "failed", {
            error: errorText(err).slice(0, 1000),
            receipt: { stage: "exception", error: errorText(err).slice(0, 1000) },
          }).catch((finishErr) => noteError(finishErr));
        }
      } finally {
        if (tabId !== null) {
          await globalThis.YangmaoTabLedger?.release?.(tabId).catch(() => {});
          await ledgerTerminal(tabId, outcomeState);
          if (outcomeState !== "login_required") {
            await chrome.tabs.remove(tabId).catch(() => {});
          }
        }
      }
    }

    async function probeLoginOnly() {
      if (probingLogin || reloading?.()) return;
      probingLogin = true;
      lastLoginProbeAt = Date.now();
      let tabId = null;
      try {
        const tab = await createMpTab(MP_HOME);
        tabId = tab.id;
        await ledgerOpen(tab, "login-probe");
        await waitMpPage(tabId);
        await sleep(800);
        const session = await probeInTab(tabId);
        await call({
          action: "login_probe",
          probe: {
            logged_in: session.logged_in,
            account_name: session.nick_name,
            user_name: session.user_name,
            href: session.href,
            login_wall: session.login_wall,
          },
        });
        await globalThis.YangmaoTabLedger?.release?.(tabId).catch(() => {});
        await ledgerTerminal(tabId, session.logged_in ? "login_probe_ok" : "login_required");
        if (session.logged_in) await chrome.tabs.remove(tabId).catch(() => {});
      } catch (err) {
        noteError(err);
        if (tabId !== null) {
          await globalThis.YangmaoTabLedger?.release?.(tabId).catch(() => {});
          await ledgerTerminal(tabId, "login_probe_failed");
          await chrome.tabs.remove(tabId).catch(() => {});
        }
      } finally {
        probingLogin = false;
      }
    }

    async function poll() {
      if (busy || reloading?.()) return;
      busy = true;
      try {
        const answer = await call({ action: "next" });
        const job = answer?.job;
        if (job && Number.isSafeInteger(job.id)) {
          activeJobId = job.id;
          await runJob(job);
          activeJobId = null;
          return;
        }
        if (answer?.login_probe && Date.now() - lastLoginProbeAt >= LOGIN_PROBE_INTERVAL_MS) {
          await probeLoginOnly();
        }
      } catch (err) {
        noteError(err);
      } finally {
        activeJobId = null;
        busy = false;
      }
    }

    return {
      poll,
      busy: () => busy,
      diagnostics: () => ({
        busy,
        active_job_id: activeJobId,
        last_error: lastError,
        last_error_at: lastErrorAt,
        login_probe_interval_ms: LOGIN_PROBE_INTERVAL_MS,
      }),
    };
  }

  const api = {
    create,
    normalizeSession,
    buildEditorContextUrl,
    buildDraftUrl,
    replaceImageSources,
    bytesToBase64,
    _test: {
      mpSessionProbePage,
      mpUploadAssetPage,
      mpOperateDraftPage,
      mpReadbackPage,
    },
  };
  globalThis.YangmaoWechatMp = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
