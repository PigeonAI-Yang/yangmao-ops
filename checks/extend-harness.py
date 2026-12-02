p='checks/preview-media-harness.cjs'
s=open(p,encoding='utf-8').read()

s=s.replace('function buildDom(stage){','function buildDom(stage,acct){',1)
s=s.replace('羊毛团 @ymtuanlive</div>','羊毛团 @${acct||"ymtuanlive"}</div>',1)
s=s.replace('href="https://x.com/ymtuanlive"','href="https://x.com/${acct||"ymtuanlive"}"',1)
s=s.replace('async function scenario(label,coverMounts){','async function scenario(label,coverMounts,acct){',1)
# propagate acct to buildDom calls inside executeScript mock
s=s.replace('if(coverMounts){dom=buildDom(Math.min(stageBox.n++,3));}\n      else{dom=buildDom(0);} // never mounts',
            'if(coverMounts){dom=buildDom(Math.min(stageBox.n++,3),acct);}\n      else{dom=buildDom(0,acct);} // never mounts',1)
# initial dom build
s=s.replace('let dom=buildDom(coverMounts?0:99);','let dom=buildDom(coverMounts?0:99,acct);',1)

# add wrong_account scenario after the negative block
old='''  // evidence detail on negative path is on the module-run result, not error path of run().'''
new='''  const wa=await scenario("wrong account first round",false,"someoneelse");
  const waR=wa.outcome.ok;
  const waOk=wa.posts.length===0&&waR&&waR.reason==="wrong_account"&&waR.evidence&&waR.evidence.rounds===1;
  results.push(["wrong account: aborts round 1, rounds evidence is 1",!!waOk,
    JSON.stringify({reason:waR?.reason,rounds:waR?.evidence?.rounds,waited:waR?.evidence?.waited_ms})]);

  // evidence detail on negative path is on the module-run result, not error path of run().'''
assert old in s
s=s.replace(old,new,1)
open(p,'w',encoding='utf-8').write(s)
print('harness extended')
