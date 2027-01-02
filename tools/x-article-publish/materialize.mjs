#!/usr/bin/env node
// materialize.mjs：工作台签发稿 material（blocks/cover/images/title）→ Obsidian 风格笔记 md + 图片写盘。
// 纯格式转换，零内容改写。自检契约：生成的 md 必须能被 md.js parseNote 往返还原（round-trip），
// 还原后的段落文本序列与源 blocks 逐条一致、图片数量与图片锚位一致——不一致即拒绝输出。
// 用法: node materialize.mjs <material.json> <输出目录> [--title-prefix <前缀>]
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { inline as mdInline, parseNote, plainText } from "./md.js";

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

// marks → markdown 行内语法（kind: strong=**（与 em 同段改用 ==） em=* code=` link=[](href)）。
// 不能安全往返的标记宁可降级为纯文本，也不能留下会被当成正文的 Markdown 符号。
const HARD_BREAK = String.fromCharCode(1);

function roundtripPlainText(markdown) {
  return plainText(mdInline(markdown.replace(/\n/g, HARD_BREAK)));
}

function validLinkHref(mk) {
  const href = mk.href || mk.url || "";
  if (!/^https?:\/\/[^\s)]+$/.test(href)) return null;
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  } catch {
    return null;
  }
  return href;
}

function splitEdgeWhitespace(part) {
  const leading = part.match(/^\s+/)?.[0] || "";
  const trailing = part.match(/\s+$/)?.[0] || "";
  if (leading.length + trailing.length >= part.length) return null;
  return { leading, core: part.slice(leading.length, part.length - trailing.length), trailing };
}

function emCanRoundTrip(core, before, after) {
  if (!core || core.includes("*")) return false;
  const prev = before.at(-1) || "";
  const next = after.charAt(0) || "";
  return !/[\w*]/.test(prev) && !/[\w*]/.test(next);
}

function renderSegment(part, active, text, start, end) {
  const edges = splitEdgeWhitespace(part);
  if (!edges) return part;
  let rendered = edges.core;
  const hasStrong = active.some(mk => mk.kind === "strong");
  const hasEm = active.some(mk => mk.kind === "em");
  const beforeDelimiter = edges.leading || text.slice(0, start);
  const afterDelimiter = edges.trailing || text.slice(end);
  const emSafe = hasEm && emCanRoundTrip(edges.core, beforeDelimiter, afterDelimiter);
  const strongNeedsEquals = hasStrong && emSafe;
  for (const mk of active) {
    if (mk.kind === "strong") {
      if (strongNeedsEquals) {
        if (!edges.core.includes("==")) rendered = `==${rendered}==`;
      } else if (!edges.core.includes("**")) {
        rendered = `**${rendered}**`;
      }
    } else if (mk.kind === "em") {
      if (emSafe) rendered = `*${rendered}*`;
    } else if (mk.kind === "link") {
      const href = validLinkHref(mk);
      if (href && !rendered.includes("]")) rendered = `[${rendered}](${href})`;
    } else if (mk.kind === "code") {
      if (!rendered.includes("`")) rendered = `\`${rendered}\``;
    }
  }
  return edges.leading + rendered + edges.trailing;
}

function renderInlineOnce(text, marks = []) {
  const newlinePoints = [];
  for (let i = 0; i < text.length; i++) if (text[i] === "\n") newlinePoints.push(i, i + 1);
  if (!marks.length) return text;
  const normalized = [];
  const points = new Set([0, text.length, ...newlinePoints]);
  const knownKinds = new Set(["strong", "em", "link", "code"]);
  for (const mk of marks) {
    if (!knownKinds.has(mk.kind)) continue;
    const start = Math.max(0, Math.min(text.length, mk.start ?? 0));
    const end = Math.max(0, Math.min(text.length, mk.end ?? 0));
    if (end <= start) continue;
    normalized.push({ ...mk, start, end });
    points.add(start); points.add(end);
  }
  if (!normalized.length) return text;
  const orderedPoints = [...points].sort((a, b) => a - b);
  // rank 数值越小越外层；循环按内层→外层包裹。strong/em 同段时 strong 改用 ==，
  // 避免 *** 被 md.js 按 strong 优先规则误读；未知 kind 不产出任何伪链接。
  const rank = { strong: 0, em: 1, link: 2, code: 3 };
  let out = "";
  for (let i = 0; i + 1 < orderedPoints.length; i++) {
    const start = orderedPoints[i], end = orderedPoints[i + 1];
    if (end <= start) continue;
    const part = text.slice(start, end);
    if (part === "\n") { out += part; continue; }
    const active = normalized.filter(mk => mk.start <= start && mk.end >= end)
      .sort((a, b) => (rank[b.kind] ?? 99) - (rank[a.kind] ?? 99));
    out += renderSegment(part, active, text, start, end);
  }
  return out;
}

function renderInline(text, marks = []) {
  if (!marks.length) return text;
  for (const candidate of [
    renderInlineOnce(text, marks),
    renderInlineOnce(text, marks.filter(mk => mk.kind !== "em")),
    text,
  ]) {
    if (roundtripPlainText(candidate) === text) return candidate;
  }
  return text;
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
  const body = renderInline(b.text, b.marks).replace(/\n/g, "\\\n");
  if (b.kind === "h2") lines.push(`## ${body}`);
  else if (b.kind === "h3") lines.push(`### ${body}`);
  else if (b.kind === "ul") lines.push(`- ${body}`);
  else if (b.kind === "ol") lines.push(`1. ${body}`);
  else lines.push(body);
  const next = blocks[idx];
  const listContinues = (b.kind === "ul" || b.kind === "ol") && next?.kind === b.kind && !imgAfter.has(idx);
  if (!listContinues) lines.push("");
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
const srcTexts = blocks.map(b => b.text.trim()).filter(Boolean);
const backTexts = [];
for (const seg of back.segments) {
  if (seg.type !== "html") continue;
  for (const t of seg.texts) { const cl = t.t.trim(); if (cl) backTexts.push(cl); }
}
const imgCount = back.segments.filter(s => s.type === "image").length;
const sourceImagePositions = images.map(im => blocks.slice(0, im.after).filter(b => b.text?.trim()).length);
const roundtripImagePositions = [];
{
  let seenTexts = 0;
  for (const seg of back.segments) {
    if (seg.type === "html") for (const t of seg.texts) if (t.t.trim()) seenTexts++;
    if (seg.type === "image") roundtripImagePositions.push(seenTexts);
  }
}
const problems = [];
if (back.title !== title) problems.push(`title 不一致: "${back.title}" vs "${title}"`);
if (imgCount !== images.length + (cover ? 0 : 0)) { /* 封面在 frontmatter 不占 segment；inline 图计数比对 */ }
if (imgCount !== images.length) problems.push(`inline 图数量: 还原 ${imgCount} vs 源 ${images.length}`);
if (JSON.stringify(roundtripImagePositions) !== JSON.stringify(sourceImagePositions)) problems.push(`inline 图锚位: 还原 [${roundtripImagePositions.join(",")}] vs 源 [${sourceImagePositions.join(",")}]`);
// 文本序列：标题不算块（H1 是 md.js 的标题规则），从 H1 之后比对；hr 等无文本块合法不占往返文本序列
const missing = [], mismatched = [], extra = [];
for (let i = 0; i < Math.max(srcTexts.length, backTexts.length); i++) {
  if (srcTexts[i] === undefined) extra.push(backTexts[i].slice(0, 40));
  else if (backTexts[i] === undefined) missing.push(srcTexts[i].slice(0, 40));
  else if (srcTexts[i] !== backTexts[i]) mismatched.push({ index: i, source: srcTexts[i].slice(0, 40), roundtrip: backTexts[i].slice(0, 40) });
}
if (missing.length) problems.push(`${missing.length} 段文本往返丢失，样例: ${missing[0]}`);
if (extra.length) problems.push(`${extra.length} 段往返多余文本，样例: ${extra[0]}`);
if (mismatched.length) problems.push(`${mismatched.length} 段文本往返不一致，样例: index ${mismatched[0].index} source "${mismatched[0].source}" vs roundtrip "${mismatched[0].roundtrip}"`);
const report = {
  source_sha: createHash("sha256").update(readFileSync(srcPath)).digest("hex").slice(0, 16),
  md_sha: createHash("sha256").update(md).digest("hex").slice(0, 16),
  blocks: blocks.length, source_text_blocks: srcTexts.length, textless_blocks_omitted: blocks.length - srcTexts.length,
  images: images.length, quote_copy_chars: [...quoteCopy].length,
  source_image_positions: sourceImagePositions,
  roundtrip_blocks: backTexts.length, roundtrip_images: imgCount,
  roundtrip_image_positions: roundtripImagePositions,
  problems,
  ok: problems.length === 0,
};
writeFileSync(join(outDir, "materialize-report.json"), JSON.stringify(report, null, 1));
console.log(JSON.stringify(report, null, 1));
process.exit(report.ok ? 0 : 1);
