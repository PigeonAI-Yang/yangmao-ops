// W1 官方源受管 Chrome 渲染的页面内提取器。函数必须自包含：
// chrome.scripting 会把 extractInPage 序列化进目标页面执行，不能引用后台作用域。
(() => {
  function extractInPage(packet) {
    const render = packet && packet.render || {};
    const maxText = Math.max(4096, Math.min(262144, Number(render.max_text_chars) || 131072));
    const maxHtml = Math.max(16384, Math.min(1048576, Number(render.max_html_chars) || 524288));
    const clean = value => String(value || "").replace(/\s+/g, " ").trim();
    const rawText = () => {
      const body = document.body;
      return clean(body && (body.innerText || body.textContent) || "");
    };
    const clip = (value, max) => {
      const text = String(value || "");
      return {text: text.slice(0, max), truncated: text.length > max};
    };
    const status = (() => {
      try {
        const nav = performance.getEntriesByType("navigation")[0];
        return nav && Number.isInteger(nav.responseStatus) ? nav.responseStatus : null;
      } catch { return null; }
    })();
    const title = clean(document.title).slice(0, 500);
    const bodyText = rawText();
    const evidence = `${title} ${bodyText.slice(0, 1600)}`.trim();
    const lower = evidence.toLowerCase();
    const href = location.href;
    const host = location.hostname.toLowerCase();
    const hrefLower = href.toLowerCase();
    // 登录墙须看登录页自身证据（登录 URL / 登录标题 / 可见密码框配登录词），
    // 不能把正文里顺带出现的「登录」字样（如券说明“领券后登录开放平台核销”）当成登录墙。
    const urlLogin = /accounts\.google\.|\/login(?:[/?#]|$)|\/signin|\/sign-in|\/sign_in|\/oauth\/|\/sso\//.test(hrefLower);
    const titleLogin = /^(sign in|log in|登录|登陆|用户登录|账号登录|统一登录|单点登录)/.test(title.toLowerCase());
    const passwordField = (() => {
      try {
        return [...document.querySelectorAll('input[type="password"]')].some(el => {
          const box = el.getBoundingClientRect();
          return box && box.width > 0 && box.height > 0;
        });
      } catch { return false; }
    })();
    const loginHits = (lower.match(/登录|登陆|sign in|log in|password|密码|验证码|forgot password|忘记密码/g) || []).length;
    const loginPrompt = /sign in to continue|log in to continue|请先登录|登录后查看|登录后继续|登录以继续/.test(lower);
    const loginLike = urlLogin || titleLogin || loginPrompt || (passwordField && loginHits >= 2 && evidence.length < 1200);
    const strongChallenge = /verify you are human|prove your humanity|blocked by network security|are you a robot|unusual traffic|just a moment|cf-chl-|captcha\/challenge/.test(lower) ||
      /verify you are human|just a moment/.test(clean((document.documentElement && document.documentElement.innerHTML || "").slice(0, 3000)).toLowerCase());
    const stop = (() => {
      if (status === 429) return {reason: "rate_limit", text_head: evidence.slice(0, 240), href};
      if (status === 401 || status === 403 || status === 407) return {reason: "forbidden", text_head: evidence.slice(0, 240), href};
      if (Number.isInteger(status) && (status < 200 || status >= 300)) return {reason: "http_error", http_status: status, text_head: evidence.slice(0, 240), href};
      if (strongChallenge) return {reason: "challenge", text_head: evidence.slice(0, 240), href};
      if (loginLike) return {reason: "login", text_head: evidence.slice(0, 240), href};
      return null;
    })();
    const text = clip(bodyText, maxText);
    const rawHtml = document.documentElement ? document.documentElement.outerHTML : "";
    const html = clip(rawHtml, maxHtml);
    return {
      schema: "yangmao-w1-render-capture-v1",
      group_id: packet && packet.group_id || "",
      initial_url: packet && packet.url || "",
      final_url: href,
      host,
      title,
      observed_at: new Date().toISOString(),
      readonly: true,
      ready_state: document.readyState,
      visibility: document.visibilityState,
      http_status: status,
      rendered_text: text.text,
      rendered_text_chars: bodyText.length,
      rendered_text_truncated: text.truncated,
      rendered_html: html.text,
      rendered_html_chars: rawHtml.length,
      rendered_html_truncated: html.truncated,
      stop,
    };
  }

  globalThis.YangmaoW1Render = {extractInPage};
})();
