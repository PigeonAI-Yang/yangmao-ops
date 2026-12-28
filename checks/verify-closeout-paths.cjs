// 收尾链路 harness（CTO 12-13 三次评审裁,不能只测页内函数）:
// 从真实 background.js 提取 shortFailurePageState→execute 之间的完整
// 函数区(shortFailurePageState/shortCleanupDeadline/closeEmptyShortFailure/
// closeoutShortTab),在 vm 沙箱用桩 chrome/ledger 驱动两条收尾路——
// 已落库 unknown 回收路与无意图未提交关闭路。r41 缺陷形态:finally
// 读 try 内 const 的 expected 必死 ReferenceError,关页函数从未执行,
// 此 harness 断言 closeEmptyShortFailure 的页内核验真实跑过。
const fs = require("fs");
const vm = require("vm");

const SRC_PATH = process.argv[2] || require("path").join(__dirname, "..", "browser-extension", "background.js");
const src = fs.readFileSync(SRC_PATH, "utf8").replace(/\r\n/g, "\n");
const URL = "https://x.com/ymtuanlive/status/9000000000000000";
const start = src.indexOf("function shortFailurePageState(");
const end = src.indexOf("async function execute(message,workbench");
if (start < 0 || end < 0) { console.error("extract failed"); process.exit(1); }
const span = src.slice(start, end);
const cfStart = src.indexOf("async function closeFinishedWorkTab(");
const cfEnd = src.indexOf("function watchShortCompose(", cfStart);
if (cfStart < 0 || cfEnd < 0) { console.error("closeFinishedWorkTab extract failed"); process.exit(1); }
const closeSpan = src.slice(cfStart, cfEnd);

const growthSrc = fs.readFileSync(require("path").join(__dirname, "..", "browser-extension", "growth-chrome.js"), "utf8");
// 12-26 随用随关重构后,growthCleanup 的循环体抽成了独立 growthCleanupReader
// （随用随关与终态大扫共用同一套归属核验）,定义在 growthCleanup 之前。
// 提取必须从 growthCleanupReader 起,否则沙箱里 growthCleanup 调用它时未定义。
const gcStart = growthSrc.indexOf("async function growthCleanupReader(job,save,key,read)");
const gcNext = growthSrc.indexOf("\nasync function chromeGrowthCommand(", gcStart);
if (gcStart < 0 || gcNext < 0) { console.error("growthCleanup extract failed"); process.exit(1); }
const growthSpan = growthSrc.slice(gcStart, gcNext);

// 接线断言:finally 必须传 closeoutAccount,且 closeoutAccount 在 execute
// 顶层声明、try 内赋值。
const wiring = {
  finally_passes_closeoutAccount: src.includes("possibleDraftEdit,account:closeoutAccount"),
  hoisted_decl: /let closeoutAccount=null;/.test(src),
  assigned_in_try: src.includes("closeoutAccount=params.account||null;"),
  no_expected_in_finally: !/closeoutShortTab\(tabLedger,tab,job,\{intent,durableTerminal,outcomeState,\s*possibleDraftEdit,account:expected/.test(src),
  confirmed_keeps_single_release_path: !/if\(!closed&&tabLedger\)await closeoutShortTab\(tabLedger,tab,job,\{intent:true,durableTerminal:true,outcomeState:"confirmed"/.test(src),
  confirmed_close_failure_retains_task: src.includes("short_confirmed_close_unconfirmed"),
  unknown_draft_protection_preserved: src.includes("short_unknown_close_unconfirmed")&&src.includes("draft_retained"),
  prepared_continuation_preserved: src.includes("short_editor_returned_to_operator"),
  manual_takeover_preserved: src.includes("operator_seen")&&src.includes("operator_takeover"),
};

function makeEl(text) {
  return { getClientRects: () => [{}], closest: () => null, querySelector: () => null,
    matches: () => false, value: text || "", textContent: text || "", files: [], contains: () => false };
}

// scene: {href, editors, modals} 描述页内 DOM
function makeWorld(scene, closeSpanOverride = closeSpan) {
  const probe = { invoked: 0 };
  const document = {
    readyState: "complete",
    querySelectorAll: sel => {
      if (sel.includes("tweetTextarea_0")) return scene.editors || [];
      if (sel.includes('input[type="file"]')) return [];
      if (sel.includes("alertdialog")) return scene.modals || [];
      if (sel.includes("attachments")) return [];
      return [];
    },
  };
  const chrome = {
    scripting: { executeScript: async ({ target, func, args }) => {
      probe.invoked++;
      const docId = target.documentIds ? target.documentIds[0] : "doc1";
      return [{ documentId: docId, frameId: 0, result: func(...args) }];
    }},
    tabs: { get: async () => { throw new Error("No tab with id"); } },
  };
  const sandbox = {
    chrome, console, Date, Number, Object, String, JSON, Math, Boolean, HTMLAnchorElement:function(){},HTMLButtonElement:function(){},
    Promise, Map, Set, Array, Error, RegExp, setTimeout, clearTimeout,
    document, location: { href: scene.href },
    runInjection: async p => await p,
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(span + "\n" + closeSpanOverride +
    "\n;globalThis.__api={closeoutShortTab,closeEmptyShortFailure,shortFailurePageState,closeFinishedWorkTab};", sandbox);
  return { api: sandbox.__api, probe, sandbox };
}

function makeEditorNode({value="",visible=true,files=0,article=false}={}) {
  return {value,textContent:"",files:Array.from({length:files},()=>({})),
    getClientRects:()=>visible?[{}]:[],closest:s=>article&&s.includes("article")?{tagName:"ARTICLE"}:null,
    matches:()=>false,querySelector:()=>null,parentElement:null};
}

function makeCloseWorld({failFirst=true, takeOverAfterFailure=false, failBoth=false, pinned=false,
  groupAfterFailure=false, initialEditor="", failedEditor="", attachmentAfterFailure=false,
  outsideAttachment=false, loadingRounds=0, documentId="doc1", failFirstOnly=false}={}) {
  const tab={id:7,windowId:3,url:URL,incognito:false,pendingUrl:null,pinned,groupId:-1,
    editor:initialEditor,attachment:false,outsideAttachment};
  const calls={get:0,probe:0,remove:0,injected:[],outcomes:[]};
  let present=true;
  const chrome={
    tabs:{
      get:async()=>{calls.get++;if(!present)throw new Error("No tab with id: 7");return {...tab};},
      remove:async()=>{
        calls.remove++;
        if(failBoth)throw new Error("transient_remove_failure");
        if(failFirstOnly&&calls.remove>1){present=false;return true;}
        if(calls.remove===1&&failFirst){
          if(takeOverAfterFailure)tab.pinned=true;
          else if(groupAfterFailure)tab.groupId=7;
          else{tab.editor=failedEditor;if(attachmentAfterFailure)tab.attachment=true;}
          throw new Error("transient_remove_failure");
        }
        present=false;
      },
    },
    scripting:{executeScript:async({target,func,args})=>{
      calls.probe++;
      calls.injected.push({func:func.name,args});
      const editor=makeEditorNode({value:tab.editor});
      const attachment={matches:s=>s.includes("mediaPreview"),querySelector:()=>({tagName:"IMG"}),
        closest:()=>null,parentElement:editor};
      const outside={matches:s=>s.includes("mediaPreview"),querySelector:()=>({tagName:"IMG"}),
        closest:()=>({tagName:"ARTICLE"}),parentElement:null};
      const selectorList=s=>{
        if(s.includes("tweetTextarea_0"))return tab.editor!==null?[editor]:[];
        if(s.includes("attachments"))return tab.attachment?[attachment]:tab.outsideAttachment?[outside]:[];
        if(s.includes('input[type="file"]'))return [];
        return [];
      };
      const sandbox={location:{href:tab.url},document:{
        readyState:calls.probe<=loadingRounds?"loading":"complete",querySelectorAll:selectorList,querySelector:()=>null,
      }};
      editor.parentElement={contains:node=>node===editor||node===attachment};
      sandbox.globalThis=sandbox;vm.createContext(sandbox);
      const result=vm.runInContext("("+func.toString()+")(..."+JSON.stringify(args)+")",sandbox);
      calls.outcomes.push(result);
      return [{frameId:0,documentId:target.documentIds?.[0]||documentId,result}];
    }},
  };
  const sandbox={chrome,console,Date,Number,Object,String,JSON,Math,Boolean,Promise,Array,Error,RegExp,
    setTimeout,clearTimeout,location:{href:tab.url},document:{readyState:"complete"},
    runInjection:async p=>await p};
  sandbox.globalThis=sandbox;vm.createContext(sandbox);
  const clock={now:Date.now(),advance:0};
  const realDate=Date;
  sandbox.Date=class extends realDate{constructor(...a){if(a.length)super(...a);else super(clock.now);}static now(){return clock.now;}static parse=realDate.parse;static UTC=realDate.UTC;};
  sandbox.waiting=async ms=>{clock.now+=ms;};
  vm.runInContext(closeSpan+"\n;globalThis.__closeFinishedWorkTab=closeFinishedWorkTab;",sandbox);
  return {close:sandbox.__closeFinishedWorkTab,calls,isPresent:()=>present,tab,scope:{tab:{...tab}}};
}
function makeLedger(tabUrl) {
  const calls = { retain: [], unregister: 0, release: 0, closeOwned: 0 };
  const tab = { id: 7, url: tabUrl, windowId: 3, pinned: false, incognito: false };
  return {
    calls, tab,
    verifyMine: async () => ({ mine: true, entry: { lane: "short", key: "42", document_id: "doc1" }, tab }),
    release: async () => { calls.release++; },
    retain: async (id, reason, cls) => { calls.retain.push({ reason, cls }); },
    unregister: async () => { calls.unregister++; },
    closeOwned: async () => { calls.closeOwned++; return { closed: true }; },
  };
}

const results = [];
async function check(name, fn) {
  try { results.push({ name, pass: (await fn()) === true }); }
  catch (e) { results.push({ name, pass: false, error: String(e && e.message || e) }); }
}

(async () => {
  const PROFILE = "https://x.com/ymtuanlive";

  // C1 已落库 unknown 回收路(冤案单主路径):profile 干净页,账号供应正常
  // → 页内核验真实执行、closeOwned 调用、unregister 收尾。
  await check("C1_durable_unknown_profile_close_runs", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "closeout_recyclable" && out.closed.closed === true
      && w.probe.invoked >= 1 && l.calls.closeOwned === 1 && l.calls.unregister === 1;
  });

  // C2 无意图未提交关闭路(CTO 点名的第二条死路)
  await check("C2_not_submitted_close_runs", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: false, durableTerminal: false, outcomeState: "not_submitted",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "closeout_plain" && w.probe.invoked >= 1;
  });

  // C3 reuse_tab 保留 continuation,绝不关
  await check("C3_reuse_tab_retained", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42, reuse_tab: { tab_id: 7 } }, {
      intent: false, durableTerminal: false, outcomeState: "not_submitted",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "retain_continuation" && l.calls.closeOwned === 0;
  });

  // C4 未落库 unknown(写账失败)照旧留证据,回收不发生
  await check("C4_non_durable_unknown_retained", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: false, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "retain" && out.reason === "short_unknown" && l.calls.closeOwned === 0;
  });

  // C5 账号缺失(异常早退)保守处理:profile 宽松面失效,页内核验
  // 返回 uncertain,关闭被拒,留 short_unknown_close_unconfirmed
  await check("C5_missing_account_conservative", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: null });
    return out.disposition === "closeout_recyclable" && out.closed.closed !== true
      && l.calls.closeOwned === 0 && l.calls.retain.some(r => r.reason === "short_unknown_close_unconfirmed");
  });

  // C6 confirmed 只 release
  await check("C6_confirmed_release_only", async () => {
    const w = makeWorld({ href: PROFILE, editors: [], modals: [] });
    const l = makeLedger(PROFILE);
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "confirmed",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "release_confirmed" && l.calls.release === 1 && l.calls.closeOwned === 0;
  });

  await check("C8_profile_post_not_verified_uses_actual_url_document_and_draft_state", async () => {
    // 307 first_finish: unknown/profile_post_not_verified on the account
    // profile page, not on a status page. The status URL arrived later from
    // read_scan_verify; it must not be invented as the page closeout URL.
    const URL307 = "https://x.com/ymtuanlive";
    const w = makeWorld({ href: URL307, editors: [], modals: [] });
    const l = makeLedger(URL307);
    l.verifyMine = async () => ({ mine: true,
      entry: { lane: "short", key: "307", document_id: "doc307" }, tab: l.tab });
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 307 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.disposition === "closeout_recyclable" && out.closed.closed === true
      && w.probe.invoked >= 1 && l.calls.closeOwned === 1 && l.calls.unregister === 1;
  });

  await check("C10_remove_retry_after_transient_failure", async () => {
    const w=makeCloseWorld({failFirst:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===true&&w.calls.remove===2&&w.isPresent()===false&&w.calls.get>=5&&w.calls.probe>=2;
  });

  await check("C11_manual_page_after_failure_is_retained", async () => {
    const w=makeCloseWorld({failFirst:true,takeOverAfterFailure:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===1&&w.isPresent()===true&&w.tab.pinned===true;
  });

  await check("C12_double_failure_keeps_page", async () => {
    const w=makeCloseWorld({failBoth:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===2&&w.isPresent()===true;
  });

  await check("C13_pinned_page_never_removed", async () => {
    const w=makeCloseWorld({failFirst:false,pinned:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===0&&w.isPresent()===true;
  });

  await check("C14_group_after_failure_is_retained", async () => {
    const w=makeCloseWorld({failFirst:true,groupAfterFailure:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===1&&w.isPresent()===true&&w.tab.groupId===7;
  });

  await check("C15_filled_reply_after_failure_is_retained", async () => {
    const w=makeCloseWorld({failFirst:true,failedEditor:"200"});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===1&&w.isPresent()===true&&
      w.calls.outcomes.includes("has_draft")&&w.calls.injected.some(c=>c.func==="editorState");
  });

  await check("C20_slow_loading_same_document_is_retried_then_closed", async () => {
    const w=makeCloseWorld({failFirst:false,loadingRounds:2});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    const loadingReads=w.calls.outcomes.filter(o=>(o&&o.ready)==="loading"||o==="loading").length;
    return closed===true&&w.calls.remove===1&&loadingReads===2;
  });

  await check("C21_slow_loading_never_closes_different_document", async () => {
    const w=makeCloseWorld({failFirst:false,loadingRounds:99,documentId:"doc-other"});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===0&&w.isPresent()===true;
  });

  await check("C16_empty_reply_after_failure_is_removed", async () => {
    const w=makeCloseWorld({failFirst:true,failedEditor:" "});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===true&&w.calls.remove===2&&w.isPresent()===false&&
      w.calls.injected.some(c=>c.func==="editorState");
  });

  await check("C17_existing_reply_never_removed", async () => {
    const w=makeCloseWorld({failFirst:false,initialEditor:"already typed"});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===0&&w.isPresent()===true;
  });

  await check("C18_attachment_without_text_never_removed", async () => {
    const w=makeCloseWorld({failFirst:true,attachmentAfterFailure:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===false&&w.calls.remove===1&&w.isPresent()===true&&
      w.calls.outcomes.includes("has_draft");
  });

  await check("C19_outside_original_attachment_does_not_block_close", async () => {
    const w=makeCloseWorld({failFirst:true,outsideAttachment:true});
    const closed=await w.close(7,3,"doc1",URL,w.scope);
    return closed===true&&w.calls.remove===2&&w.isPresent()===false;
  });
  await check("G1_growth_pending_page_retries_on_next_cleanup", async () => {
    const events=[];
    let removeFails=true;
    const sandbox={console,Date,Number,Object,String,JSON,Math,Boolean,Promise,Array,Error,RegExp,
      chrome:{tabs:{get:async()=>({id:7,windowId:3,incognito:false,pinned:false,url:"https://x.com/ymtuanlive/status/9000000000000000",pendingUrl:null,status:"complete"}),
        query:async()=>[{id:7}],remove:async()=>{events.push("remove");if(removeFails)throw new Error("transient_remove_failure");return true;}},
        scripting:{executeScript:async()=>[{frameId:0,documentId:"doc1",result:true}]},
        windows:{get:async()=>null},
        storage:{session:{get:async()=>({}),set:async()=>{},remove:async()=>{}}}},
      waiting:ms=>new Promise(resolve=>setTimeout(resolve,0)),setTimeout,clearTimeout,
      runInjection:async promise=>await promise,growthInjectionMs:()=>20};
    sandbox.globalThis=sandbox;vm.createContext(sandbox);
  vm.runInContext("const src="+JSON.stringify(src)+";"+
    "const cfStart=src.indexOf('async function closeFinishedWorkTab(');"+
    "const cfEnd=src.indexOf('\\nfunction watchShortCompose(',cfStart);"+
    "const closeSpan=src.slice(cfStart,cfEnd);"+
    "function growthReaders(job){return [job.root,...Object.values(job.readers||{})].filter(Boolean);}"+
      "\nfunction growthUrl(url){return typeof url==='string'?url:null;}"+
      "\nfunction releaseGrowthOpening(){}"+
      "\nfunction legacyHomeCleanupEligible(){return false;}"+
      "\nfunction growthOpeningProof(){return null;}"+
      "\nfunction probeGrowthDocument(){return null;}"+
      "\nconst stops=new Map();" + "\n" + growthSpan +
      "\n;globalThis.__growthCleanup=growthCleanup;",sandbox);
    const page={tab:7,owned:true,cleanup:null,url:"https://x.com/ymtuanlive/status/9000000000000000",
      navRequested:true,openingWatched:false,document:"doc1",seenUrl:"https://x.com/ymtuanlive/status/9000000000000000"};
    const job={root:page,readers:{},windowId:3,readerWindow:true,windowRequested:true};
    const saved=[];
    await sandbox.__growthCleanup(job,async()=>saved.push(JSON.parse(JSON.stringify(job))),"k");
    const first=job.cleanupPending===true&&events.length===1&&saved.length===1;
    removeFails=false;
    await sandbox.__growthCleanup(job,async()=>saved.push(JSON.parse(JSON.stringify(job))),"k");
    return first&&events.length===2&&job.cleanupPending===undefined&&saved.length>=2;
  });

  await check("C9_uncertain_draft_never_released_or_closed", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [makeEl("用户写了字")], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 298 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: true, account: "@ymtuanlive" });
    return out.closed?.closed !== true && l.calls.closeOwned === 0
      && l.calls.retain.some(r => r.reason === "short_unknown_close_unconfirmed");
  });

  // C7 脏页(home 有撰写内容)即便落库 unknown 也不关——草稿保护贯穿收尾路
  await check("C7_dirty_page_never_closed", async () => {
    const w = makeWorld({ href: "https://x.com/home", editors: [makeEl("用户写了字")], modals: [] });
    const l = makeLedger("https://x.com/home");
    const out = await w.api.closeoutShortTab(l, l.tab, { id: 42 }, {
      intent: true, durableTerminal: true, outcomeState: "unknown",
      possibleDraftEdit: false, account: "@ymtuanlive" });
    return out.closed && out.closed.closed !== true && l.calls.closeOwned === 0;
  });

  for (const [k, v] of Object.entries(wiring)) check("wiring_" + k, async () => v === true);

  let pass = 0;
  for (const r of results) {
    console.log((r.pass ? "PASS" : "FAIL") + " " + r.name + (r.pass ? "" : " " + (r.error || "assertion failed")));
    if (r.pass) pass++;
  }
  console.log(pass + "/" + results.length);
  process.exit(pass === results.length ? 0 : 1);
})();
