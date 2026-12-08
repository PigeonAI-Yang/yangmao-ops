import io
src = io.open('checks/identity-patch-check.cjs', encoding='utf-8').read()
old = '{ url: "https://x.com/home" }'
new = '{ url: "https://x.com/home", runScripts: "outside-only" }'
print('occurrences:', src.count(old))
src = src.replace(old, new)
io.open('checks/identity-patch-check.cjs', 'w', encoding='utf-8', newline='\n').write(src)
print('written')
