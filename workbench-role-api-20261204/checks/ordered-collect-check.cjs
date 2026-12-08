// collectOrderedTiles batch-coherence verification: extracts the REAL collection
// function from the candidate background.js and drives it with fake image nodes
// whose sources can swap mid-read. Verifies: coherent batches pass through,
// mid-batch node/source drift voids the whole batch, cache keyed by source.
const fs=require("fs");
const vm=require("vm");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js","utf8");

function extractConst(src,signature){
  const start=src.indexOf(signature);
  if(start<0)throw Error("signature missing: "+signature);
  let depth=0,began=false;
  for(let i=start;i<src.length;i++){
    const ch=src[i];
    if(ch==="{"){depth++;began=true;}
    else if(ch==="}"&&began){
      depth--;
      if(depth===0){
        // include the trailing semicolon if present
        let end=i+1;
        if(src[end]===";")end++;
        return src.slice(start,end);
      }
    }
  }
  throw Error("unbalanced");
}
const collectSrc=extractConst(src,"const collectOrderedTiles=async()=>");

function makeNode(blobId){
  return {__ymKey:undefined,currentSrc:"blob:https://x.com/"+blobId,src:"blob:https://x.com/"+blobId,
    complete:true,naturalWidth:1200,naturalHeight:675};
}
const BLOB_BYTES={
  blobA:new Uint8Array([1,2,3,4]),
  blobB:new Uint8Array([5,6,7,8]),
};

async function run(){
  let pass=0,failn=0;
  const ck=(name,cond,extra)=>{if(cond){pass++;console.log("PASS",name)}else{failn++;console.log("FAIL",name,extra||"")}};

  function env(nodes,fetchImpl){
    const shaA="a".repeat(64),shaB="b".repeat(64);
    const sandbox={
      expected:{orderedSha:[shaA,shaB]},
      images:nodes,
      mediaIdOf:(node)=>{
        const m=(node.currentSrc||"").match(/^https:\/\/pbs\.twimg\.com\/media\/([A-Za-z0-9_-]+)/);
        return m?m[1]:null;
      },
      crypto:require("crypto").webcrypto,
      fetch:fetchImpl,
      Uint8Array,Array,Boolean,
    };
    const ctx=vm.createContext(sandbox);
    vm.runInContext(collectSrc,ctx);
    return vm.runInContext("collectOrderedTiles",ctx);
  }

  // A. coherent two-blob batch: both positions collected with real sha
  {
    const n1=makeNode("blobA"),n2=makeNode("blobB");
    const fetchImpl=async(u)=>({arrayBuffer:async()=>BLOB_BYTES[u.includes("blobA")?"blobA":"blobB"].buffer.slice(0)});
    const collect=env([n1,n2],fetchImpl);
    const out=await collect();
    ck("A1 一致批次返回两位",Array.isArray(out)&&out.length===2,String(out));
    ck("A2 两位都有 SHA 取证",out&&out.every(t=>typeof t.sha==="string"&&t.sha.length===64),JSON.stringify(out&&out.map(t=>t.sha&&t.sha.slice(0,8))));
  }

  // B. node2 swaps to pbs DURING node1's byte read: batch must be voided wholesale
  {
    const n1=makeNode("blobA"),n2=makeNode("blobB");
    let reads=0;
    const fetchImpl=async(u)=>{
      reads++;
      if(u.includes("blobA")){
        // simulate the platform replacing node2's preview with the uploaded pic
        // while node1's bytes are still being read
        n2.currentSrc="https://pbs.twimg.com/media/pic_B";n2.src=n2.currentSrc;
        return {arrayBuffer:async()=>BLOB_BYTES.blobA.buffer.slice(0)};
      }
      return {arrayBuffer:async()=>BLOB_BYTES.blobB.buffer.slice(0)};
    };
    const collect=env([n1,n2],fetchImpl);
    const out=await collect();
    ck("B1 采集中途换源整批作废",out===null,JSON.stringify(out));
  }

  // C. key drift mid-batch (node replaced → different key at recheck) also voids
  {
    const n1=makeNode("blobA"),n2=makeNode("blobB");
    const fetchImpl=async(u)=>{
      if(u.includes("blobB")){
        // platform replaced node2 entirely: the old node object is no longer the
        // rendered one — simulate by changing what the images array holds
        n1.currentSrc=n1.currentSrc; // no-op
        // mutate key after collection started: keys are assigned lazily, so
        // emulate replacement by changing the node's identity fields mid-read
        n2.__ymKey="replaced-node-key";
        return {arrayBuffer:async()=>BLOB_BYTES.blobB.buffer.slice(0)};
      }
      return {arrayBuffer:async()=>BLOB_BYTES.blobA.buffer.slice(0)};
    };
    const collect=env([n1,n2],fetchImpl);
    const out=await collect();
    ck("C1 键漂移(节点替换)整批作废",out===null,JSON.stringify(out&&out.map(t=>t.key)));
  }

  // D. cache keyed by source: same node+same src second collect does not refetch;
  //    same node NEW src does refetch (async-read change re-keyed)
  {
    const n1=makeNode("blobA"),n2=makeNode("blobB");
    let reads=0;
    const fetchImpl=async(u)=>{reads++;return {arrayBuffer:async()=>BLOB_BYTES[u.includes("blobA")?"blobA":"blobB"].buffer.slice(0)};};
    const collect=env([n1,n2],fetchImpl);
    const first=await collect();
    const afterFirst=reads;
    const second=await collect();
    ck("D1 同源二次采集命中缓存不重读",reads===afterFirst,"reads="+reads+" afterFirst="+afterFirst);
    // swap node1 to a brand-new blob source, then collect — must refetch for the new source
    n1.currentSrc="blob:https://x.com/blobC";n1.src=n1.currentSrc;
    BLOB_BYTES.blobC=new Uint8Array([9,9,9,9]);
    const fetchImpl2=async(u)=>{reads++;return {arrayBuffer:async()=>(BLOB_BYTES[u.includes("blobC")?"blobC":u.includes("blobA")?"blobA":"blobB"]||BLOB_BYTES.blobB).buffer.slice(0)};};
    const collect2=env([n1,n2],fetchImpl2);
    // note: env() creates fresh closure but the nodes carry __ymSha* expandos
    const before=reads;
    const third=await collect2();
    ck("D2 换源后重新取证",reads>before,"reads="+reads+" before="+before);
    ck("D3 换源后批次一致仍返回",Array.isArray(third)&&third.length===2);
  }

  console.log(pass+" passed, "+failn+" failed");
  process.exit(failn?1:0);
}
run().catch(e=>{console.error("harness error:",e.message);process.exit(1)});
