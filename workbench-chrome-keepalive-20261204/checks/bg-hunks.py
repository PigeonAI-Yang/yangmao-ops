import io, difflib
# extract the exact background.js integration hunks for CTO integration notes
txt = io.open('target/x-thread-transport-20261201/browser-extension/background.js', encoding='utf-8').read()
import re
lines = txt.splitlines()
for i, l in enumerate(lines):
    if 'x-post-forms' in l or 'x-thread-transport' in l or 'threadTransport' in l:
        print('%d|%s' % (i+1, l[:150]))
