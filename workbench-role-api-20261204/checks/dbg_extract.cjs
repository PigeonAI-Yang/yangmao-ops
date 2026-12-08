const fs=require("fs");
const src=fs.readFileSync("J:/PigeonYang/yangmao-ops/target/ordered-media-058/extension/background.js","utf8");
function extractConst(src,signature){
  const start=src.indexOf(signature);
  if(start<0)throw Error("signature missing");
  let depth=0,began=false;
  for(let i=start;i<src.length;i++){
    const ch=src[i];
    if(ch==="{"){depth++;began=true;}
    else if(ch==="}"&&began){
      depth--;
      if(depth===0){
        let end=i+1;
        if(src[end]===";")end++;
        return src.slice(start,end);
      }
    }
  }
  throw Error("unbalanced");
}
const collectSrc=extractConst(src,"const collectOrderedTiles=async()=>");
console.log("extracted length:",collectSrc.length);
console.log("has coherence check:",collectSrc.includes("coherent"));
console.log("ends with:",JSON.stringify(collectSrc.slice(-80)));
