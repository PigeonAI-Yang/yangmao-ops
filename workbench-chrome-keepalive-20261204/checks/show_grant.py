import re
src = open(r"J:\PigeonYang\yangmao-ops\src\extension_jobs.rs", encoding="utf-8").read()
m = re.search(r"else if action==.grant.", src)
i = m.end()
j = src.find("claim", i)
j = src.rfind("}else if", i, j)
print(src[i:j])
