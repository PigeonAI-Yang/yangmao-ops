// night-ssr-signal harness（12-22 followback_unknown 根治回归门，12-31 X 序列化漂移扩展）。
// X 主页停发 UserByScreenName XHR 后，nightWatch 取自 debugger 的 profile_signal 恒空。
// 兜底=页内重取同一 URL 的 SSR 文本，按目标 uid 精确读取 escaped/plain 两种序列化；
// SSR 不再内嵌关系对象时，用同页 ct0/bearer 合成当前 UserByScreenName 结构化请求。
// 本 harness 从真实 browser-extension/night-review.js 提取 nightSsrSignal 在 vm 里跑
//（假 chrome.scripting/fetch/location/document），覆盖：真/假、escaped/plain SSR、
// GraphQL 新载体、冲突、无该字段、super_followed_by/is_followed_by、其它 uid/账号不污染、
// 非 200、文档不一致、短文本、fetch 抛错与接线源级断言。宁缺勿猜：任何不确定一律返回 null。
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

function segPlain(uid, followedBy, withField = true) {
  const inner = withField
    ? `"blocked_by":false,"blocking":false,"followed_by":${followedBy},"following":false,"muting":false`
    : `"muting":false`;
  return `"relationship_counts":{"followers":10757,"following":3},"relationship_perspectives":{${inner}},"rest_id":"${uid}","subscribers_count":0`;
}

function apiPayload({ uid = UID, screenName = "targetuser", followedBy = false, legacy = null } = {}) {
  return JSON.stringify({
    data: {
      user: {
        result: {
          __typename: "User",
          rest_id: uid,
          core: { screen_name: screenName, name: screenName },
          relationship_perspectives: {
            blocked_by: false, blocking: false, followed_by: followedBy,
            following: false, live_following: false, muting: false,
          },
          ...(legacy ? { legacy } : {}),
        },
      },
    },
  });
}

// 运行真实 nightSsrSignal：chrome.scripting.executeScript 在沙箱里真调 func。
async function runScenario({ html = null, status = 200, documentId = "doc-a", seenDoc = "doc-a",
                             uid = UID, target = "targetuser", frameId = 0, fetchThrows = false,
                             apiStatus = 403, apiBody = null, apiThrows = false } = {}) {
  const calls = [];
  const sandbox = {
    location: { href: "https://x.com/targetuser" },
    document: { cookie: "ct0=test-csrf" },
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      if (String(url).includes("/graphql/") && String(url).includes("/UserByScreenName")) {
        if (apiThrows) throw new Error("api network down");
        return { status: apiStatus, text: async () => apiBody };
      }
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
    encodeURIComponent, decodeURIComponent,
  };
  vm.createContext(sandbox);
  vm.runInContext(FN + "\nthis.__nightSsrSignal=nightSsrSignal;", sandbox);
  const seen = { entry: { documentId: seenDoc } };
  const diag = {};
  const out = await sandbox.__nightSsrSignal(12345, { uid, target }, seen, diag);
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
  // 12a. 实盘 12-31 诊断形态：HTML 200、169KB、escaped 命中 0、plain
  // relationship_perspectives/followed_by 命中且 rest_id 邻近。plain SSR 直接解析，
  // 不再追加 GraphQL 请求。
  {
    const html = PAD + segPlain(UID, false);
    const { out, calls, diag } = await runScenario({ html, apiStatus: 200, apiBody: apiPayload({}) });
    ck("plain SSR false 信号", out && out.uid === UID && out.followed_by === false, JSON.stringify(out));
    ck("plain SSR diag 计数与 source", diag.reason === null && diag.signal_source === "ssr_html" &&
      diag.rp_count === 0 && diag.rp_plain_count >= 1 && diag.fb_plain_count >= 1 && diag.legacy_fb_hits >= 1,
      JSON.stringify(diag));
    ck("plain SSR 命中时不追加 GraphQL", !calls.some(c => c.url && c.url.includes("/graphql/")), JSON.stringify(calls));
  }
  // 12b. SSR shell/无内嵌关系对象的兜底载体：同页登录态合成
  // UserByScreenName 结构化读取。解析必须按 exact uid+screen_name+布尔字段核验。
  {
    const body = apiPayload({ followedBy: false });
    const html = PAD; // 实盘 shell-only 形态：长度合法但无 relationship_perspectives/rest_id。
    const { out, calls, diag } = await runScenario({ html, apiStatus: 200, apiBody: body });
    const gql = calls.find(c => c.url && c.url.includes("/graphql/") && c.url.includes("/UserByScreenName"));
    ck("GraphQL 新载体 false 信号", out && out.uid === UID && out.followed_by === false, JSON.stringify(out));
    ck("GraphQL diag source/status/len", diag.reason === null && diag.signal_source === "graphql_user_by_screen_name" &&
      diag.api_status === 200 && diag.api_len === body.length, JSON.stringify(diag));
    ck("GraphQL 请求携带同页 ct0 与 bearer", gql && gql.init?.credentials === "include" &&
      gql.init?.headers?.["x-csrf-token"] === "test-csrf" &&
      /^Bearer\s+/.test(gql.init?.headers?.authorization || ""), JSON.stringify(gql?.init?.headers || null));
    ck("GraphQL variables 精确目标 screen_name", gql && decodeURIComponent(gql.url).includes('\"screen_name\":\"targetuser\"'), gql?.url || "missing");
    ck("GraphQL 使用实盘验证过的 /i/api/graphql 路径", gql && gql.url.startsWith("https://x.com/i/api/graphql/"), gql?.url || "missing");
    ck("GraphQL variables 保留实盘模板 withGrokTranslatedBio", gql && decodeURIComponent(gql.url).includes('\"withGrokTranslatedBio\":true'), gql?.url || "missing");
    ck("GraphQL diag 不泄露 ct0/bearer/HTML", !JSON.stringify(diag).includes("test-csrf") &&
      !JSON.stringify(diag).includes("AAAAAAAAAAAAAAAA") && !JSON.stringify(diag).includes(html), "diag leak");
  }
  {
    const body = apiPayload({ followedBy: true });
    const { out } = await runScenario({ html: PAD, apiStatus: 200, apiBody: body });
    ck("GraphQL 新载体 true 信号", out && out.followed_by === true, JSON.stringify(out));
  }
  {
    const legacy = await runScenario({ html: PAD + seg(UID, false), apiStatus: 200, apiBody: apiPayload({}) });
    ck("SSR 已命中时不追加 GraphQL 请求", legacy.out?.followed_by === false &&
      !legacy.calls.some(c => c.url && c.url.includes("/graphql/")), JSON.stringify(legacy.calls));
    ck("SSR 命中 diag source=ssr_html", legacy.diag.signal_source === "ssr_html", JSON.stringify(legacy.diag));
  }
  {
    const wrongUid = await runScenario({ html: PAD, apiStatus: 200, apiBody: apiPayload({ uid: OTHER }) });
    ck("GraphQL wrong uid → null", wrongUid.out === null && wrongUid.diag.api_reason === "api_wrong_uid", JSON.stringify(wrongUid.diag));
    const wrongName = await runScenario({ html: PAD, apiStatus: 200, apiBody: apiPayload({ screenName: "otheruser" }) });
    ck("GraphQL wrong screen_name → null", wrongName.out === null && wrongName.diag.api_reason === "api_wrong_user", JSON.stringify(wrongName.diag));
    const missing = await runScenario({ html: PAD, apiStatus: 200, apiBody: JSON.stringify({ data: { user: { result: {
      rest_id: UID, core: { screen_name: "targetuser" }, relationship_perspectives: { muting: false } } } } }) });
    ck("GraphQL 缺 followed_by → null", missing.out === null && missing.diag.api_reason === "api_missing_followed_by", JSON.stringify(missing.diag));
    const conflict = await runScenario({ html: PAD, apiStatus: 200, apiBody: apiPayload({ followedBy: false, legacy: { followed_by: true } }) });
    ck("GraphQL 字段冲突 → null", conflict.out === null && conflict.diag.api_reason === "api_conflict", JSON.stringify(conflict.diag));
    const denied = await runScenario({ html: PAD, apiStatus: 403, apiBody: null });
    ck("GraphQL 非 200 → null + api_reason", denied.out === null && denied.diag.api_reason === "api_non_200" &&
      denied.diag.reason === "no_match", JSON.stringify(denied.diag));
  }
  // 13. 接线源级断言：循环里兜底调用 + 只试一次 + trace 诊断字段
  ck("接线：循环内调用 nightSsrSignal", SRC.includes("signal=await nightSsrSignal(tabId,ctx,seen,ssrDiag);"));
  ck("接线：每文档只试一次", SRC.includes("let ssrTried=null;") && SRC.includes("ssrTried!==seen.entry.documentId"));
  ck("接线：trace.ssr_signal/ssr_diag 诊断", SRC.includes("trace.ssr_signal=signal?{followed_by:signal.followed_by}:null;") && SRC.includes("trace.ssr_diag=ssrDiag;"));
  ck("接线：badge 为真不走 SSR", SRC.includes("&&!seen.result.badge&&"));

  console.log(`${pass} pass, ${failn} fail`);
  process.exit(failn ? 1 : 0);
})();
