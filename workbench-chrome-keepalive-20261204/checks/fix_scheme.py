import io
p = r"J:\PigeonYang\yangmao-ops\browser-extension-tabs\background.js"
s = io.open(p, encoding="utf-8").read()

# 在 bg 源码里定位并改 semanticBodyParts 的 previousLabel 计算和 matches 的边界处理
a1 = """        try{
          range.setEndBefore(link);
          sections.push([previousLabel+range.toString(),scheme||null]);
          previousLabel=scheme?label.slice(scheme.length):label;
          range.setStartAfter(link);
        }catch{failed=true;break;}"""
b1 = """        try{
          range.setEndBefore(link);
          // scheme 边界哨兵:标签自带 scheme(含隐藏全文里的)用精确 scheme
          // 做可选组;裸标签(X 展示剥 scheme 或本就裸域名)用 \"bare\" 哨兵,
          // 比对时展开为通用可选 scheme 组——typed schemed 链接被 X 剥 scheme
          // 展示与 typed 裸域名,两种渲染都收敛到同一语义,互不冒充。
          sections.push([previousLabel+range.toString(),scheme||(label?"bare":null)]);
          previousLabel=scheme?label.slice(scheme.length):label;
          range.setStartAfter(link);
        }catch{failed=true;break;}"""
assert s.count(a1) == 1, "a1"
s = s.replace(a1, b1)

a2 = '      const pattern=parts.map(([part,scheme])=>escapeRegExp(collapsedText(part))+(scheme?"(?:"+escapeRegExp(scheme)+")?":"")).join("");'
b2 = '      const pattern=parts.map(([part,scheme])=>escapeRegExp(collapsedText(part))+(scheme==="bare"?"(?:https?://)?":scheme?"(?:"+escapeRegExp(scheme)+")?":"")).join("");'
assert s.count(a2) == 1, "a2"
s = s.replace(a2, b2)

io.open(p, "w", encoding="utf-8", newline="\n").write(s)
print("scheme-boundary fix written")
