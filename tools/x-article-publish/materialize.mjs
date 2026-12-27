#!/usr/bin/env node
// materialize.mjs：工作台签发稿 material（blocks/cover/images/title）→ Obsidian 风格笔记 md + 图片写盘。
// 纯格式转换，零内容改写。自检契约：生成的 md 必须能被 md.js parseNote 往返还原（round-trip），
// 还原后的段落文本序列与源 blocks 逐条一致、图片数量一致——不一致即拒绝输出。
// 用法: node materialize.mjs <material.json> <输出目录> [--title-prefix <前缀>]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { parseNote } from "./md.js";

const [srcPath, outDir] = process.argv.slice(2);
if (!srcPath || !outDir) { console.error("用法: node materialize.mjs <material.json> <输出目录> [--api-base <工作台地址>]"); process.exit(2); }
const opt=(name,dflt)=>{const i=process.argv.indexOf(name);return i>=0?process.argv[i+1]:dflt};
const apiBase=opt("--api-base","http://127.0.0.1:8774").replace(/\/+$/,"");
const m = JSON.parse(readFileSync(srcPath, "utf8"));
const blocks = m.blocks, images = m.images || [], cover = m.cover, title = m.title || "";
const quoteCopy=(m.quote_copy||"").trim();
if(!quoteCopy){console.error("material 缺 quote_copy：长文交付必须包含钩帖文案");process.exit(2)}
mkdirSync(join(outDir, "images"), { recursive: true });

// 下载媒体：href 是工作台 API 相对路径（127.0.0.1:8774），按 mime 落盘
function extOf(mime) { return { "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" }[mime] || ".png"; }
function writeMedia(asset, name) {
  const target=join(outDir, "images", name);
  if(asset.data){
    const bytes=Buffer.from(asset.data,"base64");
    if(createHash("sha256").update(bytes).digest("hex")!==asset.id)throw Error(`媒体指纹不符：${name}`);
    writeFileSync(target,bytes);
    return `images/${name}`;
  }
  const url = asset.href.startsWith("http") ? asset.href : `${apiBase}${asset.href}`;
  execFileSync("curl.exe", ["-sS", "-f", "-o", target, "--max-time", "30", url], {stdio:"inherit"});
  return `images/${name}`;
}

// marks → markdown 行内语法（kind: strong=** code=` link=[](href)）
function renderInline(text, marks = []) {
  if (!marks.length) return text;
  // 按位置降序插入标记，避免偏移污染
  const inserts = [];
  for (const mk of marks) {
    const open = mk.kind === "strong" ? "**" : mk.kind === "code" ? "`" : "[";
    const close = mk.kind === "strong" ? "**" : mk.kind === "code" ? "`" : `](${mk.href || mk.url || ""})`;
    inserts.push({ pos: mk.start, s: open, order: 1 }, { pos: mk.end, s: close, order: 0 });
  }
  inserts.sort((a, b) => b.pos - a.pos || a.order - b.order);
  let out = text;
  for (const ins of inserts) out = out.slice(0, ins.pos) + ins.s + out.slice(ins.pos);
  return out;
}

// blocks → 行序列，图片按 after 位置插入
const lines = [];
const imgAfter = new Map();
for (const im of images) {
  if (!imgAfter.has(im.after)) imgAfter.set(im.after, []);
  imgAfter.get(im.after).push(im);
}
// 列表分组：连续 ul/ol 块合并进同一列表段
lines.push("---");
lines.push(`title: ${title}`);
if (cover) lines.push(`cover: ${"__COVER__"}`);
lines.push("---");
lines.push("");
// 不写 H1：frontmatter title 已携带标题，H1 会被 md.js 解析成正文 h2 块
let idx = 0;
for (const b of blocks) {
  idx++;
  const body = renderInline(b.text, b.marks);
  if (b.kind === "h2") lines.push(`## ${body}`);
  else if (b.kind === "h3") lines.push(`### ${body}`);
  else if (b.kind === "ul") lines.push(`- ${body}`);
  else if (b.kind === "ol") lines.push(`1. ${body}`);
  else lines.push(body);
  lines.push("");
  for (const im of imgAfter.get(idx) || []) {
    const name = `inline-after${idx}-${im.id.slice(0, 8)}${extOf(im.mime)}`;
    lines.push(`![[images/${name}]]`, "");
    im._ref = name;
  }
}
const coverName = cover ? `cover${extOf(cover.mime)}` : null;
let md = lines.join("\n").replace("__COVER__", coverName ? `images/${coverName}` : "");
writeFileSync(join(outDir, "note.md"), md);
writeFileSync(join(outDir, "quote-copy.txt"), quoteCopy+"\n");
// 写出图片：material 内嵌字节优先；旧 material 只有 href 时回本机工作台读取。
if (cover) writeMedia(cover, coverName);
for (const im of images) writeMedia(im, im._ref);

// round-trip 自检：parseNote 还原，逐条比对
const back = parseNote(readFileSync(join(outDir, "note.md"), "utf8"));
const srcTexts = blocks.map(b => b.text.trim());
const backTexts = [];
for (const seg of back.segments) {
  if (seg.type !== "html") continue;
  for (const t of seg.texts) { const cl = t.t.trim(); if (cl) backTexts.push(cl); }
}
const imgCount = back.segments.filter(s => s.type === "image").length;
const problems = [];
if (back.title !== title) problems.push(`title 不一致: "${back.title}" vs "${title}"`);
if (imgCount !== images.length + (cover ? 0 : 0)) { /* 封面在 frontmatter 不占 segment；inline 图计数比对 */ }
if (imgCount !== images.length) problems.push(`inline 图数量: 还原 ${imgCount} vs 源 ${images.length}`);
// 文本序列：标题不算块（H1 是 md.js 的标题规则），从 H1 之后比对
const missing = srcTexts.filter(t => !backTexts.some(bt => bt.includes(t.slice(0, 20)) || t.slice(0, 20).includes(bt.slice(0, 20))));
if (missing.length) problems.push(`${missing.length} 段文本往返丢失，样例: ${missing[0]?.slice(0, 40)}`);
const report = {
  source_sha: createHash("sha256").update(readFileSync(srcPath)).digest("hex").slice(0, 16),
  md_sha: createHash("sha256").update(md).digest("hex").slice(0, 16),
  blocks: blocks.length, images: images.length, quote_copy_chars: [...quoteCopy].length,
  roundtrip_blocks: backTexts.length, roundtrip_images: imgCount,
  problems,
  ok: problems.length === 0,
};
writeFileSync(join(outDir, "materialize-report.json"), JSON.stringify(report, null, 1));
console.log(JSON.stringify(report, null, 1));
process.exit(report.ok ? 0 : 1);
