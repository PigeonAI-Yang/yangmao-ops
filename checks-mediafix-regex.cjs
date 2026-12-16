
function normalizeMediaPath(p){
  let decoded=p;
  try{decoded=decodeURIComponent(typeof p===\"string\"?p:\"\");}catch{}
  const mm=typeof decoded===\"string\"&&decoded.match(/^\/api\/days\/(\d{4}-\d{2}-\d{2})\/media\/([A-Za-z0-9 -]+)\/([a-f0-9]{64})$/);
  if(!mm)return null;
  return `/api/days/${mm[1]}/media/${encodeURIComponent(mm[2])}/${mm[3]}`;
}
const H="a".repeat(64);
const spaceH="b".repeat(64);
const cases=[
  // [input, expect null?]
  [`/api/days/2026-12-16/media/P-20261216-03 /${H}`, false, "bare trailing space"],
  [`/api/days/2026-12-16/media/P-20261216-03%20/${spaceH}`, false, "percent-encoded trailing space"],
  [`/api/days/2026-12-16/media/D-20261216-0001/${H}`, false, "normal no-space fact"],
  [`/api/days/2026-12-16/media/P-20261216-03+/${H}`, false, "plus sign stays plus (not space)"],
  [`/api/days/2026-12-16/media//${H}`, true, "empty slug reject"],
  [`/api/days/2026-12-16/media/P-20261216-03 ${H}`, true, "missing slash reject"],
  [`/api/days/2026-12-16/media/P-01/${"A".repeat(64)}`, true, "uppercase hash reject"],
  [`/api/days/2026-12-16/media/P-01/${"ab"}`, true, "short hash reject"],
  [`/x/api/days/2026-12-16/media/P-01/${H}`, true, "prefix junk reject"],
  [12345, true, "non-string reject"],
  [`/api/days/2026-12-16/media/P%FF/${H}`, true, "broken encoding reject"],
  [`/api/days/2026-12-16/media/P-01/x/y/${H}`, true, "extra segment reject"],
];
let pass=0,fail=0;
for(const [input, expectNull, label] of cases){
  const out=normalizeMediaPath(input);
  const isNull=out===null;
  const ok=isNull===expectNull;
  if(ok)pass++;else{fail++;console.log("FAIL:",label,"input=",JSON.stringify(input),"got=",out);}
}
console.log(`harness: ${pass}/${pass+fail} pass`);
if(fail>0)process.exit(1);
