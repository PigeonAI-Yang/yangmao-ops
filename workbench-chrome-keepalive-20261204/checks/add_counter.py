import io
p = r"J:\PigeonYang\yangmao-ops\checks\readback-check.cjs"
s = io.open(p, encoding="utf-8").read()
a = "for (const r of results) console.log("
b = '''// CTO 实核反例(正式 #8):可见标签截断到词中间 raycast.com/blog/black-fri,
// 完整目标 raycast.com/blog/black-friday-2026。截断显示绝不能充当完整目标——
// 无隐藏全文时语义重建必须失败,绝不能误认。
check("mid-word truncated visible label NEVER matches (CTO #8 counterexample)", () => {
  const body = el("DIV", {}, txt("活动原文在 "),
    el("A", { href: "https://t.co/rjcAruily6" }, txt("raycast.com/blog/black-fri")),
    txt("。"));
  const expected = "活动原文在 raycast.com/blog/black-friday-2026。";
  const parts = semanticBodyParts(body);
  return !semanticBodyMatches(parts, expected);
});

// 变体:截断且末尾可见省略号,同样绝不匹配(省略号不是正文证据)
check("truncated label with trailing visible ellipsis never matches either", () => {
  const body = el("DIV", {}, txt("活动原文在 "),
    el("A", { href: "https://t.co/rjcAruily6" }, txt("raycast.com/blog/black-fri…")),
    txt("。"));
  const expected = "活动原文在 raycast.com/blog/black-friday-2026。";
  return !semanticBodyMatches(semanticBodyParts(body), expected);
});

// 正例:同一截断显示但 DOM 里有隐藏全文(aria-hidden 余部)则匹配——
// 证明的是 DOM 全文,不是可见截断。
check("same visual truncation WITH hidden full text matches", () => {
  const body = el("DIV", {}, txt("活动原文在 "),
    el("A", { href: "https://t.co/rjcAruily6" },
      txt("raycast.com/blog/black-fri"),
      el("SPAN", { "aria-hidden": "true" }, txt("day-2026"))),
    txt("。"));
  const expected = "活动原文在 raycast.com/blog/black-friday-2026。";
  const parts = semanticBodyParts(body);
  return parts !== null && semanticBodyMatches(parts, expected);
});

for (const r of results) console.log('''
assert s.count(a) == 1
s = s.replace(a, b, 1)
io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("counterexample cases added")
