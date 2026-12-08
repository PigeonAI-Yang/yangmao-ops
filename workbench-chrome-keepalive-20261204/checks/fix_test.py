import io
p=r'J:\PigeonYang\yangmao-ops\checks\tab-ledger-check.cjs'
t=io.open(p,encoding='utf-8').read()
old='''  const r = await L.closeOwned(12);
  const audit = await L.audit();
  return r.closed === false && r.reason === "url_drifted" && !w.closed.includes(12) && audit.rows[0]?.live_state === "url_drifted";'''
new='''  const r = await L.closeOwned(12);
  const audit = await L.audit();
  // 漂移即灭失归属:登记解除交还用户,不留在台账里误导审计。
  return r.closed === false && r.reason === "url_drifted" && !w.closed.includes(12) && audit.rows.length === 0;'''
assert t.count(old)==1
t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('test updated')
