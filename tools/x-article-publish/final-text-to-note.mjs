#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { inline, parseNote, plainText } from "./md.js";
import { material } from "./managed-shell.mjs";

const IMAGE_MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

class ConvertError extends Error {
  constructor(code, message, problems = []) {
    super(`${code}: ${message}`);
    this.code = code;
    this.problems = problems;
  }
}

function fail(code, message, problems = []) {
  throw new ConvertError(code, message, problems);
}

function splitFrontmatter(text) {
  const fm = {};
  if (!text.startsWith("---")) return { fm, body: text };
  const end = text.indexOf("\n---", 3);
  if (end < 0) return { fm, body: text };
  for (const line of text.slice(3, end).split("\n")) {
    const m = line.match(/^([\w一-龥-]+):\s*(.*)$/);
    if (m) fm[m[1].trim().toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return { fm, body: text.slice(end + 4).replace(/^\n/, "") };
}

function extractTitle(body, fmTitle) {
  const lines = body.split("\n");
  let h1 = "";
  let h1Index = -1;
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^#\s+(.+?)\s*$/);
    if (m) {
      h1 = plainText(inline(m[1])).trim();
      h1Index = i;
      break;
    }
  }
  if (h1Index >= 0) {
    lines.splice(h1Index, 1);
    body = lines.join("\n").replace(/^(?:[ \t]*\n)+/, "");
  }
  const title = (h1 || fmTitle || "").replace(/\s+/g, " ").trim();
  if (!title) fail("missing_title", "FINAL-TEXT.md 需要首个 H1 或 frontmatter title 作为长文标题");
  if ([...title].length > 100) fail("title_too_long", `标题 ${[...title].length} 字，超过 X Articles 100 字上限`);
  return { title, body };
}

function assertInside(inputDir, abs, kind) {
  const rel = relative(inputDir, abs);
  if (rel.startsWith("..") || isAbsolute(rel)) fail(`${kind}_outside_delivery`, `${kind} 必须位于文件交付目录内: ${abs}`);
}

function existingFile(abs, code, label) {
  if (!existsSync(abs) || !statSync(abs).isFile()) fail(code, `${label} 不存在或不是文件: ${abs}`);
  return abs;
}

function findCover(inputDir, fmCover) {
  const candidates = [];
  if (fmCover) candidates.push(fmCover);
  for (const ext of Object.keys(IMAGE_MIME)) {
    candidates.push(join("cover", `cover-21x9${ext}`), `cover-21x9${ext}`);
  }
  const coverDir = join(inputDir, "cover");
  if (existsSync(coverDir) && statSync(coverDir).isDirectory()) {
    for (const name of readdirSync(coverDir).sort()) {
      if (/^cover-21x9\.(png|jpe?g|webp|gif)$/i.test(name)) candidates.push(join("cover", name));
    }
  }
  for (const rel of [...new Set(candidates)]) {
    const abs = resolve(inputDir, rel);
    if (existsSync(abs) && statSync(abs).isFile()) {
      assertInside(inputDir, abs, "cover");
      return abs;
    }
  }
  fail("missing_cover", "需要 cover/cover-21x9.png（或同规格 jpg/webp/gif）作为 X Articles 封面");
}

function safeImageName(name) {
  const originalExt = extname(name);
  const ext = originalExt.toLowerCase();
  const stem = basename(name, originalExt)
    .normalize("NFKC")
    .replace(/[<>:"\/\\|?*\x00-\x1f()]/g, "-")
    .replace(/\s+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "") || "image";
  return `${stem}${ext}`;
}

function createImageAllocator() {
  const bySource = new Map();
  const owner = new Map();
  return {
    assign(src) {
      const key = resolve(src);
      if (bySource.has(key)) return bySource.get(key);
      const base = safeImageName(basename(key));
      const ext = extname(base);
      const stem = basename(base, ext);
      let name = base;
      for (let n = 2; owner.has(name) && owner.get(name) !== key; n++) name = `${stem}-${n}${ext}`;
      const item = { src: key, name, ref: `images/${name}` };
      owner.set(name, key);
      bySource.set(key, item);
      return item;
    },
    entries() {
      return [...owner.entries()].map(([name, src]) => ({ name, src, ref: `images/${name}` }));
    },
  };
}

function resolveLocalImage(inputDir, target) {
  let clean = target.trim();
  if (!clean) fail("empty_image_ref", "存在空图片引用");
  if (/^[a-z][a-z0-9+.-]*:/i.test(clean)) fail("remote_image_unsupported", `X Articles 发布链只接受交付目录内的本地图片: ${clean}`);
  clean = clean.split(/[?#]/)[0];
  try { clean = decodeURIComponent(clean); } catch { }
  if (isAbsolute(clean)) fail("image_outside_delivery", `图片必须使用交付目录内相对路径: ${clean}`);
  const abs = resolve(inputDir, clean);
  assertInside(inputDir, abs, "image");
  existingFile(abs, "missing_image", `图片 ${clean}`);
  const ext = extname(abs).toLowerCase();
  if (!IMAGE_MIME[ext]) fail("unsupported_image_type", `不支持的图片类型 ${ext}: ${clean}`);
  return abs;
}

function rewriteImageRefs(markdown, inputDir, allocator) {
  let refs = 0;
  const uniqueRefs = new Set();
  const pattern = /!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]|!\[([^\]]*)\]\(\s*(?:<([^>]+)>|([^)\s]+))(?:\s+["'][^"']*["'])?\s*\)/g;
  let inFence = false;
  const body = markdown.split("\n").map((line) => {
    if (/^\s*```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    return line.replace(pattern, (_m, obsidianTarget, alt, angledTarget, plainTarget) => {
      const target = obsidianTarget || angledTarget || plainTarget;
      refs++;
      const abs = resolveLocalImage(inputDir, target);
      const item = allocator.assign(abs);
      uniqueRefs.add(item.ref);
      return `![${obsidianTarget ? "" : alt || ""}](${item.ref})`;
    });
  }).join("\n");
  return { body, refs, uniqueImages: uniqueRefs.size };
}

function loadImageFromMedia(mediaByRef, ref) {
  const src = mediaByRef.get(ref);
  if (!src) throw Error(`image_unreadable:${ref}`);
  const buf = readFileSync(src);
  return { b64: buf.toString("base64"), name: basename(src), mime: IMAGE_MIME[extname(src).toLowerCase()] || "image/png", size: buf.length };
}

function validateNote(note, title, coverRef, imageRefs, mediaByRef) {
  const problems = [];
  const parsed = parseNote(note);
  if (parsed.title !== title) problems.push(`title round-trip 不一致: "${parsed.title}" vs "${title}"`);
  if (parsed.coverRef !== coverRef) problems.push(`cover round-trip 不一致: "${parsed.coverRef}" vs "${coverRef}"`);
  const imageSegments = parsed.segments.filter((s) => s.type === "image");
  if (imageSegments.length !== imageRefs) problems.push(`inline 图数量 round-trip 不一致: ${imageSegments.length} vs ${imageRefs}`);
  if (!parsed.segments.some((s) => s.type === "html")) problems.push("正文没有任何可发布文本块");
  try {
    material(note, (ref) => loadImageFromMedia(mediaByRef, ref), true);
  } catch (e) {
    problems.push(`publish material validation failed: ${e.message}`);
  }
  return problems;
}

export function convertFileDelivery(input, output = input) {
  const inputDir = resolve(input);
  const outDir = resolve(output || input);
  const finalTextPath = join(inputDir, "FINAL-TEXT.md");
  const hookPath = join(inputDir, "hook-x.txt");
  existingFile(finalTextPath, "missing_final_text", "FINAL-TEXT.md");
  existingFile(hookPath, "missing_hook", "hook-x.txt");

  const raw = readFileSync(finalTextPath, "utf8").replace(/\r\n/g, "\n");
  const quote = readFileSync(hookPath, "utf8").replace(/\r\n/g, "\n").trim();
  if (!quote) fail("empty_hook", "hook-x.txt 为空，无法生成 quote-copy.txt");

  const { fm, body: rawBody } = splitFrontmatter(raw);
  const { title, body } = extractTitle(rawBody, fm.title || "");
  const coverSrc = findCover(inputDir, fm.cover || "");
  const allocator = createImageAllocator();
  const cover = allocator.assign(coverSrc);
  const rewritten = rewriteImageRefs(body, inputDir, allocator);
  const cleanBody = rewritten.body.replace(/^(?:[ \t]*\n)+/, "").replace(/\s*$/, "");
  if (!cleanBody.trim()) fail("empty_article", "FINAL-TEXT.md 去掉标题后没有正文");

  const note = `---\ntitle: ${title}\ncover: ${cover.ref}\n---\n\n${cleanBody}\n`;
  const mediaByRef = new Map(allocator.entries().map((item) => [item.ref, item.src]));
  const problems = validateNote(note, title, cover.ref, rewritten.refs, mediaByRef);
  if (problems.length) fail("roundtrip_validation_failed", "生成的 note.md 未通过发布链 round-trip/material 校验", problems);

  const inPlace = resolve(inputDir) === resolve(outDir);
  const imageWrites = allocator.entries().map((item) => ({ ...item, dest: join(outDir, "images", item.name), data: readFileSync(item.src) }));
  for (const item of imageWrites) {
    if (!inPlace || resolve(item.src) === resolve(item.dest) || !existsSync(item.dest)) continue;
    if (!readFileSync(item.dest).equals(item.data)) fail("output_image_collision", `原地转换拒绝覆盖不同的既有图片 ${item.dest}；请改用独立输出目录或人工核对后清理`);
  }
  mkdirSync(join(outDir, "images"), { recursive: true });
  for (const item of imageWrites) {
    if (resolve(item.src) !== resolve(item.dest)) writeFileSync(item.dest, item.data);
  }
  const notePath = join(outDir, "note.md");
  const quotePath = join(outDir, "quote-copy.txt");
  writeFileSync(notePath, note);
  writeFileSync(quotePath, `${quote}\n`);

  const report = {
    ok: true,
    input_dir: inputDir,
    output_dir: outDir,
    title,
    title_chars: [...title].length,
    cover: cover.ref,
    inline_images: rewritten.uniqueImages,
    image_refs: rewritten.refs,
    quote_copy_chars: [...quote].length,
    outputs: {
      note: notePath,
      images_dir: join(outDir, "images"),
      quote_copy: quotePath,
    },
    quote_integration: "publish-article.mjs default quote-copy.txt -> quote-post.mjs",
    problems: [],
  };
  writeFileSync(join(outDir, "file-delivery-report.json"), `${JSON.stringify(report, null, 1)}\n`);
  return report;
}

function main() {
  const [input, output] = process.argv.slice(2);
  if (!input || input === "--help" || input === "-h") {
    console.error("用法: node final-text-to-note.mjs <文件交付目录> [输出目录]\n输入目录必须含 FINAL-TEXT.md、cover/cover-21x9.png、hook-x.txt；缺省输出目录=输入目录。");
    process.exit(input ? 0 : 2);
  }
  try {
    const report = convertFileDelivery(input, output);
    console.log(JSON.stringify(report, null, 1));
  } catch (e) {
    console.error(e.message);
    for (const problem of e.problems || []) console.error(`- ${problem}`);
    process.exit(e instanceof ConvertError ? 1 : 2);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
