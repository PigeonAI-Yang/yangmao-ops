import io
p=r'target/article-title-preview-20261201/articles.js'
s=io.open(p,encoding='utf-8').read()
old='''      const titleNodes=()=>all(primary,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]')
        .filter(before).filter(el=>!all(el,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]').length);
      const candidates=titleNodes();
      const wantTitle=typeof input.material?.title==="string"?input.material.title:null;
      let titleNode=null,via=null;
      if (wantTitle){
        const exactHits=candidates.filter(el=>clean(el.innerText).trim()===wantTitle);
        // 专用 testid 里的审定文本优先于其他命中——它就是 X 的标题区
        const testidHits=exactHits.filter(el=>el.dataset?.testid==="twitterArticleTitle"||el.closest('[data-testid="twitterArticleTitle"]'));
        if (testidHits.length>=1){titleNode=testidHits[0];via="approved_text_testid";}
        else if (exactHits.length===1){titleNode=exactHits[0];via="approved_text";}
        else if (exactHits.length===0&&candidates.length===1){titleNode=candidates[0];via="structural_single";}
        if (!titleNode) return report("article_title_unconfirmed",{title_evidence:{
          candidate_count:candidates.length,approved_title_supplied:true,
          exact_match_count:exactHits.length,testid_match_count:testidHits.length,
          candidate_texts:candidates.slice(0,4).map(el=>clean(el.innerText).trim().slice(0,60)),
          page_state:pageState()}});
      }else{'''
assert old in s,'title anchor missing'
new='''      const titleNodes=()=>all(primary,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]')
        .filter(before).filter(el=>!all(el,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]').length);
      const candidates=titleNodes();
      const wantTitle=typeof input.material?.title==="string"?input.material.title:null;
      // 统一精确扫描对齐旧系统先例:playwright 的 get_by_text(exact=True) 不认
      // 标签——标题渲染成 span/div/p 纯文本时同样能命中。扫描先按 textContent
      // 归一化等长做廉价预筛,只对预筛通过的节点核算 innerText,再剔除自身
      // 也含命中节点的祖先(取最内层,与 get_by_text 语义一致)。textContent
      // 归一化不做大小写折叠:标题逐字一致是硬校验,折叠反而是放宽。
      const exactScan=(want=>{
        if(!want)return [];
        const pool=primary.querySelectorAll("h1,h2,h3,span,div,p,[role=heading],[data-testid=twitterArticleTitle]");
        const hits=[];
        for(const el of pool){
          if(!visible(el)||!before(el))continue;
          const tc=clean(el.textContent||"").trim();
          if(tc!==want)continue;
          if(clean(el.innerText).trim()!==want)continue;
          hits.push(el);
        }
        return hits.filter(el=>!hits.some(other=>other!==el&&el.contains(other)));
      })(wantTitle);
      let titleNode=null,via=null;
      if (wantTitle){
        const exactHits=exactScan;
        // 专用 testid 里的审定文本优先于其他命中——它就是 X 的标题区
        const testidHits=exactHits.filter(el=>el.dataset?.testid==="twitterArticleTitle"||el.closest('[data-testid="twitterArticleTitle"]'));
        const hitKind=el=>{
          const ln=(el.localName||"").toLowerCase();
          return el.dataset?.testid==="twitterArticleTitle"||el.closest('[data-testid="twitterArticleTitle"]')?"testid":
            (ln==="h1"||ln==="h2"||ln==="h3"||el.getAttribute("role")==="heading")?"heading":"plaintext";
        };
        if (testidHits.length>=1){titleNode=testidHits[0];via="approved_text_testid";}
        else if (exactHits.length===1){titleNode=exactHits[0];via="approved_text_"+hitKind(exactHits[0]);}
        else if (exactHits.length===0&&candidates.length===1){titleNode=candidates[0];via="structural_single";}
        if (!titleNode) return report("article_title_unconfirmed",{title_evidence:{
          candidate_count:candidates.length,approved_title_supplied:true,
          exact_match_count:exactHits.length,testid_match_count:testidHits.length,
          exact_match_kinds:exactHits.slice(0,6).map(hitKind),
          candidate_texts:candidates.slice(0,4).map(el=>clean(el.innerText).trim().slice(0,60)),
          page_state:pageState()}});
      }else{'''
s2=s.replace(old,new,1)
assert s2!=s
io.open(p,'w',encoding='utf-8',newline='\n').write(s2)
print('patched ok')
