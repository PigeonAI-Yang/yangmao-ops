(() => {
  // Fixed operations on one new tab. A missing readback never triggers another click.
  function page(action,url,text){
    // TextPattern/UIA and Draft.js may represent empty paragraphs differently.
    // Keep the meaningful lines and their order strict, while ignoring layout
    // only blank blocks.
    const normalize=s=>String(s??"").replace(/\r\n/g,"\n").replace(/[\u00a0\u202f]/g," ")
      .split("\n").filter(line=>line.trim()!=="").join("\n");
    if(location.href!==url)throw Error("quote_location_changed");
    const accounts=document.querySelectorAll('[data-testid="SideNav_AccountSwitcher_Button"]');
    const profiles=document.querySelectorAll('a[data-testid="AppTabBar_Profile_Link"][href]');
    const handles=(accounts[0]?.innerText||"").match(/@[a-z0-9_]+/gi)||[];
    const avatars=accounts[0]?.querySelectorAll('[data-testid^="UserAvatar-Container-"]')||[];
    if(accounts.length>1||profiles.length>1||handles.some(h=>h.toLowerCase()!=="@ymtuanlive")||
      [...avatars].some(a=>a.dataset.testid.toLowerCase()!=="useravatar-container-ymtuanlive")||
      profiles.length&&profiles[0].href.toLowerCase()!=="https://x.com/ymtuanlive")
      throw Error("quote_wrong_account");
    if(!accounts.length||(!profiles.length&&!handles.length))return action==="scan"?{pending:"account"}:null;
    const column=document.querySelector('[data-testid="primaryColumn"]');
    if(!column&&(action==="scan"||action==="menu"))return action==="scan"?{pending:"column"}:null;
    const articles=column?[...column.querySelectorAll("article")]:[];
    if(action==="scan"){
      for(const article of articles){
        const body=article.querySelector('[data-testid="tweetText"]')?.innerText.trim();
        if(!body?.includes(text.slice(0,15)))continue;
        if(normalize(body)!==normalize(text))throw Error("quote_text_ambiguous");
        const link=article.querySelector("time")?.closest("a")?.href;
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
      const article=articles.find(a=>a.querySelector("time")?.closest("a")?.href===url);
      const rt=article?.querySelector('[data-testid="retweet"]');
      if(!rt)return null;
      rt.click();return true;
    }
    if(action==="quote"){
      const item=[...document.querySelectorAll('[role=menu] [role=menuitem], [role=menu] span')]
        .find(b=>/^(引用|Quote)$/.test(b.innerText.trim()));
      if(!item)return null;
      item.click();return true;
    }
    const dialog=document.querySelector('[role=dialog]:has([data-testid=tweetTextarea_0])');
    const ed=dialog?.querySelector('[data-testid=tweetTextarea_0]');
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
      const buttons=dialog.querySelectorAll('[data-testid=tweetButton]');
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
      const result=await invoke(id,page,action,owned.get(id),text);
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
