// night-ssr-signal harness（12-22 followback_unknown 根治回归门）。
// X 主页停发 UserByScreenName XHR 后，nightWatch 取自 debugger 的 profile_signal 恒空，
// 279 单 followback_unknown。兜底=页内重取同一 URL 的 SSR 文本，从
// \"relationship_perspectives\":{...\"followed_by\":false...},\"rest_id\":\"<uid>\"
// 按目标的 uid 精确取值。本 harness 从真实 browser-extension/night-review.js 提取
// nightSsrSignal 在 vm 里跑（假 chrome.scripting/fetch/location），覆盖：真/假、冲突、
// 无该字段、只有 super_followed_by/is_followed_by、其它 uid 不污染、非 200、文档不一致、
// 短文本、fetch 抛错，以及接线源级断言。宁缺勿猜：任何不确定一律返回 null。
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const SRC = fs.readFileSync(path.join(__dirname, "..", "browser-extension", "night-review.js"), "utf8");
let pass = 0, failn = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else { failn++; console.log("FAIL", name, extra || ""); }
}

const A = SRC.indexOf("async function nightSsrSignal(");
const B = SRC.indexOf("async function nightWatch(");
ck("提取 nightSsrSignal 源码块", A >= 0 && B > A, `a=${A} b=${B}`);
const FN = SRC.slice(A, B).trim();

const UID = "1795737220340428800";
const OTHER = "1577241403";
const PAD = "x".repeat(1200);

function seg(uid, followedBy, withField = true) {
  const inner = withField
    ? `\\"blocked_by\\":false,\\"blocking\\":false,\\"followed_by\\":${followedBy},\\"following\\":false,\\"muting\\":false`
    : `\\"muting\\":false`;
  return `\\"relationship_counts\\":{\\"followers\\":10757,\\"following\\":3},\\"relationship_perspectives\\":{${inner}},\\"rest_id\\":\\"${uid}\\",\\"subscribers_count\\":0`;
}

// 运行真实 nightSsrSignal：chrome.scripting.executeScript 在沙箱里真调 func。
async function runScenario({ html = null, status = 200, documentId = "doc-a", seenDoc = "doc-a",
                             uid = UID, frameId = 0, fetchThrows = false } = {}) {
  const calls = [];
  const sandbox = {
    location: { href: "https://x.com/targetuser" },
    fetch: async (url, init) => {
      calls.push({ url, init });
      if (fetchThrows) throw new Error("network down");
      return { status, text: async () => html };
    },
    chrome: {
      scripting: {
        executeScript: async (opts) => {
          calls.push({ target: opts.target, args: opts.args });
          const value = await opts.func(...opts.args);
          return [{ frameId, documentId, result: value }];
        },
      },
    },
    Date, JSON, RegExp, String, Number, Math, Array, Object, Error, Promise, TypeError,
  };
  vm.createContext(sandbox);
  vm.runInContext(FN + "\nthis.__nightSsrSignal=nightSsrSignal;", sandbox);
  const seen = { entry: { documentId: seenDoc } };
  const diag = {};
  const out = await sandbox.__nightSsrSignal(12345, { uid }, seen, diag);
  return { out, calls, diag };
}

(async () => {
  // 1. 真实样本形态：目标 uid followed_by=false → false 信号
  {
    const html = PAD + seg(OTHER, true) + seg(UID, false) + seg(UID, false);
    const { out, calls } = await runScenario({ html });
    ck("false 信号返回 uid/followed_by", out && out.uid === UID && out.followed_by === false, JSON.stringify(out));
    ck("observed_at 是可解析 ISO 时刻", typeof out?.observed_at === "string" && Number.isFinite(Date.parse(out.observed_at)));
    ck("fetch 带 credentials:include 且是 location.href", calls.some(c => c.init?.credentials === "include"));
    ck("executeScript target 是 tab+frameIds[0]", calls.some(c => c.target?.tabId === 12345 && Array.isArray(c.target?.frameIds)));
  }
  // 2. followed_by=true（回关确认）
  {
    const html = PAD + seg(UID, true);
    const { out } = await runScenario({ html });
    ck("true 信号返回 followed_by:true", out && out.followed_by === true, JSON.stringify(out));
  }
  // 3. 同 uid 多条记录值冲突 → null（宁缺勿猜）
  {
    const html = PAD + seg(UID, true) + seg(UID, false);
    const { out } = await runScenario({ html });
    ck("冲突值 → null", out === null, JSON.stringify(out));
  }
  // 4. 只有其它 uid → null
  {
    const html = PAD + seg(OTHER, true) + seg(OTHER, false) + seg(UID, false, false);
    const { out } = await runScenario({ html });
    ck("其它 uid 不污染，目标缺 followed_by → null", out === null, JSON.stringify(out));
  }
  // 5. 只有 super_followed_by / is_followed_by 字段（无 relationship_perspectives.followed_by）
  {
    const html = PAD + `\\"super_followed_by\\":false,\\"is_followed_by\\":false,\\"rest_id\\":\\"${UID}\\"`;
    const { out } = await runScenario({ html });
    ck("super_followed_by/is_followed_by 不当作 followed_by", out === null, JSON.stringify(out));
  }
  // 6. 目标用户只有 relationship_perspectives:{muting:false}（block6 形态）→ null
  {
    const html = PAD + seg(UID, "false", false);
    const { out } = await runScenario({ html });
    ck("relationship_perspectives 无 followed_by → null", out === null, JSON.stringify(out));
  }
  // 7. 非 200 → null
  {
    const html = PAD + seg(UID, false);
    const { out } = await runScenario({ html, status: 403 });
    ck("HTTP 403 → null", out === null, JSON.stringify(out));
  }
  // 8. 文档已换（documentId 不一致）→ null
  {
    const html = PAD + seg(UID, false);
    const { out } = await runScenario({ html, documentId: "doc-b", seenDoc: "doc-a" });
    ck("documentId 不一致 → null", out === null, JSON.stringify(out));
  }
  // 9. 文本过短（网页被挡/错误页）→ null
  {
    const { out } = await runScenario({ html: "too short " + seg(UID, false) });
    ck("短文本 → null", out === null, JSON.stringify(out));
  }
  // 10. fetch 抛错 → null
  {
    const { out } = await runScenario({ html: PAD + seg(UID, false), fetchThrows: true });
    ck("fetch 抛错 → null", out === null, JSON.stringify(out));
  }
  // 11. frameId 非 0 → null
  {
    const html = PAD + seg(UID, false);
    const { out } = await runScenario({ html, frameId: 3 });
    ck("frameId 非 0 → null", out === null, JSON.stringify(out));
  }
  // 12. ssr_diag：成功与失败都落结构化原因/计数，不含 HTML 或凭证。
  {
    const html = PAD + seg(UID, false);
    const ok = await runScenario({ html });
    ck("成功 diag 标 http/html/位置计数", ok.diag.http_status === 200 && ok.diag.html_len === html.length &&
      ok.diag.reason === null && ok.diag.rest_uid_count >= 1 && ok.diag.legacy_fb_hits >= 1, JSON.stringify(ok.diag));
    const forbidden = await runScenario({ html, status: 403 });
    ck("非 200 diag reason=non_200", forbidden.diag.reason === "non_200" && forbidden.diag.http_status === 403, JSON.stringify(forbidden.diag));
    const missing = await runScenario({ html: PAD });
    ck("无命中 diag 含 has_perspectives/has_uid", missing.diag.reason === "no_match" &&
      missing.diag.has_perspectives === false && missing.diag.has_uid === false, JSON.stringify(missing.diag));
    const doc = await runScenario({ html, documentId: "doc-b", seenDoc: "doc-a" });
    ck("文档不一致 diag reason=doc_mismatch", doc.out === null && doc.diag.reason === "doc_mismatch", JSON.stringify(doc.diag));
  }
  // 13. 接线源级断言：循环里兜底调用 + 只试一次 + trace 诊断字段
  ck("接线：循环内调用 nightSsrSignal", SRC.includes("signal=await nightSsrSignal(tabId,ctx,seen,ssrDiag);"));
  ck("接线：每文档只试一次", SRC.includes("let ssrTried=null;") && SRC.includes("ssrTried!==seen.entry.documentId"));
  ck("接线：trace.ssr_signal/ssr_diag 诊断", SRC.includes("trace.ssr_signal=signal?{followed_by:signal.followed_by}:null;") && SRC.includes("trace.ssr_diag=ssrDiag;"));
  ck("接线：badge 为真不走 SSR", SRC.includes("&&!seen.result.badge&&"));

  console.log(`${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})();
