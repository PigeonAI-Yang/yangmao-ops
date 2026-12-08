import io, re
src = io.open('checks/identity-patch-check.cjs', encoding='utf-8').read()
old = '''const inspectSrc = extractFunction(SRC, "async function inspect(phase, expected)");'''
new = '''const inspectMatch = /async function inspect\\(phase, expected\\)[\\s\\S]*?\\n\\}\\n/.exec(SRC);
if (!inspectMatch) throw new Error("inspect not found");
const inspectSrc = inspectMatch[0];'''
assert old in src
src = src.replace(old, new)
io.open('checks/identity-patch-check.cjs', 'w', encoding='utf-8', newline='\n').write(src)
print('ok')
