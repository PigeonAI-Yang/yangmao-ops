# -*- coding: utf-8 -*-
p=r"J:\PigeonYang\yangmao-ops\target\article-links-js-20261201\articles.js"
src=open(p,encoding="utf-8").read()
old="    const textOK=pack && title===pack.title && sameBlocks(blocks,pack.blocks);"
assert src.count(old)==1, src.count(old)
new="    const textOK=pack && title===pack.title && blocksEquivalent(blocks,pack.blocks);"
src=src.replace(old,new,1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("textOK patched")
