// shortFailurePageState 负例 harness（CTO 12-13 二次评审裁,③配套）:
// 驱动真实 background.js 内的 shortFailurePageState 函数体,逐项验证
// 个人页宽松返回不得误伤 home/compose 的脏页与模态保护。
const fs = require("fs");
const vm = require("vm");

const src = fs.readFileSync("J:/PigeonYang/yangmao-ops/browser-extension/background.js", "utf8");
const start = src.indexOf("function shortFailurePageState(");
const end = src.indexOf("function shortCleanupDeadline()");
if (start < 0 || end < 0) { console.error("extract failed"); process.exit(1); }
const fnSource = src.slice(start, end);

function el({ visible = true, contains = false, text = "", files = 0 } = {}) {
  return {
    getClientRects: () => (visible ? [{}] : []),
    closest: () => null,
    querySelector: () => null,
    matches: () => false,
    value: text, textContent: text,
    files: files ? [{}] : [],
    contains: () => contains,
  };
}

// scene: {href, readyState, editors:[], attachments:[], files:[], modals:[]}
function runState(scene, url, possiblyDirty, account) {
  const document = {
    readyState: scene.readyState || "complete",
    querySelectorAll: sel => {
      if (sel.includes("tweetTextarea_0")) return scene.editors || [];
      if (sel.includes('input[type="file"]')) return scene.files || [];
      if (sel.includes("alertdialog")) return scene.modals || [];
      if (sel.includes("attachments")) return scene.attachments || [];
      return [];
    },
  };
  const sandbox = { document, location: { href: scene.href }, RegExp, Array, String, Boolean };
  vm.createContext(sandbox);
  vm.runInContext(fnSource, sandbox);
  return vm.runInContext(`shortFailurePageState(${JSON.stringify(url)},${JSON.stringify(possiblyDirty)},${JSON.stringify(account)})`, sandbox);
}

const results = [];
function check(name, got, want) {
  results.push({ name, pass: got === want, got, want });
}

const ACCOUNT = "@ymtuanlive";
const PROFILE = "https://x.com/ymtuanlive";

// 正例 1:预期账号主页(干净)可关
check("profile_own_clean_empty", runState({ href: PROFILE }, PROFILE, false, ACCOUNT), "empty");
// 正例 2:主页带结尾斜杠同样认
check("profile_own_slash_empty", runState({ href: PROFILE + "/" }, PROFILE + "/", false, ACCOUNT), "empty");
// 正例 3:主页+possiblyDirty 仍可关(脏检查不适用主页)
check("profile_own_dirty_empty", runState({ href: PROFILE }, PROFILE, true, ACCOUNT), "empty");
// 负例 1(核心):x.com/home 脏页不得被个人页正则吞掉——必须 uncertain
check("home_dirty_uncertain", runState({ href: "https://x.com/home" }, "https://x.com/home", true, ACCOUNT), "uncertain");
// 负例 2:他人主页不享受宽松——possiblyDirty 时 uncertain
check("other_profile_dirty_uncertain", runState({ href: "https://x.com/someoneelse" }, "https://x.com/someoneelse", true, ACCOUNT), "uncertain");
// 负例 3:他人主页干净也不享受宽松(home/compose 之外的页面本就 uncertain)
check("other_profile_clean_uncertain", runState({ href: "https://x.com/someoneelse" }, "https://x.com/someoneelse", false, ACCOUNT), "uncertain");
// 负例 4:主页挂不含撰写器的模态——人工接管保护优先于宽松返回
check("profile_modal_uncertain", runState({ href: PROFILE, modals: [el({ visible: true, contains: false })] }, PROFILE, false, ACCOUNT), "uncertain");
// 正例 4:主页模态若包裹可见撰写器(撰写模态本身)不拦——撰写器可见
// 但无内容,模态 contains 它,不构成人工接管现场
check("profile_editor_modal_empty", runState({ href: PROFILE, editors: [el({ visible: true, text: "" })], modals: [el({ visible: true, contains: true })] }, PROFILE, false, ACCOUNT), "empty");
// 负例 4b:撰写模态里有内容,has_draft 保护优先
check("profile_editor_modal_content_draft", runState({ href: PROFILE, editors: [el({ visible: true, text: "写了字" })], modals: [el({ visible: true, contains: true })] }, PROFILE, false, ACCOUNT), "has_draft");
// 负例 5:主页上有非空编辑器内容(极端形态)——has_draft 保护不丢
check("profile_editor_content_draft", runState({ href: PROFILE, editors: [el({ text: "内容" })] }, PROFILE, false, ACCOUNT), "has_draft");
// 负例 6:home 挂模态照旧 uncertain
check("home_modal_uncertain", runState({ href: "https://x.com/home", modals: [el({ visible: true })] }, "https://x.com/home", false, ACCOUNT), "uncertain");
// 基线:home 干净无模态可关
check("home_clean_empty", runState({ href: "https://x.com/home" }, "https://x.com/home", false, ACCOUNT), "empty");
// 负例 7:账号名带特殊字符不构成正则注入(理论卫生)
check("weird_account_no_crash", typeof runState({ href: PROFILE }, PROFILE, false, "@a.b*c") === "string", true);

let pass = 0;
for (const r of results) {
  console.log((r.pass ? "PASS" : "FAIL") + " " + r.name + (r.pass ? "" : ` got=${r.got} want=${r.want}`));
  if (r.pass) pass++;
}
console.log(`${pass}/${results.length}`);
process.exit(pass === results.length ? 0 : 1);
