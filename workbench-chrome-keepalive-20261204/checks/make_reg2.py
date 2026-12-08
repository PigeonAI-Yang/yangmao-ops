src=open(r"J:\PigeonYang\yangmao-ops\checks\cover-gate-check.cjs",encoding="utf-8").read()
src=src.replace("J:/PigeonYang/yangmao-ops/target/article-links-js-20261201/articles.js","J:/PigeonYang/yangmao-ops/target/article-resume-20261201/extension/articles.js")
open(r"J:\PigeonYang\yangmao-ops\checks\cover-gate-check-resume.cjs","w",encoding="utf-8",newline="\n").write(src)
print("cover-gate resume written")
