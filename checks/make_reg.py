src=open(r"J:\PigeonYang\yangmao-ops\checks\harness-env\serialized-page-check.cjs",encoding="utf-8").read()
src=src.replace("J:/PigeonYang/yangmao-ops/target/article-links-js-20261201/articles.js","J:/PigeonYang/yangmao-ops/target/article-resume-20261201/extension/articles.js")
open(r"J:\PigeonYang\yangmao-ops\checks\serialized-page-check-resume.cjs","w",encoding="utf-8",newline="\n").write(src)
print("written")
