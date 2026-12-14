// B-014 离线仿真共享状态：一个进程内 mock-cdp9368 与 mock-child-process 共用的假 X 世界。
// 双状态机设计是复刻事故机制的关键——fe（前端编辑器态）与 server（服务端持久化草稿）
// 是两套独立状态：setCover 只动 fe，applyDialog 才按场景决定 server 是否落封面。
// persist_fail 场景下 fe.hasCover=true 而 server.hasCover 永远 false：
// 前端「移除照片」按钮照样在，服务端就是没存上——这正是 12-14 事故的签名。
const KEY = "__b014_mock_state";
if (!globalThis[KEY]) {
  const scenario = process.env.B014_SCENARIO || "persist_ok";
  globalThis[KEY] = {
    scenario,
    draftId: "2132429999999999001",
    postId: "2132429999999999002",
    postUrl: "https://x.com/ymtuanlive/status/2132429999999999002",
    fe: null,        // 前端编辑器态（composer/title/blocks/hasCover/imgs/dialogs/busy）
    server: null,    // 服务端持久化草稿（title/blocks/hasCover/imgs）
    nav: { loc: "https://x.com/compose/articles", confirmDialog: false },
    published: false,
    publishCount: 0,
    deleted: false,
    reloadCount: 0,
  };
}
export const G = globalThis[KEY];

export const ZW = "​";

export function freshEditor() {
  return { composer: true, title: "", blocks: [], hasCover: false, imgs: 0, busy: false, dialogs: 0 };
}

// reload 模拟：前端态整体丢弃，从服务端草稿重建——服务器没存的东西 reload 后必然消失。
export function simulateReload() {
  G.reloadCount++;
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
}
