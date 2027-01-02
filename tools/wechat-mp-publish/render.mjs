#!/usr/bin/env node
// note.md + images/ → 微信公众号内联样式 HTML 与投递包清单。
// 排版内核复用开源 Wenyan（@wenyan-md/core/wrapper）；本文件只做羊毛团稿件适配、资产核验与 CLI 契约。
import { readFileSync, writeFileSync, mkdirSync, copyFileSync, existsSync, statSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import { renderStyledContent } from "@wenyan-md/core/wrapper";
import sharp from "sharp";

const HERE = dirname(fileURLToPath(import.meta.url));
const IMAGE_EXT = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);
const MIME = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;

function usage() {
  console.error("用法: node tools/wechat-mp-publish/render.mjs <note.md> --out <输出目录> [--dry-run] [--author 羊毛团] [--digest 摘要] [--source-url URL] [--footer 文本]");
  process.exit(2);
}

function parseArgs(argv) {
  const [input, ...rest] = argv;
  if (!input) usage();
  const opt = (name, dflt = "") => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : dflt;
  };
  return {
    input: resolve(input),
    out: resolve(opt("--out")),
    dryRun: rest.includes("--dry-run"),
    author: opt("--author", "羊毛团"),
    digest: opt("--digest", ""),
    sourceUrl: opt("--source-url", ""),
    footer: opt("--footer", ""),
  };
}

function parseFrontmatter(raw) {
  const text = raw.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = text.match(/^---\n([\s\S]*?)\n---\n?/);
  if (!match) return { fm: {}, body: text };
  const fm = {};
  for (const line of match[1].split("\n")) {
    const m = line.match(/^([A-Za-z_][\w-]*):\s*(.*)$/);
    if (m) fm[m[1].toLowerCase()] = m[2].trim().replace(/^["']|["']$/g, "");
  }
  return { fm, body: text.slice(match[0].length) };
}

function stripEmbedSyntax(value) {
  const raw = String(value || "").trim();
  const embed = raw.match(/^!\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/) || raw.match(/^!\[[^\]]*\]\(([^)]+)\)$/);
  return (embed ? embed[1] : raw).trim();
}

function convertObsidianImages(markdown) {
  const missing = [];
  const converted = markdown.replace(/!\[\[([^\]|#]+)(?:[|#]([^\]]*))?\]\]/g, (all, target) => {
    const clean = target.trim();
    if (!IMAGE_EXT.has(extname(clean).toLowerCase())) {
      missing.push(clean);
      return all;
    }
    return `![image](${clean})`;
  });
  if (missing.length) throw new Error(`存在不支持的正文嵌入（仅允许图片）：${missing.join(", ")}`);
  return converted;
}

function removeDuplicateH1(body, title) {
  const lines = body.replace(/\r\n/g, "\n").split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const m = lines[i]?.match(/^#\s+(.+?)\s*$/);
  if (!m) return { body, title };
  const h1 = m[1].trim();
  if (title && h1 !== title) return { body, title };
  lines.splice(i, 1);
  while (i < lines.length && !lines[i].trim()) lines.splice(i, 1);
  return { body: lines.join("\n"), title: title || h1 };
}

function chars(text) {
  return [...String(text || "")].length;
}

function stripTags(html) {
  return html
    .replace(/<br\s*\/?>(?![^<]*>)/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

function imageSources(html) {
  const out = [];
  for (const m of html.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const src = m[1].replace(/&amp;/g, "&");
    if (!out.includes(src)) out.push(src);
  }
  return out;
}

function safeLocalSrc(src) {
  if (!src || /^https?:\/\//i.test(src) || src.startsWith("//") || src.startsWith("data:")) {
    throw new Error(`公众号稿件不允许外链或 data 图片，必须先落成本地审定图片：${src}`);
  }
  const clean = decodeURI(src).replace(/\\/g, "/");
  if (!clean || clean.startsWith("/") || /^[a-z]:/i.test(clean) || clean.split("/").includes("..")) {
    throw new Error(`图片路径越出稿件目录：${src}`);
  }
  if (!IMAGE_EXT.has(extname(clean).toLowerCase())) {
    throw new Error(`不支持的图片类型：${src}`);
  }
  return clean;
}

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

// Issue #387 站主硬验收（2027-01-02 19:05）：公众号封面/配图必须保持丰富色彩与
// 光影层次，严禁整批无色彩黑白线稿。这里用像素级饱和度统计做可证伪判定：
// 黑白线稿/纯灰图彩色像素占比趋近 0，彩色插画/照片显著高于门槛。
async function analyzeColorfulness(input) {
  const { data, info } = await sharp(input)
    .flatten({ background: "#ffffff" })
    .resize(120, 120, { fit: "inside" })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const count = Math.max(1, info.width * info.height);
  let colorful = 0;
  let satSum = 0;
  let lumMin = 1;
  let lumMax = 0;
  for (let p = 0; p < info.width * info.height; p++) {
    const off = p * info.channels;
    const r = data[off];
    const g = data[off + 1];
    const b = data[off + 2];
    const max = Math.max(r, g, b);
    const min = Math.min(r, g, b);
    const sat = max === 0 ? 0 : (max - min) / max;
    const lum = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    satSum += sat;
    if (lum < lumMin) lumMin = lum;
    if (lum > lumMax) lumMax = lum;
    if (sat >= 0.15 && lum >= 0.04 && lum <= 0.98) colorful++;
  }
  const stats = {
    colorful_fraction: colorful / count,
    mean_saturation: satSum / count,
    luminance_spread: lumMax - lumMin,
  };
  return { ...stats, colorful: isColorful(stats) };
}

function isColorful(stats) {
  return stats.colorful_fraction >= 0.15 || stats.mean_saturation >= 0.1;
}

function assertCoverRatio(width, height, label) {
  const ratio = width / Math.max(1, height);
  // 站主硬验收强制 21:9（≈2.333）并贴合微信首图 2.35:1 规范；投递包封面由本
  // 管线统一裁成 900×383，这里做 fail-closed 复核，容差覆盖 21:9 与 2.35:1。
  if (ratio < 2.3 || ratio > 2.4) {
    throw new Error(`${label}比例 ${width}×${height}（${ratio.toFixed(3)}:1）不符合 21:9 / 2.35:1 公众号首图硬约束`);
  }
}

async function assetRecord(src, noteDir, key, outDir, index) {
  const clean = safeLocalSrc(src);
  const source = resolve(noteDir, clean);
  if (!existsSync(source)) throw new Error(`图片不存在：${src}`);
  const bytes = statSync(source).size;
  if (!bytes) throw new Error(`图片为空：${src}`);
  if (bytes > MAX_IMAGE_BYTES) throw new Error(`图片超过 4MB 微信素材硬约束：${src} (${bytes} bytes)`);
  const ext = extname(source).toLowerCase();
  const sha256 = sha256File(source);
  const name = `${String(index).padStart(2, "0")}-${sha256.slice(0, 12)}${ext}`;
  const packageRel = `assets/${name}`;
  copyFileSync(source, join(outDir, packageRel));
  let color = null;
  try {
    color = await analyzeColorfulness(source);
  } catch (error) {
    throw new Error(`正文配图无法解析色彩：${src} (${error.message})`);
  }
  return {
    key,
    src: clean,
    file: source,
    package_file: packageRel,
    mime: MIME[ext] || "image/png",
    bytes,
    sha256,
    color,
  };
}


async function coverAssetRecord(src, noteDir, outDir) {
  const clean = safeLocalSrc(src);
  const source = resolve(noteDir, clean);
  if (!existsSync(source)) throw new Error(`封面图片不存在：${src}`);
  const inputBytes = statSync(source).size;
  if (!inputBytes) throw new Error(`封面图片为空：${src}`);
  let meta;
  try {
    meta = await sharp(source, { animated: false }).metadata();
  } catch (error) {
    throw new Error(`封面图片无法解析：${src} (${error.message})`);
  }
  // 公众号头条封面按 2.35:1 框取。统一输出 900×383 JPG：既避免后台手动裁切，
  // 也把常见 PNG 封面压到微信素材限制内；注意力策略尽量保留画面主体。
  const buffer = await sharp(source, { animated: false })
    .rotate()
    .resize({ width: 900, height: 383, fit: sharp.fit.cover, position: sharp.strategy.attention })
    .jpeg({ quality: 90, mozjpeg: true })
    .toBuffer();
  if (!buffer.length) throw new Error(`封面图片转换为空：${src}`);
  if (buffer.length > MAX_IMAGE_BYTES) throw new Error(`封面压缩后仍超过 4MB：${src} (${buffer.length} bytes)`);
  const outMeta = await sharp(buffer).metadata();
  assertCoverRatio(outMeta.width || 0, outMeta.height || 0, `封面 ${src}`);
  const color = await analyzeColorfulness(buffer);
  if (!color.colorful) {
    throw new Error(
      `封面色彩硬校验失败：${src} 裁切后彩色像素占比 ${(color.colorful_fraction * 100).toFixed(1)}%、` +
      `平均饱和度 ${(color.mean_saturation * 100).toFixed(1)}%，判定为无色彩黑白线稿/灰稿；` +
      `公众号封面必须为 21:9 彩色光影图，请更换彩色封面素材`
    );
  }
  const sha256 = createHash("sha256").update(buffer).digest("hex");
  const name = `00-${sha256.slice(0, 12)}-cover.jpg`;
  const packageRel = `assets/${name}`;
  writeFileSync(join(outDir, packageRel), buffer);
  return {
    key: "cover",
    src: clean,
    file: source,
    package_file: packageRel,
    mime: "image/jpeg",
    bytes: buffer.length,
    sha256,
    source_width: meta.width || 0,
    source_height: meta.height || 0,
    width: 900,
    height: 383,
    crop_ratio: "2.35:1",
    color,
  };
}

function rewritePreviewSrc(html, assets) {
  let out = html;
  for (const asset of assets) {
    out = out.split(`src="${asset.src}"`).join(`src="${asset.package_file}"`);
    out = out.split(`src='${asset.src}'`).join(`src='${asset.package_file}'`);
  }
  return out;
}

function validateHtml(html, markdown) {
  if (/<\s*style\b/i.test(html)) throw new Error("渲染结果仍含外部/嵌入式 <style> 标签");
  if (/!\[\[[\s\S]*?\]\]/.test(html) || /!\[\[[\s\S]*?\]\]/.test(markdown)) {
    throw new Error("仍存在未转换的 Obsidian ![[...]] 图片残留");
  }
  if (!/style=["']/i.test(html)) throw new Error("渲染结果没有内联 CSS style 属性");
}

export async function renderNote(inputPath, options = {}) {
  const notePath = resolve(inputPath);
  const outDir = resolve(options.out || "");
  if (!outDir || outDir === resolve(".")) throw new Error("必须提供独立 --out 输出目录");
  mkdirSync(join(outDir, "assets"), { recursive: true });

  const raw = readFileSync(notePath, "utf8");
  const { fm, body: rawBody } = parseFrontmatter(raw);
  let { body, title } = removeDuplicateH1(rawBody, fm.title || "");
  title = String(title || "").trim();
  if (!title) throw new Error("note.md 缺少 frontmatter title 或首个 H1 标题");
  if (chars(title) > 64) throw new Error(`公众号标题超过 64 字硬限制（当前 ${chars(title)} 字）：${title}`);

  const coverSrc = stripEmbedSyntax(fm.cover || "");
  if (!coverSrc) throw new Error("note.md frontmatter 缺少 cover；微信公众号草稿必须有封面");
  body = convertObsidianImages(body);
  if (options.footer && String(options.footer).trim()) {
    body = `${body.trim()}\n\n---\n\n> ${String(options.footer).trim()}\n`;
  }

  const themeCss = readFileSync(join(HERE, "theme.css"), "utf8");
  const html = await renderStyledContent(body, {
    themeCss,
    hlThemeId: "solarized-light",
    isMacStyle: false,
    isAddFootnote: false,
  });
  validateHtml(html, body);

  const noteDir = dirname(notePath);
  const cover = await coverAssetRecord(coverSrc, noteDir, outDir);
  const inlineSrcs = imageSources(html);
  const images = [];
  for (let i = 0; i < inlineSrcs.length; i++) {
    images.push(await assetRecord(inlineSrcs[i], noteDir, `img${i + 1}`, outDir, i + 1));
  }
  if (images.length && images.every((image) => !image.color?.colorful)) {
    throw new Error(
      `正文配图色彩硬校验失败：全部 ${images.length} 张配图均为无色彩黑白线稿/灰稿；` +
      `公众号配图须保持丰富色彩与光影层次，严禁整批无色彩黑白线稿`
    );
  }
  const assets = [cover, ...images];
  const digestSource = stripTags(html);
  const digest = String(options.digest || "").trim() || [...digestSource].slice(0, 120).join("");
  const payload = {
    schema: "yangmao.wechat_mp_article.v1",
    title,
    title_chars: chars(title),
    author: String(options.author || "羊毛团").slice(0, 64),
    digest,
    source_url: String(options.sourceUrl || options.source_url || ""),
    html,
    html_sha256: createHash("sha256").update(html).digest("hex"),
    cover,
    images,
    validation: {
      dry_run: Boolean(options.dryRun),
      inline_css: true,
      external_style_tag: false,
      obsidian_embed_residue: false,
      local_images: images.length,
      image_bytes_total: assets.reduce((n, a) => n + a.bytes, 0),
      max_image_bytes: MAX_IMAGE_BYTES,
      cover_ratio: "2.35:1",
      cover_ratio_ok: true,
      cover_color_ok: true,
      inline_color_ok: true,
    },
  };
  writeFileSync(join(outDir, "wechat-article.html"), html);
  writeFileSync(join(outDir, "wechat-preview.html"), `<!doctype html><meta charset="utf-8"><title>${title}</title>${rewritePreviewSrc(html, assets)}`);
  writeFileSync(join(outDir, "wechat-payload.json"), JSON.stringify(payload, null, 2));
  return payload;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  try {
    const payload = await renderNote(args.input, args);
    console.log(JSON.stringify({
      ok: true,
      dry_run: args.dryRun,
      title: payload.title,
      title_chars: payload.title_chars,
      inline_images: payload.images.length,
      cover_bytes: payload.cover.bytes,
      payload: join(args.out, "wechat-payload.json"),
      preview: join(args.out, "wechat-preview.html"),
    }, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }, null, 2));
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
