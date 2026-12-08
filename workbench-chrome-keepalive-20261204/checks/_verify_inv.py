# -*- coding: utf-8 -*-
import io
t=io.open(r"target/cto-slots-release-20261130-1220/pre-multimedia/extension_jobs.rs",encoding="utf-8").read()
lines=t.split("\n")
bal=0
for ch in t:
    if ch=="{":bal+=1
    elif ch=="}":bal-=1
print("brace balance:",bal)
for label,probe in [("next","let due:Option<i64>"),("grant","let p=compact(article_delivery::short_package"),("claim fp","map_or(true,|current|current"),("finish","image_count")]:
    idxs=[i for i,l in enumerate(lines) if probe in l]
    print(label,"lines:",[i+1 for i in idxs])
i=t.find('v["body"]!=p["body"]')
print(repr(t[i-80:i+150]))
i2=t.find('image_count')
print(repr(t[i2-160:i2+160]))
