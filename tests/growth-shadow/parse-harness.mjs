
import fs from "fs";
import path from "path";
import vm from "vm";
import { fileURLToPath } from "url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "../..");

// 驱动真实源码 growth-api.js 的解析函数（不抄写副本）——vm 运行全文件，
// window/document 缺席时安装守卫自然跳过，函数经 globalThis 导出。
const source = fs.readFileSync(path.join(REPO, "browser-extension/growth-api.js"), "utf8");
const context = { console, setTimeout, clearTimeout, AbortController, fetch: null, JSON, URL, Date, Set, Math, Promise };
vm.createContext(context);
vm.runInContext(source + "\n;globalThis.__exports={growthParseHomeTimelineBody, growthParseHomeEntries};", context);
const { growthParseHomeTimelineBody } = context.__exports;

const failures = [];
const check = (name, cond, detail) => {
  if (cond) console.log("PASS " + name);
  else { console.log("FAIL " + name + (detail ? " | " + detail : "")); failures.push(name); }
};

// T1: 真实 357KB 响应体解析
const text = fs.readFileSync(path.join(HERE, "ht-full-body.json"), "utf8");
const shadow = { seenIds: new Set() };
const parsed = growthParseHomeTimelineBody(text, shadow);
check("T1-parse-succeeds", !!parsed, "parsed null");
if (parsed) {
  console.log("  entries=" + parsed.entries + " post_entries=" + parsed.post_entries +
    " promoted=" + parsed.promoted + " malformed=" + parsed.malformed +
    " cursors=" + parsed.cursors + " conversations=" + parsed.conversations +
    " candidates=" + parsed.candidates.length);
  check("T1-entries-37", parsed.entries === 37, "got " + parsed.entries);
  check("T1-cursors-2", parsed.cursors === 2, "got " + parsed.cursors);
  check("T1-promoted-filtered", parsed.promoted >= 2, "got " + parsed.promoted);
  check("T1-conversations", parsed.conversations >= 1, "got " + parsed.conversations);
  check("T1-candidates-shape", parsed.candidates.every(c =>
    /^https:\/\/x\.com\/[^/]+\/status\/\d+$/.test(c.url) && typeof c.text === "string" && c.text.length > 0),
    "bad candidate shape");
  check("T1-candidates-nontrivial", parsed.candidates.length >= 10, "got " + parsed.candidates.length);
  check("T1-text-capped", parsed.candidates.every(c => c.text.length <= 2000));
  // home-conversation 内嵌两帖应被解析（含第二帖 @mention 回复）
  const convo = parsed.candidates.find(c => c.url.includes("2130633574881911042"));
  check("T1-conversation-inner-parsed", !!convo, "conversation inner tweet missing");
}

// T2: 跨批次去重——同响应二次解析 candidates 清零
if (parsed) {
  const shadow2 = { seenIds: new Set(shadow.seenIds) };
  const again = growthParseHomeTimelineBody(text, shadow2);
  check("T2-cross-batch-dedupe", again && again.candidates.length === 0 && again.duplicates > 0,
    again ? "candidates=" + again.candidates.length + " dupes=" + again.duplicates : "null");
}

// T3: 坏输入不抛——畸形 JSON / 无 instructions / null
check("T3-bad-json-null", growthParseHomeTimelineBody("not json", { seenIds: new Set() }) === null);
check("T3-no-instructions-null", growthParseHomeTimelineBody(JSON.stringify({ data: {} }), { seenIds: new Set() }) === null);

// T4: 内存税自查——解析产物只含 url/text 两键，无嵌套响应残留
if (parsed) {
  check("T4-no-body-retention", parsed.candidates.every(c => Object.keys(c).sort().join(",") === "text,url"),
    "keys: " + Object.keys(parsed.candidates[0] || {}).join(","));
}

console.log(failures.length ? "RESULT: FAIL " + failures.length : "RESULT: ALL PASS");
process.exit(failures.length ? 1 : 0);
