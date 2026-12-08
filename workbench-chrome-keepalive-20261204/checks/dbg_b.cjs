const fs=require("fs");
const vm=require("vm");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js","utf8");
function extractConst(src,signature){
  const start=src.indexOf(signature);
  let depth=0,began=false;
  for(let i=start;i<src.length;i++){
    const ch=src[i];
    if(ch==="{"){depth++;began=true;}
    else if(ch==="}"&&began){
      depth--;
      if(depth===0){let end=i+1;if(src[end]===";")end++;return src.slice(start,end);}
    }
  }
  throw Error("unbalanced");
}
const collectSrc=extractConst(src,"const collectOrderedTiles=async()=>");
function makeNode(blobId){
  return {currentSrc:"blob:https://x.com/"+blobId,src:"blob:https://x.com/"+blobId,
    complete:true,naturalWidth:1200,naturalHeight:675};
}
const BLOB_BYTES={blobA:new Uint8Array([1,2,3,4]),blobB:new Uint8Array([5,6,7,8])};
(async()=>{
  const n1=makeNode("blobA"),n2=makeNode("blobB");
  const order=[];
  const fetchImpl=async(u)=>{
    order.push("fetch:"+u.slice(-5));
    if(u.includes("blobA")){
      n2.currentSrc="https://pbs.twimg.com/media/pic_B";n2.src=n2.currentSrc;
      order.push("swapped n2 to pbs");
      return {arrayBuffer:async()=>BLOB_BYTES.blobA.buffer.slice(0)};
    }
    return {arrayBuffer:async()=>BLOB_BYTES.blobB.buffer.slice(0)};
  };
  const shaA="a".repeat(64),shaB="b".repeat(64);
  const sandbox={
    expected:{orderedSha:[shaA,shaB]},images:[n1,n2],
    mediaIdOf:(node)=>{const m=(node.currentSrc||"").match(/^https:\/\/pbs\.twimg\.com\/media\/([A-Za-z0-9_-]+)/);return m?m[1]:null;},
    crypto:require("crypto").webcrypto,fetch:fetchImpl,Uint8Array,Array,Boolean,
  };
  const ctx=vm.createContext(sandbox);
  vm.runInContext(collectSrc,ctx);
  const collect=vm.runInContext("collectOrderedTiles",ctx);
  const out=await collect();
  console.log("order:",order);
  console.log("out:",out===null?"NULL (voided)":"returned "+out.length);
  console.log("n2.currentSrc after:",n2.currentSrc);
  console.log("n2.__ymKey:",n2.__ymKey);
})();
