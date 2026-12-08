path=r'checks/recheck-copy-check.py'
src=open(path,encoding='utf-8').read()
start=src.index('    # I) wrong_account disqualifier')
end=src.index('    # H) wrong-phase plan rejected')
iblock=src[start:end]
src=src[:start]+src[end:]
# now paste after the H2 ck() call block (before the blank line + finally)
h2anchor="        json.dumps(job10 and {k:job10.get(k) for k in ['action','attempt']}))"
assert h2anchor in src,'h2 anchor missing'
src=src.replace(h2anchor,h2anchor+'\n\n'+iblock.rstrip()+'\n',1)
open(path,'w',encoding='utf-8').write(src)
print('moved')
