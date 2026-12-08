# -*- coding: utf-8 -*-
p=r"J:\PigeonYang\yangmao-ops\target\legacy-diff-capture-20261201\src\article_workbench.rs"
src=open(p,encoding="utf-8").read()
old='''    let proof = json!({"state":"public_text_verified","source":"browser_adapter","url":o.url,
        "account":ACCOUNT,"post_id":post,"published_at":at.to_rfc3339(),"observed_at":now.to_rfc3339(),
        "revision":rev,"fingerprint":fingerprint,"public_media":media});'''
assert src.count(old)==1, src.count(old)
new='''    let proof = json!({"state":"public_text_verified","source":"browser_adapter","url":o.url,
        "account":ACCOUNT,"post_id":post,"published_at":at.to_rfc3339(),"observed_at":now.to_rfc3339(),
        "revision":rev,"fingerprint":fingerprint,"public_media":media,"link_normalized":link_normalized});'''
src=src.replace(old,new,1)
open(p,"w",encoding="utf-8",newline="\n").write(src)
print("proof patched")
