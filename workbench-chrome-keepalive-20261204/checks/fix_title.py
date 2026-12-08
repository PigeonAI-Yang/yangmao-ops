import io
p=r'J:\PigeonYang\yangmao-ops\browser-extension\articles.js'
s=io.open(p,encoding='utf-8').read()

old="""      const titles=all(primary,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]')
        .filter(before).filter(el=>!all(el,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]').length);
      if (titles.length!==1) return report("article_title_unconfirmed");
      const title=clean(titles[0].innerText).trim();"""
new="""      // 标题定位沿用旧系统先例(scripts--x_article_publish.py.retired:804/
      // 1002 按审定标题在可见区域精确定位):优先用审定标题文本在正文之前的
      // 可见区域精确匹配,而不是数泛型标题——X 预览/公开页的标题区在
      // data-testid、role、嵌套结构上多变,泛型计数会把版式抖动误判成
      // 「标题改了」。审定文本匹配不到才退回结构性单候选;两个候选都落空
      // 时报错必须带证据:候选数、是否有审定文本、精确命中数,不能只报
      // 「不是恰好一个」。内容核对本身一字不放宽:assertExpected 仍逐字
      // 对比读到的标题与审定稿。
      const titleNodes=()=>all(primary,'h1,h2,[role="heading"],[data-testid="twitterArticleTitle"]')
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
      }else{
        if (candidates.length!==1) return report("article_title_unconfirmed",{title_evidence:{
          candidate_count:candidates.length,approved_title_supplied:false,page_state:pageState()}});
        titleNode=candidates[0];via="structural_single";
      }
      const title=clean(titleNode.innerText).trim();"""
assert old in s,'title anchor missing'
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('title location rewritten')
