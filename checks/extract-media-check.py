import re,subprocess,json
s=open(r'target/article-readonly-resume-20261201/browser-extension/articles.js',encoding='utf-8').read()
i=s.find('  function mediaReady(')
j=s.find('\n  }\n',i)+5
body=s[i:j]
# strip leading indent for eval
src='const mediaReady='+body[len('  function mediaReady'):].strip().rstrip(';')
# mediaReady is declared as function mediaReady(...) — convert to assignment
test='''
'''+src+'''
const M=(cover,images)=>({cover,images});
const mat=(coverId,imgs)=>({cover:coverId?{id:coverId}:null,images:imgs||[]});
const img=(loaded,id)=>({loaded,id});
const cases=[
 ["cover needed + null obs", mediaReady(M(null,[]),mat("abc",[])), false],
 ["cover needed + loaded+id", mediaReady(M(img(true,"abc"),[]),mat("abc",[])), true],
 ["cover needed + element present but unloaded", mediaReady(M(img(false,null),[]),mat("abc",[])), false],
 ["cover needed + loaded but id null", mediaReady(M(img(true,null),[]),mat("abc",[])), false],
 ["no cover + null obs", mediaReady(M(null,[]),mat(null,[])), true],
 ["no cover + cover present (divergence passes to server)", mediaReady(M(img(true,"xyz"),[]),mat(null,[])), false],
 ["inline count mismatch passes through", mediaReady(M(img(true,"abc"),[]),mat("abc",[{after:1},{after:2}])), true],
 ["inline present but unloaded", mediaReady(M(img(true,"abc"),[img(false,null)]),mat("abc",[{after:1}])), false],
 ["inline loaded+id", mediaReady(M(img(true,"abc"),[img(true,"i1")]),mat("abc",[{after:1}])), true],
 ["missing material never ready", mediaReady(M(null,[]),null), false],
];
let pass=0;
for(const [n,got,want] of cases){const ok=got===want;if(ok)pass++;console.log((ok?"PASS":"FAIL"),n,"got",got);}
console.log("TOTAL",pass+"/"+cases.length);
'''
open('checks/media-ready-check.js','w',encoding='utf-8').write(test)
r=subprocess.run(['node','checks/media-ready-check.js'],capture_output=True,text=True)
print(r.stdout);print(r.stderr[:500] if r.stderr else '')
