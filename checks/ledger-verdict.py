import re, os
bundle = open("state/runtime/workbench/assets/assets/index-BUiJUGzp.js", encoding="utf8", errors="replace").read()
# does live have ledger at all? test raw ledger table headers without jsx syntax noise
tests = ["台账","晨班时间线与来源缺口","过程参考","派单与交接","今天都做了什么","作者曝光未读到"]
for s in tests: print(s in bundle, "|", s)
# compare exact file inventory: batch3 files missing in nav-accept
b3 = set(os.listdir("target/batch3-social-src/ui"))
nv = set(os.listdir("target/cto-nav-accept-20261201/with-article/ui"))
print("batch3-only files:", sorted(b3 - nv))
print("nav-only files:", sorted(nv - b3))
