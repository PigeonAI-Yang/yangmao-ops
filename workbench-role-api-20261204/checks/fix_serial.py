import io
p=r'J:\PigeonYang\yangmao-ops\checks\serial-check.cjs'
s='''// serialization fidelity: extract inspect exactly as shipped and parse it standalone.
// extraction is anchor-based with string/comment-aware brace matching, not line numbers.
const fs=require("fs"),vm=require("vm");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js","utf8");
function extractFunction(src,signature){
    const start=src.indexOf(signature);
    if(start<0)throw Error("signature not found: "+signature);
    const open=src.indexOf("{",start);
    let depth=0,i=open,quote=null,templateDepth=0;
    for(;i<src.length;i++){
        const ch=src[i],prev=src[i-1];
        if(quote){
            if(ch===quote&&prev!=="\\\\")quote=null;
            continue;
        }
        if(ch==='"'||ch==="'"||ch==='`'){quote=ch;continue;}
        if(ch==='/'&&src[i+1]==='/'){while(i<src.length&&src[i]!=="\\n")i++;continue;}
        if(ch==='/'&&src[i+1]==='*'){while(i<src.length&&!(src[i]==='*'&&src[i+1]==='/'))i++;i++;continue;}
        if(ch==='{')depth++;
        else if(ch==='}'){depth--;if(depth===0)return src.slice(start,i+1);}
    }
    throw Error("unbalanced braces");
}
const body=extractFunction(src,"async function inspect(");
try{
    const ctx=vm.createContext({});
    const fn=vm.runInContext("("+body+")",ctx);
    console.log("inspect parses standalone:", typeof fn==="function"?"ok":"not a function");
    console.log("body length:", body.length);
    const outerRefs=["YangmaoOrderedProof","tabLedger","stops","jobs","workbenchCall","directCall"];
    const bad=outerRefs.filter(r=>body.includes(r));
    console.log("worker-scope references inside serialized body:", bad.length?bad.join(","):"none");
    process.exit(bad.length?1:0);
}catch(e){
    console.log("PARSE FAIL:", e.message);
    process.exit(1);
}
'''
io.open(p,'w',encoding='utf-8').write(s)
print('rewritten')
