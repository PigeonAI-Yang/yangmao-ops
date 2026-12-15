/* 前端模块加载检查（item 309 B 阶段）。
 *
 * 起因：ui/role-work.tsx 把「类型标注 + 箭头函数 + 数组字面量」写在一起，
 * 实际是给常量赋一个引用了还不存在的 p 的数组字面量：
 *   const pubTimeRows:(p:Publication)=>[...] = [["排期到期",p.times_beijing.due_at,...]]
 * vite 构建不报错（该文件走 vite 的 transform 路径），但产物在模块顶层求值时
 * 立刻抛 ReferenceError: p is not defined，页面整块空白。
 *
 * 这个检查用仓库已有的 esbuild（vite 自带，不新增依赖）把每个前端模块打成
 * ESM 后真的 import 一次，检查模块顶层求值不抛错 —— 这正是本次的失败模式。
 * 同时静态扫一遍同形状的误用写法，作为第二道闸。
 */
const fs=require("fs");
const path=require("path");
const {build}=require("esbuild");

const ROOT=path.resolve(__dirname,"..");
// 本次改动涉及、且会进构建产物的模块。全部都要能在模块顶层安全求值。
const MODULES=[
  "ui/role-work.tsx",
  "ui/open-work.tsx",
  "workbench-next/today.tsx",
  "workbench-next/work.tsx",
];

let pass=0,failn=0;
function ck(name,cond,detail){
  if(cond){pass++;console.log("PASS",name)}
  else{failn++;console.log("FAIL",name,detail===undefined?"":detail)}
}

// ===== 第一道闸：静态扫描同形状的误用 =====
// const/let 名字 : (参数)=>类型 = [ 或 { —— 这是把函数类型标注和字面量赋值混在一起。
const STATIC_RE=/\b(?:const|let)\s+[A-Za-z_$][\w$]*\s*:\s*\([^)]*\)\s*=>[^=]*=\s*[\[{]/;
const files=[];
(function walk(dir){
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
    if(entry.name==="node_modules"||entry.name==="dist"||entry.name==="dist-next"
      ||entry.name==="target"||entry.name.startsWith("."))continue;
    const full=path.join(dir,entry.name);
    if(entry.isDirectory())walk(full);
    else if(/\.(tsx|ts)$/.test(entry.name))files.push(full);
  }
})(ROOT);
const offenders=[];
for(const file of files){
  const src=fs.readFileSync(file,"utf8");
  src.split(/\r?\n/).forEach((line,index)=>{
    if(STATIC_RE.test(line))offenders.push(`${path.relative(ROOT,file)}:${index+1}`);
  });
}
ck("静态扫描：类型标注与字面量赋值未混写",offenders.length===0,offenders.join(" "));

// ===== 第二道闸：真实 import 每个模块 =====
(async()=>{
  const os=require("os");
  const dir=fs.mkdtempSync(path.join(ROOT,".ui-load-check-"));
  try{
    for(const mod of MODULES){
      const out=path.join(dir,mod.replace(/[\\/]/g,"_")+".mjs");
      let built;
      try{
        const result=await build({
          entryPoints:[path.join(ROOT,mod)],
          bundle:true,format:"esm",platform:"node",write:false,
          external:["react","react-dom","react-dom/client","*.svg"],
          loader:{".svg":"dataurl"},jsx:"automatic",absWorkingDir:ROOT,
          // CSS 与图片不参与求值：模块顶层只需要 JS 正确求值。
          plugins:[{
            name:"ignore-styles",
            setup(build){
              // 样式与图片不参与求值：换成空的 stub，避免产物里留下无法解析的相对路径。
              build.onResolve({filter:/\.(css|scss|png|jpg|jpeg|gif|webp|svg)$/},args=>({path:path.join(dir,"stub.js"),namespace:"stub"}));
              build.onLoad({filter:/.*/,namespace:"stub"},()=>({contents:"export default {};",loader:"js"}));
            },
          }],
        });
        built=result.outputFiles[0].contents;
      }catch(error){
        ck(`构建 ${mod}`,false,String(error && error.message).slice(0,200));
        continue;
      }
      fs.writeFileSync(out,built);
      try{
        await import("file:///"+out.replace(/\\/g,"/"));
        ck(`导入 ${mod} 无模块顶层异常`,true);
      }catch(error){
        const message=String(error && error.message).slice(0,200);
        ck(`导入 ${mod} 无模块顶层异常`,false,`${error && error.constructor && error.constructor.name}: ${message}`);
      }
    }
  }finally{
    fs.rmSync(dir,{recursive:true,force:true});
  }
  console.log(pass+" passed, "+failn+" failed");
  process.exit(failn?1:0);
})();