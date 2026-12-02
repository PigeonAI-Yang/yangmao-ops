import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js'
t=io.open(p,encoding='utf-8').read()
edits=[]
def rep(old,new,tag):
    n=t.count(old)
    assert n==1,(tag,n)
    edits.append((old,new,tag))

# U1: annotate about:blank at open — no orphaned drift window
rep('''      if(tabLedger){
        await tabLedger.open(tab.id,{lane:"short",key:job.id,url:null,
          windowId:tab.windowId,retention:"in_progress"}).catch(()=>{});
        await tabLedger.use(tab.id).catch(()=>{});
      }''',
'''      if(tabLedger){
        // 归属从第一刻就是精确的:新开标签登记 about:blank,之后每一步
        // 只按业务已证明的导航更新,绝不用任意现状覆盖。复用标签已有
        // 台账登记,这里幂等刷新在场时刻,不改它的业务地址。
        await tabLedger.open(tab.id,{lane:"short",key:job.id,url:found?undefined:"about:blank",
          windowId:tab.windowId,retention:"in_progress"}).catch(()=>{});
        await tabLedger.use(tab.id).catch(()=>{});
      }''','U1')

# U2: annotate home after navigation succeeds
rep('''      await chrome.tabs.update(tab.id,{url:expected.startURL});
      const here=await until("identity",x=>x.proofReady||x.reason==="wrong_account");''',
'''      await chrome.tabs.update(tab.id,{url:expected.startURL});
      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.startURL}).catch(()=>{});
      const here=await until("identity",x=>x.proofReady||x.reason==="wrong_account");''','U2')

# U3: annotate compose overlay after prepare_text confirms composer
rep('''      const fill=await view("prepare_text");
      if(fill.stop)return finish("access_stop",fill.stop);
      if(!fill.focused||typeof fill.documentId!=="string")
        return finish("not_submitted",{reason:fill.reason||"text_input_unconfirmed",stage:"text",exception:fill.exception});''',
'''      const fill=await view("prepare_text");
      if(fill.stop)return finish("access_stop",fill.stop);
      if(!fill.focused||typeof fill.documentId!=="string")
        return finish("not_submitted",{reason:fill.reason||"text_input_unconfirmed",stage:"text",exception:fill.exception});
      // 编辑器就位即业务证明的地址:撰写覆盖层 URL 由 prepare_text 的
      // 成功本身就是证据(wrong_composer 检查在同一注入里),文档绑定
      // 此刻记下,后续关闭核验按它进行。
      if(tabLedger)await tabLedger.annotate(tab.id,{url:expected.origin+expected.composePath,document_id:fill.documentId}).catch(()=>{});''','U3')

# U4: annotate permalink right after OUR navigation to it
rep('''    if((await chrome.tabs.get(tab.id)).url!==known)await chrome.tabs.update(tab.id,{url:known});
    const publicPost=await until("public",x=>x.media_verified===true,{...expected,permalink:known,intentAt:filedIntentAt});''',
'''    if((await chrome.tabs.get(tab.id)).url!==known){
      await chrome.tabs.update(tab.id,{url:known});
      // 原帖地址的业务证明只来自我们这次导航;用户自己逛到同一地址的
      // 页面不会经过这里,也就不会被认作扩展的工作页。
      if(tabLedger)await tabLedger.annotate(tab.id,{url:known}).catch(()=>{});
    }
    const publicPost=await until("public",x=>x.media_verified===true,{...expected,permalink:known,intentAt:filedIntentAt});''','U4')

# U5: finally — close no-continuation outcomes, retain only evidence/continuation; no arbitrary current-url adoption
rep('''      if(tabLedger){
        const settled=outcomeState==="confirmed";
        if(!settled){
          // 保留前先登记最终停留位置:对账复用按原帖永久链匹配,
          // 没有这步注释,台账只有打开时的空地址,同单复用永远落空。
          try{
            const current=await chrome.tabs.get(tab.id);
            if(current&&typeof current.url==="string"&&current.url.startsWith("https://x.com/")&&!current.pendingUrl)
              await tabLedger.annotate(tab.id,{url:current.url,window_id:current.windowId}).catch(()=>{});
          }catch{}
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          // 预填单的标签是留给用户续用的草稿页,不是失败现场——归类
          // continuation 让审计一眼区分,处置时也知道它不该随手关掉。
          const cls=outcomeState==="prepared"?"continuation":"evidence";
          await tabLedger.retain(tab.id,reason,cls).catch(()=>{});
        }
        await tabLedger.release(tab.id).catch(()=>{});
      }''',
'''      if(tabLedger){
        // 收尾三分:已确认的按已验证原件事先关闭;有实际后续用途的保留——
        // 落了提交意图的(对账凭证,含 access_stop 有意图落 unknown)和
        // 预填续用(continuation);其余一概关闭:无意图的未提交、有意图
        // 前的停点与中断都没有继续办理或取证用途,留下只会重新堆积。
        // 归属地址只来自业务导航的逐步登记,绝不拿标签当前任意位置
        // 当证据——操作者中途导航走的页面核验不过,自动解除登记交还。
        const keepAsEvidence=intent===true;
        const keepAsContinuation=outcomeState==="prepared";
        await tabLedger.release(tab.id).catch(()=>{});
        if(outcomeState!=="confirmed"&&!keepAsEvidence&&!keepAsContinuation){
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          const closed=await tabLedger.closeOwned(tab.id).catch(()=>null);
          if(!closed?.closed)await tabLedger.retain(tab.id,`${reason}_close_failed`).catch(()=>{});
        }else if(outcomeState!=="confirmed"&&(keepAsEvidence||keepAsContinuation)){
          const reason=outcomeState?`short_${outcomeState}`:"interrupted_before_finish";
          const cls=keepAsContinuation?"continuation":"evidence";
          await tabLedger.retain(tab.id,reason,cls).catch(()=>{});
        }
      }''','U5')

for old,new,tag in edits:
    t=t.replace(old,new)
io.open(p,'w',encoding='utf-8',newline='').write(t)
print('background edits ok:',[x[2] for x in edits])
