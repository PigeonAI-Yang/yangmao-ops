src=open(r"J:\PigeonYang\yangmao-ops\target\narrow-uifix-src\ui\role-work.tsx",encoding="utf-8").read()
i=src.find("<div className=\"tabs\">")
while i!=-1:
    print(i,repr(src[i-12:i+40]))
    i=src.find("<div className=\"tabs\">",i+1)
