// 直连 X 发布专用 Chrome 的 CDP 小工具：evaluate / tabs
// 2026-12-11 车道隔离(站主严令:采集/发布/关注/取关各有自己的浏览器窗口):
// 长文发布改用专用实例 yangmao-xpublish 端口 9371,不再借用 X 采集浏览器 9368。
// 端口可用 XPUBLISH_CDP_PORT 环境变量覆盖,harness 与临时实验不受影响。
import { spawn } from "node:child_process";
import { homedir } from "node:os";
import { join } from "node:path";

export const PORT = Number(process.env.XPUBLISH_CDP_PORT || 9371);

const CHROME_EXE = process.env.XPUBLISH_CHROME_EXE
  || "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe";
const PROFILE_DIR = process.env.XPUBLISH_PROFILE_DIR
  || join(homedir(), ".pyaireader", "chrome-cdp-profiles", "yangmao-xpublish");

async function reachable() {
  try {
    const r = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok;
  } catch { return false; }
}

// 懒拉起(照采集车道按需启动形状):实例不在就自己启动,不等人工/守护。
// 2026-12-13 实证修正:--start-minimized 长期最小化让窗口级最小化优先于
// 标签级 bringToFront 与焦点模拟——渲染节流重,导航后水合失败(create 按钮
// 永不渲染,pub-02 三连败实证)。发布车道是独立实例不受共享纪律窗口约束,
// 去掉最小化启动,抗冻结三参保留兜底。
let launching = null;
async function ensureBrowser() {
  if (await reachable()) return;
  if (!launching) {
    launching = (async () => {
      const args = [
        `--user-data-dir=${PROFILE_DIR}`,
        "--no-first-run", "--no-default-browser-check",
        "--disable-backgrounding-occluded-windows", "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        `--remote-debugging-port=${PORT}`, "--remote-allow-origins=*", "about:blank",
      ];
      const child = spawn(CHROME_EXE, args, { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 700));
        if (await reachable()) return;
      }
      throw new Error(`xpublish browser did not become reachable on ${PORT} within 12s`);
    })().finally(() => { launching = null; });
  }
  await launching;
}

export async function listTabs() {
  await ensureBrowser();
  return (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
}

const conns = new Map();
async function conn(tabId) {
  if (!conns.has(tabId)) {
    const tabs = await listTabs();
    const t = tabs.find(x => x.id.startsWith(String(tabId)));
    if (!t) throw new Error(`找不到标签页 ${tabId}`);
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const c = { ws, id: 0, pend: new Map() };
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      const f = c.pend.get(m.id);
      if (f) { c.pend.delete(m.id); f(m); }
    };
    await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
    conns.set(tabId, c);
  }
  return conns.get(tabId);
}

export async function send(tabId, method, params = {}) {
  const c = await conn(tabId);
  const id = ++c.id;
  const m = await new Promise(r => { c.pend.set(id, r); c.ws.send(JSON.stringify({ id, method, params })); });
  if (m.error) throw new Error(m.error.message);
  return m.result;
}

export async function evaluate(tabId, expression, _timeoutIgnored) {
  const awaitPromise = true;
  const r = await send(tabId, "Runtime.evaluate", { expression, returnByValue: true, awaitPromise });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
  return r.result?.value;
}
