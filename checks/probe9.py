lines=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read().splitlines()
# find where inspect function ends (its closing brace at column 0 or matching depth)
# scan from line 97 tracking brace depth
depth=0
start=96
end=None
for i in range(start,len(lines)):
    for ch in lines[i]:
        if ch=='{':depth+=1
        elif ch=='}':
            depth-=1
            if depth==0:
                end=i+1
                break
    if end:break
print('inspect spans lines 97 to',end)
print('mediaIdOf at 123 inside:', 97<=123<=(end or 0))
print('collectOrderedTiles at 568 inside:', 97<=568<=(end or 0))
# count executeScript func: usages of inspect
import re
cnt=sum(1 for l in lines if 'func:inspect' in l)
print('func:inspect call sites:',cnt)
