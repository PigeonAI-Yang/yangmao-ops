// B-014 + pub-02 离线仿真：替换 cdp9368.mjs 的假 CDP 层。不连任何浏览器。
// 2026-12-15 多标签化重写：发布链的服务端探针核对要开/管/关第二个标签，
// mock 必须支持多标签路由（每个 evaluate 按 tabId 分发到编辑标签或探针标签）、
// 以及 /json/new、/json/close 两个 HTTP 端点——发布链用裸 fetch 调它们，
// 不在 cdp9368.mjs 的模块边界内，所以这里补丁 globalThis.fetch 拦截
// 127.0.0.1:9371 的 /json/* 请求。其余 fetch 一律透传真实实现。
// evaluate() 按表达式特征子串模拟真实 x.com 编辑器/文章页的行为，
// 每个分支只实现发布链真实会问的问题——没问过的表达式一律 fail-loud，
// 防止 mock 静默吞掉链上新增步骤导致假绿。
import { G, freshEditor, scenarioSync, performServerSync, hydrateProbeTab, simulateEditorReload, simulateProbeReload, ZW } from "./mock-state.mjs";

export const PORT = 9371;
const CDP_HOST = `127.0.0.1:${process.env.XPUBLISH_CDP_PORT || 9371}`;

// ── fetch 拦截：/json/new PUT 开标签、/json/close/<id> GET 关标签、/json/list、/json/version ──
// 形状与真实 Chrome DevTools HTTP 端点一致（2026-12-15 在 9371 实例实测确认两者可用）。
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input && input.url;
  if (url && url.includes(CDP_HOST) && url.includes("/json/")) {
    const u = new URL(url);
    if (u.pathname === "/json/version") {
      return new Response(JSON.stringify({ Browser: "Mock/0.0" }), { status: 200 });
    }
    if (u.pathname === "/json/list") {
      return new Response(JSON.stringify(Object.values(G.tabs).filter(t => !t.closed).map(t => ({
        id: t.id, type: "page", url: t.url, webSocketDebuggerUrl: "ws://mock",
      }))), { status: 200 });
    }
    if (u.pathname === "/json/new") {
      // 真实端点是 /json/new?<urlencoded-url>，query 整体即目标 URL
      const target = decodeURIComponent((u.search || "").replace(/^\?/, "")) || "about:blank";
      G.tabSeq++;
      const id = "MOCKTAB" + String(G.tabSeq).padStart(12, "0");
      // 草稿编辑 URL 开出来的就是探针标签；水合需要 2 秒（模拟 SPA 加载）
      const isProbe = /\/compose\/articles\/edit\//.test(target);
      const tab = {
        id,
        role: isProbe ? "probe" : "other",
        url: target,
        hydrated: !isProbe,
        hydrateAt: isProbe ? Date.now() + 2000 : 0,
        fe: null,
        reloads: [],
        closed: false,
      };
      G.tabs[id] = tab;
      if (isProbe) G.probeOpens++;
      return new Response(JSON.stringify({ id, type: "page", url: target }), { status: 200 });
    }
    if (u.pathname.startsWith("/json/close/")) {
      const id = u.pathname.split("/").pop();
      const tab = Object.values(G.tabs).find(t => t.id === id || t.id.startsWith(id));
      if (tab) tab.closed = true;
      return new Response("Target is closing", { status: 200 });
    }
    return new Response("mock: unknown /json endpoint", { status: 404 });
  }
  return realFetch(input, init);
};

export async function listTabs() {
  return Object.values(G.tabs).filter(t => !t.closed).map(t => ({ id: t.id, type: "page", url: t.url }));
}

export async function send() { return {}; }

function tabOf(tabId) {
  const t = Object.values(G.tabs).find(x => x.id === String(tabId) || x.id.startsWith(String(tabId)));
  if (!t) throw new Error(`mock: 找不到标签 ${tabId}`);
  return t;
}

// 取某个标签当前应有的前端编辑器态：未水合返回 null（探针水合延迟模型）
function feOf(tab) {
  if (tab.role === "editor") return G.fe;
  // 探针/other 标签：到点未水合则触发水合（从服务端快照重建，此后定格）
  if (!tab.hydrated && Date.now() >= tab.hydrateAt && tab.role === "probe") hydrateProbeTab(tab);
  if (!tab.hydrated) return null;
  return tab.fe;
}

// ── xEngine 命令模拟（保持与真实引擎相同的返回形状）──
function cmdState(tab) {
  const fe = feOf(tab);
  if (!fe) return { composer: false };
  return {
    composer: true,
    draftOk: true,
    blocks: fe.blocks.length,
    imgs: fe.imgs,
    busy: fe.busy,
    textBlocks: fe.blocks.filter(b => b.text.trim()).length,
    hasCover: fe.hasCover,
    dialogs: fe.dialogs,
    title: fe.title,
    url: tab.url,
  };
}

function engineCmd(tab, cmd, arg) {
  // 探针标签只读：发布链对探针只应问 state/texts。写入命令出现在探针上
  // 说明发布链把编辑操作打错了标签——这是必须炸出来的真 bug，不许静默吞。
  if (tab.role === "probe" && cmd !== "state" && cmd !== "texts") {
    throw new Error(`mock: 探针标签收到写入型引擎命令 ${cmd}（探针只读纪律被违反）`);
  }
  const fe = feOf(tab);
  switch (cmd) {
    case "state": return cmdState(tab);
    case "setTitle":
      fe.title = String(arg || "");
      return { ok: true };
    case "setCover":
      // 事故机制复刻：前端立刻显示封面（hasCover=true）并弹出裁剪对话框，
      // 无论服务端最终能不能存上——「移除照片」按钮是本地态，不是服务端证据。
      fe.hasCover = true;
      fe.dialogs = 1;
      return { ok: true };
    case "applyDialog":
      fe.dialogs = 0;
      // 注意：服务端封面同步不再在这里发生——2026-12-15 起统一由
      // performServerSync 按滞后模型决定，applyDialog 只管关掉裁剪框
      return { ok: true, clicked: true };
    case "pasteHTML": {
      // 粗解析：块级闭合标签切成行，剥掉其余标签与实体。fixture 只用纯文本段落。
      const lines = String(arg || "")
        .replace(/<\/(p|li|blockquote|pre|h2|h3|ul|ol)>/g, "\n")
        .replace(/<br\s*\/?>/g, "\n")
        .replace(/<[^>]+>/g, "")
        .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")
        .split("\n").map(s => s.trim()).filter(s => s && s !== ZW);
      for (const text of lines) {
        fe.blocks.push({ key: "m" + Math.random().toString(36).slice(2, 7), type: "unstyled", text });
      }
      return { ok: true };
    }
    case "pasteImage":
      fe.imgs += 1;
      fe.blocks.push({ key: "m" + Math.random().toString(36).slice(2, 7), type: "atomic", text: "" });
      return { ok: true };
    case "texts":
      if (!fe) return [];
      return fe.blocks.map(b => ({ key: b.key, type: b.type, text: b.text }));
    case "cleanup": {
      let stripped = 0, removed = 0;
      fe.blocks = fe.blocks.map(b => {
        if (!b.text.includes(ZW)) return b;
        const out = b.text.split(ZW).join("");
        stripped += b.text.length - out.length;
        return { ...b, text: out };
      });
      const kept = [];
      fe.blocks.forEach((b, i) => {
        const drop = i !== fe.blocks.length - 1 && b.type === "unstyled" && b.text.trim() === "";
        if (drop) removed++; else kept.push(b);
      });
      fe.blocks = kept;
      // cleanup 是装稿收尾动作：mock 视之为「装稿完成」的标志位，
      // 此后编辑标签的任何 reload 都计入核心回归证据
      G.loadDone = true;
      return { ok: true, stripped, removed };
    }
    default:
      throw new Error(`mock engine 未实现的命令: ${cmd}`);
  }
}

function doPublish() {
  G.published = true;
  G.publishCount += 1;
  G.nav.confirmDialog = false;
  G.nav.loc = G.postUrl;
  G.tabs[G.editorTabId].url = G.postUrl;
  if (G.scenario === "live_drop" && G.server) {
    // live_drop：草稿层面封面持久化一切正常，发布出去的文章却丢了封面。
    // 装期任何校验都抓不到这个，只有发布后在网实读能抓到。
    G.server.hasCover = false;
  }
}

export async function evaluate(tabId, expression) {
  const e = String(expression);
  const tab = tabOf(tabId);

  // xEngine 调用：(function xEngine(...) {...})("cmd", json)
  const em = e.match(/^\(function xEngine[\s\S]*?\)\("([a-zA-Z]+)", ([\s\S]*)\)$/);
  if (em) {
    if (tab.role === "editor" && !G.fe) throw new Error("mock: 草稿尚未创建，引擎命令无的放矢");
    return engineCmd(tab, em[1], JSON.parse(em[2]));
  }

  // 探针标签的非引擎表达式白名单：只允许 reload 与 location.href 读取。
  // 其余一切（导航赋值、发布点击、create 探测……）出现在探针上都是路由错乱，fail-loud。
  if (tab.role === "probe") {
    if (/location\.reload\(\)/.test(e) && e.trim().length < 40) {
      simulateProbeReload(tab);
      return null;
    }
    if (e === "location.href") return tab.url;
    throw new Error(`mock evaluate: 探针标签收到白名单外表达式（路由错乱防静默）：${e.slice(0, 120)}`);
  }

  // 发布后封面在网实读（cover-verify.mjs 的标记注释）
  if (e.includes("b014_live_cover_read")) {
    if (!G.published) return { found: false, readView: false, url: G.nav.loc };
    return {
      found: true, readView: true, url: G.postUrl, titlePresent: true,
      mediaCount: 1 + (G.server ? G.server.imgs : 0),
      coverBeforeTitle: !!(G.server && G.server.hasCover),
      coverUrl: G.server && G.server.hasCover ? "https://pbs.twimg.com/media/MOCKCOVER?format=jpg&name=small" : null,
      coverNaturalWidth: G.server && G.server.hasCover ? 680 : 0,
      firstMediaBeforeTitle: !!(G.server && G.server.hasCover),
    };
  }

  // location 导航与重载（仅编辑标签合法）
  if (/location\.href\s*=\s*"https:\/\/x\.com\/compose\/articles"/.test(e)) {
    G.nav.loc = "https://x.com/compose/articles";
    tab.url = "https://x.com/compose/articles";
    return null;
  }
  if (/^\s*location\.href\s*=/.test(e) && !e.includes("innerText")) {
    const m = e.match(/location\.href\s*=\s*(?:JSON\.parse\()?"([^"]+)/);
    if (m) { G.nav.loc = m[1]; tab.url = m[1]; }
    return null;
  }
  if (/location\.reload\(\)/.test(e) && e.trim().length < 40) {
    simulateEditorReload();
    return null;
  }
  if (e === "location.href") return tab.url;
  if (e.includes("location.href") && e.includes("innerText")) {
    return { url: G.nav.loc, snip: G.published ? ["已发布"] : [] };
  }

  // compose 列表页水合轮询（含 create 按钮探测）
  if (e.includes("empty_state_button_text") && e.includes("(async ()")) return true;

  // create 点击（空态按钮鼠标序列）
  if (e.includes("empty_state_button") && e.includes("MouseEvent")) {
    G.fe = freshEditor();
    G.tabs[G.editorTabId].fe = G.fe;
    G.server = { title: "", blocks: [], hasCover: false, imgs: 0, synced: false, syncCount: 0 };
    G.nav.loc = `https://x.com/compose/articles/edit/${G.draftId}`;
    tab.url = G.nav.loc;
    return { clicked: true, via: "empty_state_button" };
  }

  // composer 存在性裸查询
  if (e.includes("composer") && e.includes("querySelector")) {
    return !!(G.fe && G.fe.composer);
  }

  // 发布主按钮点击（offsetParent 判据）
  if (e.includes("offsetParent !== null") && e.includes("发布")) {
    if (!G.fe) return { clicked: false };
    G.nav.confirmDialog = true;
    return { clicked: true };
  }

  // 确认对话框里的发布按钮（先于 role=dialog 计数，因为本表达式也含该子串）
  if (e.includes("no publish in dialog")) {
    if (!G.nav.confirmDialog) return { clicked: false, reason: "no dialog" };
    doPublish();
    return { clicked: true };
  }

  // 对话框数量轮询
  if (e.includes("role=dialog") && e.includes(".length")) {
    return (G.fe && G.fe.dialogs > 0 ? 1 : 0) + (G.nav.confirmDialog ? 1 : 0);
  }

  // ── harness 删除清理链 ──
  if (e.includes("confirmationSheetConfirm")) {
    G.deleted = true;
    G.published = false;
    return { clicked: true };
  }
  if (e.includes("role=menuitem") && e.includes("删除")) return { clicked: true };
  if (e.includes("data-testid=caret")) return { clicked: true };

  throw new Error(`mock evaluate 收到未识别的表达式（防静默假绿）：${e.slice(0, 160)}`);
}