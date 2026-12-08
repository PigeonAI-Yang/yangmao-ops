import io
p=r'J:\PigeonYang\yangmao-ops\checks\serial-check.cjs'
s='''// serialization fidelity: extract inspect exactly as shipped and parse it standalone.
// inspect is a column-0 top-level function; extraction walks lines with a
// template-string-aware scanner so ${} braces inside templates stay balanced.
const fs=require("fs"),vm=require("vm");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js","utf8");
function extractTopFunction(src,signature){
    const start=src.indexOf(signature);
    if(start<0)throw Error("signature not found");
    const open=src.indexOf("{",start);
    let depth=0,i=open,mode=null;
    // mode: null | "'" | '"' | 'line' | 'block' | 'tmpl' (inside ${} of a template we
    // treat braces normally; raw template text braces are skipped as string content)
    const stack=[];
    while(i<src.length){
        const ch=src[i],nx=src[i+1],prev=src[i-1];
        if(mode==="line"){if(ch==="\\n")mode=null;i++;continue;}
        if(mode==="block"){if(ch==="*"&&nx==="/"){mode=null;i+=2;continue;}i++;continue;}
        if(mode==="'"||mode==='"'){
            if(ch==="\\\\"){i+=2;continue;}
            if(ch===mode)mode=null;
            i++;continue;
        }
        if(mode==="tmpl"){
            if(ch==="\\\\"){i+=2;continue;}
            if(ch==="`"){mode=stack.pop()||null;i++;continue;}
            if(ch==="$"&&nx==="{"){stack.push("tmpl");mode=null;i+=2;depth++;continue;}
            i++;continue;
        }
        if(ch==="/"&&nx==="/"){mode="line";i+=2;continue;}
        if(ch==="/"&&nx==="*"){mode="block";i+=2;continue;}
        if(ch==="'"||ch==='"'){mode=ch;i++;continue;}
        if(ch==="`"){mode="tmpl";i++;continue;}
        if(ch==="{")depth++;
        else if(ch==="}"){
            depth--;
            if(depth===0)return src.slice(start,i+1);
            if(depth<0)throw Error("negative depth at "+i);
        }
        i++;
    }
    throw Error("unbalanced braces, depth="+depth);
}
const body=extractTopFunction(src,"async function inspect(");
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
print('rewritten2')
