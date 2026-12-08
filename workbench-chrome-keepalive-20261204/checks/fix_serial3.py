import io
p=r'J:\PigeonYang\yangmao-ops\checks\serial-check.cjs'
s='''// serialization fidelity: extract inspect exactly as shipped and parse it standalone.
// extraction: naive brace counting from the signature, verified by a real vm parse —
// a truncated or overlong extraction cannot parse back to exactly one function.
const fs=require("fs"),vm=require("vm");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js","utf8");
function extractByNaiveBalance(src,signature){
    const start=src.indexOf(signature);
    if(start<0)throw Error("signature not found");
    let depth=0,began=false;
    for(let i=start;i<src.length;i++){
        const ch=src[i];
        if(ch==="{"){depth++;began=true;}
        else if(ch==="}"&&began){
            depth--;
            if(depth===0)return src.slice(start,i+1);
        }
    }
    throw Error("unbalanced");
}
const body=extractByNaiveBalance(src,"async function inspect(");
try{
    const ctx=vm.createContext({});
    const fn=vm.runInContext("("+body+")",ctx);
    console.log("inspect parses standalone:", typeof fn==="function"?"ok":"not a function");
    console.log("body length:", body.length);
    // exactness: the character right after the extraction must not continue the function body
    const tail=src.slice(src.indexOf("async function inspect(")+body.length,src.indexOf("async function inspect(")+body.length+60);
    console.log("trailing context after extraction:", JSON.stringify(tail.slice(0,50)));
    const outerRefs=["YangmaoOrderedProof","tabLedger","stops","jobs","workbenchCall","directCall"];
    const bad=outerRefs.filter(r=>body.includes(r));
    console.log("worker-scope references inside serialized body:", bad.length?bad.join(","):"none");
    if(typeof fn!=="function"||bad.length)process.exit(1);
    console.log("SERIAL-OK");
}catch(e){
    console.log("PARSE FAIL:", e.message);
    process.exit(1);
}
'''
io.open(p,'w',encoding='utf-8').write(s)
print('rewritten3')
