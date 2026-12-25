// x-lists 判停机制 harness（2026-12-21 判停修复终版，A 方案扩展+服务端合同同步）。
// 直接 eval 正式 browser-extension/x-lists.js，用假时钟 + 脚本化 adapter 驱动
// 真实 run()，覆盖：
//   A. 判停证据过滤与正常边界：判停证据只认 original + text 非空 + 时间可解析；
//      先见 (win.start,win.end] 窗口内有效 original，之后出现第 1 条 <=win.start
//      的有效旧帖即 boundary_reached（1 条即停，不凑数、不要求跨批）。
//      负例：text 空的旧帖不算；context 旧帖不算（核心回归，防 context 假到底）；
//      context 旧帖后出现有效 original 旧帖才停；同批旧帖后又出现窗口帖会清尾。
//   B. 空窗口：未见窗口内有效 original 但出现第 1 条有效旧帖 → empty_window，
//      不再滚进更早年份；context 旧帖/文字空窗口帖不触发误停。
//   C. 120 分钟总预算：循环头与 observe 后两处检查，超时保留已采数据（time_budget）；
//      同批既到界又到点时正常边界优先。
//   D. 水合失败否决：实质正文行 record:null 阻断本批判停并清 tail；
//      posted_at_raw 缺失仍 fail-closed 为 timeline_gap("post_time_missing")。
//   E. 禁止深滚：第 1 条有效旧帖出现即停，2023 后续快照从未读取。
//   F. gap/上下文桥回归：no_continuous_batch_overlap 仍 timeline_gap；
//      pendingContext 未解除时不判停，解除后可停。
const fs = require("fs");
const path = require("path");

const xlistsSrc = fs.readFileSync(
  path.join(__dirname, "..", "browser-extension", "x-lists.js"), "utf8");

// ---------- 结果记账 ----------
let pass = 0, fail = 0;
const results = [];
function check(name, cond, extra) {
  if (cond) { pass++; results.push(`PASS ${name}`); }
  else { fail++; results.push(`FAIL ${name}${extra !== undefined ? " :: " + extra : ""}`); }
}
async function section(name, fn) {
  try { await fn(); }
  catch (e) { check(`${name}.unexpected-throw`, false, String(e && e.stack || e).slice(0, 400)); }
}

// ---------- 假时钟 + 假页面环境 ----------
const realSetTimeout = globalThis.setTimeout;
const realDateNow = Date.now;
let fakeNow = 0;
const fakeWindow = { scrollY: 0, scrollTo(x, y) { this.scrollY = y; } };
const fakeDocument = {
  visibilityState: "visible",
  body: { innerText: "" },
  documentElement: { translate: true, classList: { contains() { return false; } } },
  head: { querySelector() { return null; } },
  querySelector() { return null; },
  querySelectorAll() { return []; },
  scrollingElement: { scrollTop: 0, scrollHeight: 0, clientHeight: 0 },
};
const LIST_URL = "https://x.com/i/lists/2082851520417255750";
const fakeLocation = { href: LIST_URL, pathname: "/i/lists/2082851520417255750" };

globalThis.setTimeout = (fn) => setImmediate(fn);
globalThis.window = fakeWindow;
globalThis.document = fakeDocument;
globalThis.location = fakeLocation;
Date.now = () => fakeNow;

eval(xlistsSrc);
const ListsRun = globalThis.YangmaoLists.run;
const CAPFN = globalThis.YangmaoLists.captureBatchInPage;

// ---------- 窗口与假件 ----------
const DAY = "2026-12-21";
const WINDOW_START = "2026-12-20T03:30:00+08:00";
const WINDOW_END = "2026-12-21T03:30:00+08:00";
const T0 = Date.parse(WINDOW_START);
const T1 = Date.parse(WINDOW_END);
const BASE_NOW = Date.parse("2026-12-21T09:00:00+08:00");
const BUDGET_MS = 120 * 60_000;
const NEWER = T1 + 2 * 3600_000;                 // 比窗口更新(>win.end)
const IN1 = T0 + 2 * 3600_000;                   // 窗口内
const IN2 = T0 + 3 * 3600_000;                   // 窗口内
const oldAt = (i) => T0 - i * 3600_000;          // i=0 恰为窗口起点(<=win.start 旧区)

function makeGrant(overrides) {
  const win = Object.assign({
    date: DAY, shift: "morning",
    start: WINDOW_START, daily_start: WINDOW_START, end: WINDOW_END,
  }, overrides || {});
  return {
    jobId: 9001, lease: "lease-stoplogic-harness", tabId: 1,
    packet: { list_url: LIST_URL, window: win },
  };
}

function clone(v) { return JSON.parse(JSON.stringify(v)); }

function makeAdapter(snapshots, hooks) {
  hooks = hooks || {};
  let reads = 0, scrolls = 0;
  const adapter = {
    evalIn: async (tabId, fn) => {
      if (fn === CAPFN) {
        const idx = reads++;
        const source = snapshots[Math.min(idx, snapshots.length - 1)];
        if (source === undefined) throw new Error("snapshot_exhausted");
        return clone(typeof source === "function" ? source(idx) : source);
      }
      // visibleStopInPage / scrollYInPage / scrollTopInPage / location.href
      return fn.call(globalThis);
    },
    navigate: async () => {},
    scroll: async (tabId, distance) => {
      scrolls++;
      if (hooks.onScroll) hooks.onScroll(scrolls, { reads });
      if (hooks.throwOnScroll !== undefined && scrolls >= hooks.throwOnScroll) {
        throw new Error("harness_scroll_stop");
      }
      return { from: 100, distance };
    },
    guard: async () => {},
    networkStops: async () => ({ full: null, narrow: [] }),
  };
  return { adapter, stats: { get reads() { return reads; }, get scrolls() { return scrolls; } } };
}

function mkRecord(sid, ms, opts) {
  opts = opts || {};
  const posted = (ms === null || ms === undefined) ? ""
    : (typeof ms === "string" ? ms : new Date(ms).toISOString());
  return {
    record: {
      status_id: String(sid), author: "ymtuanlive",
      url: `https://x.com/ymtuanlive/status/${sid}`,
      posted_at_raw: posted,
      timeline_kind: opts.kind || "original",
      text: opts.text !== undefined ? opts.text : `post ${sid}`,
      images: [], likes: "1", reposts: "0", replies: "0",
      metrics_raw: { aria: null, parsed: {}, note: null },
    },
    probe: opts.probe || {},
  };
}
const orig = (sid, ms, text) => mkRecord(sid, ms, text !== undefined ? { text } : undefined);
const ctx = (sid, ms) => mkRecord(sid, ms, { kind: "context", text: "回复上下文 / 转帖 / 推荐 / 广告" });
function exhausted(head) {
  return {
    record: null,
    probe: {
      hydration_retry: { rounds: 1, waited_ms: 2000, resolved: false },
      dom_at_enumeration: {
        text_head_80: head || "substantive body without canonical anchor",
        inner_text_len: 147, has_time_pattern: true, role_distribution: { img: 3 },
      },
    },
  };
}
function snap(records) {
  return { records, geometry: { y: 100, height: 9000, viewport: 800 }, visibility: "visible" };
}

function tailIds(result) {
  return (result.boundary.older_tail || []).map((w) => w.status_id);
}
function tailBatches(result) {
  return [...new Set((result.boundary.older_tail || []).map((w) => w.batch))].sort((a, b) => a - b);
}
function tailNonIncreasing(result) {
  const byId = new Map((result.posts || []).map((p) => [p.status_id, p]));
  const stamps = (result.boundary.older_tail || []).map((w) => Date.parse(byId.get(w.status_id).posted_at_raw));
  return stamps.every((s, i) => i === 0 || stamps[i - 1] >= s);
}
function postIds(result) {
  return (result.posts || []).map((p) => p.status_id).sort();
}

(async () => {

  // ============================ A. 判停证据过滤与正常边界 ============================
  // A1: 新帖区 → 窗口内有效 original（含 win.end 边界）→ 后续批次出现第 1 条有效旧帖
  //     （恰为 win.start）即 boundary_reached；1 条即停、无需凑数/跨批。
  await section("A1", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000101", NEWER);
    const N2 = orig("1100000000000000102", NEWER);
    const W1 = orig("1200000000000000201", T1);      // 恰在 win.end（inclusive）
    const W2 = orig("1200000000000000202", IN1);
    const O1 = orig("1300000000000000301", T0);      // 恰在 win.start（<= 旧区）
    const snaps = [
      snap([N1, N2]),
      snap([N2, W1, W2]),
      snap([W2, O1]),
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("A1.stop", b.stop_reason === "boundary_reached", b.stop_reason);
    check("A1.complete", b.complete === true, b.complete);
    check("A1.no-gap", b.timeline_gap === false && b.gap_reason === null, b.gap_reason);
    check("A1.tail-1", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
    check("A1.tail-batch-2", JSON.stringify(tailBatches(res)) === "[2]", JSON.stringify(tailBatches(res)));
    check("A1.tail-monotonic", tailNonIncreasing(res));
    check("A1.stopped-at-batch-2", b.batches.length === 3, `batches=${b.batches.length}`);
    check("A1.no-scroll-after-stop", h.stats.scrolls === 2 && h.stats.reads === 3, `scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
    check("A1.count", res.count === 5, res.count);
    check("A1.daily-boundary", res.daily_boundary.complete === true
      && res.daily_boundary.stop_reason === "boundary_reached"
      && res.daily_boundary.through_batch === 2, JSON.stringify(res.daily_boundary));
  });

  // A2: 窗口帖与第 1 条有效旧帖同批（先窗口后旧）→ 同一批即停。
  await section("A2", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000111", NEWER);
    const W1 = orig("1200000000000000211", IN1);
    const O1 = orig("1300000000000000311", oldAt(0));
    const h = makeAdapter([snap([N1]), snap([N1, W1, O1])]);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("A2.stop-same-batch", b.stop_reason === "boundary_reached" && b.complete === true, b.stop_reason);
    check("A2.tail-1", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
    check("A2.batches-2", b.batches.length === 2 && h.stats.scrolls === 1 && h.stats.reads === 2,
      `batches=${b.batches.length} scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
  });

  // A3: 同批旧帖之后又出现窗口内原帖会清空旧区尾段，不提前停；后续干净旧区才停。
  await section("A3", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000121", NEWER);
    const W1 = orig("1200000000000000221", IN1);
    const W2 = orig("1200000000000000222", IN2);
    const O1 = orig("1300000000000000321", oldAt(0));
    const O2 = orig("1300000000000000322", oldAt(1));
    const O3 = orig("1300000000000000323", oldAt(2));
    const snaps = [
      snap([N1, W1]),
      snap([W1, O1, O2, W2]),    // O1,O2 入尾后被同批 W2 清空 → 不得停
      snap([W2, O3]),
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("A3.stop-after-reset", b.stop_reason === "boundary_reached", b.stop_reason);
    check("A3.not-stopped-in-batch1", b.batches.length === 3, `batches=${b.batches.length}`);
    check("A3.tail-only-post-reset", tailIds(res).join() === O3.record.status_id, JSON.stringify(tailIds(res)));
    check("A3.tail-batch-2", JSON.stringify(tailBatches(res)) === "[2]", JSON.stringify(tailBatches(res)));
    check("A3.scrolls", h.stats.scrolls === 2 && h.stats.reads === 3, `scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
  });

  // A4: text 为空的 original 行（无正文，如纯媒体/空壳）不作判停证据；后续有效旧帖才停。
  await section("A4", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000131", NEWER);
    const W1 = orig("1200000000000000231", IN1);
    const OEmpty = orig("1300000000000000331", oldAt(0), "");   // original 但 text 空
    const OValid = orig("1300000000000000332", oldAt(1));        // 有效旧帖
    const snaps = [
      snap([N1, W1]),
      snap([W1, OEmpty]),          // 不得停
      snap([OEmpty, OValid]),      // 有效旧帖 → 停
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("A4.text-empty-not-evidence", b.batches.length === 3, `batches=${b.batches.length}`);
    check("A4.stop-on-valid-old", b.stop_reason === "boundary_reached" && b.complete === true, b.stop_reason);
    check("A4.tail-excludes-text-empty", tailIds(res).join() === OValid.record.status_id, JSON.stringify(tailIds(res)));
    check("A4.text-empty-still-collected", postIds(res).includes(OEmpty.record.status_id), JSON.stringify(postIds(res)));
    check("A4.scrolls", h.stats.scrolls === 2 && h.stats.reads === 3, `scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
  });

  // A5（修订核心回归①）: 旧区先出现的全是 context 行（回复上下文链/转帖/广告），
  //     没有任何 original 旧帖 → 绝不触发判停（防 context 假到底）。
  await section("A5", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000141", NEWER);
    const W1 = orig("1200000000000000241", IN1);
    const C1 = ctx("1400000000000000341", oldAt(0));
    const C2 = ctx("1400000000000000342", oldAt(1));
    const C3 = ctx("1400000000000000343", oldAt(2));
    const C4 = ctx("1400000000000000344", oldAt(3));
    const snaps = [
      snap([N1, W1]),
      snap([W1, C1, C2]),          // 旧区全是 context → 不算证据
      snap([C2, C3, C4, W1]),      // 仍全是 context（W1 为已见 original，仅维持重叠）
    ];
    const h = makeAdapter(snaps, { throwOnScroll: 3 });
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("A5.context-old-never-stops", b.stop_reason === "scroll_failed", b.stop_reason);
    check("A5.not-complete", b.complete === false, b.complete);
    check("A5.no-gap", b.timeline_gap === false && b.gap_reason === null, b.gap_reason);
    check("A5.empty-tail", tailIds(res).length === 0, JSON.stringify(tailIds(res)));
    check("A5.context-rows-collected", res.count === 6, res.count);
    check("A5.batches-reads", b.batches.length === 3 && h.stats.reads === 3, `batches=${b.batches.length} reads=${h.stats.reads}`);
  });

  // A6（修订核心回归②）: 窗口内 original 之后出现第 1 条有效 original 旧帖即停；
  //     同批混入的 context 旧帖不进入 witness。
  await section("A6", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000151", NEWER);
    const W1 = orig("1200000000000000251", IN1);
    const C1 = ctx("1400000000000000351", oldAt(0));
    const C2 = ctx("1400000000000000352", oldAt(1));
    const O1 = orig("1300000000000000353", oldAt(2));
    const snaps = [
      snap([N1, W1]),
      snap([W1, C1, C2, O1]),
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("A6.stop-on-first-original-old", b.stop_reason === "boundary_reached" && b.complete === true, b.stop_reason);
    check("A6.tail-only-original", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
    check("A6.batches-2", b.batches.length === 2 && h.stats.scrolls === 1 && h.stats.reads === 2,
      `batches=${b.batches.length} scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
  });

  // 同屏先出现转帖上下文，再出现同 ID 的原帖副本。两个顺序都不得截断本轮。
  await section("A6-duplicate", async () => {
    for (const reversed of [false, true]) {
      fakeNow = BASE_NOW;
      const W1 = orig("2135558760420778410", IN1);
      const id = "2133863334109950221";
      const mixed = [ctx(id, oldAt(110)), orig(id, oldAt(110))];
      if (reversed) mixed.reverse();
      const W2 = orig("2135558668678803656", IN2);
      const O1 = orig("1300000000000000353", oldAt(1));
      const h = makeAdapter([snap([W1, ...mixed]), snap([W1, ...mixed, W2, O1])]);
      const res = await ListsRun(makeGrant(), h.adapter);
      check("mixed.reads-next-post", h.stats.reads === 2 && res.posts.some(p => p.status_id === W2.record.status_id), h.stats.reads);
      check("mixed.proof", tailIds(res).join() === O1.record.status_id &&
        res.daily_boundary.older_tail[0].status_id === O1.record.status_id, JSON.stringify(tailIds(res)));
    }
  });

  // A7: 坏窗口（win.end 不可解析或 <= win.start）fail-closed。
  await section("A7", async () => {
    fakeNow = BASE_NOW;
    const bad1 = makeGrant({ end: WINDOW_START });
    const bad2 = makeGrant({ end: undefined });
    let e1 = null, e2 = null;
    try { await ListsRun(bad1, makeAdapter([snap([])]).adapter); } catch (e) { e1 = e; }
    try { await ListsRun(bad2, makeAdapter([snap([])]).adapter); } catch (e) { e2 = e; }
    check("A7.end<=start-rejected", !!e1 && /窗口无效/.test(e1.message), e1 && e1.message);
    check("A7.end-missing-rejected", !!e2 && /窗口无效/.test(e2.message), e2 && e2.message);
  });

  // ============================ B. 空窗口 ============================
  // B1: 从未见窗口内有效 original，旧区出现第 1 条有效旧帖 → empty_window；
  //     保留已采帖，不再读后续 2023 快照。
  await section("B1", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000161", NEWER);
    const N2 = orig("1100000000000000162", NEWER);
    const O1 = orig("1300000000000000361", oldAt(0));
    const deep = [
      snap([orig("2000000000000000001", Date.parse("2023-05-01T00:00:00+08:00"))]),
      snap([orig("2000000000000000002", Date.parse("2023-04-30T00:00:00+08:00"))]),
    ];
    const h = makeAdapter([snap([N1, N2]), snap([N2, O1]), ...deep]);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("B1.stop", b.stop_reason === "empty_window", b.stop_reason);
    check("B1.complete", b.complete === true, b.complete);
    check("B1.no-gap", b.timeline_gap === false && b.gap_reason === null, b.gap_reason);
    check("B1.tail-1", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
    check("B1.tail-batch-1", JSON.stringify(tailBatches(res)) === "[1]", JSON.stringify(tailBatches(res)));
    check("B1.keeps-posts", res.count === 3 && postIds(res).every((id) => !id.startsWith("2000")), `${res.count} ${JSON.stringify(postIds(res))}`);
    check("B1.no-deep-read", h.stats.reads === 2 && h.stats.scrolls === 1, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
    check("B1.daily-empty-window", res.daily_boundary.complete === true
      && res.daily_boundary.stop_reason === "empty_window" && res.daily_boundary.through_batch === 1,
      JSON.stringify(res.daily_boundary));
  });

  // B2: 空窗口遇 context 旧帖不算证据；出现有效 original 旧帖才 empty_window。
  await section("B2", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000171", NEWER);
    const C1 = ctx("1400000000000000371", oldAt(0));
    const O1 = orig("1300000000000000371", oldAt(1));
    const snaps = [
      snap([N1]),
      snap([N1, C1]),              // context 旧帖不算 → 不得 empty_window
      snap([N1, C1, O1]),          // 有效旧帖 → empty_window
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("B2.not-at-context-only", b.batches.length === 3, `batches=${b.batches.length}`);
    check("B2.stop", b.stop_reason === "empty_window" && b.complete === true, b.stop_reason);
    check("B2.tail-only-original", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
  });

  // B3: 窗口内 text 为空的 original 行不构成“已见窗口内原帖”，空窗口路径不被绕成 boundary_reached。
  await section("B3", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000181", NEWER);
    const WEmpty = orig("1200000000000000281", IN1, "");   // 窗口内 original 但无正文
    const O1 = orig("1300000000000000381", oldAt(0));
    const snaps = [snap([N1, WEmpty]), snap([WEmpty, O1])];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("B3.text-empty-window-not-seen", b.stop_reason === "empty_window", b.stop_reason);
    check("B3.complete", b.complete === true && b.timeline_gap === false, `${b.complete} ${b.timeline_gap}`);
    check("B3.tail", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
  });

  // ============================ C. 120 分钟时间预算 ============================
  // C1: 循环头检查：第 5 次 scroll 推到旧 45 分钟预算仍继续，
  //     第 8 次 scroll 把假时钟推到 120 分钟整，下一批循环头即停，
  //     保留已采 8 批数据，不再读第 9 批、不再 scroll。
  await section("C1", async () => {
    fakeNow = BASE_NOW;
    const anchor = orig("1100000000000000181", NEWER);
    const fresh = (i) => orig(`11000000000000002${String(i).padStart(2, "0")}`, NEWER + i * 1000);
    const snaps = Array.from({ length: 12 }, (_, i) => snap([anchor, fresh(i)]));
    const h = makeAdapter(snaps, {
      onScroll: (n) => {
        if (n === 5) fakeNow = BASE_NOW + 45 * 60_000;
        if (n === 8) fakeNow = BASE_NOW + BUDGET_MS;
      },
    });
    const batchesSeen = [];
    const res = await ListsRun(makeGrant(), h.adapter, async (batch, rows) => {
      batchesSeen.push({ batch, ids: rows.map((r) => r.status_id) });
    });
    const b = res.boundary;
    check("C1.stop", b.stop_reason === "time_budget", b.stop_reason);
    check("C1.not-complete", b.complete === false && !/collect_failed/.test(b.stop_reason), `${b.complete} ${b.stop_reason}`);
    check("C1.no-gap", b.timeline_gap === false, b.gap_reason);
    check("C1.reads-scrolls", h.stats.reads === 8 && h.stats.scrolls === 8, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
    check("C1.keeps-collected", res.count === 9 && postIds(res).includes(fresh(7).record.status_id), `count=${res.count}`);
    check("C1.onbatch", batchesSeen.length === 8 && batchesSeen[7].batch === 7, `len=${batchesSeen.length}`);
    check("C1.batches", b.batches.length === 8 && b.scroll_trace.length === 8, `batches=${b.batches.length} trace=${b.scroll_trace.length}`);
    check("C1.daily-not-complete", res.daily_boundary.complete === false, JSON.stringify(res.daily_boundary));
  });

  // C2: observe() 之后检查：第 3 批 onBatch 时到点（本批循环头已放行），
  //     本批 rows 已入 seen/onBatch；observe 后立即 time_budget，不再 scroll。
  await section("C2", async () => {
    fakeNow = BASE_NOW;
    const anchor = orig("1100000000000000191", NEWER);
    const fresh = (i) => orig(`11000000000000003${String(i).padStart(2, "0")}`, NEWER + i * 1000);
    const snaps = Array.from({ length: 12 }, (_, i) => snap([anchor, fresh(i)]));
    const h = makeAdapter(snaps);
    const batchesSeen = [];
    const res = await ListsRun(makeGrant(), h.adapter, async (batch, rows) => {
      batchesSeen.push({ batch, ids: rows.map((r) => r.status_id) });
      if (batch === 2) fakeNow = BASE_NOW + BUDGET_MS;
    });
    const b = res.boundary;
    check("C2.stop", b.stop_reason === "time_budget", b.stop_reason);
    check("C2.batch-rows-kept", res.count === 4 && postIds(res).includes(fresh(2).record.status_id), `count=${res.count}`);
    check("C2.no-extra-scroll", h.stats.scrolls === 2 && h.stats.reads === 3, `scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
    check("C2.onbatch-3", batchesSeen.length === 3 && batchesSeen[2].ids.includes(fresh(2).record.status_id), `len=${batchesSeen.length}`);
    check("C2.trace-3", b.batches.length === 3 && b.scroll_trace.length === 3, `batches=${b.batches.length} trace=${b.scroll_trace.length}`);
  });

  // C3: 同一批 observe 既到界又到点：正常边界优先，且本批 rows 保留。
  await section("C3", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000195", NEWER);
    const W1 = orig("1200000000000000295", IN1);
    const O1 = orig("1300000000000000395", oldAt(0));
    const h = makeAdapter([snap([N1]), snap([N1, W1, O1])]);
    const res = await ListsRun(makeGrant(), h.adapter, async (batch) => {
      if (batch === 1) fakeNow = BASE_NOW + BUDGET_MS;
    });
    check("C3.boundary-wins", res.boundary.stop_reason === "boundary_reached" && res.boundary.complete === true, res.boundary.stop_reason);
    check("C3.rows-kept", res.count === 3 && tailIds(res).join() === O1.record.status_id, `count=${res.count} tail=${JSON.stringify(tailIds(res))}`);
    check("C3.no-extra-scroll", h.stats.scrolls === 1 && h.stats.reads === 2, `scrolls=${h.stats.scrolls} reads=${h.stats.reads}`);
  });

  // ============================ D. 水合失败否决 ============================
  // D1: 本应到界的批次混入 1 条水合耗尽的实质正文行 → 否决本批判停并清空 tail、
  //     记 anomaly_rows、不 markGap；下一批干净有效旧帖出现后才停。
  await section("D1", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000501", NEWER);
    const W1 = orig("1200000000000000601", IN1);
    const O1 = orig("1300000000000000501", oldAt(0));
    const O2 = orig("1300000000000000502", oldAt(1));
    const O3 = orig("1300000000000000503", oldAt(2));
    const EXH = exhausted("real substantive post without canonical anchor");
    const snapFail = snap([W1, O1, EXH, O2]);
    const snaps = [
      snap([N1, W1]),
      snapFail,                    // 枯竭行不触发整屏重抓（2026-12-22 站长令）
      snap([O2, O3]),
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("D1.veto-then-stop-later", b.stop_reason === "boundary_reached" && b.complete === true, b.stop_reason);
    check("D1.not-stopped-in-veto-batch", b.batches.length === 3, `batches=${b.batches.length}`);
    check("D1.veto-cleared-tail", tailIds(res).join() === O3.record.status_id, JSON.stringify(tailIds(res)));
    check("D1.no-gap", b.timeline_gap === false && b.gap_reason === null, b.gap_reason);
    check("D1.anomaly-row", Array.isArray(b.anomaly_rows) && b.anomaly_rows.length === 1
      && b.anomaly_rows[0].skipped_reason === "hydration_exhausted"
      && b.anomaly_rows[0].batch === 1 && b.anomaly_rows[0].retry_rounds === 1
      && b.anomaly_rows[0].previous_status_id === O1.record.status_id
      && b.anomaly_rows[0].next_status_id === O2.record.status_id, JSON.stringify(b.anomaly_rows));
    check("D1.no-unextracted", !b.unextracted_rows || b.unextracted_rows.count === 0, JSON.stringify(b.unextracted_rows && b.unextracted_rows.count));
    check("D1.reads", h.stats.reads === 3 && h.stats.scrolls === 2, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
    check("D1.count", res.count === 5, res.count);
  });

  // D2: 窗口真帖 record:null 水合耗尽：下方旧帖本可直接判 empty_window，
  //     但本批被否决，不得判停（此处随后 scroll 抛错收尾以观察否决）。
  await section("D2", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000511", NEWER);
    const N2 = orig("1100000000000000512", NEWER);
    const O1 = orig("1300000000000000511", oldAt(0));
    const WEXH = exhausted("the only window post failed hydration");
    const snapFail = snap([N2, O1, WEXH]);
    const snaps = [snap([N1, N2]), snapFail];
    const h = makeAdapter(snaps, { throwOnScroll: 2 });
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("D2.not-empty-window", b.stop_reason === "scroll_failed", b.stop_reason);
    check("D2.not-complete", b.complete === false && b.timeline_gap === false && b.gap_reason === null, `${b.complete} gap=${b.gap_reason}`);
    check("D2.tail-cleared", tailIds(res).length === 0, JSON.stringify(tailIds(res)));
    check("D2.anomaly", Array.isArray(b.anomaly_rows) && b.anomaly_rows.length === 1
      && b.anomaly_rows[0].skipped_reason === "hydration_exhausted", JSON.stringify(b.anomaly_rows));
    check("D2.reads", h.stats.reads === 2 && h.stats.scrolls === 2, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
    check("D2.count", res.count === 3, res.count);
  });

  // D4: an unhydrated row on every screen must not keep the reader scrolling
  //     forever: 7 old originals are still vetoed, the 8th ends the veto.
  await section("D4", async () => {
    fakeNow = BASE_NOW;
    const W1 = orig("1200000000000000641", IN1);
    const olds = Array.from({ length: 10 }, (_, i) => orig("13000000000000005" + (40 + i), oldAt(i)));
    const EXH = exhausted("an advert that never hydrates");
    const h = makeAdapter([
      snap([W1, EXH, olds[0], olds[1]]),
      snap([olds[0], olds[1], EXH, olds[2], olds[3], olds[4], olds[5], olds[6]]),
      snap([olds[5], olds[6], EXH, olds[7]]),
      snap([olds[6], olds[7], EXH, olds[8]]),
    ]);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("D4.stops-at-eighth", b.stop_reason === "boundary_reached" && b.batches.length === 3, `${b.stop_reason} batches=${b.batches.length}`);
    check("D4.tail-is-old-original", tailIds(res).join() === olds[7].record.status_id, JSON.stringify(tailIds(res)));
  });

  // D5: an in-window original resets the run, so the veto holds again.
  await section("D5", async () => {
    fakeNow = BASE_NOW;
    const W1 = orig("1200000000000000651", IN1);
    const W2 = orig("1200000000000000652", IN1);
    const olds = Array.from({ length: 8 }, (_, i) => orig("13000000000000005" + (60 + i), oldAt(i)));
    const EXH = exhausted("an advert that never hydrates");
    const h = makeAdapter([
      snap([W1, EXH, ...olds.slice(0, 7)]),
      snap([olds[5], olds[6], EXH, W2, olds[7]]),
    ], { throwOnScroll: 2 });
    const res = await ListsRun(makeGrant(), h.adapter);
    check("D5.run-reset", res.boundary.stop_reason === "scroll_failed", res.boundary.stop_reason);
  });

  // D3: record 存在但 posted_at_raw 缺失/不可解析 → 仍 fail-closed 为
  //     timeline_gap("post_time_missing")，即使同批已出现有效旧帖也不得判 boundary_reached。
  await section("D3", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000521", NEWER);
    const W1 = orig("1200000000000000621", IN1);
    const OMissing = mkRecord("1300000000000000599", "", { text: "missing posted_at_raw" });
    const O1 = orig("1300000000000000521", oldAt(0));
    const h = makeAdapter([snap([N1, W1, OMissing, O1])]);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("D3.timeline-gap", b.stop_reason === "timeline_gap" && b.timeline_gap === true, `${b.stop_reason} gap=${b.timeline_gap}`);
    check("D3.reason", b.gap_reason === "post_time_missing", b.gap_reason);
    check("D3.not-complete", b.complete === false, b.complete);
    check("D3.daily-gap", res.daily_boundary.timeline_gap === true && res.daily_boundary.complete === false, JSON.stringify(res.daily_boundary));
    check("D3.reads", h.stats.reads === 1 && h.stats.scrolls === 0, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
  });

  // ============================ E. 禁止深滚 ============================
  // E1: 2023 快照排在后续队列；第 1 条有效旧帖（第 1 批）出现即停，
  //     scroll 次数封顶 1、reads 封顶 2，2023 快照从未读取、未进入 posts/batches。
  await section("E1", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000701", NEWER);
    const W1 = orig("1200000000000000801", IN1);
    const O1 = orig("1300000000000000701", oldAt(0));
    const deep = Date.parse("2023-05-01T00:00:00+08:00");
    const deepSnaps = Array.from({ length: 20 }, (_, i) => snap([
      orig(`200000000000000${String(i).padStart(4, "0")}`, deep - i * 60_000),
      orig(`200000000000001${String(i).padStart(4, "0")}`, deep - i * 60_000 - 30_000),
      orig(`200000000000002${String(i).padStart(4, "0")}`, deep - i * 60_000 - 60_000),
    ]));
    const snaps = [snap([N1, W1]), snap([W1, O1]), ...deepSnaps];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("E1.stop-at-first-old", b.stop_reason === "boundary_reached", b.stop_reason);
    check("E1.reads-capped", h.stats.reads === 2, h.stats.reads);
    check("E1.scrolls-capped", h.stats.scrolls === 1, h.stats.scrolls);
    check("E1.no-deep-posts", res.posts.every((p) => !p.status_id.startsWith("2000")), JSON.stringify(postIds(res)));
    check("E1.no-deep-trace", b.scroll_trace.every((t) => t.batch <= 1) && b.batches.length === 2, `trace=${b.scroll_trace.length} batches=${b.batches.length}`);
    check("E1.tail", tailIds(res).join() === O1.record.status_id, JSON.stringify(tailIds(res)));
  });

  // ============================ F. gap / 上下文桥回归 ============================
  // F1: 连续两批无任何重叠原帖 → 仍 timeline_gap("no_continuous_batch_overlap")。
  await section("F1", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1100000000000000901", NEWER);
    const W1 = orig("1200000000000000901", IN1);
    const N2 = orig("1100000000000000902", NEWER);
    const W2 = orig("1200000000000000902", IN2);
    const snaps = [snap([N1, W1]), snap([N2, W2])];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("F1.gap-stop", b.stop_reason === "timeline_gap" && b.timeline_gap === true, `${b.stop_reason} gap=${b.timeline_gap}`);
    check("F1.gap-reason", b.gap_reason === "no_continuous_batch_overlap", b.gap_reason);
    check("F1.not-complete", b.complete === false && b.older_tail.length === 0, `${b.complete} tail=${b.older_tail.length}`);
    check("F1.daily-gap", res.daily_boundary.timeline_gap === true, JSON.stringify(res.daily_boundary));
    check("F1.reads", h.stats.reads === 2 && h.stats.scrolls === 1, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
  });

  // F2: pendingContext 未解除时，即使旧区已有有效旧帖也不得判停；
  //     下一批满足上下文桥解除条件后才允许停。
  await section("F2", async () => {
    fakeNow = BASE_NOW;
    const N1 = orig("1500000000000000001", IN1);
    const N2 = orig("1500000000000000002", IN1 + 1000);
    const N3 = orig("1500000000000000003", IN1 + 2000);
    const O1 = orig("1300000000000000951", oldAt(0));
    const O2 = orig("1300000000000000952", oldAt(1));
    const ctxOf = (r) => ctx(r.record.status_id, r.record.posted_at_raw);
    const snaps = [
      // batch0: 窗口内 3 条 original → seenInWindow
      snap([N1, N2, N3]),
      // batch1: N1..N3 整段变 context + 追加有效旧帖 O1 → 形成 pendingContext={N1,N2,N3}
      //         O1 已在尾段，但 pendingContext 未解除 → 不得判停
      snap([ctxOf(N1), ctxOf(N2), ctxOf(N3), O1]),
      // batch2: N1..N3 以完整前缀重叠满足 >=3 桥条件 → pendingContext 解除；O2 入尾后停
      snap([ctxOf(N1), ctxOf(N2), ctxOf(N3), O1, O2]),
    ];
    const h = makeAdapter(snaps);
    const res = await ListsRun(makeGrant(), h.adapter);
    const b = res.boundary;
    check("F2.blocked-at-pending-batch", b.batches.length === 3, `batches=${b.batches.length}`);
    check("F2.stop-after-bridge", b.stop_reason === "boundary_reached" && b.complete === true, b.stop_reason);
    check("F2.pending-cleared", b.context_extension_pending === false, b.context_extension_pending);
    check("F2.no-gap", b.timeline_gap === false && b.gap_reason === null, `${b.gap_reason}`);
    check("F2.tail", tailIds(res).join() === [O1, O2].map((r) => r.record.status_id).join(), JSON.stringify(tailIds(res)));
    check("F2.tail-batches", JSON.stringify(tailBatches(res)) === "[1,2]", JSON.stringify(tailBatches(res)));
    check("F2.reads", h.stats.reads === 3 && h.stats.scrolls === 2, `reads=${h.stats.reads} scrolls=${h.stats.scrolls}`);
  });

  console.log(results.join("\n"));
  console.log(`\n${pass} passed, ${fail} failed`);
  globalThis.setTimeout = realSetTimeout;
  Date.now = realDateNow;
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error("HARNESS CRASH", e && e.stack || e);
  globalThis.setTimeout = realSetTimeout;
  Date.now = realDateNow;
  process.exit(2);
});
