import re
p=r"J:\PigeonYang\yangmao-ops\checks\harness-env\serialized-page-check.cjs"
src=open(p,encoding="utf-8").read()
old="<div class=\"editor\" contenteditable=\"true\" data-testid=\"twitterArticleRichTextView\">"
assert src.count(old)==1
src=src.replace(old,"<div class=\"editor\" contenteditable=\"true\" data-testid=\"articleBody\">",1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("fixture fixed")
