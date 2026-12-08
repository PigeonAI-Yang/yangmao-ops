function mediaReady(obs,material){
    if(!obs||!material)return false;
    if(obs.cover&&!(obs.cover.loaded&&typeof obs.cover.id==="string"&&obs.cover.id))return false;
    const got=Array.isArray(obs.images)?obs.images:[];
    return got.every(img=>img&&img.loaded&&typeof img.id==="string"&&img.id);
  }
const M=(cover,images)=>({cover,images});
const mat=()=>({cover:{id:"abc"},images:[]});
const img=(loaded,id)=>({loaded,id});
const cases=[
 ["cover element unloaded -> wait", mediaReady(M(img(false,null),[]),mat()), false],
 ["cover element loaded+id -> pass", mediaReady(M(img(true,"abc"),[]),mat()), true],
 ["cover absent entirely -> pass to server", mediaReady(M(null,[]),mat()), true],
 ["inline unloaded -> wait", mediaReady(M(img(true,"abc"),[img(false,null)]),mat()), false],
 ["inline loaded -> pass", mediaReady(M(img(true,"abc"),[img(true,"i1")]),mat()), true],
 ["no material -> never ready", mediaReady(M(null,[]),null), false],
];
let pass=0;
for(const [n,got,want] of cases){const ok=got===want;if(ok)pass++;console.log((ok?"PASS":"FAIL"),n,"got",got);}
console.log("TOTAL",pass+"/"+cases.length);
