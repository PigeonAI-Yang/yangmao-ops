(() => {
  // Fixed operations on one new tab. A missing readback never triggers another click.
  // 身份证明已迁 identity-proof.js（12-20 testid 灭绝重建）：identitySrc 由
  // SW 侧 YangmaoIdentityProof.source 传入，页内 eval 取回（单源无副本）。
  function page(action,url,text,identitySrc,identityProof,postUrl){
    // TextPattern/UIA and Draft.js may represent empty paragraphs differently.
    // Keep the meaningful lines and their order strict, while ignoring layout
    // only blank blocks.
    const normalize=s=>String(s??"").replace(/\r\n/g,"\n").replace(/[\u00a0\u202f]/g," ")
      .split("\n").filter(line=>line.trim()!=="").join("\n");
    // 12-23 r144：X 长引用帖在时间线/quotes 页只渲染前一段 +「显示更多」按钮；原 scan 要求 innerText 全文
    // exact，r143 实证长文钩帖已发且出现在 @ymtuanlive 主页，但 readback 只回 /quotes 且无法匹配截断正文。
    const flatText=s=>String(s??"").replace(/[\u00a0\u202f]/g," ").replace(/\u200b/g,"").replace(/\s+/g," ").trim();
    const flatVisible=s=>{
      let v=flatText(s);
      for(let i=0;i<2;i++){
        const before=v;
        v=v.replace(/\s*(?:显示更多|顯示更多|Show more)\s*$/i,"").trim();
        v=v.replace(/\s*(?:…|\.\.\.)\s*$/,"").trim();
        if(v===before)break;
      }
      return v;
    };
    const matchQuoteText=body=>{
      if(normalize(body)===normalize(text))return {kind:"exact"};
      const shown=flatVisible(body),want=flatText(text);
      if(shown&&want){
        if(flatText(body)===want)return {kind:"exact_flat"};
        const compact=s=>s.replace(/\s+/g,"");
        const shownCompact=compact(shown),wantCompact=compact(want);
        if(shownCompact===wantCompact)return {kind:"exact_flat"};
        if(shownCompact.length>=30&&shownCompact.length<wantCompact.length){
          if(wantCompact.startsWith(shownCompact))
            return {kind:"clipped_prefix",shown_units:shownCompact.length,want_units:wantCompact.length};
          let common=0;
          while(common<shownCompact.length&&common<wantCompact.length&&shownCompact[common]===wantCompact[common])common++;
          if(common>=30&&common/shownCompact.length>=0.65&&common/wantCompact.length>=0.25)
            return {kind:"clipped_prefix",shown_units:common,want_units:wantCompact.length};
        }
      }
      return null;
    };
    // 12-23 r143：点击「引用」后 X 把本 tab 导航到 /compose/post?quote_tweet_id=<目标帖id>，不是裸 /compose/post。
    const isComposeUrl=u=>{try{const x=new URL(u);return x.origin==="https://x.com"&&x.pathname.replace(/\/+$/,"")==="/compose/post";}catch{return false;}};
    if(location.href!==url)throw Error("quote_location_changed");
    const proof=(()=>{try{
      if(identityProof&&typeof identityProof==="object"&&typeof identityProof.verdict==="string")return identityProof;
      const fn=(0,eval)("("+(identitySrc||"")+")");
      return fn("@ymtuanlive",url)||{verdict:"unconfirmed"};
    }catch(e){return {verdict:"unconfirmed",error:String(e&&e.message||e).slice(0,80)};}})();
    if(proof.verdict==="wrong")throw Error("quote_wrong_account");
    // r143：引用编辑器是带 role=dialog 的 /compose/post?quote_tweet_id=… 页面，身份证明在该页必为 unconfirmed（有 dialog）。
    // 进入这里的链已在本 tab 目标帖页由 confirmed 证明放行 menu+quote 点击；compose 页仅放行同一引用流内的编辑器动作/只读 closed，wrong 仍一票否决。
    const onComposer=isComposeUrl(location.href);
    const composerAction=onComposer&&["paste","ready","target","submit"].includes(action);
    if(proof.verdict!=="confirmed"&&!composerAction&&action!=="closed"){
      if(action==="readback"||action==="readback_deep")return {diag:{reason:"account_unconfirmed",verdict:proof.verdict||null,href:location.href.slice(0,120)}};
      return action==="scan"?{pending:"account"}:null;
    }
    // 12-20 testid 灭绝重建：primaryColumn→main/role=main exactly-1 兜底；
    // tweetText→testid 优先+叶块启发（x-lists 同法：排除交互祖先的最长叶）；
    // status 锚 time→a 优先，缺 time 时 canonical status 链接兜底。
    const column=document.querySelector('[data-testid="primaryColumn"]')||(()=>{
      const mains=[...document.querySelectorAll('main,[role="main"]')].filter(e=>e.getClientRects().length);
      return mains.length===1?mains[0]:null;
    })();
    if(!column&&action==="scan")return {pending:"column"};
    if(!column&&(action==="readback"||action==="readback_deep"))return {diag:{reason:"no_column",href:location.href.slice(0,120)}};
    const collectArticles=()=>column?[...column.querySelectorAll("article")].filter(a=>!a.parentElement?.closest("article")):[];
    const articles=collectArticles();
    const INTERACTIVE='a,button,[role="button"],[role="link"],[role="group"],time,[role="menu"],nav';
    // r162 实证（quote_readback_unknown, 2026-12-29 11589）：引用长文的钩帖行内嵌文章卡，
    // 卡片摘要叶块比多段评论的单段叶块更长，最长叶pick会拿到卡片文本而非评论正文，
    // 导致钩帖已发且逐字正确仍 no_match。改为叶块候选集：逐叶匹配，任一叶逐字命中即算。
    const textWithEmoji=root=>{
      const plain=root?.innerText||"";
      if(!root?.querySelector?.("img[alt]"))return plain;
      let out="";
      const visit=node=>{
        if(node?.nodeType===3){out+=node.nodeValue||"";return;}
        if(node?.nodeType!==1)return;
        if(node.tagName==="IMG"){out+=node.getAttribute("alt")||"";return;}
        if(node.tagName==="BR"){out+=String.fromCharCode(10);return;}
        for(const child of node.childNodes||[])visit(child);
      };
      visit(root);
      return out||plain;
    };
    const leafBodies=article=>{
      const td=article.querySelector('[data-testid="tweetText"]');
      if(td)return [textWithEmoji(td).trim()].filter(Boolean);
      const cands=[...article.querySelectorAll('div,span,p')].map(el=>{
        if(el.closest(INTERACTIVE))return null;
        if(el.closest('article')!==article)return null;
        return {el,text:textWithEmoji(el)};
      }).filter(c=>c&&c.text.trim());
      if(!cands.length)return [];
      const leaves=cands.filter(c=>!cands.some(o=>o.el!==c.el&&c.el.contains(o.el)));
      const pool=leaves.length?leaves:cands;
      const lang=pool.filter(c=>c.el.tagName==="DIV"&&c.el.hasAttribute("lang"));
      // 叶块元数据排除：裸 @handle 与相对时间（"2小时"）不是正文——等长时
      // 稳定排序会先拿到它们（job 实测 @ymtuanlive 与正文同为 11 字符）。
      // 过滤后为空回退原池；SPAN 在等长时让位块级元素。
      const META=/^(?:@[\w.]{1,20}|\d+\s*(?:小时|分钟|秒|天|周|月|年)|刚刚|now)$/i;
      const base=lang.length?lang:pool;
      const content=base.filter(c=>!META.test(c.text.trim()));
      const sorted=(content.length?content:base)
        .sort((a,b)=>b.text.length-a.text.length||((a.el.tagName==="SPAN")?1:0)-((b.el.tagName==="SPAN")?1:0));
      return [...new Set(sorted.map(c=>c.text.trim()))];
    };
    const leafBody=article=>leafBodies(article)[0]||"";
    const QUOTEISH='[role="link"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]';
    const quoteRoots=article=>[...(article.querySelectorAll?.(QUOTEISH)||[])].filter(el=>
      el.querySelector?.('a[href*="/status/"]')||el.querySelector?.('time[datetime]')||
      el.querySelector?.('[data-testid="tweetText"],[data-testid="quoteTweet"],[data-testid="quote_tweet"]'));
    const inQuoteish=(article,node,quotes)=>{
      const q=node?.closest?.(QUOTEISH);
      return Boolean(q&&quotes.includes(q)&&(typeof article.contains!=="function"||article.contains(q)));
    };
    const ownToArticle=(el,article)=>{
      if(typeof el.closest!=="function")return true;
      const owner=el.closest("article");
      return !owner||owner===article;
    };
    const canonicalStatusUrl=el=>{
      const raw=el?.getAttribute?.("href")||el?.href||"";
      const m=String(raw).match(/^(?:https?:\/\/(?:www\.)?(?:x\.com|twitter\.com))?\/([A-Za-z0-9_]{1,15})\/status\/(\d{15,20})(?=[/?#]|$)/i);
      return m?"https://x.com/"+m[1].toLowerCase()+"/status/"+m[2]:null;
    };
    const statusAnchors=article=>{
      const scoped=[...(article.querySelectorAll?.('a[href*="/status/"]')||[])];
      return scoped.length?scoped:[...(article.querySelectorAll?.('a[href]')||[])];
    };
    const statusHref=article=>{
      const quotes=quoteRoots(article);
      const usable=el=>el&&ownToArticle(el,article)&&!inQuoteish(article,el,quotes);
      const times=[...(article.querySelectorAll?.("time")||[])];
      if(!times.length){const one=article.querySelector?.("time");if(one)times.push(one);}
      for(const time of times){
        const a=time.closest?.("a"),url=canonicalStatusUrl(a);
        if(url&&usable(a))return url;
      }
      const links=statusAnchors(article).filter(usable).map(el=>({url:canonicalStatusUrl(el),time:Boolean(el.querySelector?.("time"))}))
        .filter(link=>link.url);
      const own=links.find(link=>link.time)||links[0];
      return own?.url||null;
    };
    const label=el=>(el.getAttribute("aria-label")||el.innerText||"").trim();
    const repostControl=article=>{
      // 12-23 r142：r141 实测新 DOM 同时有独立按钮「0 次转帖。转帖」与「分享」，把 分享/share 放进同一候选池
      // 会得到 2 个根误判 ambiguous。改为分层：先只找 repost 专名（转帖/轉帖/转发/轉發/repost/testid=retweet）；
      // 仅在专名一个都没有时才用「分享/share」作 legacy 兼容兜底；专名存在但歧义时绝不降级到分享。
      if(!article)return {pick:null,diag:{reason:"no_article"}};
      const lab=el=>(el.getAttribute("aria-label")||"").replace(/[\s\u200b\uFEFF]+$/g,"").trim();
      const strict=el=>el.getAttribute("data-testid")==="retweet"||
        /^(?:repost|repost post|转帖|轉帖|转发|轉發)$/i.test(lab(el))||
        /(?:转帖|轉帖|转发|轉發|repost)\s*$/i.test(lab(el));
      const shareOnly=el=>/^(?:分享|share)$/i.test(lab(el))||/(?:分享|share)\s*$/i.test(lab(el));
      const query='[data-testid="retweet"],button,[role="button"],[aria-label]';
      const all=[...new Set([...article.querySelectorAll(query)])];
      const strictMatched=all.filter(strict);
      const shareMatched=all.filter(el=>!strict(el)&&shareOnly(el));
      const describe=el=>{const r=el.getClientRects().length;
        return {tag:el.tagName.toLowerCase(),role:el.getAttribute("role")||null,label:lab(el).slice(0,48),rects:r,
          visible:r>0&&!el.closest('[hidden],[aria-hidden="true"]'),closest_own:el.closest("article")===article,
          in_article:article.contains(el),disabled:Boolean(el.disabled||el.getAttribute("aria-disabled")==="true")};};
      const choose=uniq=>{
        const vis=uniq.filter(el=>{const d=describe(el);return d.visible&&d.in_article&&!d.disabled;});
        const own=vis.filter(el=>el.closest("article")===article);
        const pool=own.length?own:vis;
        const rects=pool.filter(el=>el.tagName==="BUTTON"||el.getAttribute("role")==="button");
        const refined=rects.length?rects:pool;
        let pick=null;
        if(refined.length){
          const roots=refined.filter(el=>!refined.some(o=>o!==el&&o.contains(el)));
          if(roots.length===1){
            const deepest=refined.filter(el=>!refined.some(o=>o!==el&&o.contains(el)));
            pick=deepest.find(el=>el.tagName==="BUTTON"||el.getAttribute("role")==="button")||deepest[0];
          }
        }
        return {pick,counts:{matched:uniq.length,visible:vis.length,own_article:own.length,button_role:rects.length}};
      };
      let tier="repost_specific",res=choose(strictMatched);
      if(!res.pick&&strictMatched.length===0&&shareMatched.length){tier="share_fallback";res=choose(shareMatched);}
      return {pick:res.pick,diag:{tier,...res.counts,strict_matched:strictMatched.length,share_matched:shareMatched.length,
        items:[...new Set([...strictMatched,...shareMatched])].slice(0,6).map(describe)}};
    };
    const pickEditor=root=>{
      // 12-23：新 composer 是普通 textarea（aria-label 有什么新鲜事？等）；旧 Draft contenteditable 保留。
      const tas=[...root.querySelectorAll('textarea')].filter(el=>el.getClientRects().length);
      if(tas.length===1)return {el:tas[0],kind:"textarea"};
      const ces=[...root.querySelectorAll('[contenteditable="true"]')];
      const signed=ces.filter(el=>el.querySelector('[data-block="true"]')||/DraftEditor/.test(String(el.className||"")));
      const pool=signed.length?signed:ces;
      const leaves=pool.filter(el=>!pool.some(o=>o!==el&&el.contains(o)));
      return leaves.length===1?{el:leaves[0],kind:"contenteditable"}:null;
    };
    const quoteScan=(items=collectArticles())=>{
      const rows=[],matches=new Set(),clipped=new Set();
      const inQuotes=postUrl?url===postUrl+"/quotes":url.endsWith("/quotes");
      const isDetail=/\/status\/\d+$/.test(url);
      let ambiguous=false,linkPending=false;
      for(const [articleIndex,article] of items.entries()){
        const bodies=leafBodies(article);
        const raw=bodies[0]||"";
        // 逐叶匹配：任一候选叶 exact/exact_flat 即命中；仅截断命中时保留最强 clipped。
        let match=null;
        for(const b of bodies){
          const m=matchQuoteText(b);
          if(m&&m.kind!=="clipped_prefix"){match=m;break;}
          if(m&&!match)match=m;
        }
        let link=statusHref(article);
        if(!link&&isDetail&&articleIndex===0)link=url;
        const prefix=bodies.some(b=>b&&b.includes(text.slice(0,15)));
        const linkDiag=(()=>{
          const quotes=quoteRoots(article);
          const usable=statusAnchors(article).filter(el=>ownToArticle(el,article)&&!inQuoteish(article,el,quotes));
          return {status_links:usable.length,canonical_status_links:usable.filter(el=>canonicalStatusUrl(el)).length,
            timed_status_links:usable.filter(el=>el.querySelector?.("time")).length};
        })();
        rows.push({link:link?String(link).slice(-32):null,body_len:raw.length,prefix,match:match?match.kind:null,
          ...linkDiag,...(match?.shown_units?{shown_units:match.shown_units}: {})});
        if(!match)continue;
        if(!link){linkPending=true;continue;}
        if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(link)||url===link+"/quotes"||link===postUrl){
          ambiguous=true;continue;
        }
        if(isDetail&&link!==url)continue;
        // A matching post on the profile alone does not prove that it quotes
        // this article. A detail URL is followed only from a scoped candidate.
        if(!inQuotes&&!isDetail&&![...article.querySelectorAll('a[href]')].some(a=>
          canonicalStatusUrl(a)===postUrl||a.href.split(/[?#]/)[0]===postUrl))continue;
        if(match.kind==="clipped_prefix")clipped.add(link);
        else matches.add(link);
      }
      const candidates=new Set([...matches,...clipped]);
      if(ambiguous||candidates.size>1)return {ambiguous:true,rows};
      if(linkPending&&!matches.size&&!clipped.size)return {linkPending:true,rows};
      return {hit:[...matches][0],candidate:[...clipped][0],rows};
    };
    if(action==="scan"||action==="readback"){
      const scanned=quoteScan();
      if(scanned.ambiguous){
        if(action==="readback")return {diag:{reason:"quote_ambiguous",href:location.href.slice(0,120),articles:articles.length,rows:scanned.rows.slice(0,8)}};
        throw Error("quote_ambiguous");
      }
      if(scanned.linkPending){
        if(action==="readback")return {diag:{reason:"quote_link_unconfirmed",href:location.href.slice(0,120),articles:articles.length,rows:scanned.rows.slice(0,8)}};
        return {pending:"quote_link_unconfirmed"};
      }
      if(scanned.hit)return {url:scanned.hit};
      if(scanned.candidate&&(action==="readback"||action==="scan"))return {candidate:scanned.candidate};
      const prefixed=scanned.rows.some(row=>row.prefix);
      if(action==="readback")return {diag:{reason:prefixed?"body_mismatch":articles.length?"no_match":"no_articles",
        href:location.href.slice(0,120),articles:articles.length,rows:scanned.rows.slice(0,8)}};
      if(prefixed)throw Error("quote_text_ambiguous");
      if(articles.length||column.querySelector('[role="progressbar"],[aria-busy="true"],[role="alert"]'))return null;
      const empty=[...column.querySelectorAll('[data-testid="emptyStateHeader"],[data-testid="emptyState"],h1,h2,[role="heading"],span')]
        .some(e=>!e.closest('article,aside,[role="dialog"]')&&e.getClientRects().length&&
          /^(还没有引用|還沒有引用|暂无引用|No quotes yet)[.!。]?$/i.test(e.innerText.trim()));
      return empty?{empty:true}:null;
    }
    if(action==="readback_deep"){
      // 只读对账不能只信首屏：X 时间线是虚拟列表，quotes 页也可能延迟索引。
      // 在同一页内有界向下扫描最多 8 屏；命中/候选立即交出，扫到底仍无命中
      // 才给 no_match/no_articles 证据。它不点任何控件，也不构成自动删除授权。
      return (async()=>{
        const wait=ms=>new Promise(resolve=>setTimeout(resolve,ms));
        const scroller=()=>document.scrollingElement||document.documentElement;
        let maxArticles=0,lastRows=[],viewports=0,stationary=0,sawLinkPending=false;
        for(let round=0;round<8;round++){
          viewports=round+1;
          let live=collectArticles();
          maxArticles=Math.max(maxArticles,live.length);
          let scanned=quoteScan(live);
          lastRows=scanned.rows.slice(0,8);
          if(scanned.linkPending){
            sawLinkPending=true;
            //  matched text with zero permalink is a hydration shell, not negative
            // evidence. Wait in place briefly; scrolling away can interrupt X's
            // virtualized row hydration and would lose the only candidate.
            for(let hydrate=0;hydrate<2&&scanned.linkPending;hydrate++){
              await wait(1000);
              live=collectArticles();
              maxArticles=Math.max(maxArticles,live.length);
              scanned=quoteScan(live);
              lastRows=scanned.rows.slice(0,8);
            }
            if(scanned.linkPending)return {diag:{reason:"quote_link_unconfirmed",href:location.href.slice(0,120),articles:live.length,rows:lastRows,viewports,deep:true}};
          }
          if(scanned.ambiguous)return {diag:{reason:"quote_ambiguous",href:location.href.slice(0,120),articles:live.length,rows:lastRows,viewports,deep:true}};
          if(scanned.hit)return {url:scanned.hit,scan:{viewports,deep:true}};
          if(scanned.candidate)return {candidate:scanned.candidate,scan:{viewports,deep:true}};
          const before=window.scrollY||scroller()?.scrollTop||0;
          window.scrollBy(0,Math.max(500,(window.innerHeight||800)*0.85));
          await wait(900);
          const after=window.scrollY||scroller()?.scrollTop||0;
          stationary=Math.abs(after-before)<4?stationary+1:0;
          if(stationary>=2)break;
        }
        return {diag:{reason:sawLinkPending?"quote_link_unconfirmed":maxArticles?"no_match":"no_articles",
          href:location.href.slice(0,120),articles:maxArticles,rows:lastRows,viewports,deep:true}};
      })();
    }
    if(action==="menu"){
      // 12-23 r140：不再依赖 column（main exactly-1）——全文档查目标 article，带诊断。
      const allArticles=[...document.querySelectorAll('article')].filter(a=>!a.parentElement?.closest('article'));
      const hrefs=allArticles.map(a=>statusHref(a));
      const diag={articles:allArticles.length,hrefs:hrefs.map(h=>String(h||"null").slice(0,95)).slice(0,8),url:String(url).slice(0,95),mains:[...document.querySelectorAll('main,[role="main"]')].filter(e=>e.getClientRects().length).length};
      const article=allArticles.find((a,i)=>hrefs[i]===url);
      if(!article)return {diag:{...diag,reason:"article_not_found"}};
      const rep=repostControl(article);
      if(!rep||!rep.pick)return {diag:{...diag,reason:"repost_control_not_found",repost:rep?.diag,labels:[...article.querySelectorAll('button,[role="button"],[aria-label]')].map(e=>(e.getAttribute("aria-label")||"").trim()).filter(Boolean).slice(0,14)}};
      rep.pick.click();return true;
    }
    if(action==="quote"){
      // 12-23：菜单结构 testid-free 化，放宽到 [role=menu] 内任意可见元素（取最内层文本匹配 引用/Quote）
      const menus=[...document.querySelectorAll('[role=menu]')];
      const all=[...document.querySelectorAll('[role=menu] [role=menuitem], [role=menu] [role^="menuitem"], [role=menu] button, [role=menu] span, [role=menu] div')]
        .filter(e=>e.getClientRects().length&&/^(引用|Quote)$/.test((e.innerText||"").trim()));
      const item=all.find(e=>!all.some(o=>o!==e&&e.contains(o)))||all[0];
      if(!item)return {diag:{menus:menus.length,menuText:(menus[0]?.innerText||"").slice(0,260),firstMenuButtons:menus[0]?[...menus[0].querySelectorAll('button,[role^="menuitem"],[role="button"]')].map(e=>(e.innerText||e.getAttribute('aria-label')||'').trim().slice(0,24)).slice(0,12):[]}};
      item.click();return true;
    }
    const dialogRoots=[...document.querySelectorAll('[role=dialog],[data-testid="sheetDialog"]')];
    const found=dialogRoots.map(d=>({d,ed:pickEditor(d)})).find(x=>x.ed);
    const dialog=found?.d||null;
    const editor=found?.ed||null;
    const ed=editor?.el||null;
    const kind=editor?.kind||null;
    if(action==="closed")return !ed&&!isComposeUrl(location.href);
    if(!ed){
      if(action==="paste")return {diag:{dialogs:dialogRoots.length,dialogTexts:dialogRoots.map(d=>(d.innerText||"").slice(0,180)).slice(0,3),textareas:document.querySelectorAll('textarea').length}};
      return null;
    }
    if(action==="paste"){
      if(kind==="textarea"){
        if((ed.value||"").trim())throw Error("quote_not_blank");
        ed.focus();
        const setter=Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set;
        setter.call(ed,text);
        ed.dispatchEvent(new Event("input",{bubbles:true}));
        return true;
      }
      if(ed.innerText.trim())throw Error("quote_not_blank");
      ed.focus();
      const dt=new DataTransfer();
      dt.setData("text/plain",text);
      ed.dispatchEvent(new ClipboardEvent("paste",{clipboardData:dt,bubbles:true,cancelable:true}));
      return true;
    }
    if(action==="ready"||action==="submit"||action==="target"){
      let value=null;
      if(kind==="textarea")value=ed.value||"";
      else{
        const blocks=[...ed.querySelectorAll('[data-block="true"]')];
        value=blocks.length?blocks.map(b=>b.textContent).join("\n"):ed.innerText;
      }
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
      if(action==="target"){
        btn.scrollIntoView({block:"center"});
        const rect=btn.getBoundingClientRect();
        const x=Math.round(rect.x+rect.width/2),y=Math.round(rect.y+rect.height/2);
        // 命中核验：坐标落在按钮本体（或其内部子元素）才算可点；被遮罩/ sticky
        // 覆盖或滚出视口时 hit=false，调用方绝不盲点。
        let hit=false;
        if(typeof document.elementFromPoint==="function"){
          const probe=document.elementFromPoint(x,y);
          hit=!!probe&&(probe===btn||btn.contains(probe));
        }
        return {x,y,w:Math.round(rect.width),h:Math.round(rect.height),label:label(btn).slice(0,20),kind,hit};
      }
      return true;
    }
    throw Error("unknown_quote_action");
  }

  async function run({postUrl,text,readOnly},{open,inspect,invoke,check,until,sleep,owned,markDirty}){
    if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(postUrl)||!text?.trim())throw Error("invalid_quote");
    const quotes=postUrl+"/quotes";
    const statusId=postUrl.split("/").pop();
    const profile=postUrl.replace(/\/status\/\d+$/i,"");
    // r143：只接受本次目标帖的引用编辑器 URL（裸 /compose/post 兼容，带 quote_tweet_id 时必须等于目标帖 id）。
    const composeForThisQuote=u=>{try{const x=new URL(u);if(x.origin!=="https://x.com"||x.pathname.replace(/\/+$/,"")!=="/compose/post")return false;const q=x.searchParams.get("quote_tweet_id");return !q||q===statusId;}catch{return false;}};
    // 提交后 tab 可能回到目标帖、新引用帖、个人页或 home；closed 只读放行这些本号落点。
    const postSubmitPage=u=>{try{const x=new URL(u);return x.origin==="https://x.com"&&(x.pathname==="/home"||x.pathname==="/ymtuanlive"||/^\/ymtuanlive\/status\/\d{15,20}(?:\/|$)/.test(x.pathname)||x.pathname===new URL(postUrl).pathname);}catch{return false;}};
    const id=(await open(quotes)).id;
    let scanState="loading";
    // Reuse the x-read activation discipline in bounded form: all lanes share
    // the managed workbench window, so another lane can steal the OS focus or
    // active tab while a quote scan is waiting for X hydration. Positive DOM
    // evidence remains valid even then, but zero/ambiguous hydration evidence
    // is not; reactivate only when needed, at most three times per run.
    const SCAN_FOCUS_REACTIVATE_MAX=3;
    let scanFocusRecoveries=0;
    const activateScanTab=async()=>{
      if(scanFocusRecoveries>=SCAN_FOCUS_REACTIVATE_MAX)return false;
      const t=await inspect(id);
      const win=chrome.windows?.get?await chrome.windows.get(t.windowId).catch(()=>null):null;
      if(!win)return false;
      if(win.focused===true&&t.active===true)return false;
      scanFocusRecoveries++;
      if(win.focused!==true&&chrome.windows?.update)
        await chrome.windows.update(t.windowId,{focused:true}).catch(()=>null);
      if(t.active!==true&&chrome.tabs?.update)
        await chrome.tabs.update(id,{active:true}).catch(()=>null);
      return true;
    };
    const scanWithActivation=scan=>({...scan,focus_recoveries:scanFocusRecoveries});
    const act=async action=>{
      if(action==="scan"||action==="readback"||action==="readback_deep")await activateScanTab();
      const t=await inspect(id);
      if(t.pendingUrl||t.status!=="complete")return null;
      // r143：让 owned 跟随合法的本流程 URL——目标帖/引用列表/带 quote_tweet_id 的引用编辑器（以及提交后只读 closed 的本号落点）。
      const cur=typeof t.url==="string"?t.url:"";
      if(cur===postUrl||cur===quotes||composeForThisQuote(cur)||(action==="closed"&&postSubmitPage(cur)))owned.set(id,cur);
      let proof=null;
      try{
        const [r]=await chrome.scripting.executeScript({target:{tabId:id,frameIds:[0]},world:"MAIN",func:globalThis.YangmaoIdentityProof.inPage,args:["@ymtuanlive",owned.get(id)]});
        if(r&&r.result&&typeof r.result==="object")proof=r.result;
      }catch(e){}
      const result=await invoke(id,page,action,owned.get(id),text,globalThis.YangmaoIdentityProof?.source||"",proof,postUrl);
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
    // 提交点击已经发出后，X 可能自行把本 tab 带离 composer/目标帖。此时再
    // 用提交前 ownership 闸拦截只会丢掉 readback 证据；readback 导航强制把
    // 同一个受管 tab 带回只读页面，绝不因此再点一次提交。
    async function navigateReadback(url){
      await inspect(id);
      await chrome.tabs.update(id,{url});
      owned.set(id,url);
      await sleep(6000);
    }
    await sleep(6000);
    let quotesScanError=null;
    const existing=await until(()=>act("scan"),20000,"quote_scan_uncertain").catch(e=>{
      const message=e.message==="quote_scan_uncertain"?e.message+":"+scanState:e.message;
      // verifyOnly 对账不允许 /quotes 的索引/水合失败挡住主页证据：先记下
      // 不确定原因继续扫主页；只有显式空态+主页清空才给 scanClear。写路径
      // 仍按原纪律在这里 fail-closed，绝不进入点击链。
      if(readOnly===true&&e.message==="quote_scan_uncertain"){quotesScanError=message;return {};}
      throw Error(message);
    });
    if(existing.url)return {ok:true,quoteUrl:existing.url,dedup:true};
    // r162：截断命中（clipped_prefix）在 /quotes 预扫同样构成强候选——逐字坐实链：
    // 导航候选 detail 页读全文本，exact 命中才按 dedup 关账；任何不坐实都 fail-closed 不点发。
    if(existing.candidate){
      const scanCandidate=existing.candidate;
      if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(scanCandidate)||scanCandidate===postUrl)
        throw Error("quote_ambiguous");
      await navigate(scanCandidate);
      let detail=null;
      for(let k=0;k<12&&!detail?.url;k++){
        detail=await act("readback");
        if(!detail?.url)await sleep(500);
      }
      if(detail?.url===scanCandidate)return {ok:true,quoteUrl:scanCandidate,dedup:true};
      throw Error("quote_scan_candidate_unconfirmed");
    }
    if(readOnly===true){
      // verifyOnly quote 包是免 intent 的只读对账：/quotes 必须给显式空态，
      // 主页必须已经水合出时间线且没有同文案钩帖，两份证据都成立才报
      // scanClear。任何候选、歧义或加载不明都 fail-closed，绝不进入写路径。
      const scan={quotes_empty:existing.empty===true,profile_clear:false,
        ...(quotesScanError?{quotes_scan_error:quotesScanError}:{})};
      await navigate(profile);
      let profileDiag=null;
      for(let round=1;round<=3&&!scan.profile_clear;round++){
        let result=null;
        for(let k=0;k<12&&!result;k++){
          result=await act("readback_deep");
          if(!result)await sleep(500);
        }
        if(result?.url)return {ok:true,quoteUrl:result.url,dedup:true,readOnly:true,scan:{...scanWithActivation(scan),found:"profile"}};
        if(result?.candidate){
          const candidate=result.candidate;
          if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(candidate)||candidate===postUrl)
            throw Error("quote_ambiguous");
          await navigate(candidate);
          let detail=null;
          for(let k=0;k<12&&!detail?.url;k++){
            detail=await act("readback");
            if(!detail?.url)await sleep(500);
          }
          if(detail?.url===candidate)return {ok:true,quoteUrl:candidate,dedup:true,readOnly:true,scan:{...scanWithActivation(scan),found:"profile_candidate"}};
          throw Error("quote_scan_candidate_unconfirmed");
        }
        profileDiag=result?.diag||null;
        if(profileDiag?.reason==="no_match"&&(profileDiag.articles|0)>0)scan.profile_clear=true;
        else if(round<3){try{await chrome.tabs.reload(id);}catch(e){}await sleep(8000);}
      }
      scan.profile_diag=profileDiag;
      if(scan.quotes_empty===true&&scan.profile_clear===true)
        return {ok:true,readOnly:true,scanClear:true,scan:scanWithActivation(scan)};
      throw Error("quote_readonly_scan_uncertain:"+JSON.stringify(scanWithActivation(scan)).slice(0,700));
    }
    await navigate(postUrl);
    await check();
    let menuDiag=null,quoteDiag=null,pasteDiag=null;
    await until(async()=>{const r=await act("menu");if(r&&r.diag)menuDiag=r.diag;return r===true;},60000,"quote_menu_missing").catch(e=>{
      if(e.message==="quote_menu_missing")throw Error(e.message+":"+JSON.stringify(menuDiag));
      throw e;
    });
    await until(async()=>{const r=await act("quote");if(r&&r.diag)quoteDiag=r.diag;return r===true;},10000,"quote_action_missing").catch(e=>{
      if(e.message==="quote_action_missing")throw Error(e.message+":"+JSON.stringify(quoteDiag));
      throw e;
    });
    markDirty(id,true);
    await until(async()=>{const r=await act("paste");if(r&&r.diag)pasteDiag=r.diag;return r===true;},20000,"quote_composer_missing").catch(e=>{
      if(e.message==="quote_composer_missing")throw Error(e.message+":"+JSON.stringify(pasteDiag));
      throw e;
    });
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
    // 12-23 r138：真实手势点击（chrome.debugger Input.dispatchMouseEvent）——r135-136 证实 script 注入的
    // .click() 不会触发 X 的发布提交（缺 user activation）；失败才退回旧 synthetic（兼容旧 Draft 页）。
    async function trustedClick(tabId,aim){
      const owner="article-quote";
      const arb=(typeof debuggerSessions!=="undefined")?debuggerSessions:null;
      let attachedHere=false;
      if(arb&&typeof arb.acquire==="function"){await arb.acquire(tabId,owner);}
      else{await chrome.debugger.attach({tabId},"1.3");attachedHere=true;}
      try{
        // 点击前在会话内重新瞄准（repairOrderSurgery 同一纪律）：scrollIntoView
        // 可能是平滑滚动、布局也可能抖动，第一次读到的坐标在点击时已经过时。
        // 两次瞄准间隔一个真实帧周期，坐标一致且命中核验通过才算布局稳定；
        // 不一致说明还在抖动，等一拍重试，绝不拿过时坐标盲点。
        let point=null;
        for(let attempt=0;attempt<3&&!point;attempt++){
          const a=await aim();
          await new Promise(r=>setTimeout(r,130));
          const b=await aim();
          const ok=t=>t&&Number.isFinite(t.x)&&Number.isFinite(t.y)&&t.hit===true;
          if(ok(a)&&ok(b)&&Math.abs(a.x-b.x)<0.5&&Math.abs(a.y-b.y)<0.5)point=b;
        }
        if(!point)throw Error("quote_target_unstable");
        const {x,y}=point;
        await chrome.debugger.sendCommand({tabId},"Input.dispatchMouseEvent",{type:"mouseMoved",x,y});
        await chrome.debugger.sendCommand({tabId},"Input.dispatchMouseEvent",{type:"mousePressed",x,y,button:"left",clickCount:1});
        await new Promise(r=>setTimeout(r,60));
        await chrome.debugger.sendCommand({tabId},"Input.dispatchMouseEvent",{type:"mouseReleased",x,y,button:"left",clickCount:1});
      }finally{
        if(arb&&typeof arb.release==="function"){try{await arb.release(tabId,owner);}catch(e){}}
        else if(attachedHere){try{await chrome.debugger.detach({tabId});}catch(e){}}
      }
    }
    // 落焦纪律（与 article-transport repairOrderSurgery 同一前提）：后台标签或
    // 未聚焦窗口里合成点击不进真实焦点链。先激活标签并聚焦所属窗口，核验不过
    // 即收场，绝不在未聚焦窗口里盲点。12-29 实盘事故窗口 focused=false。
    const clickTab=await chrome.tabs.get(id);
    if(!clickTab.active){try{await chrome.tabs.update(id,{active:true});}catch(e){}}
    try{await chrome.windows.update(clickTab.windowId,{focused:true});}catch(e){}
    const clickScope=await chrome.tabs.get(id);
    if(!clickScope.active)throw Error("quote_tab_not_active");
    const clickWin=await chrome.windows.get(clickScope.windowId).catch(()=>null);
    if(!clickWin||clickWin.focused!==true)throw Error("quote_window_unfocused");
    const target=await act("target");
    if(target&&Number.isFinite(target.x)&&Number.isFinite(target.y)){
      // A lost response can follow a delivered mouse release. Never click again.
      try{await trustedClick(id,()=>act("target"));}
      catch(e){throw Error(e&&e.message==="quote_target_unstable"?"quote_target_unstable":"quote_submit_click_failed");}
    }else if(target===true){
      if(await act("submit")!==true)throw Error("quote_submit_unconfirmed");
    }else throw Error("quote_submit_unconfirmed");
    let closeTabChanged=null;
    await until(async()=>{
      try{return await act("closed");}
      catch(e){
        const message=String(e&&e.message||e);
        // 点击已 dispatch 后，X 的自动导航/瞬态换页不是提交失败证据；
        // 记录诊断并放行到只读 readback，由平台事实裁决，绝不直接判死。
        if(message.startsWith("tab_changed")){
          closeTabChanged=message;
          try{
            const detail=JSON.parse(message.slice(12));
            if(detail.pending_url||detail.status!=="complete")return false;
          }catch{}
          return true;
        }
        throw e;
      }
    },25000,"quote_close_timeout");
    markDirty(id,false);
    // 12-23 r144：r143 实证新引用帖已公开在 @ymtuanlive 主页（status2135602362970730609），但 /quotes 回扫无果。
    // 同时查自己的主页时间线和目标 /quotes；每个落点最多3次，间隔受控 reload，全部带诊断。
    const readbackLog=[];
    async function readback(target,label){
      await navigateReadback(target);
      for(let i=0;i<3;i++){
        let result=null;
        for(let k=0;k<12&&!result;k++){
          result=await act("readback");
          if(!result)await sleep(500);
        }
        if(result?.url){readbackLog.push({page:label,round:i+1,found:true});return result.url;}
        if(result?.candidate){
          const candidate=result.candidate;
          if(!/^https:\/\/x\.com\/ymtuanlive\/status\/\d{15,20}$/i.test(candidate)||candidate===postUrl)
            throw Error("quote_ambiguous");
          await navigateReadback(candidate);
          const detail=await act("readback");
          if(detail?.url===candidate)return candidate;
          readbackLog.push({page:"detail",round:i+1,reason:"quote_text_unconfirmed"});
          return null;
        }
        if(result?.diag?.reason==="quote_ambiguous")throw Error("quote_ambiguous");
        readbackLog.push({page:label,round:i+1,diag:result?.diag||null});
        if(i<2){try{await chrome.tabs.reload(id);}catch(e){} await sleep(8000);}
      }
      return null;
    }
    let quoteUrl=await readback(profile,"profile");
    if(!quoteUrl)quoteUrl=await readback(quotes,"quotes");
    if(quoteUrl)return {ok:true,quoteUrl,...(closeTabChanged?{closeTabChanged}:{})};
    throw Error("quote_readback_unknown:"+JSON.stringify({closeTabChanged,readbackLog}).slice(0,1800));
  }
  globalThis.YangmaoArticleQuote={run};
})();
