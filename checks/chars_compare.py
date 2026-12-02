import json, io

blocks = json.load(io.open("checks/frozen_blocks_3133.json", encoding="utf-8"))
total = sum(len(b["text"]) for b in blocks)
print("冻结 44 块字符数合计:", total)
print("加块间换行(每块+1):", total + len(blocks))
print("加块间换行(每块+2):", total + 2*len(blocks))
print("22:08 监督观察 editor_chars = 3390")
print()
# innerText 的 li/块间分隔一般是单换行;X 编辑器块间可能是单或双换行
# 也给出 title 长度参考
print("块33(纯URL行)字符数:", len(blocks[33]["text"]))
print("块43 字符数:", len(blocks[43]["text"]))
