import io
p=r'J:\PigeonYang\yangmao-ops\checks\title-preview-check.cjs'
s=io.open(p,encoding='utf-8').read()
# pageState() touches window.innerWidth — the vm sandbox must expose window
old="""  const sandbox={
    document:w.document, location:w.location,"""
new="""  const sandbox={
    window:w,
    document:w.document, location:w.location,"""
assert old in s
s=s.replace(old,new)
io.open(p,'w',encoding='utf-8').write(s)
print('window stub added')
