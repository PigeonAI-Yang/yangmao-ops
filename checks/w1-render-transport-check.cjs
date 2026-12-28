// W1 managed-Chrome render lane behavior regression: serial next→claim→finish
// transport, read-only single-page capture shape, owned tab closeout, failure
// fallback, extractor stop evidence, and background wiring. Uses a stateful
// Chrome mock; no browser or network needed.
const fs = require("fs");
const vm = require("vm");
const path = require("path");

const EXT = path.join(__dirname, "..", "browser-extension");
let pass = 0, fail = 0;
function ck(name, cond, extra) {
  if (cond) pass++;
  else {fail++; console.log("FAIL", name, extra || "");}
}

function packet() {
  return {
    schema: "yangmao-w1-render-request-v1",
    day: "2026-12-28",
    group_id: "g-shell",
    url: "https://console.example.com/pricing",
    source_ids: ["src-shell"],
    markers: ["Example Pricing"],
    readonly: true,
    authorization_sha256: "auth-test",
    static_evidence: {material: "static-material", outcome: "partial", http_status: 200},
    render: {wait_timeout_ms: 45000, stable_rounds: 3, max_html_chars: 524288, max_text_chars: 131072},
  };
}

function transportWorld({breakTabUpdate = false} = {}) {
  const world = {
    windows: new Map(), tabs: new Map(), nextWindowId: 100, nextTabId: 500,
    createdWindows: [], removedTabs: [], finishBodies: [], focusRestored: false,
  };
  const chrome = {
    system: {display: {getInfo: async () => [
      {isPrimary: true, bounds: {left: 0, top: 0, width: 1920, height: 1080}},
      {isPrimary: false, bounds: {left: 0, top: 1080, width: 1600, height: 900}},
    ]}},
    windows: {
      getAll: async () => [...world.windows.values()].map(w => ({...w, tabs: [...world.tabs.values()].filter(t => t.windowId === w.id)})),
      create: async opts => {
        const id = world.nextWindowId++;
        const tab = {id: world.nextTabId++, windowId: id, url: opts.url, active: true, incognito: false, pinned: false};
        world.tabs.set(tab.id, tab);
        const win = {id, type: opts.type, incognito: false, state: opts.state, width: opts.width, height: opts.height,
          left: opts.left, top: opts.top, focused: !!opts.focused, tabs: [tab]};
        world.windows.set(id, win);
        world.createdWindows.push({...opts, id});
        return {...win, tabs: [tab]};
      },
      update: async (id, opts) => {
        const win = world.windows.get(id);
        if (win) Object.assign(win, opts);
        if (id === 7 && opts.focused) world.focusRestored = true;
        return win;
      },
      getLastFocused: async () => ({id: 7}),
    },
    tabs: {
      create: async opts => {
        const tab = {id: world.nextTabId++, windowId: opts.windowId, url: opts.url, active: !!opts.active,
          incognito: false, pinned: false, pendingUrl: ""};
        world.tabs.set(tab.id, tab);
        return {...tab};
      },
      update: async (id, opts) => {
        if (breakTabUpdate) throw new Error("tab update exploded");
        const tab = world.tabs.get(id);
        if (!tab) throw new Error("missing tab");
        Object.assign(tab, opts);
        if (opts.url) tab.pendingUrl = "";
        return {...tab};
      },
      get: async id => {
        const tab = world.tabs.get(id);
        if (!tab) throw new Error("missing tab");
        return {...tab};
      },
      remove: async id => {
        world.removedTabs.push(id);
        world.tabs.delete(id);
      },
    },
    scripting: {executeScript: async ({target, func, args}) => {
      const source = String(func);
      if (/=> 1|=>1/.test(source)) return [{result: 1, documentId: "doc-1"}];
      if (args && args.length === 1 && args[0] && args[0].schema === "yangmao-w1-render-request-v1") {
        const body = "Example Pricing 官方价格页，包含套餐、免费额度、计费方式、控制台说明和购买入口。".repeat(4);
        return [{result: {
          schema: "yangmao-w1-render-capture-v1",
          group_id: args[0].group_id,
          initial_url: args[0].url,
          final_url: args[0].url,
          title: "Example Pricing",
          observed_at: new Date().toISOString(),
          readonly: true,
          ready_state: "complete",
          visibility: "visible",
          http_status: 200,
          rendered_text: body,
          rendered_html: "<html><body>rendered</body></html>",
          stop: null,
        }, documentId: target.documentIds ? target.documentIds[0] : "doc-1"}];
      }
      return [{result: {href: "https://console.example.com/pricing", ready: "complete", text: 1000}, documentId: "doc-1"}];
    }},
  };
  const job = {id: 42, lease: "0123456789abcdef0123456789abcdef", packet: packet(), deadline: new Date(Date.now() + 600000).toISOString()};
  const fetch = async (url, init) => {
    const body = JSON.parse(init.body);
    if (body.action === "next") return {ok: true, json: async () => ({job: {id: job.id}})};
    if (body.action === "claim") return {ok: true, json: async () => ({job})};
    if (body.action === "finish") {
      world.finishBodies.push(body);
      return {ok: true, json: async () => ({ok: true})};
    }
    throw new Error("unexpected action " + body.action);
  };
  const sandbox = {
    console, chrome, fetch, AbortSignal, URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise, Intl,
    YangmaoDesktopIdentity: {caller: async () => ({engine: "chrome", instance_id: "managed-chrome", profile_id: "managed-chrome-profile"})},
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  for (const file of ["w1-render.js", "w1-render-transport.js"])
    vm.runInContext(fs.readFileSync(path.join(EXT, file), "utf8"), sandbox, {filename: file});
  return {world, sandbox, job};
}

function createTransport(sandbox) {
  return sandbox.YangmaoW1RenderTransport.create({
    engine: () => "chrome",
    pairingToken: async () => "token",
    waiting: async () => {},
    reloading: () => false,
  });
}

function extractorResult(title, body, status, href = "https://console.example.com/pricing", html = "<html><body>public</body></html>", options = {}) {
  const passwordField = options.passwordField ? [{getBoundingClientRect: () => ({width: 240, height: 32})}] : [];
  const page = {
    document: {
      title,
      body: {innerText: body, textContent: body},
      documentElement: {outerHTML: html, innerHTML: html},
      querySelectorAll: q => /input\[type=["']?password/i.test(String(q)) ? passwordField : [],
      readyState: "complete",
      visibilityState: "visible",
    },
    location: {href, hostname: new URL(href).hostname},
    performance: {getEntriesByType: () => [{responseStatus: status}]},
    URL, Date, Number, String, Boolean, Set, Map, JSON, Math, RegExp, Error, Object, Array, Promise,
  };
  vm.createContext(page);
  vm.runInContext(fs.readFileSync(path.join(EXT, "w1-render.js"), "utf8"), page);
  return page.YangmaoW1Render.extractInPage(packet());
}

(async () => {
  const {world, sandbox} = transportWorld();
  const transport = createTransport(sandbox);
  await transport.poll();

  ck("finish 已交回且 outcome=capture", world.finishBodies.length === 1 && world.finishBodies[0].outcome === "capture",
    JSON.stringify(world.finishBodies[0] && {outcome: world.finishBodies[0].outcome, reason: world.finishBodies[0].reason}));
  const finish = world.finishBodies[0] || {};
  ck("capture schema/readonly/group/url 正确", finish.capture && finish.capture.schema === "yangmao-w1-render-capture-v1" &&
    finish.capture.readonly === true && finish.capture.group_id === "g-shell" && finish.capture.initial_url === packet().url,
    JSON.stringify(finish.capture && {schema: finish.capture.schema, readonly: finish.capture.readonly, group: finish.capture.group_id}));
  ck("capture 带标题正文最终 URL HTTP 状态", finish.capture && finish.capture.title === "Example Pricing" &&
    finish.capture.final_url === packet().url && finish.capture.http_status === 200 && finish.capture.rendered_text.length > 120);
  ck("finish 携带浏览器身份", finish.browser && finish.browser.engine === "chrome" && finish.browser.instance_id === "managed-chrome");
  ck("渲染标签最终关闭", world.removedTabs.length === 1, JSON.stringify(world.removedTabs));

  const win = world.createdWindows[0];
  ck("lane 窗 type=normal state=normal 非 offscreen/minimized", !!win && win.type === "normal" && win.state === "normal" &&
    win.width === 800 && win.height === 600 && win.left >= 0 && win.top >= 1080 && win.left + 800 <= 1600 && win.top + 600 <= 1980,
    JSON.stringify(win));
  ck("lane 锚点是 reader-blank w1 marker", !!win && typeof win.url === "string" && win.url.includes("reader-blank#ym-lane-w1-render"), win && win.url);
  ck("前台窗口已恢复", world.focusRestored === true);
  ck("transport 忙态复位", transport.busy() === false);

  const failedWorld = transportWorld({breakTabUpdate: true});
  const failedTransport = createTransport(failedWorld.sandbox);
  await failedTransport.poll();
  ck("浏览器打开失败交 outcome=failed", failedWorld.world.finishBodies.length === 1 && failedWorld.world.finishBodies[0].outcome === "failed",
    JSON.stringify(failedWorld.world.finishBodies[0]));

  const normal = extractorResult("Example Pricing", "公开价格、套餐、免费额度和官方说明。".repeat(30), 200);
  ck("正常渲染页无停点且保留正文", normal.stop === null && normal.rendered_text.includes("公开价格") && normal.final_url === packet().url);
  const login = extractorResult("Sign in", "Sign in to continue", 200, "https://accounts.example.com/signin");
  ck("登录墙证据标 stop.login", login.stop && login.stop.reason === "login", JSON.stringify(login.stop));
  const loginByTitle = extractorResult("登录 - 天翼开放平台", "欢迎登录", 200);
  ck("登录标题页标 stop.login", loginByTitle.stop && loginByTitle.stop.reason === "login", JSON.stringify(loginByTitle.stop));
  const loginByForm = extractorResult("账号登录", "账号登录 请输入手机号 密码 验证码 登录 忘记密码", 200, packet().url, undefined, {passwordField: true});
  ck("可见密码框+登录文案标 stop.login", loginByForm.stop && loginByForm.stop.reason === "login", JSON.stringify(loginByForm.stop));
  const couponCopy = extractorResult("天翼AI开放平台",
    "Tokens 资源包券 免费资源包券将发放至您的平台账号 限时领取：11.27-12.15 您的专属模型 Xing4.1-Preview Tokens 资源包券 活动已结束 领取说明 核销方式：领券后，在PC端登录天翼开放平台—星辰MaaS模型服务平台—开通管理，用券核销后即可0元购买。",
    200, "https://console.teleai.com.cn/model-service-web/coupon", undefined, {passwordField: true});
  ck("正文含登录字样且非登录表单不误判", couponCopy.stop === null && couponCopy.rendered_text.includes("资源包券"), JSON.stringify(couponCopy.stop));
  const docsCopy = extractorResult("书生·端砚 Intern InkStone",
    "欢迎来到 Intern InkStone 注册 / 登录，开启你的科研之旅 立即前往 科研模型 API Key 模型列表 用量查询 使用文档 API 地址 OpenAI 协议 RPM 限额 所有 API Key 共享此额度 调用量合并计算 TPM 限额 墨点余额 申请提额 查看详情 使用限额 API Key 为工具或不同使用场景创建独立凭证 搜索 API Key 创建 API Key 名称 状态 墨点额度上限 创建时间 最近使用",
    200, "https://discovery.intern-ai.org.cn/token-plan/home");
  ck("文档页含注册/登录入口不误判登录墙", docsCopy.stop === null && docsCopy.rendered_text.length > 120, JSON.stringify(docsCopy.stop));
  const challenge = extractorResult("Just a moment", "Verify you are human", 200, packet().url, "<html><head><title>Just a moment</title></head><body>verify you are human</body></html>");
  ck("验证墙证据标 stop.challenge", challenge.stop && challenge.stop.reason === "challenge", JSON.stringify(challenge.stop));
  const denied = extractorResult("Forbidden", "Access denied", 403);
  ck("HTTP 403 证据标 stop.forbidden", denied.stop && denied.stop.reason === "forbidden", JSON.stringify(denied.stop));

  const background = fs.readFileSync(path.join(EXT, "background.js"), "utf8");
  ck("background 装载 w1 render 模块", background.includes('importScripts("w1-render.js")') && background.includes('importScripts("w1-render-transport.js")'));
  ck("background alarm 轮询 w1RenderTransport", background.includes("w1RenderTransport.poll()"));
  ck("background 遥测含 w1_render_transport", background.includes("w1_render_transport:w1RenderTransport.diagnostics?.()"));
  ck("孤儿收割白名单含 w1-render", /lanes:\[[^\]]*"w1-render"/.test(background));

  if (fail) {
    console.error(`FAIL w1-render-transport-check: ${fail} failed, ${pass} passed`);
    process.exit(1);
  }
  console.log(`PASS w1-render-transport-check: ${pass} checks`);
})().catch(error => {
  console.error(error && error.stack || error);
  process.exit(1);
});
