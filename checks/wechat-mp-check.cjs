#!/usr/bin/env node
/**
 * Behavior checks for browser-extension/wechat-mp.js (Issue #387).
 * The real network calls stay inside mp.weixin.qq.com page context; these checks
 * execute the same injected functions against mocked fetch responses.
 */
const assert = require("assert");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.resolve(__dirname, "..");
const extDir = path.join(ROOT, "browser-extension");
const source = fs.readFileSync(path.join(extDir, "wechat-mp.js"), "utf8");
const background = fs.readFileSync(path.join(extDir, "background.js"), "utf8");
const manifest = JSON.parse(fs.readFileSync(path.join(extDir, "manifest.json"), "utf8"));

assert(background.includes('importScripts("wechat-mp.js")'), "background must import wechat-mp.js");
assert(background.includes("YangmaoWechatMp.create"), "background must construct wechatMp transport");
assert(background.includes("wechatMp.poll()"), "background alarm must poll wechatMp");
assert(background.includes("wechat_mp:wechatMp.diagnostics?.()"), "background telemetry must expose wechat_mp diagnostics");
assert(manifest.host_permissions.includes("https://mp.weixin.qq.com/*"), "manifest missing explicit mp.weixin.qq.com host permission");

function loadModule(extra = {}) {
  const sandbox = {
    globalThis: null,
    console,
    setTimeout,
    clearTimeout,
    AbortSignal,
    URL,
    URLSearchParams,
    FormData,
    File,
    Blob,
    Uint8Array,
    Array,
    Object,
    String,
    Number,
    Boolean,
    RegExp,
    Error,
    Promise,
    JSON,
    Set,
    Map,
    Date,
    Math,
    atob,
    btoa,
    crypto,
    location: { href: "https://mp.weixin.qq.com/cgi-bin/home?t=home/index&token=123&lang=zh_CN" },
    ...extra,
  };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(source, sandbox);
  return sandbox.YangmaoWechatMp;
}

const mod = loadModule();
assert(mod, "YangmaoWechatMp must register on globalThis");

const editorUrl = mod.buildEditorContextUrl("TOKEN 123");
assert(editorUrl.includes("type=77"), "editor metadata probe uses the known type=77 editor context only for ticket extraction");
assert.strictEqual(new URL(editorUrl).searchParams.get("token"), "TOKEN 123", "editor URL carries encoded session token");

const draftUrl = mod.buildDraftUrl("100001", "TOKEN 123");
assert(draftUrl.includes("type=77"), "draft direct link must use the modern type=77 editor shell");
assert(draftUrl.includes("appmsgid=100001"), "draft direct link must carry appmsgid");
assert(draftUrl.includes("appmsg_edit"), "draft direct link must target the draft editor");

assert.strictEqual(
  mod.replaceImageSources('<img src="images/a.png"><img src="images/a.png"><img src="images/b.png">', [
    ["images/a.png", "https://mmbiz.qpic.cn/a"],
    ["images/b.png", "https://mmbiz.qpic.cn/b"],
  ]),
  '<img src="https://mmbiz.qpic.cn/a"><img src="https://mmbiz.qpic.cn/a"><img src="https://mmbiz.qpic.cn/b">',
  "every local image occurrence must be replaced before operate_appmsg"
);
assert.strictEqual(mod.bytesToBase64(new Uint8Array([104, 105])), "aGk=");

async function behavior() {
  {
    const calls = [];
    const m = loadModule({
      fetch: async (url, options) => {
        calls.push({ url, options });
        return {
          ok: true,
          text: async () => JSON.stringify({ ret: 0, appMsgId: 100001 }),
        };
      },
    });
    const out = await m._test.mpOperateDraftPage({
      token: "123",
      appmsgid: "100001",
      title: "标题",
      author: "羊毛团",
      digest: "摘要",
      html: '<section style="color:red"><img src="https://mmbiz.qpic.cn/a"></section>',
      source_url: "https://x.com/ymtuanlive/status/1",
      cover_file_id: "mp-file-1",
      cover_cdn_url: "https://mmbiz.qpic.cn/cover",
    });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.appmsgid, "100001");
    const url = new URL(calls[0].url);
    assert.strictEqual(url.searchParams.get("sub"), "update", "existing AppMsgId retry must use sub=update");
    assert.strictEqual(url.searchParams.get("type"), "77", "modern operate_appmsg article save must use type=77");
    const body = calls[0].options.body;
    assert(body.includes("AppMsgId=100001"), "idempotent retry must carry existing AppMsgId");
    assert(body.includes("isnew=0"), "modern editor save keeps isnew=0");
    assert(body.includes("fileid0=mp-file-1"), "cover MP file_id must be posted as fileid0");
    assert(!body.includes("thumb_media_id0="), "filetransfer file_id must not be mislabeled as official thumb_media_id");
    assert(body.includes("auto_gen_digest0=0"), "explicit digest must disable auto digest");
    assert(body.includes(encodeURIComponent("https://mmbiz.qpic.cn/cover")), "cover CDN urls must be posted for the modern editor");
  }

  {
    const payload = {
      app_msg_info: {
        item: [
          {
            app_id: 100001,
            multi_item: [{
              title: "标题",
              content: '<section><img src="https://mmbiz.qpic.cn/a"><img src="https://mmbiz.qpic.cn/b"></section>',
              source_url: "https://x.com/ymtuanlive/status/1",
              cdn_url: "https://mmbiz.qpic.cn/cover",
            }],
          },
        ],
      },
    };
    const urls = [];
    const m = loadModule({
      fetch: async (url) => {
        urls.push(url);
        return { ok: true, text: async () => JSON.stringify(payload) };
      },
    });
    const out = await m._test.mpReadbackPage({
      token: "123",
      appmsgid: "100001",
      title: "标题",
      source_url: "https://x.com/ymtuanlive/status/1",
      expected_cdn_urls: ["https://mmbiz.qpic.cn/a", "https://mmbiz.qpic.cn/b"],
    });
    assert.strictEqual(new URL(urls[0]).searchParams.get("action"), "list_card", "modern draft readback must prefer list_card");
    assert.strictEqual(out.found, true);
    assert.strictEqual(out.title_matches, true);
    assert.strictEqual(out.cover_present, true);
    assert.strictEqual(out.missing_images.length, 0);
    assert.strictEqual(out.local_image_residue.length, 0);
    assert.strictEqual(out.content_images, 2);
  }

  {
    const payload = {
      app_msg_info: {
        item: [{ app_id: 100001, multi_item: [{ title: "标题", content: '<img src="images/local.png">', source_url: "" }] }],
      },
    };
    const m = loadModule({
      fetch: async () => ({ ok: true, text: async () => JSON.stringify(payload) }),
    });
    const out = await m._test.mpReadbackPage({
      token: "123",
      appmsgid: "100001",
      title: "标题",
      source_url: "https://x.com/ymtuanlive/status/1",
      expected_cdn_urls: ["https://mmbiz.qpic.cn/a"],
    });
    assert.strictEqual(out.found, true);
    assert.strictEqual(JSON.stringify(out.missing_images), JSON.stringify(["https://mmbiz.qpic.cn/a"]));
    assert.strictEqual(JSON.stringify(out.local_image_residue), JSON.stringify(["images/local.png"]));
    assert.strictEqual(out.source_matches, true, "missing source_url in list response must not invalidate an exact id+title readback");
  }

  {
    const calls = [];
    const m = loadModule({
      fetch: async (url, options) => {
        calls.push({ url, options });
        return {
          ok: true,
          text: async () => JSON.stringify({ base_resp: { ret: 0 }, content: "media-id-1", cdn_url: "https://mmbiz.qpic.cn/cover" }),
        };
      },
    });
    const out = await m._test.mpUploadAssetPage({
      token: "123",
      user_name: "user",
      ticket: "ticket",
      mime: "image/png",
      name: "cover.png",
      base64: "aGk=",
    });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.file_id, "media-id-1");
    assert.strictEqual(out.cdn_url, "https://mmbiz.qpic.cn/cover");
    const url = new URL(calls[0].url);
    assert(/^\d{10}$/.test(url.searchParams.get("svr_time") || ""), "filetransfer svr_time must be Unix seconds, not milliseconds");
    assert(url.searchParams.get("seq"), "filetransfer must carry seq like the site client");
    assert(url.searchParams.get("t"), "filetransfer must carry cache-busting t like the site client");
    const form = calls[0].options.body;
    assert.strictEqual(form.get("name"), "cover.png");
    assert.strictEqual(form.get("type"), "image/png");
    assert.strictEqual(form.get("size"), "2");
    assert(form.get("id"), "filetransfer form carries upload id metadata");
    assert(form.get("lastModifiedDate"), "filetransfer form carries lastModifiedDate metadata");
  }
}

behavior().then(() => console.log("PASS wechat-mp behavior checks")).catch((err) => {
  console.error(err);
  process.exit(1);
});
