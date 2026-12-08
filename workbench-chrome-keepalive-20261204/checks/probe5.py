# extract the enclosing async injected function for the composer phase and verify
# it parses as a standalone serialized function (as chrome.scripting ships it).
import subprocess, tempfile, os
src=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read()
idx=src.find('if(phase==="upload")')
# scan backwards for function start candidates
positions=[]
depth=0
# find 'async function' or 'function' at line starts before idx
lines=src[:idx].split('\n')
bytepos=0
cand=[]
for line in lines:
    s=line.strip()
    if (s.startswith('async function') or s.startswith('function')) and '=>' not in s:
        cand.append((bytepos,s[:80]))
    bytepos+=len(line)+1
for pos,sig in cand[-6:]:
    print(pos,sig)
