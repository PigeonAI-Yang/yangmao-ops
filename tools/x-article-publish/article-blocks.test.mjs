import {xEngine} from "./engine.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { compareBlocks, waitForBlocks } from "./article-blocks.mjs";
import { parseNote } from "./md.js";
import { probeServerReadback } from "./cover-verify.mjs";
import { listTabs } from "./cdp9368.mjs";

const expected = ["a".repeat(21) + "1", "second", "second"];
const rows = expected.map(text => ({ text }));

test("reject truncation, shared prefixes, reordered and duplicate blocks", () => {
  for (const blocks of [rows.slice(0, 1), [{text: "a".repeat(21)}, ...rows.slice(1)],
    rows.toReversed(), [...rows, rows[1]], rows.slice(0, 2)]) {
    const diff = compareBlocks(expected, blocks);
    assert.ok(diff.missing.length + diff.mismatched.length);
  }
});
test("read again without pasting when the first block appears early", async () => {
  const reads = [rows.slice(0, 1), rows];
  const result = await waitForBlocks(expected, () => reads.shift(), async () => {});
  assert.deepEqual(result.actual, expected);
  assert.equal(reads.length, 0);
});
test("server probe refuses missing tail and closes its own tab", async () => {
  const closed = [];
  const result = await probeServerReadback({
    draftUrl: "fixture", attempts: 1, expectCover: false, expect: {texts: expected},
    openTabFn: async () => ({id: "probe"}), closeTabFn: async id => closed.push(id),
    execFn: async (_, op) => op === "state" ? {composer: true, draftOk: true} : rows.slice(0, 1),
  });
  assert.equal(result.ok, false);
  assert.deepEqual(closed, ["probe"]);
});
test("no launch or access to a separate debugging port for unbound browsers", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async url => {
    calls.push(url);
    return {ok: true, json: async () => ({default:"chrome", managed_instances:{
      "x-article":{engine:"chrome", instance_id:"live", profile_id:"managed", config_version:1},
    }})};
  });
  await assert.rejects(listTabs, /未确认/);
  assert.deepEqual(calls, ["http://127.0.0.1:8774/api/browser-routing/desktop"]);
});

test("a stale editor branch cannot overwrite the committed article during cleanup", t => {
  const root = {stateNode:{}};
  const liveRoot = {stateNode:root.stateNode};
  root.stateNode.current = liveRoot;
  const state = label => ({
    getCurrentContent:() => ({getBlocksAsArray:()=>[{
      getText:()=>label, getKey:()=>"k", getType:()=>"unstyled"
    }]})
  });
  const branch = (parent, label) => ({
    return:parent, memoizedProps:{editorState:state(label),onChange(){}}
  });
  const old = branch(root, "before");
  const live = branch(liveRoot, "after");
  root.child = old;
  liveRoot.child = live;
  old.alternate = live;
  live.alternate = old;
  const node = {__reactFiberFixture:{return:old}};
  globalThis.document = {querySelector:()=>node,querySelectorAll:()=>[]}; t.after(()=>{delete globalThis.document;});
  assert.equal(xEngine("texts")[0].text, "after");
  root.stateNode.current = root;
  assert.equal(xEngine("texts")[0].text, "before");
  root.stateNode.current = {};
  assert.throws(()=>xEngine("cleanup"), /unconfirmed/);
});

test("classless Lexical roots are accepted only by exactly-one data or aria signature", t => {
  const block = { tagName: "P", innerText: "body", getAttribute: () => null };
  const ed = {
    children: [block], querySelectorAll: () => [], contains: () => false,
    getAttribute: name => name === "data-lexical-editor" ? "true" : null,
  };
  const oldDocument = globalThis.document;
  globalThis.document = {
    querySelector: () => null,
    querySelectorAll: sel => sel === ".x-article-editor,[data-lexical-editor]" ? [ed] : [],
  };
  t.after(() => { if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument; });
  assert.deepEqual(xEngine("texts"), [{ key: "", type: "unstyled", text: "body" }]);
  globalThis.document.querySelectorAll = sel => {
    if (sel === "[contenteditable=\"true\"][role=\"textbox\"]") return [ed];
    return [];
  };
  ed.getAttribute = name => name === "aria-label" ? "文章正文" : null;
  assert.deepEqual(xEngine("texts"), [{ key: "", type: "unstyled", text: "body" }]);
  const other = { ...ed, children: [block] };
  globalThis.document.querySelectorAll = sel => {
    if (sel === "[contenteditable=\"true\"][role=\"textbox\"]") return [ed, other];
    return [];
  };
  assert.throws(() => xEngine("texts"), /unconfirmed|Cannot read properties|null/);
});


test("diag captures toast alerts and bounded main create candidates", t => {
  const el = (attrs = {}, text = "") => ({
    tagName: attrs.tagName || "BUTTON", innerText: text, textContent: text,
    disabled: attrs.disabled === true,
    getAttribute: name => attrs[name] ?? null,
    querySelector: () => null, querySelectorAll: () => [], contains: () => false,
    closest: sel => attrs.inNav && sel === 'nav,[role="navigation"]' ? {} : null,
  });
  const toast = el({ role: "alert", tagName: "DIV" }, "Something went wrong");
  const candidate = el({ tagName: "A", href: "/compose/articles", "aria-label": "create" }, "Create");
  const mainSelector = 'main button,main [role="button"],main a[href],[role="main"] button,[role="main"] [role="button"],[role="main"] a[href]';
  const alertSelector = '[role="alert"],[role="status"],[data-testid="toast"],[data-testid*="toast" i]';
  const oldDocument = globalThis.document, oldLocation = globalThis.location;
  globalThis.location = { href: "https://x.com/compose/articles" };
  globalThis.document = {
    body: { innerText: "Articles" },
    querySelectorAll: sel => {
      if (sel === alertSelector) return [toast];
      if (sel === mainSelector) return [candidate];
      return [];
    },
  };
  t.after(() => {
    if (oldDocument === undefined) delete globalThis.document; else globalThis.document = oldDocument;
    if (oldLocation === undefined) delete globalThis.location; else globalThis.location = oldLocation;
  });
  const out = xEngine("diag");
  assert.equal(out.alerts.length, 1);
  assert.equal(out.alerts[0].role, "alert");
  assert.match(out.alerts[0].text, /Something went wrong/);
  assert.equal(out.mainCandidates.length, 1);
  assert.equal(out.mainCandidates[0].aria, "create");
  assert.equal(out.mainCandidates[0].href, "/compose/articles");
  assert.equal(out.mainCandidates[0].inNav, false);
});

test("paste waits for the committed tail instead of replacing selected blocks", async t => {
  const last={getKey:()=>"end",getLength:()=>4};
  let collapsed=false, count=0;
  const sel={getHasFocus:()=>true,isCollapsed:()=>collapsed,getAnchorKey:()=>"end",
    getAnchorOffset:()=>4,merge:args=>args};
  const es={getCurrentContent:()=>({getLastBlock:()=>last}),getSelection:()=>sel,
    constructor:{forceSelection:(state,next)=>next}};
  const root={stateNode:{}};
  root.stateNode.current=root;
  root.child={return:root,memoizedProps:{editorState:es,onChange(next){
    assert.equal(next.focusOffset,4);
    setTimeout(()=>{collapsed=true;},10);
  }}};
  const ed={__reactFiberTest:root.child,focus(){},dispatchEvent(){assert.ok(collapsed);count++;}};
  const mocks={document:{querySelector:()=>ed,querySelectorAll:()=>[]},DataTransfer:class{setData(){}},ClipboardEvent:class{}};
  for(const [name,value] of Object.entries(mocks)){
    const old=globalThis[name];globalThis[name]=value;
    t.after(()=>{if(old===undefined)delete globalThis[name];else globalThis[name]=old;});
  }
  await xEngine("pasteHTML","<p>next</p>");
  assert.equal(count,1);
});


test("markdown hard break stays inside one article paragraph as a real newline", () => {
  const hardBreak = String.fromCharCode(92) + "\n";
  const parsed = parseNote(`# T\n\n**真实边界**${hardBreak}正文继续`);
  const htmlSeg = parsed.segments.find(s => s.type === "html");
  assert.equal(htmlSeg.html, "<p><strong>真实边界</strong><br>正文继续</p>");
  assert.deepEqual(htmlSeg.texts, [{ t: "真实边界\n正文继续", type: "unstyled" }]);
});

test("hard-break folding does not alter code fences, headings, lists or image boundaries", () => {
  const bs = String.fromCharCode(92);
  const parsed = parseNote([
    "# T", "", "```", "a" + bs, "b", "```", "", "### 小标题", "",
    "1. 第一项", "1. 第二项", "", "![[images/a.png]]", "", "after",
  ].join("\n"));
  const types = parsed.segments.map(s => s.type);
  assert.deepEqual(types, ["html", "image", "html"]);
  const first = parsed.segments[0];
  assert.deepEqual(first.texts.map(x => [x.t, x.type]), [
    ["a" + bs + "\nb", "code-block"],
    ["小标题", "header-three"],
    ["第一项", "ordered-list-item"],
    ["第二项", "ordered-list-item"],
  ]);
  assert.match(first.html, /<ol><li>第一项<\/li><li>第二项<\/li><\/ol>/);
  assert.equal(parsed.segments[1].ref, "images/a.png");
  assert.deepEqual(parsed.segments[2].texts, [{ t: "after", type: "unstyled" }]);
});

test("em markdown round-trips Chinese parentheses, punctuation and inline combinations", () => {
  const cases = [
    {
      source: "*(如果你的工作习惯是先写初稿再找人查错。)*",
      text: "(如果你的工作习惯是先写初稿再找人查错。)",
      html: "<p><em>(如果你的工作习惯是先写初稿再找人查错。)</em></p>",
    },
    {
      source: "中文*局部斜体*，标点",
      text: "中文局部斜体，标点",
      html: "<p>中文<em>局部斜体</em>，标点</p>",
    },
    {
      source: "==*斜体加粗组合*==",
      text: "斜体加粗组合",
      html: "<p><strong><em>斜体加粗组合</em></strong></p>",
    },
    {
      source: "*`斜体代码组合`*",
      text: "斜体代码组合",
      html: "<p><em>斜体代码组合</em></p>",
    },
    {
      source: "*[斜体链接组合](https://example.com)*",
      text: "斜体链接组合",
      html: '<p><em><a href="https://example.com">斜体链接组合</a></em></p>',
    },
    {
      source: "abc*italic*def",
      text: "abc*italic*def",
      html: "<p>abc*italic*def</p>",
    },
  ];
  for (const item of cases) {
    const parsed = parseNote(`# T\n\n${item.source}`);
    const htmlSeg = parsed.segments.find(s => s.type === "html");
    assert.equal(htmlSeg.html, item.html);
    assert.deepEqual(htmlSeg.texts, [{ t: item.text, type: "unstyled" }]);
  }
});
