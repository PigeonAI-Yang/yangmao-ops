import hashlib
for p in [r"J:\PigeonYang\yangmao-ops\browser-extension\background.js",r"J:\PigeonYang\yangmao-ops\browser-extension\manifest.json",r"J:\PigeonYang\yangmao-ops\browser-extension\workbench.html",r"J:\PigeonYang\yangmao-ops\browser-extension\workbench.js"]:
    print(p.split("\\")[-1], hashlib.sha256(open(p,"rb").read()).hexdigest().upper())
