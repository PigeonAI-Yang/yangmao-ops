import re
src=open(r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js",encoding="utf-8").read()
i_page=src.index("  function page(input) {")
i_end=src.index("  function assertExpected",i_page)
page_body=src[i_page:i_end]
print("page len:",len(page_body))
# candidate outer identifiers
for name in ["sameBlocks","canonical","equal(","linkEquivalentMarks","blocksEquivalent","fail(","pause(","guard(","base64(","imageState","precedes","visible","clean","all(","only(","report("]:
    uses=len(re.findall(re.escape(name),page_body))
    print(name,"uses:",uses)
# where is sameBlocks defined?
print("sameBlocks def inside page:", "const sameBlocks" in page_body)
print("imageState def inside page:", "imageState" in page_body[:4000] or "const imageState" in page_body)
