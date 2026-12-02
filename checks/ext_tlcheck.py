import io
p=r'J:\PigeonYang\yangmao-ops\checks\tab-ledger-check.cjs'
t=io.open(p,encoding='utf-8').read()
old='''for (const r of results) console.log((r.pass ? "PASS" : "FAIL"), r.name, r.pass ? "" : "-- " + r.detail);'''
new='''// 11. 无继续用途的终态:归属核验通过即关闭(收尾矩阵核心)
await check("no-continuation outcome closes via ownership", async () => {
  const w = makeWorld({ 30: { id: 30, windowId: 1, url: "https://x.com/compose/post", incognito: false } });
  const L = await loadLedger(w);
  await L.open(30, { lane: "short", key: 9, url: "https://x.com/compose/post", windowId: 1, documentId: "doc-30", retention: "in_progress" });
  await L.release(30);
  const r = await L.closeOwned(30);
  return r.closed === true && w.closed.includes(30);
});

// 12. 关闭路径上漂移的登记被解除(不冒领),标签留着
await check("close path unregisters drifted without touching tab", async () => {
  const w = makeWorld({ 31: { id: 31, windowId: 2, url: "https://x.com/user-went-elsewhere", incognito: false } });
  const L = await loadLedger(w);
  await L.open(31, { lane: "short", key: 9, url: "https://x.com/compose/post", windowId: 1, retention: "in_progress" });
  await L.release(31);
  const r = await L.closeOwned(31);
  const audit = await L.audit();
  // drifted: window changed AND url drifted — either way unregistered, tab untouched
  return r.closed === false && !w.closed.includes(31) && audit.rows.length === 0;
});

// 13. 幂等重登记不覆盖业务归属(opened_at/reason 保留,url 可刷新)
await check("re-registration preserves attribution", async () => {
  const w = makeWorld({ 32: { id: 32, windowId: 1, url: "https://x.com/a/status/9", incognito: false } });
  const L = await loadLedger(w);
  await L.open(32, { lane: "short", key: 3, url: "https://x.com/a/status/9", windowId: 1, retention: "evidence", reason: "short_unknown" });
  await L.open(32, { lane: "short", key: 3, url: undefined, windowId: 1, retention: "in_progress" });
  const audit = await L.audit();
  const row = audit.rows[0];
  return row?.url === "https://x.com/a/status/9" && row?.reason === "short_unknown";
});

for (const r of results) console.log((r.pass ? "PASS" : "FAIL"), r.name, r.pass ? "" : "-- " + r.detail);'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('harness extended')
