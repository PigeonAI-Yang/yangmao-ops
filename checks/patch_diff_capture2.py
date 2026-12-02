import io, sys

path = "target/legacy-diff-capture-20261201/src/article_legacy_readback.rs"
src = io.open(path, encoding="utf-8").read()

anchor_fn = "pub(super) fn finish(c:&Connection,day:&str,id:i64,actor:&str,pack:&Pack,operation:&str,"
assert src.count(anchor_fn) == 1, "finish anchor missing"

helper = """// 逐块结构差异提取:只在服务端落账摘要,用原回执内存里的实读块计算,
// 不回写历史、不放宽逐字校验。目的是把「正文不一致」落成可复核证据——
// 首个与全部差异块的块序、类型、长度、标记计数与逐条标记明细,以及首个
// 字符分歧处两侧各约 40 字符截断摘录。平台自动样式化(如纯文本 URL 被
// 转成 link 标记)与真实文字差异都能从这里区分:前者文本逐字相同但
// marks 计数或属性不符;即使计数相同,逐条 kind/start/end/href 也能
// 解释首处差异究竟差在哪一条标记的什么属性。
fn block_diffs(actual:&Value,wanted:&Value)->Value {
    let a=actual.as_array().cloned().unwrap_or_default();
    let w=wanted.as_array().cloned().unwrap_or_default();
    let mut first=None;
    let mut diffs=Vec::new();
    let total=a.len().max(w.len());
    for i in 0..total {
        let (ba,bw)=(a.get(i),w.get(i));
        let same=match (ba,bw){(Some(x),Some(y))=>x==y,_=>false};
        if same {continue;}
        let empty=json!(null);
        let (ba,bw)=(ba.unwrap_or(&empty),bw.unwrap_or(&empty));
        let at=ba["text"].as_str().unwrap_or("");
        let wt=bw["text"].as_str().unwrap_or("");
        let achar:Vec<char>=at.chars().collect();
        let wchar:Vec<char>=wt.chars().collect();
        let mut char_at=0usize;
        while char_at<achar.len()&&char_at<wchar.len()&&achar[char_at]==wchar[char_at] {char_at+=1;}
        let text_same=char_at==achar.len()&&char_at==wchar.len();
        let marks_of=|v:&Value|->Value {
            json!(v["marks"].as_array().map(|ms|ms.iter().map(|m|json!({
                "kind":m["kind"],"start":m["start"],"end":m["end"],"href":m["href"]
            })).collect::<Vec<_>>()).unwrap_or_default())
        };
        let marks_a=marks_of(ba);
        let marks_w=marks_of(bw);
        let clip=|chars:&[char],pos:usize|->String {
            let start=pos.saturating_sub(12);
            let end=(pos+40).min(chars.len());
            chars[start..end].iter().collect()
        };
        let entry=json!({
            "block":i+1,
            "actual_kind":ba["kind"],"expected_kind":bw["kind"],
            "actual_len":achar.len(),"expected_len":wchar.len(),
            "text_char_for_char_same":text_same,
            "first_char_divergence":if text_same {Value::Null} else {json!(char_at+1)},
            "actual_marks":marks_a,"expected_marks":marks_w,
            "actual_excerpt":clip(&achar,char_at),"expected_excerpt":clip(&wchar,char_at),
        });
        if first.is_none() {first=Some((i+1) as i64);}
        diffs.push(entry);
    }
    json!({"count":diffs.len(),"first_block":first,"blocks":diffs})
}

"""
src = src.replace(anchor_fn, helper + anchor_fn, 1)

anchor_calc = "    let fully_verified=title_matches&&body_matches&&cover==\"matched\"&&identity;"
assert src.count(anchor_calc) == 1, "fully_verified anchor missing"
src = src.replace(anchor_calc,
    "    let block_diff=if body_matches {Value::Null} else {block_diffs(&o.blocks,&material[\"blocks\"])};\n" + anchor_calc, 1)

anchor_proof = "        \"actual_inline_count\":o.images.len(),\"expected_inline_count\":wanted.len()});"
assert src.count(anchor_proof) == 1, "proof anchor missing"
src = src.replace(anchor_proof,
    "        \"actual_inline_count\":o.images.len(),\"expected_inline_count\":wanted.len(),\n        \"block_diff\":block_diff});", 1)

io.open(path, "w", encoding="utf-8", newline="\n").write(src)
print("patched, chars:", len(src))
