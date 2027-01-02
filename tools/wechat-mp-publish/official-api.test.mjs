import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { publishPayload, replaceLocalImages } from "./official-api.mjs";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64"
);

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function payloadFixture() {
  const dir = mkdtempSync(join(tmpdir(), "wx-official-test-"));
  const cover = join(dir, "cover.png");
  const inline = join(dir, "inline.png");
  writeFileSync(cover, PNG);
  writeFileSync(inline, PNG);
  return {
    schema: "yangmao.wechat_mp_article.v1",
    title: "官方 API mock 标题",
    author: "羊毛团",
    digest: "摘要",
    source_url: "https://x.com/ymtuanlive/status/1",
    html: '<section><p>正文</p><img src="images/inline.png" style="max-width:100%"></section>',
    cover: { file: cover, src: "images/cover.png" },
    images: [{ file: inline, src: "images/inline.png" }],
  };
}

function mockWechat({ failDraft = false } = {}) {
  const calls = [];
  const fetchImpl = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    if (url.includes("/token?")) return jsonResponse({ access_token: "TOKEN", expires_in: 7200 });
    if (url.includes("/material/add_material")) return jsonResponse({ media_id: "COVER_MEDIA", url: "https://mmbiz.example/cover" });
    if (url.includes("/media/uploadimg")) return jsonResponse({ url: "https://mmbiz.qpic.cn/inline.jpg" });
    if (url.includes("/draft/batchget")) return jsonResponse({ item: [] });
    if (url.includes("/draft/add")) {
      if (failDraft) return jsonResponse({ errcode: 45009, errmsg: "reach max api daily quota" });
      return jsonResponse({ media_id: "DRAFT_MEDIA" });
    }
    if (url.includes("/draft/update")) return jsonResponse({ errcode: 0, errmsg: "ok" });
    if (url.includes("/draft/get")) {
      return jsonResponse({
        news_item: [{
          title: "官方 API mock 标题",
          thumb_url: "https://mmbiz.qpic.cn/cover.jpg",
          content: '<section><p>正文</p><img src="https://mmbiz.qpic.cn/inline.jpg" style="max-width:100%"></section>',
        }],
      });
    }
    if (url.includes("/freepublish/submit")) return jsonResponse({ publish_id: "PUBLISH_ID" });
    if (url.includes("/freepublish/get")) return jsonResponse({ publish_id: "PUBLISH_ID", publish_status: 0 });
    throw new Error(`unexpected URL ${url}`);
  };
  return { calls, fetchImpl };
}

test("官方 OpenAPI 默认只新增草稿：token、封面、正文图、draft/add 顺序正确且不触碰 freepublish", async () => {
  const payload = payloadFixture();
  const mock = mockWechat();
  const result = await publishPayload({
    payload,
    appId: "APPID",
    appSecret: "SECRET",
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(result.ok, true);
  assert.equal(result.draft_media_id, "DRAFT_MEDIA");
  assert.equal(result.auto_publish, false);
  assert.equal(result.cover_media_id, "COVER_MEDIA");
  assert.deepEqual(result.inline_image_urls, ["https://mmbiz.qpic.cn/inline.jpg"]);
  assert.equal(mock.calls.length, 6);
  assert.equal(result.readback.found, true);
  assert.equal(result.readback.title_matches, true);
  assert.equal(result.readback.missing_images.length, 0);
  assert.match(mock.calls[0].url, /\/token\?grant_type=client_credential&appid=APPID&secret=SECRET/);
  assert.match(mock.calls[1].url, /material\/add_material\?access_token=TOKEN&type=image/);
  assert.match(mock.calls[2].url, /media\/uploadimg\?access_token=TOKEN/);
  assert.match(mock.calls[3].url, /draft\/batchget\?access_token=TOKEN/);
  assert.match(mock.calls[4].url, /draft\/add\?access_token=TOKEN/);
  assert.equal(mock.calls.some((c) => c.url.includes("freepublish")), false);
  const draftBody = JSON.parse(mock.calls[4].init.body);
  const article = draftBody.articles[0];
  assert.equal(article.title, payload.title);
  assert.equal(article.thumb_media_id, "COVER_MEDIA");
  assert.equal(article.content.includes("images/inline.png"), false);
  assert.equal(article.content.includes("https://mmbiz.qpic.cn/inline.jpg"), true);
  assert.equal(article.content_source_url, payload.source_url);
});

test("显式 autoPublish 才提交 freepublish/submit 并回查 publish_id", async () => {
  const payload = payloadFixture();
  const mock = mockWechat();
  const result = await publishPayload({
    payload,
    appId: "APPID",
    appSecret: "SECRET",
    autoPublish: true,
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(result.auto_publish, true);
  assert.equal(result.publish_id, "PUBLISH_ID");
  assert.equal(result.publish_status.publish_status, 0);
  const publishCall = mock.calls.find((c) => c.url.includes("freepublish/submit"));
  assert.ok(publishCall);
  assert.deepEqual(JSON.parse(publishCall.init.body), { media_id: "DRAFT_MEDIA" });
  const getCall = mock.calls.find((c) => c.url.includes("freepublish/get"));
  assert.deepEqual(JSON.parse(getCall.init.body), { publish_id: "PUBLISH_ID" });
});

test("已有 media_id 时走 draft/update 幂等更新，不再 draft/add 新建", async () => {
  const payload = payloadFixture();
  const mock = mockWechat();
  const result = await publishPayload({
    payload,
    appId: "APPID",
    appSecret: "SECRET",
    existingMediaId: "EXISTING_MEDIA",
    fetchImpl: mock.fetchImpl,
  });
  assert.equal(result.draft_operation, "update");
  assert.equal(result.draft_media_id, "EXISTING_MEDIA");
  assert.equal(mock.calls.some((c) => c.url.includes("draft/add")), false);
  const updateCall = mock.calls.find((c) => c.url.includes("draft/update"));
  assert.ok(updateCall);
  const body = JSON.parse(updateCall.init.body);
  assert.equal(body.media_id, "EXISTING_MEDIA");
  assert.equal(body.index, 0);
  assert.equal(body.articles.title, payload.title);
});


test("无本地 media_id 时先按标题回查草稿箱，命中则幂等更新而不是重复新增", async () => {
  const payload = payloadFixture();
  const mock = mockWechat();
  const baseFetch = mock.fetchImpl;
  const fetchImpl = async (url, init = {}) => {
    if (String(url).includes("/draft/batchget")) {
      mock.calls.push({ url: String(url), init });
      return jsonResponse({
        item: [{
          media_id: "RECOVERED_MEDIA",
          content: { news_item: [{ title: payload.title, content_source_url: payload.source_url }] },
        }],
      });
    }
    return baseFetch(url, init);
  };
  const result = await publishPayload({ payload, appId: "APPID", appSecret: "SECRET", fetchImpl });
  assert.equal(result.draft_operation, "update");
  assert.equal(result.draft_media_id, "RECOVERED_MEDIA");
  assert.equal(mock.calls.some((c) => c.url.includes("draft/add")), false);
  const updateCall = mock.calls.find((c) => c.url.includes("draft/update"));
  assert.equal(JSON.parse(updateCall.init.body).media_id, "RECOVERED_MEDIA");
});

test("投递包模式优先上传 package_file，封面使用裁切后的 JPG 而不是原始文件", async () => {
  const dir = mkdtempSync(join(tmpdir(), "wx-official-package-"));
  mkdirSync(join(dir, "assets"));
  writeFileSync(join(dir, "cover-original.gif"), PNG);
  writeFileSync(join(dir, "inline-original.png"), PNG);
  writeFileSync(join(dir, "assets", "cover-2x1.jpg"), PNG);
  writeFileSync(join(dir, "assets", "inline.jpg"), PNG);
  const payload = {
    schema: "yangmao.wechat_mp_article.v1",
    title: "官方 API mock 标题",
    html: '<p><img src="images/inline.png"></p>',
    cover: { file: join(dir, "cover-original.gif"), package_file: "assets/cover-2x1.jpg", src: "images/cover.gif" },
    images: [{ file: join(dir, "inline-original.png"), package_file: "assets/inline.jpg", src: "images/inline.png" }],
  };
  const mock = mockWechat();
  await publishPayload({ payload, appId: "APPID", appSecret: "SECRET", baseDir: dir, fetchImpl: mock.fetchImpl });
  const coverForm = mock.calls.find((c) => c.url.includes("material/add_material")).init.body;
  const inlineForm = mock.calls.find((c) => c.url.includes("media/uploadimg")).init.body;
  assert.equal(coverForm.get("media").name, "cover-2x1.jpg");
  assert.equal(inlineForm.get("media").name, "inline.jpg");
  assert.match(mock.calls.find((c) => c.url.includes("material/add_material")).url, /type=image/);
});

test("官方 errcode 非零即硬失败并保留微信错误码", async () => {
  const payload = payloadFixture();
  const mock = mockWechat({ failDraft: true });
  await assert.rejects(
    publishPayload({ payload, appId: "APPID", appSecret: "SECRET", fetchImpl: mock.fetchImpl }),
    /errcode=45009/
  );
});

test("replaceLocalImages 拒绝漏传或残留本地图片", async () => {
  const html = '<p><img src="images/a.png"><img src="https://cdn/x.png"></p>';
  assert.equal(
    replaceLocalImages(html, [["images/a.png", "https://cdn/a.png"]]),
    '<p><img src="https://cdn/a.png"><img src="https://cdn/x.png"></p>'
  );
  assert.throws(
    () => replaceLocalImages('<p><img src="images/a.png"><img src="images/b.png"></p>', [["images/a.png", "https://cdn/a.png"]]),
    /仍有未上传的本地图片/
  );
  assert.throws(
    () => replaceLocalImages('<p><img src="images/a.png"></p>', [["images/missing.png", "https://cdn/a.png"]]),
    /缺少待替换本地图片/
  );
});
