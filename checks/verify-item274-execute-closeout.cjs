// item 274: drive production execute() through post-submit closeout with only
// external boundaries replaced. No browser, network, or workbench call leaves
// this process; every assertion is behavioral (finish receipt, tab close,
// ledger entry, navigation), not a source-string check.
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const nodeCrypto = require("crypto");

const root = path.resolve(__dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "browser-extension/manifest.json"), "utf8"));
const entry = manifest.background.service_worker;
const source = fs.readFileSync(path.join(root, "browser-extension", entry), "utf8");
const webcrypto = nodeCrypto.webcrypto;

const STATUS_ID = "2133118811200979417";
const STATUS = `https://x.com/ymtuanlive/status/${STATUS_ID}`;
const COMPOSE = "https://x.com/compose/post";
const HOME = "https://x.com/home";
const ACCOUNT = "@ymtuanlive";

const results = [];
const check = (name, ok, detail) => results.push({name, ok: Boolean(ok), detail});
const tick = async (ms = 0) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(cond, tries = 800) {
  for (let i = 0; i < tries; i++) {
    if (await cond()) return true;
    await tick(1);
  }
  return false;
}

function makeEvent() {
  const fns = new Set();
  return {
    addListener(fn) { fns.add(fn); },
    removeListener(fn) { fns.delete(fn); },
    hasListener(fn) { return fns.has(fn); },
    fire(...args) { for (const fn of [...fns]) fn(...args); },
  };
}

function storageApi(store) {
  return {
    async get(key) {
      if (key == null) return {...store};
      if (Array.isArray(key)) {
        const out = {};
        for (const k of key) if (k in store) out[k] = store[k];
        return out;
      }
      return key in store ? {[key]: store[key]} : {};
    },
    async set(obj) { Object.assign(store, obj || {}); },
    async remove(keys) {
      for (const k of Array.isArray(keys) ? keys : [keys]) delete store[k];
    },
  };
}

function sha256Hex(bytes) {
  return nodeCrypto.createHash("sha256").update(bytes).digest("hex");
}

function md5Hex(bytes) {
  return nodeCrypto.createHash("md5").update(bytes).digest("hex");
}

function singleImage() {
  const bytes = Buffer.from("item274-single-image-finality");
  return {bytes, mime: "image/png", href: "/api/days/2026-12-16/media/single/" + sha256Hex(bytes), id: sha256Hex(bytes)};
}

function orderedImages() {
  return [
    {bytes: Buffer.from("item274-ordered-image-1"), mime: "image/png", href: "/api/days/2026-12-16/media/ordered-a/" + sha256Hex(Buffer.from("item274-ordered-image-1"))},
    {bytes: Buffer.from("item274-ordered-image-2"), mime: "image/png", href: "/api/days/2026-12-16/media/ordered-b/" + sha256Hex(Buffer.from("item274-ordered-image-2"))},
  ].map(im => ({...im, id: sha256Hex(im.bytes)}));
}

function makeJob(opts) {
  const pkg = {body: opts.body || "sample"};
  if (opts.ordered) {
    pkg.schema = "x_short_media_v2";
    pkg.images = opts.images.map((im, i) => ({position: i + 1, href: im.href, id: im.id, mime: im.mime}));
  }
  if (opts.media) {
    pkg.media = {id: opts.media.id, mime: opts.media.mime, href: opts.media.href};
  }
  const job = {
    id: opts.jobId || 274,
    lease: "lease-" + (opts.jobId || 274),
    purpose: opts.purpose || "publish",
    deadline: opts.deadline || "2026-12-16T09:00:00Z",
    readback_deadline: opts.readbackDeadline || "2026-12-16T10:00:00Z",
    browser: {
      origin: "https://x.com",
      start_url: HOME,
      compose_path: "/compose/post",
      account: ACCOUNT,
      mode: opts.purpose === "reconcile" ? "reconcile" : "compose",
    },
    package: pkg,
  };
  if (opts.permalink) job.permalink = opts.permalink;
  if (opts.intentAt) job.intent_at = opts.intentAt;
  if (opts.latestPublicationAt) job.latest_publication_at = opts.latestPublicationAt;
  if (opts.reuse_tab) job.reuse_tab = opts.reuse_tab;
  return job;
}

function addGraphql(state, {requestId, url, status = 200, body}) {
  state.networkBodies[requestId] = body;
  state.networkQueue.push(
    {method: "Network.requestWillBeSent", params: {requestId, request: {url, postData: "{}"}, type: "XHR", wallTime: state.now / 1000}},
    {method: "Network.responseReceived", params: {requestId, response: {url, status}}},
    {method: "Network.loadingFinished", params: {requestId, encodedDataLength: body.length}},
  );
}

function addUploadEvent(state, {requestId, url, status = 200, body = "{}", postData = ""}) {
  state.networkBodies[requestId] = body;
  state.networkQueue.push(
    {method: "Network.requestWillBeSent", params: {requestId, request: {url, postData}, type: "XHR", wallTime: state.now / 1000}},
    {method: "Network.responseReceived", params: {requestId, response: {url, status}}},
    {method: "Network.loadingFinished", params: {requestId, encodedDataLength: body.length}},
  );
}

function addUploadChain(state, image, mediaId, {finalize = true, processingBody = "{}"} = {}) {
  const base = "https://upload.x.com/i/media/upload.json";
  addUploadEvent(state, {
    requestId: "up-init-" + mediaId,
    url: base + "?command=INIT&total_bytes=" + image.bytes.length + "&media_type=" + encodeURIComponent(image.mime),
    body: JSON.stringify({media_id_string: mediaId}),
  });
  if (finalize) {
    addUploadEvent(state, {
      requestId: "up-finalize-" + mediaId,
      url: base + "?command=FINALIZE&media_id=" + mediaId + "&original_md5=" + md5Hex(image.bytes),
      body: processingBody,
    });
  }
}

function tweetCreateBody(restId) {
  const result = {
    rest_id: restId,
    legacy: {id_str: restId},
    edit_control: {edit_tweet_ids: [restId]},
  };
  return JSON.stringify({data: {create_tweet: {tweet_results: {result}}}});
}

function tweetDetailBody(statusId, media) {
  const result = {
    rest_id: statusId,
    legacy: {id_str: statusId},
    extended_entities: {media: media.map(m => ({
      id_str: m.id_str,
      media_url_https: `https://pbs.twimg.com/media/${m.media_key}/x.jpg`,
    }))},
  };
  return JSON.stringify({data: {tweet_result: {result}}});
}

function setupNetwork(state, opts) {
  if (opts.media && opts.uploadFinalized) addUploadChain(state, opts.media, "901234567890123456");
  if (opts.media && opts.uploadInitOnly) addUploadChain(state, opts.media, "901234567890123456", {finalize: false});
  if (opts.ordered && (opts.uploadFinalized || opts.uploadInitOnly)) {
    opts.images.forEach((im, i) => addUploadChain(state, im, "90223456789012345" + i,
      {finalize: opts.uploadFinalized === true}));
  }
  if (opts.mutationDirect) {
    addGraphql(state, {
      requestId: "req-create-direct",
      url: "https://x.com/i/api/graphql/AAAAAAAA/CreateTweet?variables=%7B%7D",
      body: tweetCreateBody(STATUS_ID),
    });
  }
  if (opts.mutationConflict) {
    const ids = opts.conflictIds || ["2133118811200979418", "2133118811200979419"];
    ids.forEach((id, i) => addGraphql(state, {
      requestId: "req-create-conflict-" + i,
      url: "https://x.com/i/api/graphql/AAAAAAAA/CreateTweet?variables=%7B%7D",
      body: tweetCreateBody(id),
    }));
  }
  if (opts.tweetDetail) {
    addGraphql(state, {
      requestId: "req-tweet-detail",
      url: "https://x.com/i/api/graphql/BBBBBBBB/TweetDetail?variables=%7B%7D",
      body: tweetDetailBody(STATUS_ID, opts.tweetDetail.media || [
        {id_str: "1111111111", media_key: "TWEETKEY1"},
        {id_str: "2222222222", media_key: "TWEETKEY2"},
      ]),
    });
  }
}

function fakeFetch(state, url, init) {
  let body = {};
  try { body = JSON.parse(init?.body || "{}"); } catch {}
  if (body.action === "telemetry" || body.action === "next") {
    return Promise.resolve({ok: true, status: 200, json: async () => ({}), text: async () => "{}"});
  }
  state.externalWrites++;
  return Promise.reject(new Error("external fetch blocked: " + String(url)));
}

function shortFailureState(opts, url, possiblyDirty, account) {
  if (opts.shortState) return opts.shortState;
  const handle = String(account || ACCOUNT).replace(/^@/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (handle && new RegExp("^https://x\\.com/" + handle + "/?$").test(url)) return "empty";
  if (possiblyDirty) return "uncertain";
  if (/^https:\/\/x\.com\/(?:home|compose\/post)$/.test(url)) return "empty";
  return "uncertain";
}

function composerResult(state, opts, tabId, input) {
  const doc = state.docByTab.get(tabId) || `doc-${tabId}`;
  const ordered = Array.isArray(input?.orderedSha);
  const single = Boolean(input?.media);
  const tiles = ordered ? (opts.orderedTiles || [
    {key: "tile-1", src: "blob:item274-1", loaded: true, sha: "sha-1", img_complete: true, img_nw: 100, img_nh: 100, src_kind: "blob", media_id: null, aspect: 1},
    {key: "tile-2", src: "blob:item274-2", loaded: true, sha: "sha-2", img_complete: true, img_nw: 100, img_nh: 100, src_kind: "blob", media_id: null, aspect: 1},
  ]) : null;
  const singleCount = opts.composerImageCount ?? (single ? 1 : 0);
  const singleLoaded = opts.composerImageLoaded ?? single;
  const orderedCount = ordered ? tiles.length : 0;
  const imageCount = ordered ? orderedCount : singleCount;
  const imageLoaded = ordered ? tiles.every(t => t.loaded) : Boolean(single && singleLoaded);
  const legacyReady = opts.composerLegacyReady ?? true;
  return {
    account: input?.account,
    body: input?.body,
    ready: legacyReady,
    textMatches: true,
    editor: true,
    documentId: doc,
    previewSrc: single ? "blob:item274-single" : null,
    attachmentCount: imageCount,
    image_count: imageCount,
    image_loaded: imageLoaded,
    imageReady: single ? imageLoaded : false,
    uploadedSha: single ? input.media.sha : null,
    imageWidth: single ? input.media.width : null,
    imageHeight: single ? input.media.height : null,
    uploadError: false,
    diagnostics: {mount_signature: "stable", location_href: COMPOSE},
    ...(ordered ? {orderedTiles: tiles, orderedDiag: {containers: 1, tileImages: tiles.length, inputFiles: [tiles.length], inputCount: 1, alertText: ""}} : {}),
  };
}

function uploadResult(input) {
  if (Array.isArray(input?.orderedMedia)) {
    return {
      imageSent: true,
      bound_files: input.orderedMedia.map((m, i) => ({position: i + 1, sha256: m.sha})),
      injected_files: {count: input.orderedMedia.length, retained_count: input.orderedMedia.length, retained: []},
    };
  }
  return {imageSent: true};
}

function publicResult(state, opts, tabId, input) {
  if (opts.timeoutAdvance && !state.timeoutAdvanced) {
    state.now += opts.timeoutAdvance;
    state.timeoutAdvanced = true;
  }
  state.docByTab.set(tabId, "doc-status");
  const orderedCount = Array.isArray(input?.orderedSha) ? input.orderedSha.length : 0;
  const result = {
    media_verified: true,
    author: "ymtuanlive",
    permalink: input?.permalink,
    posted_at: "2026-12-16T08:02:00Z",
    text: input?.body || "sample",
    image_count: opts.publicImageCount ?? orderedCount,
    image_loaded: false,
    documentId: "doc-status",
  };
  if (opts.mediaItems || orderedCount) {
    result.media_items = opts.mediaItems || Array.from({length: orderedCount}, (_, i) => ({
      position: i + 1, loaded: true, media_id: "dom-" + (i + 1), media_key: "DOMKEY" + (i + 1),
    }));
  }
  if (opts.publicOverride) Object.assign(result, opts.publicOverride(input) || {});
  if (opts.userNavigateAfterPublic) {
    const tab = state.tabs.get(tabId);
    if (tab) tab.url = HOME;
  }
  return result;
}

const INSPECT_PHASES = new Set([
  "identity", "open_native", "composer", "prepare_text", "upload", "act", "hint",
  "public", "published_profile", "published_profile_scroll",
  "delete_open", "delete_pick", "delete_confirm", "delete_verify",
  "read_text", "restore_focus", "restore_empty_focus", "paste_mention_break",
  "observe_prepared", "rebind_prepared", "bind_composer_document", "diagnose",
]);

async function fakeExecuteScript(state, opts, req) {
  const target = req?.target || {};
  const func = req?.func;
  const args = req?.args || [];
  const tabId = target.tabId;
  const tab = state.tabs.get(tabId);
  const docId = target.documentIds?.[0] || state.docByTab.get(tabId) || `doc-${tabId}`;
  const entry = result => [{frameId: 0, documentId: docId, result}];
  const src = func ? String(func).replace(/\s+/g, "") : "";
  const phase = args[0];

  if (src.includes("hrefMatches")) {
    return entry({hrefMatches: Boolean(tab && tab.url === args[0]), ready: "complete"});
  }
  if (src.includes("possiblyDirty")) {
    return entry(shortFailureState(opts, args[0], args[1], args[2]));
  }
  if (src.includes("has_draft")) {
    return entry(opts.editorStateResult || "clean");
  }
  if (args.length === 1 && typeof args[0] === "string" && src.includes("location.href===url")) {
    return entry(Boolean(tab && (tab.url === args[0] || tab.pendingUrl === args[0])));
  }
  if (args.length === 0 && src.includes("document.readyState")) {
    return entry("complete");
  }
  if (typeof phase === "string" && INSPECT_PHASES.has(phase)) {
    switch (phase) {
      case "identity":
        return entry({proofReady: true});
      case "open_native": {
        const t = state.tabs.get(tabId);
        if (t) { t.url = COMPOSE; t.pendingUrl = null; }
        state.docByTab.set(tabId, "doc-compose");
        state.editorText = "";
        return entry({opened: true, documentId: "doc-compose"});
      }
      case "composer":
        return entry(composerResult(state, opts, tabId, args[1]));
      case "prepare_text":
        state.editorText = "";
        return entry({focused: true, documentId: state.docByTab.get(tabId) || docId, composerSurface: "dialog"});
      case "upload":
        return entry(uploadResult(args[1]));
      case "act":
        return entry({clicked: true});
      case "hint":
        return entry({permalink: opts.hintPermalink === undefined ? STATUS : opts.hintPermalink});
      case "public":
        return entry(publicResult(state, opts, tabId, args[1]));
      case "published_profile":
        return entry({candidate_url: opts.profileCandidate || null,
          scan: opts.profileCandidate ? [{via: "body"}] : [],
          articles_seen: opts.profileCandidate ? 1 : 0,
          reason: "profile_post_not_verified", oldest: null});
      case "published_profile_scroll":
        return entry({moved: false});
      case "delete_open":
        return entry({delete_open_clicked: true});
      case "delete_pick":
        return entry({delete_pick_clicked: true});
      case "delete_confirm":
        return entry({delete_confirm_clicked: true});
      case "delete_verify":
        return entry({deleted: opts.deleteVerified !== false});
      case "read_text":
      case "restore_focus":
      case "restore_empty_focus":
        return entry({editor: true, focused: true, text: state.editorText});
      case "paste_mention_break":
        return entry({dispatched: true});
      case "observe_prepared":
        return entry({reason: "prepared_image_observed", previewSrc: null});
      case "rebind_prepared":
        return entry({removedRequested: true});
      case "bind_composer_document":
        return entry({rebound: true});
      default:
        return entry({reason: "not_observed"});
    }
  }
  return entry({reason: "not_observed"});
}

async function debuggerSend(state, target, method, params) {
  if (method === "Network.enable") {
    state.captureTabId = target?.tabId;
    setTimeout(() => {
      for (const item of state.networkQueue) {
        state.debuggerEvent.fire({tabId: state.captureTabId}, item.method, item.params);
      }
    }, 0);
    return {};
  }
  if (method === "Network.getResponseBody") {
    return {body: state.networkBodies[params?.requestId] ?? "", base64Encoded: false};
  }
  if (method === "Input.dispatchKeyEvent") {
    if (params?.type === "keyDown" && typeof params?.text === "string") {
      state.editorText += params.text === "\r" ? "\n" : params.text;
    }
    return {};
  }
  if (method === "Input.insertText") {
    state.editorText += params?.text || "";
    return {};
  }
  return {};
}

function makeChrome(state, opts) {
  const tabsEvents = {onUpdated: makeEvent(), onDetached: makeEvent(), onActivated: makeEvent(), onRemoved: makeEvent(), onCreated: makeEvent()};
  const windowsEvents = {onFocusChanged: makeEvent(), onCreated: makeEvent(), onRemoved: makeEvent()};
  const runtimeEvents = {onMessage: makeEvent(), onInstalled: makeEvent(), onStartup: makeEvent()};
  const webRequestEvents = {onBeforeRequest: makeEvent(), onHeadersReceived: makeEvent(), onErrorOccurred: makeEvent(), onCompleted: makeEvent(), onSendHeaders: makeEvent()};
  state.debuggerEvent = makeEvent();
  const chrome = {
    runtime: {
      id: "item274-execute-test",
      lastError: null,
      getManifest: () => manifest,
      getURL: p => "chrome-extension://item274-test/" + String(p || "").replace(/^\//, ""),
      onMessage: runtimeEvents.onMessage,
      onInstalled: runtimeEvents.onInstalled,
      onStartup: runtimeEvents.onStartup,
      sendMessage: async () => ({}),
    },
    storage: {local: storageApi(state.localStore), session: storageApi(state.sessionStore)},
    tabs: {
      get: async id => {
        const t = state.tabs.get(id);
        if (!t) throw Error(`No tab with id: ${id}`);
        return {...t};
      },
      query: async q => {
        const all = [...state.tabs.values()].map(t => ({...t}));
        if (!q) return all;
        if (Number.isSafeInteger(q.windowId)) return all.filter(t => t.windowId === q.windowId);
        return all;
      },
      create: async o => {
        const id = ++state.nextTabId;
        const t = {id, windowId: o?.windowId ?? 1, url: o?.url || "about:blank", pendingUrl: null, active: o?.active !== false, status: "complete", incognito: false, pinned: false, groupId: -1};
        state.tabCreates.push({...o, id});
        state.tabs.set(id, t);
        return {...t};
      },
      update: async (id, u) => {
        const t = state.tabs.get(id);
        if (!t) throw Error(`No tab with id: ${id}`);
        if (typeof u?.url === "string") {
          if (!(opts.stallProfileNavigation && u.url === "https://x.com/ymtuanlive")) {
            t.url = u.url;
            t.pendingUrl = null;
            state.navigations.push({tabId: id, url: u.url});
          }
        }
        if (typeof u?.active === "boolean") t.active = u.active;
        return {...t};
      },
      reload: async id => {
        const t = state.tabs.get(id);
        if (!t) throw Error(`No tab with id: ${id}`);
        t.status = "complete";
        return {...t};
      },
      remove: id => {
        const t = state.tabs.get(id);
        if (!t) throw Error(`No tab with id: ${id}`);
        state.tabs.delete(id);
        state.closes.push(id);
      },
      sendMessage: async () => ({ok: true}),
      ...tabsEvents,
    },
    windows: {
      getLastFocused: async () => ({...state.window1}),
      getAll: async () => [{...state.window1}, ...[...state.extraWindows.values()].map(w => ({...w}))],
      get: async id => {
        if (id === state.window1.id) return {...state.window1};
        const win = state.extraWindows.get(id);
        if (win) return {...win};
        throw Error(`No window with id: ${id}`);
      },
      create: async o => {
        const windowId = ++state.nextWindowId;
        const tabId = ++state.nextTabId;
        const tab = {id: tabId, windowId, url: o?.url || "about:blank", pendingUrl: null,
          active: true, status: "complete", incognito: false, pinned: false, groupId: -1};
        const win = {id: windowId, focused: o?.focused !== false, incognito: false,
          type: o?.type || "normal", state: o?.state || "normal"};
        state.windowCreates.push({...o, id: windowId, tabId, tabActive: tab.active});
        state.extraWindows.set(windowId, win);
        state.tabs.set(tabId, tab);
        return {...win, tabs: [{...tab}]};
      },
      ...windowsEvents,
    },
    scripting: {executeScript: req => fakeExecuteScript(state, opts, req)},
    debugger: {
      onEvent: state.debuggerEvent,
      attach: async () => { state.debuggerAttached = (state.debuggerAttached || 0) + 1; },
      detach: async () => { state.debuggerAttached = Math.max(0, (state.debuggerAttached || 0) - 1); },
      sendCommand: (target, method, params) => debuggerSend(state, target, method, params),
    },
    webRequest: webRequestEvents,
    alarms: {create: name => { state.alarms.push(name); }, get: async () => null, clear: async () => {}, onAlarm: makeEvent()},
    permissions: {contains: async () => false, request: async () => false},
    system: {display: {getInfo: async () => [{width: 1920, height: 1080, devicePixelRatio: 1, workArea: {left: 0, top: 0, width: 1920, height: 1040}}]}},
  };
  return new Proxy(chrome, {
    get(target, key) {
      if (key in target) return target[key];
      if (String(key).startsWith("on")) return makeEvent();
      if (key === "get") return async () => ({});
      if (key === "getAll") return async () => ({});
      if (key === "set") return async () => {};
      return async () => undefined;
    },
  });
}

function fakeDirect(state, opts, body) {
  if (body?.action === "claim" || body?.action === "reconcile") return {job: state.job};
  if (body?.action === "media") {
    state.mediaCalls.push(body.path);
    const hit = state.mediaByPath[body.path];
    if (!hit) throw Error("unexpected media path " + body.path);
    return hit;
  }
  if (body?.action === "intent") {
    state.intentCalls.push(body);
    return opts.intentResponse || {recorded: true, id: state.job.id, intent_at: opts.intentAt || "2026-12-16T08:01:00Z"};
  }
  if (body?.action === "bind_tab") return {ok: true};
  if (body?.action === "finish") {
    state.finishCalls.push({state: body.state, receipt: body.receipt, id: body.id});
    if (opts.deferFinish) {
      let resolve;
      const pending = new Promise(r => { resolve = r; });
      state.finishResolvers.push(() => resolve(opts.finishReceipt || {
        id: state.job.id,
        recorded: opts.recorded !== false,
        state: body.state,
      }));
      return pending;
    }
    return opts.finishReceipt || {id: state.job.id, recorded: opts.recorded !== false, state: body.state};
  }
  if (body?.action === "telemetry" || body?.action === "next") return {};
  return {};
}

function harness(opts = {}) {
  const state = {
    now: Date.parse(opts.now || "2026-12-16T08:00:00Z"),
    tabs: new Map(),
    docByTab: new Map(),
    closes: [],
    navigations: [],
    finishCalls: [],
    finishResolvers: [],
    mediaCalls: [],
    intentCalls: [],
    mediaByPath: {},
    editorText: "",
    networkBodies: {},
    networkQueue: [],
    localStore: {},
    sessionStore: {},
    alarms: [],
    nextTabId: 54,
    nextWindowId: 100,
    tabCreates: [],
    windowCreates: [],
    extraWindows: new Map(),
    window1: {id: 1, focused: true, incognito: false, type: "normal"},
    captureTabId: null,
    timeoutAdvanced: false,
    externalWrites: 0,
  };
  if (opts.ordered) {
    opts.images = orderedImages();
    for (const im of opts.images) state.mediaByPath[im.href] = {base64: im.bytes.toString("base64"), mime: im.mime};
  }
  if (opts.media) {
    state.mediaByPath[opts.media.href] = {base64: opts.media.bytes.toString("base64"), mime: opts.media.mime};
  }
  state.job = makeJob(opts);
  setupNetwork(state, opts);
  const chrome = makeChrome(state, opts);

  class FakeDate extends Date {
    constructor(...args) { super(...(args.length ? args : [state.now])); }
    static now() { return state.now; }
  }
  class FakeBlob {
    constructor(parts = [], options = {}) { this.parts = parts; this.type = options.type || ""; }
  }
  class FakeFile extends FakeBlob {
    constructor(parts, name, options = {}) { super(parts, options); this.name = name; this.lastModified = state.now; }
  }

  const sandbox = {
    chrome,
    console: {log() {}, warn() {}, error() {}},
    JSON, Math, Object, String, Number, Boolean, Array, Error, RegExp, Promise, Map, Set,
    Date: FakeDate,
    structuredClone,
    queueMicrotask,
    setTimeout: (fn, ms) => setTimeout(fn, 0),
    clearTimeout,
    setInterval: () => 0,
    clearInterval: () => {},
    TextEncoder, TextDecoder, URL, URLSearchParams,
    Blob: FakeBlob,
    File: FakeFile,
    createImageBitmap: async () => ({width: 100, height: 100, close() {}}),
    crypto: webcrypto,
    CryptoKey: class {},
    Node: {ELEMENT_NODE: 1, TEXT_NODE: 3, COMMENT_NODE: 8},
    HTMLAnchorElement: class {},
    HTMLButtonElement: class {},
    navigator: {userAgent: "Chrome/130 item274-execute-offline"},
    btoa: s => Buffer.from(s, "binary").toString("base64"),
    atob: s => Buffer.from(s, "base64").toString("binary"),
    fetch: (url, init) => fakeFetch(state, url, init),
    AbortSignal: {timeout: () => ({aborted: false})},
    performance: {now: () => state.now, getEntriesByType: () => []},
    self: null,
  };
  sandbox.globalThis = sandbox;
  sandbox.self = sandbox;
  sandbox.importScripts = (...names) => {
    for (const name of names) {
      const file = path.join(root, "browser-extension", name);
      if (!fs.existsSync(file)) continue;
      vm.runInContext(fs.readFileSync(file, "utf8"), sandbox, {filename: file});
    }
  };
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox, {filename: entry});
  // directCall is a service-worker function declaration: assigning after load
  // replaces the binding execute() resolves at call time. No source hook.
  sandbox.directCall = body => fakeDirect(state, opts, body);
  vm.runInContext(`jobsTrack(${state.job.id})`, sandbox);
  const execute = vm.runInContext("execute", sandbox);
  if (typeof execute !== "function") throw Error("production execute not loaded");
  return {sandbox, execute, state, job: state.job};
}

function ledgerHas(state, tabId) {
  return Boolean(state.localStore.ym_tab_ledger && state.localStore.ym_tab_ledger[String(tabId)]);
}
function finishSummary(state) {
  return state.finishCalls.map(f => ({state: f.state, reason: f.receipt?.reason || null, stage: f.receipt?.stage || null}));
}

async function run() {
  {
    const h = harness({deferFinish: true});
    const pending = h.execute({id: h.job.id}, null);
    const reached = await waitFor(() => h.state.finishCalls.length === 1);
    check("delayed finish reaches one finish before receipt", reached && h.state.finishCalls.length === 1,
      JSON.stringify({finish: finishSummary(h.state), closes: h.state.closes}));
    check("no close before durable receipt", h.state.closes.length === 0 &&
      ledgerHas(h.state, 55) && h.state.localStore.ym_tab_ledger["55"]?.retention === "in_progress",
      JSON.stringify({closes: h.state.closes, retention: h.state.localStore.ym_tab_ledger?.["55"]?.retention}));
    h.state.finishResolvers[0]();
    const result = await pending;
    check("recorded confirmed closes owned tab once", result && result.id === h.job.id && result.recorded === true &&
      result.state === "confirmed" && h.state.closes.length === 1 && h.state.closes[0] === 55 &&
      !ledgerHas(h.state, 55),
      JSON.stringify({result, closes: h.state.closes, ledger: h.state.localStore.ym_tab_ledger, finish: finishSummary(h.state)}));
    check("confirmed path keeps single finish", h.state.finishCalls.length === 1, finishSummary(h.state));
  }
  {
    const h = harness({recorded: false});
    const result = await h.execute({id: h.job.id}, null);
    check("unrecorded finish closes and logs without resubmission", result && result.recorded === false &&
      h.state.closes.length === 1 && !ledgerHas(h.state, 55) && h.state.finishCalls.length===1 &&
      h.state.localStore.ym_tab_cleanup_receipts[0].key===String(h.job.id),
      JSON.stringify({result, closes: h.state.closes, ledger: h.state.localStore.ym_tab_ledger}));
  }
  {
    const h = harness({userNavigateAfterPublic: true});
    const result = await h.execute({id: h.job.id}, null);
    check("user-navigated page retained after recorded finish", result && result.recorded === true &&
      h.state.closes.length === 0 && h.state.tabs.has(55),
      JSON.stringify({result, closes: h.state.closes, url: h.state.tabs.get(55)?.url}));
  }
  {
    const h = harness({editorStateResult: "has_draft"});
    const result = await h.execute({id: h.job.id}, null);
    check("draft page is closed after recorded finish", result && result.recorded === true &&
      h.state.closes.length === 1 && !h.state.tabs.has(55),
      JSON.stringify({result, closes: h.state.closes}));
  }
  {
    const h = harness({
      ordered: true,
      uploadFinalized: true,
      tweetDetail: {media: [
        {id_str: "1111111111", media_key: "TWEETKEY1"},
        {id_str: "2222222222", media_key: "TWEETKEY2"},
      ]},
      mediaItems: [
        {position: 1, loaded: true, media_id: "dom-1", media_key: "DOMKEY1"},
        {position: 2, loaded: true, media_id: "dom-2", media_key: "DOMKEY2"},
      ],
      deleteVerified: true,
    });
    const result = await h.execute({id: h.job.id}, null);
    check("ordered wrong media keeps deletion result and closes", h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].state !== "confirmed" && h.state.finishCalls[0].state === "published_deleted" &&
      h.state.closes.length === 1,
      JSON.stringify({result, finish: finishSummary(h.state), closes: h.state.closes,
        receipt: h.state.finishCalls[0]?.receipt?.deletion || null}));
  }
  {
    const h = harness({mutationConflict: true, hintPermalink: null});
    const result = await h.execute({id: h.job.id}, null);
    check("mutation conflict finishes unknown before navigation", h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].state === "unknown" &&
      h.state.finishCalls[0].receipt?.reason === "mutation_evidence_conflict" &&
      !h.state.navigations.some(n => n.url === STATUS) && h.state.closes.length === 1,
      JSON.stringify({result, finish: finishSummary(h.state), navigations: h.state.navigations, closes: h.state.closes}));
  }
  {
    const h = harness({mutationDirect: true, hintPermalink: null});
    const result = await h.execute({id: h.job.id}, null);
    check("direct read id navigates status and confirms once", result && result.state === "confirmed" &&
      result.recorded === true && h.state.navigations.some(n => n.url === STATUS) &&
      h.state.closes.length === 1 && h.state.closes[0] === 55 && h.state.finishCalls.length === 1,
      JSON.stringify({result, navigations: h.state.navigations, closes: h.state.closes, finish: finishSummary(h.state)}));
  }
  {
    const h = harness({deadline: "2026-12-16T08:00:10Z", timeoutAdvance: 20000,
      publicOverride: () => ({media_verified: false, reason: "post_not_ready"})});
    const result = await h.execute({id: h.job.id}, null);
    check("expired window discards late read and finishes unknown once", h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].state === "unknown" &&
      h.state.finishCalls[0].receipt?.reason === "execution_window_elapsed" &&
      h.state.closes.length === 1 && (!result || result.state === "unknown"),
      JSON.stringify({result, finish: finishSummary(h.state), closes: h.state.closes}));
  }
  {
    const h = harness({purpose: "reconcile", profileCandidate: STATUS,
      intentAt: "2026-12-16T08:01:00Z", latestPublicationAt: "2026-12-16T08:03:00Z"});
    const result = await h.execute({id: h.job.id}, null, false,
      {id: 913, lease: h.job.lease, claimed_at: "2026-12-16T08:04:00Z"});
    check("daily reconcile uses dedicated unfocused window", result && result.state === "confirmed" &&
      h.state.windowCreates.length === 1 && h.state.windowCreates[0].focused === false &&
      h.state.windowCreates[0].type === "normal" && h.state.tabCreates.length === 0 &&
      h.state.windowCreates[0].tabActive === true,
      JSON.stringify({result, windows: h.state.windowCreates, tabs: h.state.tabCreates,
        finish: finishSummary(h.state), closes: h.state.closes}));
  }
  {
    const h = harness({purpose: "reconcile", profileCandidate: STATUS, stallProfileNavigation: true,
      intentAt: "2026-12-16T08:01:00Z", latestPublicationAt: "2026-12-16T08:03:00Z"});
    const result = await h.execute({id: h.job.id}, null, false,
      {id: 914, lease: h.job.lease, claimed_at: "2026-12-16T08:04:00Z"});
    check("daily reconcile reports navigation not started", result && result.state === "unknown" &&
      h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].receipt?.reason === "tab_navigation_not_started" &&
      h.state.finishCalls[0].receipt?.stage === "published_profile",
      JSON.stringify({result, finish: finishSummary(h.state), windows: h.state.windowCreates}));
  }
  {
    const media = singleImage();
    const h = harness({media, uploadInitOnly: true, mutationDirect: true, hintPermalink: null});
    await h.execute({id: h.job.id}, null);
    check("single image without FINALIZE fails closed before intent", h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].state === "not_submitted" &&
      h.state.finishCalls[0].receipt?.reason === "upload_finalize_unconfirmed" &&
      h.state.intentCalls.length === 0 &&
      h.state.finishCalls[0].receipt?.upload_counts?.init === 1,
      JSON.stringify({finish: finishSummary(h.state), intents: h.state.intentCalls.length,
        receipt: h.state.finishCalls[0]?.receipt}));
  }
  {
    const media = singleImage();
    const h = harness({media, uploadFinalized: true, composerImageCount: 0, composerImageLoaded: false, mutationDirect: true, hintPermalink: null});
    await h.execute({id: h.job.id}, null);
    check("single composer media count/load mismatch fails closed before intent", h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].state === "not_submitted" &&
      h.state.finishCalls[0].receipt?.reason === "composer_media_not_ready" &&
      h.state.intentCalls.length === 0,
      JSON.stringify({finish: finishSummary(h.state), intents: h.state.intentCalls.length,
        receipt: h.state.finishCalls[0]?.receipt}));
  }
  {
    const media = singleImage();
    const h = harness({media, uploadFinalized: true, mutationDirect: true, hintPermalink: null,
      publicImageCount: 1, publicOverride: () => ({image_loaded: true})});
    const result = await h.execute({id: h.job.id}, null);
    const evidence = h.state.intentCalls[0]?.attachment_evidence;
    check("single finalized upload records shared finality evidence", result && result.state === "confirmed" &&
      h.state.intentCalls.length === 1 && evidence?.upload_finalize?.ready === true &&
      evidence?.upload_counts?.finalize === 1 && Array.isArray(evidence?.upload_evidence) &&
      evidence?.composer_media?.image_count === 1 && evidence?.composer_media?.image_loaded === true,
      JSON.stringify({result, finish: finishSummary(h.state), intents: h.state.intentCalls.length, evidence}));
  }
  {
    const h = harness({ordered: true, uploadInitOnly: true, mutationDirect: true, hintPermalink: null});
    await h.execute({id: h.job.id}, null);
    check("ordered images without FINALIZE use same fail-closed finality gate", h.state.finishCalls.length === 1 &&
      h.state.finishCalls[0].state === "not_submitted" &&
      h.state.finishCalls[0].receipt?.reason === "upload_finalize_unconfirmed" &&
      h.state.intentCalls.length === 0 &&
      Array.isArray(h.state.finishCalls[0].receipt?.upload_evidence),
      JSON.stringify({finish: finishSummary(h.state), intents: h.state.intentCalls.length,
        receipt: h.state.finishCalls[0]?.receipt}));
  }
  for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"} ${r.name}${r.ok ? "" : " — " + JSON.stringify(r.detail)}`);
  console.log("execute closeout assertions: " + results.filter(r => r.ok).length + "/" + results.length);
  if (results.some(r => !r.ok)) process.exit(1);
}

run().catch(error => { console.error("EXECUTE_CLOSEOUT_FATAL", error && error.stack || error); process.exit(9); });
