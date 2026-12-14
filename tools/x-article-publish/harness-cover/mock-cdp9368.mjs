// B-014 离线仿真：替换 cdp9368.mjs 的假 CDP 层。不连任何浏览器。
// evaluate() 按表达式特征子串模拟真实 x.com 编辑器/文章页的行为，
// 每个分支只实现发布链真实会问的问题——没问过的表达式一律 fail-loud，
// 防止 mock 静默吞掉链上新增步骤导致假绿。
import { G, freshEditor, simulateReload, ZW } from "./mock-state.mjs";

export const PORT = 9371;

export async function listTabs() {
  return [{ id: "MOCKTAB0000000001", type: "page", url: G.nav.loc }];
}

export async function send() { return {}; }

// ── xEngine 命令模拟（保持与真实引擎相同的返回形状）──
function cmdState() {
  const fe = G.fe;
  if (!fe || !fe.composer) return { composer: false };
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
    url: G.nav.loc,
  };
}

function engineCmd(cmd, arg) {
  const fe = G.fe;
  switch (cmd) {
    case "state": return cmdState();
    case "setTitle":
      fe.title = String(arg || "");
      if (G.server) G.server.title = fe.title;
      return { ok: true };
    case "setCover":
      // 事故复刻核心：前端立刻显示封面（hasCover=true）并弹出裁剪对话框，
      // 无论服务端最终能不能存上——「移除照片」按钮是本地态，不是服务端证据。
      fe.hasCover = true;
      fe.dialogs = 1;
      return { ok: true };
    case "applyDialog":
      fe.dialogs = 0;
      if (G.scenario !== "persist_fail" && G.server) G.server.hasCover = true;
      // persist_fail：服务端保存静默失败，server.hasCover 永远 false，前端毫无察觉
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
      if (G.server) G.server.blocks = fe.blocks.map(b => ({ ...b }));
      return { ok: true };
    }
    case "pasteImage":
      fe.imgs += 1;
      fe.blocks.push({ key: "m" + Math.random().toString(36).slice(2, 7), type: "atomic", text: "" });
      if (G.server) { G.server.imgs = fe.imgs; G.server.blocks = fe.blocks.map(b => ({ ...b })); }
      return { ok: true };
    case "texts":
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
      if (G.server) G.server.blocks = fe.blocks.map(b => ({ ...b }));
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
  if (G.scenario === "live_drop" && G.server) {
    // live_drop：草稿层面封面持久化一切正常，发布出去的文章却丢了封面。
    // 装期任何校验都抓不到这个，只有发布后在网实读能抓到。
    G.server.hasCover = false;
  }
}

export async function evaluate(tabId, expression) {
  const e = String(expression);

  // xEngine 调用：(function xEngine(...) {...})("cmd", json)
  const em = e.match(/^\(function xEngine[\s\S]*?\)\("([a-zA-Z]+)", ([\s\S]*)\)$/);
  if (em) {
    if (!G.fe) throw new Error("mock: 草稿尚未创建，引擎命令无的放矢");
    return engineCmd(em[1], JSON.parse(em[2]));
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

  // location 导航与重载
  if (/location\.href\s*=\s*"https:\/\/x\.com\/compose\/articles"/.test(e)) {
    G.nav.loc = "https://x.com/compose/articles";
    return null;
  }
  if (/^\s*location\.href\s*=/.test(e) && !e.includes("innerText")) {
    const m = e.match(/location\.href\s*=\s*(?:JSON\.parse\()?"([^"]+)/);
    if (m) G.nav.loc = m[1];
    return null;
  }
  if (/location\.reload\(\)/.test(e) && e.trim().length < 40) {
    simulateReload();
    return null;
  }
  if (e === "location.href") return G.nav.loc;
  if (e.includes("location.href") && e.includes("innerText")) {
    return { url: G.nav.loc, snip: G.published ? ["已发布"] : [] };
  }

  // compose 列表页水合轮询（含 create 按钮探测）
  if (e.includes("empty_state_button_text") && e.includes("(async ()")) return true;

  // create 点击（空态按钮鼠标序列）
  if (e.includes("empty_state_button") && e.includes("MouseEvent")) {
    G.fe = freshEditor();
    G.server = { title: "", blocks: [], hasCover: false, imgs: 0 };
    G.nav.loc = `https://x.com/compose/articles/edit/${G.draftId}`;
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
