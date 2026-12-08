# serialization-fidelity spot check: extract the composer page function from the
# candidate exactly as chrome.scripting ships it, verify it parses standalone and
# that ordered paths short-circuit when no ordered inputs are present.
import re, subprocess, json
src=open(r'target/ordered-media-058/extension/background.js',encoding='utf-8').read()
# locate the injected composer function (the one containing collectOrderedTiles)
m=re.search(r'async function composerPage\(input\)',src)
if not m:
    # find actual function name containing the upload phase logic
    idx=src.find('if(phase==="upload")')
    # walk backwards to function definition
    head=src.rfind('function',0,idx)
    print('composer func start near byte',head)
    seg=src[head:head+400]
    print(seg[:300])
else:
    print('composerPage found')
