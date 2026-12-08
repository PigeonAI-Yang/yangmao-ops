import io
src = io.open('checks/identity-patch-check.cjs', encoding='utf-8').read()
# A7 fix: compose link must be inside <nav>
old7 = 'const nav = `<a href="/compose/post" aria-disabled="false"></a>`;'
new7 = 'const nav = `<nav><a href="/compose/post" aria-disabled="false"></a></nav>`;'
assert old7 in src
src = src.replace(old7, new7)
# B3 fix: deadline already inside final 500ms
oldb = 'const r = makeRunner([unconfirmed], Date.now() + 1000);'
newb = 'const r = makeRunner([unconfirmed], Date.now() + 100);'
assert oldb in src
src = src.replace(oldb, newb)
io.open('checks/identity-patch-check.cjs', 'w', encoding='utf-8', newline='\n').write(src)
print('fixed')
