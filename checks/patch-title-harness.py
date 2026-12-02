import io
p=r'checks/title-preview-check.cjs'
s=io.open(p,encoding='utf-8').read()
anchor='console.log(pass+" passed, "+failn+" failed");'
assert anchor in s
cases=r'''
// 9. plain-text title: X renders the title as a bare span (no heading/testid) — old
//    get_by_text(exact) precedent must recognize it
{
  const dom=buildPreview({titleMarkup:"<span>"+esc(TITLE)+"</span>"});
  const r=runPage(dom,input);
  ck("9 无 heading 纯文本 span 标题可识别",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 10. plain-text title nested in generic div containers
{
  const dom=buildPreview({titleMarkup:'<div><div><p>'+esc(TITLE)+"</p></div></div>"});
  const r=runPage(dom,input);
  ck("10 嵌套 div/p 纯文本标题可识别",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 11. wrong plain-text title must never be taken as a match: no exact hit, no structural
//     candidate -> unconfirmed with evidence; even a structural fallback would be
//     rejected by verbatim comparison downstream
{
  const WRONG2="完全无关的别的内容";
  const dom=buildPreview({titleMarkup:"<span>"+esc(WRONG2)+"</span>"});
  const r=runPage(dom,input);
  ck("11 错误纯文本不当匹配",r.status==="article_title_unconfirmed"&&r.title_evidence&&r.title_evidence.exact_match_count===0,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 12. cross-shape duplication: approved text in a heading AND a bare span — ambiguity across
//     pools must still be caught, no guessing
{
  const dom=buildPreview({titleMarkup:"<h1>"+esc(TITLE)+"</h1><span>"+esc(TITLE)+"</span>"});
  const r=runPage(dom,input);
  ck("12 跨形状两处同文命中不猜测",r.status==="article_title_unconfirmed"&&r.title_evidence&&r.title_evidence.exact_match_count===2,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 13. ancestor dedup: outer div wraps the span carrying the title — only the innermost hit
//     counts once, not twice
{
  const dom=buildPreview({titleMarkup:'<div><span>'+esc(TITLE)+"</span></div>"});
  const r=runPage(dom,input);
  ck("13 祖先包装不误计双命中",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

// 14. plaintext inside testid container: testid hit keeps priority even though the node
//     is a bare span
{
  const dom=buildPreview({titleMarkup:'<div data-testid="twitterArticleTitle"><span>'+esc(TITLE)+"</span></div>"});
  const r=runPage(dom,input);
  ck("14 testid 容器内纯文本优先",r.status==="observed"&&r.observed.title===TITLE,r.status+" "+JSON.stringify(r.title_evidence||""));
}

'''
s=s.replace(anchor,cases+anchor,1)
io.open(p,'w',encoding='utf-8',newline='\n').write(s)
print('harness extended')
