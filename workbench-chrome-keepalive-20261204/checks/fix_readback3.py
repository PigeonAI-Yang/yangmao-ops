import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js"
s = io.open(p, encoding="utf-8").read()

# ---- 4. 扫描出口带行级诊断
a1 = """    if(!direct){
      if(dialogs().length)return {reason:"profile_read_unconfirmed"};
      const urls=[...new Set(matchesPost(all).map(post=>post.candidate_url))];
      if(urls.length>1)return {reason:"profile_post_ambiguous"};
      return urls.length===1?{candidate_url:urls[0]}:{reason:"profile_post_not_verified"};
    }"""
b1 = """    if(!direct){
      if(dialogs().length)return {reason:"profile_read_unconfirmed"};
      // 行级诊断:逐行标记作者/时间/折叠/正文核对的失败点随回执上交,
      // 「主页候选何处失败」可分辨,不再只有一个 not_verified。
      const scan=[];
      const urls=[...new Set(matchesPost(all,scan).map(post=>post.candidate_url))];
      if(urls.length>1)return {reason:"profile_post_ambiguous",scan};
      return urls.length===1?{candidate_url:urls[0],scan}:{reason:"profile_post_not_verified",scan};
    }"""
assert s.count(a1) == 1, "a1 missing"
s = s.replace(a1, b1)

# ---- 5. 消费侧:唯一候选落账 + hint 观察如实记录
a2 = """      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        await chrome.tabs.update(tab.id,{url:expected.origin+"/"+expected.account.slice(1)});
        let prior=null,reads=0;
        const found=await until("published_profile",x=>{
          if(x.reason==="profile_post_ambiguous")return true;
          const link=originalLink(x.candidate_url,expected.account)?x.candidate_url:null;
          reads=link&&link===prior?reads+1:link?1:0;
          prior=link;
          return reads>=3;
        },{...expected,intentAt:sent.intent_at});
        if(found.stop)return finish("access_stop",found.stop);
        if(reads<3||!originalLink(found.candidate_url,expected.account))return finish("unknown",{
          reason:found.reason||"profile_post_not_verified",stage:"published_profile",exception:found.exception});
        known=found.candidate_url;
      }"""
b2 = """      if(!known&&Number.isFinite(Date.parse(sent.intent_at))){
        if(checked())return finish("access_stop",checked());
        await chrome.tabs.update(tab.id,{url:expected.origin+"/"+expected.account.slice(1)});
        let prior=null,reads=0;
        // 唯一候选跨轮观察:有一致候选但轮次不足或末轮页面未证实时,
        // 候选照样随回执落账供人工只读核对;绝不会被当成 permalink 使用。
        let lastCandidate=null,consistentReads=0,lastScan=null;
        const found=await until("published_profile",x=>{
          if(x.reason==="profile_post_ambiguous")return true;
          if(x.scan)lastScan=x.scan;
          const link=originalLink(x.candidate_url,expected.account)?x.candidate_url:null;
          reads=link&&link===prior?reads+1:link?1:0;
          if(link){consistentReads=link===lastCandidate?consistentReads+1:1;lastCandidate=link;}
          prior=link;
          return reads>=3;
        },{...expected,intentAt:sent.intent_at});
        if(found.stop)return finish("access_stop",found.stop);
        if(reads<3||!originalLink(found.candidate_url,expected.account))return finish("unknown",{
          reason:found.reason||"profile_post_not_verified",stage:"published_profile",exception:found.exception,
          candidate_url:lastCandidate,candidate_consistent_reads:consistentReads,
          scan:lastScan||found.scan||null,hint_observed:false});
        known=found.candidate_url;
      }"""
assert s.count(a2) == 1, "a2 missing"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("part3 written")
