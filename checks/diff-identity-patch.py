import io, difflib
a = io.open('target/cto-article-media-on-067/extension/background.js', encoding='utf-8').read().splitlines(keepends=True)
b = io.open('target/identity-patch-20261201/background.js', encoding='utf-8').read().splitlines(keepends=True)
out = list(difflib.unified_diff(a, b, '0.3.68-base', 'identity-patch', n=2))
print(''.join(out))
