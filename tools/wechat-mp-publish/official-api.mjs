#!/usr/bin/env node
// 微信公众号官方 OpenAPI 兼容通道。默认只投递草稿箱；--auto-publish 必须显式传入才会提交 freepublish。
// 网络层可注入 fetchImpl，测试无需真实 AppSecret，也不触网。
import { readFileSync } from "node:fs";
import { basename, dirname, extname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const API = "https://api.weixin.qq.com/cgi-bin";

function usage() {
  console.error("用法: node tools/wechat-mp-publish/official-api.mjs --payload <wechat-payload.json> [--app-id id] [--app-secret secret] [--auto-publish]");
  process.exit(2);
}

function parseArgs(argv) {
  const opt = (name, dflt = "") => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : dflt;
  };
  return {
    payload: opt("--payload"),
    appId: opt("--app-id", process.env.WECHAT_MP_APP_ID || ""),
    appSecret: opt("--app-secret", process.env.WECHAT_MP_APP_SECRET || ""),
    existingMediaId: opt("--media-id", ""),
    autoPublish: argv.includes("--auto-publish"),
  };
}

function assertApiOk(body, label) {
  const errcode = Number(body?.errcode || 0);
  if (errcode) {
    throw new Error(`${label} 失败 errcode=${errcode} errmsg=${body.errmsg || "unknown"}`);
  }
  return body;
}

async function readJson(response, label) {
  const text = await response.text();
  if (!response.ok) throw new Error(`${label} HTTP ${response.status}: ${text.slice(0, 300)}`);
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(`${label} 返回非 JSON：${text.slice(0, 300)}`);
  }
}

async function getJson(fetchImpl, url, label) {
  return assertApiOk(await readJson(await fetchImpl(url), label), label);
}

async function postJson(fetchImpl, url, body, label) {
  const response = await fetchImpl(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return assertApiOk(await readJson(response, label), label);
}

function formForFile(file, field = "media") {
  const bytes = readFileSync(file);
  const form = new FormData();
  form.append(field, new Blob([bytes], { type: mimeFor(file) }), basename(file));
  return form;
}

function mimeFor(file) {
  const ext = extname(file).toLowerCase();
  return {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".gif": "image/gif",
  }[ext] || "application/octet-stream";
}

async function postFile(fetchImpl, url, file, label, field = "media") {
  const response = await fetchImpl(url, { method: "POST", body: formForFile(file, field) });
  return assertApiOk(await readJson(response, label), label);
}

export async function getAccessToken({ appId, appSecret, fetchImpl = fetch }) {
  if (!appId || !appSecret) throw new Error("缺少 WECHAT_MP_APP_ID / WECHAT_MP_APP_SECRET");
  const url = `${API}/token?grant_type=client_credential&appid=${encodeURIComponent(appId)}&secret=${encodeURIComponent(appSecret)}`;
  const body = await getJson(fetchImpl, url, "获取 access_token");
  if (!body.access_token) throw new Error("获取 access_token 响应缺少 access_token");
  return body.access_token;
}

export function replaceLocalImages(html, replacements) {
  let out = html;
  const missing = [];
  for (const [src, url] of replacements) {
    if (!out.includes(src)) missing.push(src);
    out = out.split(src).join(url);
  }
  if (missing.length) throw new Error(`正文 HTML 缺少待替换本地图片：${missing.join(", ")}`);
  const rest = [...out.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]);
  const local = rest.filter((src) => !/^https?:\/\//i.test(src));
  if (local.length) throw new Error(`正文 HTML 仍有未上传的本地图片：${local.join(", ")}`);
  return out;
}


async function findExistingDraft(fetchImpl, token, payload) {
  for (let offset = 0; offset < 100; offset += 20) {
    const batch = await postJson(
      fetchImpl,
      `${API}/draft/batchget?access_token=${encodeURIComponent(token)}`,
      { offset, count: 20, no_content: 0 },
      "查询既有公众号草稿防重"
    );
    const items = Array.isArray(batch?.item) ? batch.item : [];
    for (const item of items) {
      const mediaId = String(item?.media_id || "");
      const article = item?.content?.news_item?.[0] || item?.news_item?.[0] || {};
      if (!mediaId || article.title !== payload.title) continue;
      const source = String(article.content_source_url || "");
      if (source && payload.source_url && source !== payload.source_url) continue;
      return mediaId;
    }
    if (items.length < 20) break;
  }
  return "";
}

function assetPath(asset, baseDir = "") {
  if (baseDir && asset?.package_file) return resolve(baseDir, asset.package_file);
  return resolve(asset?.file || "");
}

export async function publishPayload({ payload, appId, appSecret, existingMediaId = "", autoPublish = false, fetchImpl = fetch, baseDir = "" }) {
  if (!payload || payload.schema !== "yangmao.wechat_mp_article.v1") {
    throw new Error("payload 不是 yangmao.wechat_mp_article.v1");
  }
  const token = await getAccessToken({ appId, appSecret, fetchImpl });
  const coverFile = assetPath(payload.cover, baseDir);
  const material = await postFile(
    fetchImpl,
    `${API}/material/add_material?access_token=${encodeURIComponent(token)}&type=image`,
    coverFile,
    "上传封面永久素材"
  );
  if (!material.media_id) throw new Error(`上传封面永久素材响应缺少 media_id：${JSON.stringify(material)}`);

  const replacements = [];
  for (const image of payload.images || []) {
    const uploaded = await postFile(
      fetchImpl,
      `${API}/media/uploadimg?access_token=${encodeURIComponent(token)}`,
      assetPath(image, baseDir),
      `上传正文图片 ${image.src}`
    );
    if (!uploaded.url) throw new Error(`上传正文图片响应缺少 url：${JSON.stringify(uploaded)}`);
    replacements.push([image.src, uploaded.url]);
  }
  const content = replaceLocalImages(payload.html, replacements);
  const article = {
    title: payload.title,
    thumb_media_id: material.media_id,
    author: payload.author || "",
    digest: payload.digest || "",
    show_cover_pic: 0,
    content,
    content_source_url: payload.source_url || "",
    need_open_comment: 0,
    only_fans_can_comment: 0,
  };
  let mediaId = String(existingMediaId || "").trim();
  if (!mediaId) {
    mediaId = await findExistingDraft(fetchImpl, token, payload);
  }
  let draftOperation = mediaId ? "update" : "add";
  if (mediaId) {
    await postJson(
      fetchImpl,
      `${API}/draft/update?access_token=${encodeURIComponent(token)}`,
      { media_id: mediaId, index: 0, articles: article },
      "更新公众号草稿"
    );
  } else {
    const draft = await postJson(
      fetchImpl,
      `${API}/draft/add?access_token=${encodeURIComponent(token)}`,
      { articles: [article] },
      "新增公众号草稿"
    );
    if (!draft.media_id) throw new Error(`新增公众号草稿响应缺少 media_id：${JSON.stringify(draft)}`);
    mediaId = draft.media_id;
  }

  const detail = await postJson(
    fetchImpl,
    `${API}/draft/get?access_token=${encodeURIComponent(token)}`,
    { media_id: mediaId },
    "回读公众号草稿"
  );
  const item = detail?.news_item?.[0] || detail?.item?.[0] || {};
  const readbackContent = String(item.content || "");
  const expectedImageUrls = replacements.map(([, url]) => url);
  const missingImages = expectedImageUrls.filter((url) => !readbackContent.includes(url));
  const readbackImageSrcs = [...readbackContent.matchAll(/<img\b[^>]*?\bsrc=["']([^"']+)["']/gi)].map((m) => m[1]);
  const readback = {
    found: Boolean(item && (item.title || item.content)),
    title: item.title || "",
    title_matches: item.title === payload.title,
    cover_present: Boolean(item.thumb_url || item.thumb_media_id),
    inline_images_found: expectedImageUrls.length - missingImages.length,
    inline_images_expected: expectedImageUrls.length,
    missing_images: missingImages,
    local_image_residue: readbackImageSrcs.filter((src) => !/^https?:\/\//i.test(src)),
  };

  const result = {
    ok: true,
    mode: "official_api",
    draft_operation: draftOperation,
    token_obtained: true,
    cover_media_id: material.media_id,
    inline_image_urls: expectedImageUrls,
    draft_media_id: mediaId,
    readback,
    auto_publish: false,
  };
  if (autoPublish) {
    const submitted = await postJson(
      fetchImpl,
      `${API}/freepublish/submit?access_token=${encodeURIComponent(token)}`,
      { media_id: mediaId },
      "提交公众号发布任务"
    );
    result.auto_publish = true;
    result.publish_id = submitted.publish_id;
    if (submitted.publish_id) {
      const status = await postJson(
        fetchImpl,
        `${API}/freepublish/get?access_token=${encodeURIComponent(token)}`,
        { publish_id: submitted.publish_id },
        "查询公众号发布任务"
      );
      result.publish_status = status;
    }
  }
  return result;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.payload) usage();
  try {
    const payloadPath = resolve(args.payload);
    const payload = JSON.parse(readFileSync(payloadPath, "utf8"));
    const result = await publishPayload({ ...args, payload, baseDir: dirname(payloadPath) });
    console.log(JSON.stringify(result, null, 2));
  } catch (error) {
    console.error(JSON.stringify({ ok: false, error: String(error?.message || error) }, null, 2));
    process.exit(1);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
