// readLegacy 首读归属与回收决策的离线验证。
// 提取现役修复版里的 virgin 判定与重试循环,用页面形状桩驱动。
const src = require("fs").readFileSync("checks/_atfix_check.cjs", "utf8");

// 从源码抽出 virgin 函数(逐字 eval,不复制逻辑)
const m = src.match(/const virgin=page=>\{[\s\S]*?\n        \};/);
if (!m) { console.log("FAIL virgin extraction"); process.exit(1); }
eval(m[0].replace("const virgin", "globalThis.virgin"));

let pass = 0, fail = 0;
function check(name, page, expected) {
  const got = virgin(page);
  if (got === expected) { pass++; console.log("PASS", name); }
  else { fail++; console.log("FAIL", name, "expected", expected, "got", got); }
}

// 正例:Chrome 首读的已知瞬态(名单/短帖先例证实)+ 无 tabs 权限时 url 不可见
check("url空串+pending空(无权限不可见或尚未提交)", {id:1,url:"",pendingUrl:undefined,incognito:false}, true);
check("url空串+pending指向blank(正在提交blank)", {id:1,url:"",pendingUrl:"about:blank",incognito:false}, true);
check("url已提交blank+pending空(落定)", {id:1,url:"about:blank",pendingUrl:undefined,incognito:false}, true);
check("url undefined(权限不可见)+pending undefined", {id:1,incognito:false}, true);
check("chrome内部新标签页瞬态", {id:1,url:"chrome://newtab/",incognito:false}, true);
// 反例:外来内容或多标签不可接管
check("已提交外来地址(x.com也不行——不是blank)", {id:1,url:"https://x.com/compose/articles/edit/123",incognito:false}, false);
check("已提交外来地址(其他站)", {id:1,url:"https://example.com/",incognito:false}, false);
check("隐身页不接", {id:1,url:"",incognito:true}, false);
check("id 非法不接", {id:NaN,url:"",incognito:false}, false);
check("blank已提交但pending指向外来", {id:1,url:"about:blank",pendingUrl:"https://x.com/home",incognito:false}, false);
check("无page对象", null, false);

// 重试循环语义:用脚本化序列模拟 query 结果序列
async function adoption(sequence) {
  // 与补丁同形的循环:12 轮,virgin 即收,>1 标签即弃,其余等待
  let tab=null,lastShape=null,waitingCount=0;
  const waiting=async()=>{waitingCount++};
  for(let round=0;round<12;round++) {
    const tabs=sequence[Math.min(round,sequence.length-1)];
    if(tabs.length===1&&virgin(tabs[0])){tab=tabs[0];break;}
    lastShape={count:tabs.length,url:tabs[0]?.url??null,pending:tabs[0]?.pendingUrl??null};
    if(tabs.length>1)break;
    await waiting();
  }
  return {tab,lastShape,waitingCount};
}
(async()=>{
  const a1=await adoption([[{id:1,url:"",incognito:false}],[{id:1,url:"about:blank",incognito:false}]]);
  if(a1.tab?.id===1){pass++;console.log("PASS 首读空url,下轮提交blank后接管");}else{fail++;console.log("FAIL 瞬态接续",a1);}
  const a2=await adoption([[],[],[],[],[],[],[],[],[],[],[],[]]);
  if(!a2.tab&&a2.lastShape?.count===0){pass++;console.log("PASS 零标签有界等待后中止并报形状");}else{fail++;console.log("FAIL 零标签",a2);}
  const a3=await adoption([[{id:1,url:"https://evil.example/",incognito:false}]]);
  if(!a3.tab){pass++;console.log("PASS 外来地址永不接管");}else{fail++;console.log("FAIL 外来地址",a3);}
  const a4=await adoption([[{id:1,url:"",incognito:false},{id:2,url:"",incognito:false}]]);
  if(!a4.tab&&a4.lastShape?.count===2){pass++;console.log("PASS 多标签共存归属不明,立即中止不猜");}else{fail++;console.log("FAIL 多标签",a4);}

  console.log(`\n${pass} pass, ${fail} fail`);
  process.exit(fail?1:0);
})();