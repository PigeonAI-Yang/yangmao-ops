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

function assetRecord(src, noteDir, key, outDir, index) {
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
  return {
    key,
    src: clean,
    file: source,
    package_file: packageRel,
    mime: MIME[ext] || "image/png",
    bytes,
    sha256,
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
  const images = inlineSrcs.map((src, i) => assetRecord(src, noteDir, `img${i + 1}`, outDir, i + 1));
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
