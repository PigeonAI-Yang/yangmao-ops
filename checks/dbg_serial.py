import io,re
src=io.open(r"J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js",encoding="utf-8").read()
start=src.index("async function inspect(")
# mimic the scanner in python to find where depth goes wrong
depth=0;i=src.index("{",start);mode=None;stack=[]
n=len(src)
steps=[]
while i<n:
    ch=src[i];nx=src[i+1] if i+1<n else "";prev=src[i-1] if i>0 else ""
    if mode=="line":
        if ch=="\n":mode=None
        i+=1;continue
    if mode=="block":
        if ch=="*" and nx=="/":mode=None;i+=2;continue
        i+=1;continue
    if mode in ("'",'"'):
        if ch=="\\":i+=2;continue
        if ch==mode:mode=None
        i+=1;continue
    if mode=="tmpl":
        if ch=="\\":i+=2;continue
        if ch=="`":mode=stack.pop() if stack else None;i+=1;continue
        if ch=="$" and nx=="{":
            stack.append("tmpl");mode=None;i+=2;depth+=1;continue
        i+=1;continue
    if ch=="/" and nx=="/":mode="line";i+=2;continue
    if ch=="/" and nx=="*":mode="block";i+=2;continue
    if ch in ("'",'"'):mode=ch;i+=1;continue
    if ch=="`":mode="tmpl";i+=1;continue
    if ch=="{":depth+=1
    elif ch=="}":
        depth-=1
        if depth==0:
            print("balanced at index",i,"length",i-start+1)
            break
        if depth<0:
            print("NEGATIVE depth at",i,repr(src[i-120:i+5]))
            break
    i+=1
else:
    print("never balanced; final depth",depth)
    # re-scan recording min depth and suspicious regex-like slashes
    pass
# now naive count ignoring strings entirely, per line, to compare
lines=src[start:].split("\n")
d=0
for ln,line in enumerate(lines):
    for ch in line:
        if ch=="{":d+=1
        elif ch=="}":
            d-=1
            if d==0:
                print("naive line-count balances at line",ln+1,"of function")
                break
    if d==0:break
