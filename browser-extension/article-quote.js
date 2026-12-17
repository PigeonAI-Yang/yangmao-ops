(() => {
  // Fixed operations on one new tab. A missing readback never triggers another click.
  function page(action,url,text){
    if(location.href!==url)throw Error("quote_location_changed");
    const account=document.querySelector('[data-testid="SideNav_AccountSwitcher_Button"]');
    if(!account)return null;
    const handles=new Set((account.innerText.match(/@[a-z0-9_]+/gi)||[]).map(s=>s.toLowerCase()));
    if(handles.size!==1||!handles.has("@ymtuanlive"))throw Error("quote_wrong_account");
    const articles=[...document.querySelectorAll("article")];
    if(action==="scan"){
      for(const article of articles){
        const body=article.querySelector('[data-testid="tweetText"]')?.innerText.trim();
        if(!body?.includes(text.slice(0,15)))continue;
        if(body!==text)throw Error("quote_text_ambiguous");
        const link=article.querySelector("time")?.closest("a")?.href;
        if(!link||!/^https:\/\/x\.com\/ymtuanlive\/status\/\d+$/i.test(link)||url===link+"/quotes")
          throw Error("quote_ambiguous");
        return {url:link};
      }
      return articles.length||document.querySelector('[data-testid="emptyState"]')?{empty:true}:null;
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
    if(action==="submit"){
      const btn=dialog.querySelector('[data-testid=tweetButton]');
      if(!btn||btn.disabled||btn.getAttribute("aria-disabled")==="true"||ed.innerText.trim()!==text)return null;
      btn.click();return true;
    }
    throw Error("unknown_quote_action");
  }

  async function run({postUrl,text},{open,inspect,invoke,check,until,sleep,owned,markDirty}){
    if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(postUrl)||!text?.trim())throw Error("invalid_quote");
    const quotes=postUrl+"/quotes";
    const id=(await open(quotes)).id;
    const act=async action=>{
      const t=await inspect(id);
      if(t.pendingUrl||t.status!=="complete")return null;
      if(["paste","submit","closed"].includes(action)&&
        (t.url===postUrl||t.url==="https://x.com/compose/post"))owned.set(id,t.url);
      return invoke(id,page,action,owned.get(id),text);
    };
    async function navigate(url){
      const tab=await inspect(id);
      if(tab.url!==owned.get(id)||tab.pendingUrl)throw Error("quote_tab_changed");
      await chrome.tabs.update(id,{url});
      owned.set(id,url);
      await sleep(6000);
    }
    await sleep(6000);
    const existing=await until(()=>act("scan"),20000,"quote_scan_uncertain");
    if(existing.url)return {ok:true,quoteUrl:existing.url,dedup:true};
    await navigate(postUrl);
    await check();
    await until(()=>act("menu"),60000,"quote_menu_missing");
    await until(()=>act("quote"),10000,"quote_action_missing");
    markDirty(id,true);
    await until(()=>act("paste"),20000,"quote_composer_missing");
    await sleep(1200);
    await check("confirm");
    if(!await act("submit"))throw Error("quote_text_mismatch");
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
