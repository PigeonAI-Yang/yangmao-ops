import re
src=open(r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js",encoding="utf-8").read()
i_page=src.index("  function page(input) {")
i_end=src.index("  function assertExpected",i_page)
page_body=src[i_page:i_end]
for m in re.finditer(r'.{30}equal\(.{30}',page_body):
    print(repr(m.group(0)))
