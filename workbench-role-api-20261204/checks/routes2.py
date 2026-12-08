import re
src = open("target/writeoff-20261202/src/main.rs", encoding="utf8").read()
idx = src.find("x-handoff/:rev")
print(src[idx-200:idx+400].replace("\n"," ")[:500])
