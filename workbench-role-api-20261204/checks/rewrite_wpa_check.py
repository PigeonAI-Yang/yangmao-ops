import io

content = """// 过渡页归属与回收决策的离线验证(第三轮口径)。
// 与 target/legacy-readback-tabfix-20261130/article-transport.js 同形的镜像,
// 桩驱动;验证 CTO 第三轮点名的反例:
// 1) 仅凭 pendingUrl===waitingPage 或 url===waitingPage 不能证明同一本机文档,
//    尤其正导航外站时;回收必须有注入探测(documentId+精确地址)支撑。
// 2) 回收只收这一张标签(chrome.tabs.remove),绝不关整窗。
// 3) url undefined/不可见仍永不是空白证据。
const waitingPage = "http://127.0.0.1:8774/browser-extension";

// —— 接管循环镜像(与补丁逐字同形)——
async function adopt(scripted, probeResults) {
  let tab = null, pageDocument = null, lastShape = null;
  const waiting = async () => {};
  for (let round = 0; round < 24; round++) {
    const tabs = scripted[Math.min(round, scripted.length - 1)];
    if (tabs.length > 1) { lastShape = { count: tabs.length, url: tabs[0]?.url ?? null }; break; }
    const only = tabs[0];
    if (only && !only.incognito && Number.isSafeInteger(only.id) &&
        only.url === waitingPage && only.status === "complete" && !only.pendingUrl) {
      const probe = probeResults[Math.min(round, probeResults.length - 1)];
      if (probe?.frameId === 0 && typeof probe.documentId === "string" && probe.result === waitingPage) {
        tab = only; pageDocument = probe.documentId; break;
      }
    }
    lastShape = { count: tabs.length, url: only?.url ?? null, status: only?.status ?? null };
    await waiting();
  }
  return { tab, pageDocument, lastShape };
}

// —— 回收决策镜像(与补丁 finally 分支逐字同形)——
// 返回 {reclaim, tabId}:reclaim 为真时才执行 chrome.tabs.remove(tabId)。
function reclaimDecision(win, probe) {
  if (!win || win.incognito) return { reclaim: false };
  const only = win.tabs?.length === 1 ? win.tabs[0] : null;
  if (!(only && !only.incognito && Number.isSafeInteger(only.id) &&
        only.url === waitingPage && only.status === "complete" && !only.pendingUrl))
    return { reclaim: false };
  if (!(probe?.frameId === 0 && typeof probe.documentId === "string" && probe.result === waitingPage))
    return { reclaim: false };
  return { reclaim: true, tabId: only.id };
}

let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; console.log("PASS", name); } else { fail++; console.log("FAIL", name); } };

(async () => {
  const docId = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4";
  const probe = { frameId: 0, documentId: docId, result: waitingPage };
  const winOf = (tabs) => ({ incognito: false, tabs });

  // —— 接管循环 ——
  const a1 = await adopt([
    [{ id: 1, url: waitingPage, status: "loading", incognito: false }],
    [{ id: 1, url: waitingPage, status: "complete", incognito: false }],
  ], [null, probe]);
  t("接管:loading→complete 后绑定 documentId", a1.tab?.id === 1 && a1.pageDocument === docId);

  const a2 = await adopt([
    [{ id: 1, incognito: false }],
    [{ id: 1, incognito: false }],
    [{ id: 1, incognito: false }],
  ], [probe]);
  t("接管:url undefined 三轮都不接管", !a2.tab);

  const a4 = await adopt([
    [{ id: 1, url: waitingPage, status: "complete", incognito: false },
     { id: 2, url: waitingPage, status: "complete", incognito: false }],
  ], [probe]);
  t("接管:多标签共存归属不明,不接管", !a4.tab && a4.lastShape?.count === 2);

  const a6 = await adopt([
    [{ id: 1, url: waitingPage, status: "complete", incognito: false }],
  ], [{ frameId: 0, documentId: docId, result: "https://x.com/hijacked" }]);
  t("接管:注入读到的地址不符不绑定", !a6.tab);

  const a7 = await adopt([
    [{ id: 1, url: waitingPage, status: "complete", incognito: false }],
  ], [null]);
  t("接管:注入失败不绑定不接管", !a7.tab);

  // —— 回收决策(第三轮:必须探测证实同文档,只收标签)——
  const r1 = reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "complete", incognito: false }]), probe);
  t("回收:committed 过渡页+探测证实→收此标签", r1.reclaim === true && r1.tabId === 7);

  t("回收:url undefined 不可证明身份,不收",
    !reclaimDecision(winOf([{ id: 7, incognito: false }]), probe).reclaim);
  t("回收:url 空串不是证据,不收",
    !reclaimDecision(winOf([{ id: 7, url: "", status: "complete", incognito: false }]), probe).reclaim);

  // CTO 点名反例:仅凭 pendingUrl 不再成立
  t("回收:pendingUrl=过渡页但无探测文档,不收(第三轮收窄)",
    !reclaimDecision(winOf([{ id: 7, url: "", pendingUrl: waitingPage, incognito: false }]), probe).reclaim);
  t("回收:正导航外站(pendingUrl 外站)不收",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "complete", pendingUrl: "https://x.com/home", incognito: false }]), probe).reclaim);

  t("回收:已导航到 x.com 不收",
    !reclaimDecision(winOf([{ id: 7, url: "https://x.com/home", status: "complete", incognito: false }]), probe).reclaim);
  t("回收:已导航到任意外站不收",
    !reclaimDecision(winOf([{ id: 7, url: "https://evil.example/", status: "complete", incognito: false }]), probe).reclaim);

  t("回收:带尾斜杠不算精确地址",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage + "/", status: "complete", incognito: false }]), probe).reclaim);
  t("回收:带查询串不算精确地址",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage + "?x=1", status: "complete", incognito: false }]), probe).reclaim);

  t("回收:地址对但仍在 loading,不收",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "loading", incognito: false }]), probe).reclaim);
  t("回收:注入探测失败(null),不收",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "complete", incognito: false }]), null).reclaim);
  t("回收:探测 result 与过渡页不符,不收",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "complete", incognito: false }]),
      { frameId: 0, documentId: docId, result: "https://x.com/hijacked" }).reclaim);
  t("回收:探测缺 documentId,不收",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "complete", incognito: false }]),
      { frameId: 0, result: waitingPage }).reclaim);

  t("回收:多标签归属不明,不收",
    !reclaimDecision(winOf([
      { id: 7, url: waitingPage, status: "complete", incognito: false },
      { id: 8, url: waitingPage, status: "complete", incognito: false }]), probe).reclaim);
  t("回收:隐身窗口不收",
    !reclaimDecision({ incognito: true, tabs: [{ id: 7, url: waitingPage, status: "complete", incognito: false }] }, probe).reclaim);
  t("回收:隐身标签不收",
    !reclaimDecision(winOf([{ id: 7, url: waitingPage, status: "complete", incognito: true }]), probe).reclaim);
  t("回收:窗口查询失败(null),不收", !reclaimDecision(null, probe).reclaim);

  console.log(`\\n${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
"""
io.open("checks/waitingpage-adoption-check.cjs", "w", encoding="utf-8", newline="\n").write(content)
print("written", len(content))
