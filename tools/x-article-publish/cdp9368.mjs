// 直连 9368 Chrome 的 CDP 小工具：evaluate / tabs
export const PORT = 9368;

export async function listTabs() {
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
