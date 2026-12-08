p=r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-rolework-20261201\ui\role-work.tsx"
src=open(p,encoding="utf-8").read()
i=src.find("文本逐字相同")
seg=src[i-8:i]
print([hex(ord(c)) for c in seg])
