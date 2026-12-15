// B-014 + pub-02 离线仿真共享状态：一个进程内 mock-cdp9368 与 mock-child-process
// 共用的假 X 世界。2026-12-15 多标签化重写（配合服务端探针核对的验收）：
//
// 三套关键状态分离，复刻真实机制：
//   fe     —— 编辑标签的前端编辑器态（客户端本地真相，装稿写它）；
//   server —— 服务端持久化草稿（探针读到的一切只能来自它）；
//   probe 标签 —— 每个探针标签有自己独立的水合快照，水合时从 server 重建，
//                此后定格不再变化（2026-12-15 sync probe 实验实证：X 文章编辑器
//                无跨标签实时同步，证据 J:\Users\yangda01\Temp\pub02-sync-probe\evidence.md）。
//
// 服务端持久化滞后模型：真实 X 的 autosave 异步节流，装稿完成后服务端要过若干秒
// 才齐全。mock 用「探针水合次数」当滞后的时钟（确定性，不依赖测试机 wall-clock
// 快慢）：probeHydrations 达到 unlockAt 之前 server 保持空态，探针前几轮读到
// 残缺/空白；达到后 server 一次性同步编辑端内容，后续探针读到齐全。
// 场景配置：
//   persist_ok / live_drop：unlockAt=1 —— 第一轮探针即齐全（P1 正常路径）
//   lag：                  unlockAt=3 —— 第 1-2 轮 missing、第 3 轮齐全（P2 滞后重试）
//   persist_fail：         永不 unlock —— 文本/封面永不上服务端（P3 彻底失败）
//   partial_fail：         unlockAt=1 但封面永不同步 —— 文本齐全封面缺失（P4 B-014 回归）
//   live_drop：            草稿层一切正常，发布瞬间封面才掉（发布后实读闸门验收）
import { writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const KEY = "__b014_mock_state";
if (!globalThis[KEY]) {
  const scenario = process.env.B014_SCENARIO || "persist_ok";
  globalThis[KEY] = {
    scenario,
    tag: process.env.B014_TAG || scenario,
    draftId: "2132429999999999001",
    postId: "2132429999999999002",
    postUrl: "https://x.com/ymtuanlive/status/2132429999999999002",
    editorTabId: "MOCKTAB0000000001",
    tabSeq: 1,
    // 标签名册：编辑标签恒定存在；探针标签由 mock fetch 的 /json/new 创建
    tabs: {
      MOCKTAB0000000001: { id: "MOCKTAB0000000001", role: "editor", url: "https://x.com/compose/articles", hydrated: true, hydrateAt: 0, fe: null, reloads: [], closed: false },
    },
    fe: null,        // 编辑标签前端编辑器态
    server: null,    // 服务端持久化草稿（title/blocks/hasCover/imgs/synced）
    nav: { loc: "https://x.com/compose/articles", confirmDialog: false },
    published: false,
    publishCount: 0,
    deleted: false,
    loadDone: false,           // cleanup 完成=装稿结束；此后编辑标签 reload 计数为核心回归证据
    editorReloadsPostLoad: 0,  // P2 核心回归断言：装稿完成后编辑标签必须零 reload
    probeHydrations: 0,        // 探针标签累计水合次数（服务端滞后模型的时钟）
    probeOpens: 0,             // 探针标签开出次数（应恰好 1——每次核对只开一个）
    probeLeaks: 0,             // 核对结束时未关闭的探针标签数（应为 0）
  };
  // 进程退出时把 mock 内部记账落盘——run.mjs 的断言要读这些内部量
  // （编辑标签 reload 次数、探针水合轮数等不出现在发布链自己的 evidence 里）
  process.on("exit", () => {
    try {
      mkdirSync(join(HERE, "evidence"), { recursive: true });
      const t = globalThis[KEY];
      writeFileSync(join(HERE, "evidence", `mock-state-${t.tag}.json`), JSON.stringify({
        scenario: t.scenario,
        editorReloadsPostLoad: t.editorReloadsPostLoad,
        probeHydrations: t.probeHydrations,
        probeOpens: t.probeOpens,
        probeLeaks: Object.values(t.tabs).filter(x => x.role === "probe" && !x.closed).length,
        publishCount: t.publishCount,
        editorReloadLog: (t.tabs[t.editorTabId] || {}).reloads || [],
        probeTabRoster: Object.values(t.tabs).filter(x => x.role === "probe").map(x => ({ id: x.id, closed: x.closed, reloads: x.reloads.length })),
        serverFinal: t.server ? { synced: t.server.synced, syncCount: t.server.syncCount, hasCover: t.server.hasCover, blocks: t.server.blocks.length } : null,
      }, null, 1));
    } catch { /* 落盘失败不掩盖测试本身 */ }
  });
}
export const G = globalThis[KEY];

export const ZW = "​";

export function freshEditor() {
  return { composer: true, title: "", blocks: [], hasCover: false, imgs: 0, busy: false, dialogs: 0 };
}

// 场景配置：服务端何时齐全、封面是否同步
function scenarioSync() {
  switch (G.scenario) {
    case "lag": return { unlockAt: 3, syncCover: true, syncTexts: true };
    case "persist_fail": return { unlockAt: Infinity, syncCover: true, syncTexts: true };
    case "partial_fail": return { unlockAt: 1, syncCover: false, syncTexts: true };
    default: return { unlockAt: 1, syncCover: true, syncTexts: true }; // persist_ok / live_drop / 其他
  }
}
export { scenarioSync };

// 服务端 autosave 落盘：把编辑端内容拷进服务端草稿。
// partial_fail 场景封面永不拷——文本齐全但服务端就是没封面（B-014 事故签名）。
export function performServerSync() {
  const fe = G.fe, s = G.server;
  if (!fe || !s) return;
  const cfg = scenarioSync();
  if (cfg.syncTexts) {
    s.title = fe.title;
    s.blocks = fe.blocks.map(b => ({ ...b }));
    s.imgs = fe.imgs;
  }
  if (cfg.syncCover) s.hasCover = fe.hasCover;
  s.synced = true;
  s.syncCount = (s.syncCount || 0) + 1;
}

// 探针标签水合：到达 hydrateAt 后第一次读 state 时触发。
// 先按滞后模型推进服务端持久化时钟，再从服务端快照重建本标签的前端态——
// 快照一旦建立就定格，后续编辑端的新变化不会渗入（无 live sync 实证）。
export function hydrateProbeTab(tab) {
  G.probeHydrations++;
  const cfg = scenarioSync();
  if (G.probeHydrations >= cfg.unlockAt) performServerSync();
  const s = G.server;
  tab.fe = {
    composer: true,
    title: s ? s.title : "",
    blocks: s ? s.blocks.map(b => ({ ...b })) : [],
    hasCover: s ? s.hasCover : false,
    imgs: s ? s.imgs : 0,
    busy: false,
    dialogs: 0,
  };
  tab.hydrated = true;
}

// 编辑标签 reload 模拟：前端态整体丢弃，从服务端草稿重建——服务器没存的东西
// reload 后必然消失（pub-02 事故的破坏机制本体）。新设计下编辑标签装稿完成后
// 必须零 reload，每次发生都记账供 P2 回归断言。
export function simulateEditorReload() {
  const t = G.tabs[G.editorTabId];
  if (t) t.reloads.push(new Date().toISOString());
  if (G.loadDone) G.editorReloadsPostLoad++;
  const s = G.server;
  G.fe = {
    composer: true,
    title: s ? s.title : "",
    blocks: s ? s.blocks.map(b => ({ ...b })) : [],
    hasCover: s ? s.hasCover : false,
    imgs: s ? s.imgs : 0,
    busy: false,
    dialogs: 0,
  };
  if (t) t.fe = G.fe;
}

// 探针标签 reload：零代价——它没有任何未保存编辑，只是重新水合拿更新的服务端快照
export function simulateProbeReload(tab) {
  tab.reloads.push(new Date().toISOString());
  tab.hydrated = false;
  tab.hydrateAt = Date.now() + 2000;
  tab.fe = null;
}