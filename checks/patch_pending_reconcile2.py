p=r'target/article-pending-reconcile-20261201/extension/articles.js'
src=open(p,encoding='utf-8').read()

# reconcile branch gets its own phase so failures do not masquerade as initial_read
old='''    if(journal.pending){
      const pendingKind=journal.pending;'''
new='''    if(journal.pending){
      setPhase("pending_reconcile");
      const pendingKind=journal.pending;'''
assert src.count(old)==1
src=src.replace(old,new)

# thread reconciled entries into the run result so they land in the server ledger
old='''    const observed=attachProof(r.observed,journal);
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    return observed;
  }'''
new='''    const observed=attachProof(r.observed,journal);
    await adapter.post({step:"readback",operation:packet.operation,phase:"layout",observed});
    return {observed,reconciled:journal.reconciled||[]};
  }'''
assert src.count(old)==1
src=src.replace(old,new)

old='''      if(action==="layout") return {status:"layout_observed",observed:await layout(packet,tabId,runner(tabId,input,adapter),adapter)};'''
new='''      if(action==="layout") {
        const done=await layout(packet,tabId,runner(tabId,input,adapter),adapter);
        return {status:"layout_observed",observed:done.observed,
          ...(done.reconciled.length?{reconciled:done.reconciled}:{})};
      }'''
assert src.count(old)==1
src=src.replace(old,new)

open(p,'w',encoding='utf-8',newline='').write(src)
print('patched ok')
