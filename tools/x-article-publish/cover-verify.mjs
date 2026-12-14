// B-014 修复：封面核验只吃服务端证据，不吃前端编辑器态。
//
// 事故机制（2026-12-14 外挂大合集）：装版 verify 报 cover_ok=true，发布后文章
// 在网无封面，编辑器里草稿也无封面——封面从未持久化到服务端，但前端 React state
// 里「Remove photo/移除照片」按钮存在，旧校验把这个前端按钮当成了成功证据。
//
// 本模块提供两道独立闸门：
//
// 1) 装期（editorServerReadback）：装稿完成后整页 reload 编辑器再读 state。
//    reload 后 React 前端态全失，页面上还能看到的封面只可能来自服务端草稿
//    持久化——这是不依赖 X 内部 API 形状、不依赖网络请求拦截的硬证据。
//    封面没随草稿存上服务端时，reload 后 hasCover 必为 false。
//
// 2) 发布后（readLiveCover）：实读在网文章页 DOM。2026-12-14 实读修复后的
//    外挂大合集确认的结构：twitterArticleReadView 内，封面是作为
//    pbs.twimg.com/media/ 图片出现在 twitter-article-title 元素之前的
//    唯一媒体图；正文内嵌图全部位于标题之后的 twitterArticleRichTextView。
//    因此「标题元素之前存在 media 图」就是封面在网的判据，与编辑器态无关。

export const LIVE_COVER_MARKER = "b014_live_cover_read";

export function liveCoverExpression() {
  return `/*${LIVE_COVER_MARKER}*/(() => {
    const readView = document.querySelector('[data-testid=twitterArticleReadView]');
    if (!readView) return { found: false, readView: false, url: location.href };
    const title = readView.querySelector('[data-testid=twitter-article-title]');
    const mediaImgs = [...readView.querySelectorAll('img')]
      .filter(i => ((i.currentSrc || i.src) || '').includes('pbs.twimg.com/media/'));
    const beforeTitle = (img) => {
      if (!title) return false;
      return !!(img.compareDocumentPosition(title) & Node.DOCUMENT_POSITION_FOLLOWING);
    };
    const coverImg = mediaImgs.find(beforeTitle) || null;
    return {
      found: true, readView: true, url: location.href,
      titlePresent: !!title,
      mediaCount: mediaImgs.length,
      coverBeforeTitle: !!coverImg,
      coverUrl: coverImg ? (coverImg.currentSrc || coverImg.src) : null,
      coverNaturalWidth: coverImg ? (coverImg.naturalWidth || 0) : 0,
      firstMediaBeforeTitle: mediaImgs.length ? beforeTitle(mediaImgs[0]) : false,
    };
  })()`;
}

// 轮落实读在网文章页：封面一确认即返回；始终读不到就在超时后返回最后一次读数，
// 由调用方定罪（本函数不做成败判断，只负责如实读页面）。
export async function readLiveCover(evaluateFn, tabId, timeoutMs = 25000, intervalMs = 1500) {
  const expr = liveCoverExpression();
  const end = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < end) {
    try {
      last = await evaluateFn(tabId, expr);
    } catch (e) {
      last = { found: false, error: String(e).slice(0, 120) };
    }
    if (last && last.readView && last.coverBeforeTitle) return { ...last, confirmed: true };
    await new Promise(r => setTimeout(r, intervalMs));
  }
  return { ...(last || { found: false }), confirmed: false, timeout: true };
}

// 装期服务端持久化回读：整页 reload 编辑器，等 composer 重新水合后读 state。
// expectCover=true 时，读到的 state 里没有封面就隔 retryGapMs 再 reload 重读
// （宽容服务端自动保存的落地延迟），attempts 次都没有才交回失败。
// reactivateFn 用于 reload 后重补前台激活与焦点模拟——后台/被遮挡标签不激活
// 会让 composer 永不水合（12-09 实证），那不是封面问题，不能混进封面判据。
export async function editorServerReadback({
  tabId, evaluateFn, execFn, reactivateFn,
  expectCover = true, attempts = 3, hydrateTimeoutMs = 25000, retryGapMs = 6000,
}) {
  const tries = [];
  let lastSt = null;
  for (let a = 1; a <= attempts; a++) {
    try { await evaluateFn(tabId, "location.reload()"); } catch { /* 导航竞态忽略 */ }
    if (reactivateFn) { try { await reactivateFn(); } catch { /* 尽力而为 */ } }
    const end = Date.now() + hydrateTimeoutMs;
    let st = null;
    while (Date.now() < end) {
      try {
        const s = await execFn(tabId, "state");
        if (s && s.composer && s.draftOk) { st = s; break; }
      } catch { /* reload 进行中 execution context 销毁重建，正常 */ }
      await new Promise(r => setTimeout(r, 1000));
    }
    tries.push({
      attempt: a,
      hydrated: !!st,
      hasCover: st ? !!st.hasCover : null,
      textBlocks: st ? st.textBlocks : null,
      imgs: st ? st.imgs : null,
    });
    if (st) lastSt = st;
    if (st && (!expectCover || st.hasCover)) return { ok: true, state: st, tries };
    if (a < attempts) await new Promise(r => setTimeout(r, retryGapMs));
  }
  return { ok: false, state: lastSt, tries };
}
