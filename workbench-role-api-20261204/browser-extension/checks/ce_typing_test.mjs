// One-off local harness: run the prepare_text typing loop from background.js
// verbatim inside a real Chrome contenteditable, to prove the editing-command
// pipeline reproduces the exact body. Not part of the shipped extension.
const page = process.argv[2];
if (!page) throw new Error("usage: node ce_typing_test.mjs ws://127.0.0.1:PORT/devtools/page/ID");

const ws = new WebSocket(page);
const once = (pred) => new Promise((resolve) => {
  const h = (ev) => { const m = JSON.parse(ev.data); if (pred(m)) { ws.removeEventListener("message", h); resolve(m); } };
  ws.addEventListener("message", h);
});
let seq = 0;
const send = (method, params) => {
  const id = ++seq;
  ws.send(JSON.stringify({ id, method, params }));
  return once((m) => m.id === id).then((m) => {
    if (m.error) throw new Error(method + ": " + JSON.stringify(m.error));
    return m.result;
  });
};
await new Promise((r) => ws.addEventListener("open", r));

// Verbatim copy of the typing loop in inspect()'s prepare_text phase, with
// editor/pause/span/run/neighbours hoisted and execCommand calls intact.
const pageFn = async (body, forceMistypeAt) => {
  const editor = document.getElementById("ed");
  editor.focus();
  const leaf = editor.firstChild || editor;
  const range = document.createRange();
  range.selectNodeContents(leaf);
  range.collapse(true);
  const selected = document.getSelection();
  selected.removeAllRanges();
  selected.addRange(range);
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const span = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
  const run = (command, content) => {
    if (!editor.isConnected || document.activeElement !== editor) throw Error("editor_detached_or_blurred");
    if (!document.execCommand(command, false, content ?? null)) throw Error("editing_command_rejected: " + command);
  };
  const neighbours = {
    a: "sqzw", b: "vgn", c: "xvdf", d: "sfec", e: "wrd", f: "dgrc", g: "fhtv", h: "gjby",
    i: "oukj", j: "hknu", k: "jlim", l: "kop", m: "nj", n: "bmhj", o: "ipkl", p: "ol",
    q: "wa", r: "etdf", s: "adwe", t: "rygf", u: "yijh", v: "cbf", w: "qesa", x: "zcsd",
    y: "tuhg", z: "xas"
  };
  const chars = [...body];
  let mistyped = 0;
  let previous = "";
  let lastMistype = -2;
  for (const [index, char] of chars.entries()) {
    const alpha = /^[A-Za-z]$/.test(char);
    if (index > 0 && index < chars.length - 1 && (Math.random() < 0.022 || index === forceMistypeAt) && alpha && index - lastMistype > 1) {
      let wrong = neighbours[char.toLowerCase()][Math.floor(Math.random() * neighbours[char.toLowerCase()].length)];
      if (char === char.toUpperCase() && char !== char.toLowerCase()) wrong = wrong.toUpperCase();
      run("insertText", wrong);
      mistyped += 1;
      lastMistype = index;
      await pause(span(120, 420));
      await pause(span(180, 780));
      run("delete");
      await pause(span(90, 300));
    }
    if (char === "\n") run("insertParagraph");
    else run("insertText", char);
    let delay = span(38, 150);
    if (" ,.;:!?".includes(char)) delay += span(60, 260);
    if ((alpha && char === char.toUpperCase() && char !== char.toLowerCase()) || "!?@#$%&*()".includes(char)) delay += span(40, 140);
    if (/\d/.test(char)) delay += span(25, 110);
    if (" ,.;:!?.".includes(previous)) delay += span(30, 120);
    if (Math.random() < 0.04) delay += span(220, 900);
    await pause(delay);
    previous = char;
  }
  await pause(span(250, 900));
  return { text: editor.innerText, mistyped };
};

const reset = `(()=>{for(const n of document.querySelectorAll('#ed'))n.remove();const d=document.createElement('div');d.id='ed';d.setAttribute('contenteditable','true');document.body.appendChild(d);return 'ok'})()`;
await send("Runtime.evaluate", { expression: reset });
const cases = [
  { body: "羊毛团工作台浏览器迁移测试（自动化发布），稍后删除。", force: null },
  { body: "Hello World, Draft.js typed at 10:30! second line\nwith a break 12345", force: 4 },
  { body: "AaBbCcDdEeFfGgHhIiJjKkLlMmNnOoPpQqRrSsTtUuVvWwXxYyZz typed fast with letters aaaa eeee ssss", force: null },
];
const out = [];
for (const c of cases) {
  const r = await send("Runtime.evaluate", {
    expression: `(${pageFn})(${JSON.stringify(c.body)},${c.force === null ? "null" : c.force})`,
    awaitPromise: true,
    returnByValue: true,
  });
  await send("Runtime.evaluate", { expression: reset });
  out.push({ expected: c.body, got: r.result.value.text, mistyped: r.result.value.mistyped, match: r.result.value.text === c.body });
}
console.log(JSON.stringify(out, null, 1));
ws.close();
