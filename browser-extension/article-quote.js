(() => {
  // Fixed operations on one new tab. A missing readback never triggers another click.
  // 身份证明已迁 identity-proof.js（12-20 testid 灭绝重建）：identitySrc 由
  // SW 侧 YangmaoIdentityProof.source 传入，页内 eval 取回（单源无副本）。
  function page(action,url,text,identitySrc,identityProof){
    // TextPattern/UIA and Draft.js may represent empty paragraphs differently.
    // Keep the meaningful lines and their order strict, while ignoring layout
    // only blank blocks.
    const normalize=s=>String(s??"").replace(/\r\n/g,"\n").replace(/[\u00a0\u202f]/g," ")
      .split("\n").filter(line=>line.trim()!=="").join("\n");
    if(location.href!==url)throw Error("quote_location_changed");
    const proof=(()=>{try{
      if(identityProof&&typeof identityProof==="object"&&typeof identityProof.verdict==="string")return identityProof;
      const fn=(0,eval)("("+(identitySrc||"")+")");
      return fn("@ymtuanlive",url)||{verdict:"unconfirmed"};
    }catch(e){return {verdict:"unconfirmed",error:String(e&&e.message||e).slice(0,80)};}})();
    if(proof.verdict==="wrong")throw Error("quote_wrong_account");
    if(proof.verdict!=="confirmed")return action==="scan"?{pending:"account"}:null;
    // 12-20 testid 灭绝重建：primaryColumn→main/role=main exactly-1 兜底；
    // tweetText→testid 优先+叶块启发（x-lists 同法：排除交互祖先的最长叶）；
    // status 锚 time→a 优先，缺 time 时 canonical status 链接兜底。
    const column=document.querySelector('[data-testid="primaryColumn"]')||(()=>{
      const mains=[...document.querySelectorAll('main,[role="main"]')].filter(e=>e.getClientRects().length);
      return mains.length===1?mains[0]:null;
    })();
    if(!column&&(action==="scan"||action==="menu"))return action==="scan"?{pending:"column"}:null;
    const articles=column?[...column.querySelectorAll("article")].filter(a=>!a.parentElement?.closest("article")):[];
    const INTERACTIVE='a,button,[role="button"],[role="link"],[role="group"],time,[role="menu"],nav';
    const leafBody=article=>{
      const td=article.querySelector('[data-testid="tweetText"]');
      if(td)return td.innerText.trim();
      const cands=[...article.querySelectorAll('div,span,p')].map(el=>{
        if(el.closest(INTERACTIVE))return null;
        if(el.closest('article')!==article)return null;
        return {el,text:el.innerText||""};
      }).filter(c=>c&&c.text.trim());
      if(!cands.length)return "";
      const leaves=cands.filter(c=>!cands.some(o=>o.el!==c.el&&c.el.contains(o.el)));
      const pool=leaves.length?leaves:cands;
      const lang=pool.filter(c=>c.el.tagName==="DIV"&&c.el.hasAttribute("lang"));
      // 叶块元数据排除：裸 @handle 与相对时间（"2小时"）不是正文——等长时
      // 稳定排序会先拿到它们（job 实测 @ymtuanlive 与正文同为 11 字符）。
      // 过滤后为空回退原池；SPAN 在等长时让位块级元素。
      const META=/^(?:@[\w.]{1,20}|\d+\s*(?:小时|分钟|秒|天|周|月|年)|刚刚|now)$/i;
      const base=lang.length?lang:pool;
      const content=base.filter(c=>!META.test(c.text.trim()));
      const pick=(content.length?content:base)
        .sort((a,b)=>b.text.length-a.text.length||((a.el.tagName==="SPAN")?1:0)-((b.el.tagName==="SPAN")?1:0))[0];
      return pick?pick.text.trim():"";
    };
    const statusHref=article=>{
      const t=article.querySelector("time")?.closest("a")?.href;
      if(t)return t;
      const a=[...article.querySelectorAll('a[href]')].find(el=>
        /^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(el.href)&&
        !el.closest('[role="link"]')&&el.closest('article')===article);
      return a?.href||null;
    };
    const label=el=>(el.getAttribute("aria-label")||el.innerText||"").trim();
    const repostControl=article=>{
      if(!article)return null;
      const cand=[...article.querySelectorAll('[data-testid="retweet"],button,[role="button"],[aria-label]')]
        .filter(el=>el.closest('article')===article&&el.getClientRects().length&&
          (el.getAttribute("data-testid")==="retweet"||
           /^(?:repost|repost post|转帖|轉帖|转发|轉發|分享|share)$/i.test((el.getAttribute("aria-label")||"").trim())));
      const uniq=[...new Set(cand)];
      return uniq.length===1?uniq[0]:null;
    };
    const pickEditor=root=>{
      const ces=[...root.querySelectorAll('[contenteditable="true"]')];
      const signed=ces.filter(el=>el.querySelector('[data-block="true"]')||/DraftEditor/.test(String(el.className||"")));
      const pool=signed.length?signed:ces;
      const leaves=pool.filter(el=>!pool.some(o=>o!==el&&el.contains(o)));
      return leaves.length===1?leaves[0]:null;
    };
    if(action==="scan"){
      for(const article of articles){
        const body=leafBody(article);
        if(!body?.includes(text.slice(0,15)))continue;
        if(normalize(body)!==normalize(text))throw Error("quote_text_ambiguous");
        const link=statusHref(article);
        if(!link||!/^https:\/\/x\.com\/ymtuanlive\/status\/\d+$/i.test(link)||url===link+"/quotes")
          throw Error("quote_ambiguous");
        return {url:link};
      }
      if(articles.length||column.querySelector('[role="progressbar"],[aria-busy="true"],[role="alert"]'))return null;
      const empty=[...column.querySelectorAll('[data-testid="emptyStateHeader"],[data-testid="emptyState"],h1,h2,[role="heading"],span')]
        .some(e=>!e.closest('article,aside,[role="dialog"]')&&e.getClientRects().length&&
          /^(还没有引用|還沒有引用|暂无引用|No quotes yet)[.!。]?$/i.test(e.innerText.trim()));
      return empty?{empty:true}:null;
    }
    if(action==="menu"){
      const article=articles.find(a=>statusHref(a)===url);
      const rt=repostControl(article);
      if(!rt)return null;
      rt.click();return true;
    }
    if(action==="quote"){
      const item=[...document.querySelectorAll('[role=menu] [role=menuitem], [role=menu] span')]
        .find(b=>/^(引用|Quote)$/.test(b.innerText.trim()));
      if(!item)return null;
      item.click();return true;
    }
    const dialogRoots=[...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')];
    const found=dialogRoots.map(d=>({d,ed:pickEditor(d)})).find(x=>x.ed);
    const dialog=found?.d||null;
    const ed=found?.ed||null;
    if(action==="closed")return !ed&&location.href!=="https://x.com/compose/post";
    if(!ed)return null;
    if(action==="paste"){
      if(ed.innerText.trim())throw Error("quote_not_blank");
      ed.focus();
      const dt=new DataTransfer();
      dt.setData("text/plain",text);
      ed.dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}));
      return true;
    }
    if(action==="ready"||action==="submit"){
      const blocks=[...ed.querySelectorAll('[data-block="true"]')];
      const value=blocks.length?blocks.map(b=>b.textContent).join("\n"):ed.innerText;
      // UIA/DOM readers do not agree on empty Draft.js blocks: one reader
      // returns the blank paragraphs while another omits them.  Empty lines
      // are layout only; compare the actual text blocks and keep every
      // non-empty line in order so real omissions or edits still stop us.
      if(normalize(value)!==normalize(text))return {pending:"text"};
      const buttons=[...dialog.querySelectorAll('button,[role="button"]')]
        .filter(el=>el.getClientRects().length&&/^(?:reply|replies|回复|回覆|post|发帖|發帖|tweet|推文)$/i.test(label(el)));
      const btn=buttons[0];
      if(buttons.length!==1||btn.disabled||btn.getAttribute("aria-disabled")==="true")return {pending:"button"};
      if(action==="submit")btn.click();
      return true;
    }
    throw Error("unknown_quote_action");
  }

  async function run({postUrl,text},{open,inspect,invoke,check,until,sleep,owned,markDirty}){
    if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(postUrl)||!text?.trim())throw Error("invalid_quote");
    const quotes=postUrl+"/quotes";
    const id=(await open(quotes)).id;
    let scanState="loading";
    const act=async action=>{
      const t=await inspect(id);
      if(t.pendingUrl||t.status!=="complete")return null;
      if(["paste","submit","closed"].includes(action)&&
        (t.url===postUrl||t.url==="https://x.com/compose/post"))owned.set(id,t.url);
      let proof=null;
      try{
        const [r]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:"MAIN",func:globalThis.YangmaoIdentityProof.inPage,args:["@ymtuanlive",owned.get(id)]});
        if(r&&r.result&&typeof r.result==="object")proof=r.result;
      }catch(e){}
      const result=await invoke(id,page,action,owned.get(id),text,globalThis.YangmaoIdentityProof?.source||"",proof);
      if(action==="scan"&&(!result||result.pending)){scanState=result?.pending||"page_unconfirmed";return null;}
      return result;
    };
    async function navigate(url){
      const tab=await inspect(id);
      if(tab.url!==owned.get(id)||tab.pendingUrl)throw Error("quote_tab_changed");
      await chrome.tabs.update(id,{url});
      owned.set(id,url);
      await sleep(6000);
    }
    await sleep(6000);
    const existing=await until(()=>act("scan"),20000,"quote_scan_uncertain").catch(e=>{
      if(e.message==="quote_scan_uncertain")throw Error(e.message+":"+scanState);
      throw e;
    });
    if(existing.url)return {ok:true,quoteUrl:existing.url,dedup:true};
    await navigate(postUrl);
    await check();
    await until(()=>act("menu"),60000,"quote_menu_missing");
    await until(()=>act("quote"),10000,"quote_action_missing");
    markDirty(id,true);
    await until(()=>act("paste"),20000,"quote_composer_missing");
    let reason="editor";
    await until(async()=>{
      const state=await act("ready");
      if(state===true)return true;
      reason=state?.pending||"editor";
      return false;
    },15000,"quote_not_ready").catch(e=>{
      if(e.message==="quote_not_ready")throw Error("quote_not_ready:"+reason);
      throw e;
    });
    await check("confirm");
    if(await act("submit")!==true)throw Error("quote_submit_unconfirmed");
    await until(()=>act("closed"),25000,"quote_submit_unknown");
    markDirty(id,false);
    await navigate(quotes);
    for(let i=0;i<6;i++){
      const result=await act("scan");
      if(result?.url)return {ok:true,quoteUrl:result.url};
      if(i<5){await chrome.tabs.reload(id);await sleep(10000);}
    }
    throw Error("quote_readback_unknown");
  }
  globalThis.YangmaoArticleQuote={run};
})();
