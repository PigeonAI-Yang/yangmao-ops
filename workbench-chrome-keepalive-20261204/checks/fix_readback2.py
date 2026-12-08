import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js"
s = io.open(p, encoding="utf-8").read()

# 检查 part1/2 的 a1 a2 是否已在文件里(上次脚本未写盘则没有)
print("mark-scan present:", "scanMarks" in s)
print("semantic in scan present:", "match_semantic" in s)

if "scanMarks" not in s:
    a1 = """    function matchesPost(pick){
      const columns=pick(document,'[data-testid="primaryColumn"]');
      if(columns.length!==1)return [];
      return pick(columns[0],tweet).flatMap(row=>{
        const inRow=(selector)=>pick(row,selector).filter(node=>node.closest(tweet)===row);
        const authors=inRow('[data-testid="User-Name"]');
        const author=authors.length===1?authors[0]:null;
        if(!author||!pick(author,'a[href]').some(a=>a.href.toLowerCase()===profileURL)||
           !handles(author).includes(expected.account))return [];
        const copies=inRow('[data-testid="tweetText"]');
        if(copies.length!==1)return [];"""
    b1 = """    function matchesPost(pick,scanMarks){
      const columns=pick(document,'[data-testid="primaryColumn"]');
      if(columns.length!==1)return [];
      return pick(columns[0],tweet).flatMap(row=>{
        const inRow=(selector)=>pick(row,selector).filter(node=>node.closest(tweet)===row);
        const mark=(cat)=>{if(scanMarks&&scanMarks.length<12)scanMarks.push({via:cat});};
        const authors=inRow('[data-testid="User-Name"]');
        const author=authors.length===1?authors[0]:null;
        if(!author||!pick(author,'a[href]').some(a=>a.href.toLowerCase()===profileURL)||
           !handles(author).includes(expected.account)){mark("author");return [];}
        const copies=inRow('[data-testid="tweetText"]');
        if(copies.length!==1){mark("text_missing");return [];}"""
    assert s.count(a1) == 1, "a1 missing"
    s = s.replace(a1, b1)

if "match_semantic" not in s:
    a2 = """        if(clocks.length!==1)return [];
        const more=inRow(moreSelector);
        if(!direct){
          const visibleBody=normalized(copies[0].innerText||"");
          if(!more.length&&visibleBody===expected.body)return [{candidate_url:clocks[0].permalink}];"""
    b2 = """        if(clocks.length!==1){mark("time");return [];}
        const more=inRow(moreSelector);
        if(!direct){
          const visibleBody=normalized(copies[0].innerText||"");
          // 正文核对同一已验证语义:innerText 精确命中照旧立即采用;
          // 否则按隐藏 span 全文重建(装饰省略号不算正文),全空白剥离比对——
          // 时间线 innerText 里的截断省略号从来不是缺陷,旧系统逐字同法。
          const parts=semanticBodyParts(copies[0]);
          const semanticMatch=semanticBodyMatches(parts,expected.body);
          if(!more.length&&(visibleBody===expected.body||semanticMatch)){
            mark(visibleBody===expected.body?"match_exact":"match_semantic");
            return [{candidate_url:clocks[0].permalink}];
          }"""
    assert s.count(a2) == 1, "a2 missing"
    s = s.replace(a2, b2)

# a3 用真实省略号字符
if "match_clipped" not in s:
    a3 = '          const prefix=clipped.trimEnd().replace(/(?:\u2026|\\.\\.\\.)$/,"").trimEnd();\n          return [...prefix].length>=40&&prefix.length<expected.body.length&&expected.body.startsWith(prefix)?\n            [{candidate_url:clocks[0].permalink}]:[];'
    b3 = '          const prefix=clipped.trimEnd().replace(/(?:\u2026|\\.\\.\\.)$/,"").trimEnd();\n          const hit=[...prefix].length>=40&&prefix.length<expected.body.length&&expected.body.startsWith(prefix);\n          mark(hit?"match_clipped":"body");\n          return hit?[{candidate_url:clocks[0].permalink}]:[];'
    assert s.count(a3) == 1, "a3 missing: " + repr(a3[:80])
    s = s.replace(a3, b3)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("part2 written")
