// 在 X 长文编辑页的页面主环境（world: 'MAIN'）里执行。
// chrome.scripting.executeScript 会把函数序列化后注入，所以这个函数必须自包含，不能引用外部变量。
// Lexical exposes the article through its DOM. Older pages use a committed Draft.js editorState.
export function xEngine(cmd, arg) {
  const ZW = '​';
  // 12-20 testid 灭绝重建：composer→testid 优先，缺席时 contenteditable
  // 兜底——含 data-block/DraftEditor 签名的叶 exactly-1 优先，其次唯一叶
  // contenteditable；多候选一律 null（draft() 随之判缺，fail closed）。
  const composer = () => {
    const legacy = document.querySelector('[data-testid="composer"]');
    if (legacy) return legacy;
    const ces = [...document.querySelectorAll('[contenteditable="true"]')];
    const leaves = ces.filter(el => !ces.some(o => o !== el && el.contains(o)));
    const signed = leaves.filter(el => el.querySelector('[data-block="true"]') || /DraftEditor/.test(String(el.className || "")));
    if (signed.length === 1) return signed[0];
    return leaves.length === 1 ? leaves[0] : null;
  };
  const titleBox = () => [...document.querySelectorAll('textarea')].find(t => t.placeholder === 'Add a title' || t.placeholder === '添加标题' || /title/i.test(t.placeholder || '') || /标题/.test(t.placeholder || ''));
  const label = el => (el.getAttribute('aria-label') || el.innerText || '').trim();
  const outsideBody = (el, editor) =>
    !editor.contains(el) && !el.closest('[role="dialog"],[role="alertdialog"],[data-testid="attachments"],[data-testid="tweetPhoto"]');
  const coverStatus = editor => {
    const images = [...document.querySelectorAll('img[alt]')].filter(el =>
      /^(?:文章封面图片|文章封面圖片|文章封面|Article cover image|Article cover)$/i.test(el.alt) && outsideBody(el, editor));
    if (images.length) return images.length === 1 && images[0].complete && images[0].naturalWidth ? 'cover_image' : 'unconfirmed';
    const controls = [...document.querySelectorAll('[role=button],button')].filter(el =>
      /^(?:Remove photo|Remove cover(?: photo| image)?|移除照片|移除封面(?:图片|圖片)?|移除相片)$/i.test(label(el)) && outsideBody(el, editor));
    return controls.length === 1 ? 'remove_control' : controls.length ? 'unconfirmed' : null;
  };
  const hasCover = editor => ['cover_image', 'remove_control'].includes(coverStatus(editor));
  const coverInput = editor => {
    const files = [...document.querySelectorAll('input[type=file]')].filter(el =>
      !el.disabled && !el.multiple && outsideBody(el, editor));
    const named = files.filter(el => /封面|cover/i.test([label(el), el.title, el.name,
      ...[...el.labels].map(label)].join(' ')));
    if (named.length) return named.length === 1 && !/video/i.test(named[0].accept) ? { input: named[0], via: 'label' } : null;
    // A post media input may carry fileInput too. Only the cover field accepts
    // still images alone on the multi-input article page.
    const still = files.filter(el => el.accept && el.accept.split(',').every(type =>
      /^(?:image\/(?:jpe?g|png|webp|\*)|\.(?:jpe?g|png|webp))$/i.test(type.trim())));
    if (still.length) return still.length === 1 ? { input: still[0], via: 'image_only' } : null;
    if (files.length === 1 && files[0].dataset.testid === 'fileInput' && !/video/i.test(files[0].accept))
      return { input: files[0], via: 'legacy' };
    return null;
  };

  // 12-23 新文章编辑器 = Lexical（单个 contenteditable.x-article-editor，role=textbox，
  // aria-label 文章正文；无 Draft.js editorState）。以下 DOM 分支仅在 class/
  // data-lexical-editor/aria 签名 exactly-1 时启用；旧 Draft.js 分支原样保留。
  const lexRoot = () => {
    const xs = [...document.querySelectorAll('.x-article-editor,[data-lexical-editor]')];
    if (xs.length) return xs.length === 1 ? xs[0] : null;
    const labeled = [...document.querySelectorAll('[contenteditable="true"][role="textbox"]')]
      .filter(el => /文章正文|文章内容|文章內容|article body|article content/i.test(el.getAttribute('aria-label') || ''));
    return labeled.length === 1 ? labeled[0] : null;
  };
  const lexText = el => (el.innerText != null ? el.innerText : (el.textContent || ''));
  const lexBlocks = () => {
    const ed = lexRoot();
    if (!ed) return [];
    const out = [];
    for (const node of ed.children) {
      const tag = (node.tagName || '').toLowerCase();
      // 12-23：图片等装饰节点 <div data-lexical-decorator="true">（内含编辑等界面按钮），
      // 不是正文文本块——跳过（否则 texts 会多出"编辑"）。
      if (node.getAttribute('data-lexical-decorator') === 'true') continue;
      if (tag === 'ul' || tag === 'ol') {
        for (const li of node.querySelectorAll(':scope > li'))
          out.push({ key: '', type: tag === 'ul' ? 'unordered-list-item' : 'ordered-list-item', text: lexText(li) });
      } else if (tag === 'p' || tag === 'div') {
        out.push({ key: '', type: 'unstyled', text: lexText(node) });
      } else if (/^h[1-6]$/.test(tag)) {
        out.push({ key: '', type: tag === 'h2' ? 'header-two' : tag === 'h3' ? 'header-three' : 'header-' + tag, text: lexText(node) });
      } else if (tag === 'blockquote') {
        out.push({ key: '', type: 'blockquote', text: lexText(node) });
      } else if (tag === 'pre' || tag === 'code') {
        out.push({ key: '', type: 'code-block', text: lexText(node) });
      } else {
        out.push({ key: '', type: tag === 'figure' ? 'atomic' : 'unstyled', text: lexText(node) });
      }
    }
    return out;
  };
  const lexCaretEnd = () => {
    const ed = lexRoot();
    ed.focus();
    const sel = window.getSelection();
    const r = document.createRange();
    r.selectNodeContents(ed);
    r.collapse(false);
    sel.removeAllRanges();
    sel.addRange(r);
    return ed;
  };
  const lexPaste = async (dt) => {
    const ed = lexCaretEnd();
    ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
    await new Promise(r => setTimeout(r, 150));
    return { ok: true, editor: 'lexical' };
  };
  const lexState = () => {
    const ed = lexRoot();
    if (!ed) return { composer: false };
    const blocks = lexBlocks();
    const ae = document.activeElement;
    const domSel = typeof window.getSelection === 'function' ? window.getSelection() : null;
    const aeLabel = ae ? (ae === ed ? 'composer' : (ae.getAttribute && ae.getAttribute('data-testid')) || ae.tagName.toLowerCase()) : null;
    return {
      composer: true, draftOk: ed.children.length > 0, editor: 'lexical',
      blocks: blocks.length,
      imgs: ed.querySelectorAll('img').length,
      busy: !!document.querySelector('[role=progressbar]'),
      textBlocks: blocks.filter(b => (b.text || '').replace(/\u200b/g, '').trim()).length,
      hasCover: hasCover(ed),
      dialogs: document.querySelectorAll('[role=dialog],[role=alertdialog]').length,
      title: (titleBox() || {}).value || '',
      url: location.href,
      focus: { docHasFocus: document.hasFocus(), activeElement: aeLabel,
        activeInComposer: !!(ae && ed.contains(ae)),
        domSelCollapsed: domSel ? domSel.isCollapsed : null,
        domSelInComposer: !!(domSel && domSel.anchorNode && ed.contains(domSel.anchorNode)),
        draftHasFocus: null, draftCollapsed: null, draftAnchorKey: null, draftAnchorOffset: null,
        lastBlockKey: null, lastBlockType: null, lastBlockLen: null },
    };
  };

  const draft = () => {
    const ed = composer();
    if (!ed) return null;
    const key = Object.keys(ed).find(k => k.startsWith('__reactFiber'));
    for (let f = ed[key]; f; f = f.return) {
      const p = f.memoizedProps;
      if (!p?.editorState || typeof p.onChange !== 'function') continue;
      // The DOM may retain the previous render. Only derive changes from
      // an editor reachable through the committed React tree.
      let root = f;
      while (root.return) root = root.return;
      const current = root.stateNode?.current;
      const pending = current ? [current] : [];
      while (pending.length) {
        const node = pending.pop();
        if (node === f || node === f.alternate) {
          const props = node.memoizedProps;
          if (props?.editorState && typeof props.onChange === 'function') return props;
          break;
        }
        for (let child = node.child; child; child = child.sibling) pending.push(child);
      }
      if (cmd === 'state') return null;
      throw new Error('article_editor_current_unconfirmed');
    }
    return null;
  };
  const push = (fn, changeType = 'insert-fragment') => {
    const p = draft(), es = p.editorState, c = es.getCurrentContent();
    p.onChange(es.constructor.push(es, c.set('blockMap', fn(c.getBlockMap(), c)), changeType));
  };
  const newKey = () => Math.random().toString(36).slice(2, 7);
  // 生成 n 个无样式的字符元数据（从任意非空段落借一个，清掉样式和链接）
  const plainChars = (bm, n) => {
    const src = bm.find(b => b.getLength() > 0);
    if (!src) return null;
    const meta = src.getCharacterList().first().set('style', src.getCharacterList().first().getStyle().clear()).set('entity', null);
    let cl = src.getCharacterList().clear();
    for (let i = 0; i < n; i++) cl = cl.push(meta);
    return cl;
  };

  // 光标强制放到最后一块末尾（DOM selection 对 Draft 不可靠）
  const selectEnd = () => {
    const p = draft(), es = p.editorState, last = es.getCurrentContent().getLastBlock();
    const sel = es.getSelection().merge({
      anchorKey: last.getKey(), focusKey: last.getKey(),
      anchorOffset: last.getLength(), focusOffset: last.getLength(), isBackward: false, hasFocus: true,
    });
    p.onChange(es.constructor.forceSelection(es, sel));
  };
  // 末尾补一个空段落，保证图片插在独立的一行
  const appendEmpty = () => {
    const p = draft(), es = p.editorState, c = es.getCurrentContent(), last = c.getLastBlock();
    if (last.getType() === 'unstyled' && last.getText() === '') return;
    const key = newKey();
    const block = last.merge({ key, type: 'unstyled', text: '', depth: 0,
      characterList: last.getCharacterList().clear(), data: last.getData().clear() });
    const sel = es.getSelection().merge({ anchorKey: key, focusKey: key, anchorOffset: 0, focusOffset: 0, isBackward: false, hasFocus: true });
    const next = es.constructor.push(es, c.set('blockMap', c.getBlockMap().set(key, block)), 'split-block');
    p.onChange(es.constructor.forceSelection(next, sel));
  };
  // React can defer onChange. Dispatch only against the committed, collapsed tail.
  const paste = async (dt, image = false) => {
    const ed = composer();
    const tick = () => new Promise(resolve => setTimeout(resolve, 40));
    ed.focus();
    await tick();
    if (image) {
      appendEmpty();
      await tick();
    }
    for (let i = 0; i < 25; i++) {
      if (composer() !== ed) throw Error('article_editor_changed');
      const es = draft().editorState, last = es.getCurrentContent().getLastBlock();
      const sel = es.getSelection();
      if (image && (last.getType() !== 'unstyled' || last.getLength())) {
        await tick();
        continue;
      }
      if (sel.getHasFocus() && sel.isCollapsed() && sel.getAnchorKey() === last.getKey() &&
          sel.getAnchorOffset() === last.getLength()) {
        ed.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }));
        return { ok: true };
      }
      selectEnd();
      await tick();
    }
    throw Error('article_tail_not_ready');
  };
  const fileFrom = ({ b64, name, mime }) => {
    const bin = atob(b64), u = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u[i] = bin.charCodeAt(i);
    return new File([u], name, { type: mime });
  };
  const state = () => {
    const ed = composer();
    if (!ed) return { composer: false };
    const blocks = [...ed.querySelectorAll('[data-block="true"]')];
    const p = draft();
    const es = p && p.editorState;
    const sel = es && typeof es.getSelection === 'function' ? es.getSelection() : null;
    const content = es && typeof es.getCurrentContent === 'function' ? es.getCurrentContent() : null;
    const last = content && typeof content.getLastBlock === 'function' ? content.getLastBlock() : null;
    const ae = document.activeElement;
    const domSel = typeof window.getSelection === 'function' ? window.getSelection() : null;
    const aeLabel = ae ? (ae === ed ? 'composer' :
      (ae.getAttribute && ae.getAttribute('data-testid')) || ae.tagName.toLowerCase()) : null;
    return {
      composer: true,
      draftOk: !!p,
      blocks: blocks.length,
      imgs: ed.querySelectorAll('img').length,
      busy: !!document.querySelector('[role=progressbar]'),
      textBlocks: blocks.filter(b => b.innerText.trim()).length,
      hasCover: hasCover(ed),
      dialogs: document.querySelectorAll('[role=dialog],[role=alertdialog]').length,
      title: (titleBox() || {}).value || '',
      url: location.href,
      // 四层焦点证据（image_changed_text 诊断）：窗口级 focused 由外壳层
      // chrome.windows 记录；这里留页面级 hasFocus/activeElement/DOM 选区/
      // Draft selection 与末块指纹，成功失败都随 state 返回。
      focus: {
        docHasFocus: document.hasFocus(),
        activeElement: aeLabel,
        activeInComposer: !!(ae && ed.contains(ae)),
        domSelCollapsed: domSel ? domSel.isCollapsed : null,
        domSelInComposer: !!(domSel && domSel.anchorNode && ed.contains(domSel.anchorNode)),
        draftHasFocus: sel ? sel.getHasFocus() : null,
        draftCollapsed: sel ? sel.isCollapsed() : null,
        draftAnchorKey: sel ? sel.getAnchorKey() : null,
        draftAnchorOffset: sel ? sel.getAnchorOffset() : null,
        lastBlockKey: last ? last.getKey() : null,
        lastBlockType: last ? last.getType() : null,
        lastBlockLen: last ? last.getLength() : null,
      },
    };
  };

  const cropDialogSnapshot = () => {
    const dialogs = [...document.querySelectorAll('[role=dialog],[role=alertdialog]')];
    const labelsIn = root => [...root.querySelectorAll('[role=button],button')]
      .map(b => label(b)).filter(Boolean).slice(0, 12);
    const dialogTitles = dialogs.map(d => label(d.querySelector('h1,h2,[role="heading"]') || d).slice(0, 80)).filter(Boolean).slice(0, 6);
    const marked = dialogs.filter(d => d.querySelector('canvas,img,[role=slider],input[type=range]'));
    const inner = marked.filter(d => !marked.some(other => other !== d && d.contains(other)));
    const dialog = inner.length === 1 ? inner[0] : null;
    const nested = dialog && dialogs.every(d => d === dialog || d.contains(dialog) || dialog.contains(d));
    if (!dialog || !nested)
      return { crop: false, isCropDialog: false, dialogs: dialogs.length,
        dialogCount: dialogs.length, cropDialogs: marked.length, appliers: 0,
        buttons: dialogs.flatMap(labelsIn).slice(0, 12), dialogTitles, apply: [] };
    const ancestors = dialogs.filter(d => d !== dialog && d.contains(dialog));
    const scope = ancestors.find(d => !ancestors.some(other => other !== d && other.contains(d))) || dialog;
    const buttons = labelsIn(scope);
    const apply = [...scope.querySelectorAll('[role=button],button')].filter(b =>
      /^(?:Apply|应用|套用|應用|Done|完成|Save|保存|儲存|Confirm|确认|確認|确定|確定)$/i.test(label(b)) &&
      b.getClientRects().length && !b.disabled && b.getAttribute('aria-disabled') !== 'true');
    return { crop: true, isCropDialog: true, dialogs: dialogs.length,
      dialogCount: dialogs.length, cropDialogs: marked.length, appliers: apply.length,
      buttons, dialogTitles, apply };
  };
  const dialogResult = (snapshot, clicked) => {
    const { apply, ...out } = snapshot;
    return { ok: true, clicked, ...out };
  };

  switch (cmd) {
    case 'state':
      if (lexRoot()) return lexState();
      return state();

    case 'setTitle': {
      const ta = titleBox();
      if (!ta) return { ok: false, error: '找不到标题输入框' };
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(ta, arg);
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      return { ok: true };
    }

    case 'pasteHTML': {
      if (lexRoot()) {
        const dt = new DataTransfer();
        dt.setData('text/html', arg);
        dt.setData('text/plain', arg.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '\n').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').split('\n').filter(l => l.trim()).join('\n'));
        return lexPaste(dt);
      }
      // 先垫一个零宽占位段落：片段第一块会并入光标所在块并继承它的格式，占位块替真正的内容吃掉这次合并
      const html = `<p>${ZW}</p>` + arg;
      const dt = new DataTransfer();
      dt.setData('text/html', html);
      // X 发现 text/plain 像 Markdown（行首 - / 1. / > / # / |）时会改走自己的 Markdown 导入，
      // 不用我们的 HTML，还会把草稿整段替换。每行行首垫零宽字符，让它认不出来（cleanup 会清掉）
      const plain = html.replace(/<br\s*\/?>/g, '\n').replace(/<[^>]+>/g, '\n')
        .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&')
        .split('\n').filter(l => l.trim()).map(l => ZW + l).join('\n');
      dt.setData('text/plain', plain);
      return paste(dt);
    }

    case 'pasteImage': {
      if (lexRoot()) { const dt = new DataTransfer(); dt.items.add(fileFrom(arg)); return lexPaste(dt); }
      const dt = new DataTransfer();
      dt.items.add(fileFrom(arg));
      return paste(dt, true);
    }

    case 'setCover': {
      const editor = lexRoot() || composer();
      if (!editor || coverStatus(editor) || document.querySelector('[role=dialog],[role=alertdialog]'))
        return { ok: false, error: 'cover_slot_not_empty' };
      const field = coverInput(editor);
      if (!field) return { ok: false, error: 'cover_field_unconfirmed' };
      const dt = new DataTransfer();
      dt.items.add(fileFrom(arg));
      const inp = field.input;
      inp.files = dt.files;
      if (inp.files.length !== 1 || inp.files[0].size !== dt.files[0].size)
        return { ok: false, error: 'cover_file_not_selected' };
      inp.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      inp.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, via: field.via };
    }

    case 'dialogScan':
      return dialogResult(cropDialogSnapshot(), false);

    case 'applyDialog': {
      const snapshot = cropDialogSnapshot();
      if (snapshot.appliers !== 1) return dialogResult(snapshot, false);
      snapshot.apply[0].click();
      return dialogResult(snapshot, true);
    }

    case 'cleanup': {
      if (lexRoot()) return { ok: true, stripped: 0, removed: 0, editor: 'lexical' };
      // 去掉零宽占位字符和多余空段落（保留最后一块）
      let stripped = 0, removed = 0;
      push((bm) => {
        bm = bm.map((b) => {
          const t = b.getText();
          if (!t.includes(ZW)) return b;
          let cl = b.getCharacterList();
          for (let i = t.length - 1; i >= 0; i--) if (t[i] === ZW) { cl = cl.delete(i); stripped++; }
          return b.set('text', t.split(ZW).join('')).set('characterList', cl);
        });
        const lastKey = bm.last().getKey();
        return bm.filter((b, k) => {
          const drop = k !== lastKey && b.getType() === 'unstyled' && b.getText().trim() === '';
          if (drop) removed++;
          return !drop;
        });
      }, 'remove-range');
      return { ok: true, stripped, removed };
    }

    case 'undo': {
      if (lexRoot()) { let ok = false; try { ok = document.execCommand('undo'); } catch (e) {} return { ok: !!ok }; }
      const p = draft(), es = p.editorState;
      if (!es.getUndoStack().size) return { ok: false };
      p.onChange(es.constructor.undo(es));
      return { ok: true };
    }

    case 'ensureTail': {
      if (lexRoot()) { lexCaretEnd(); return { ok: true }; }
      // 图片等原子块可能顶在末尾，光标无处安放、粘贴事件被丢弃；
      // 末尾不是空文本块时垫一个（已是空 unstyled 则无操作）。
      appendEmpty();
      return { ok: true };
    }

    case 'texts': {
      if (lexRoot()) return lexBlocks();
      const p = draft();
      return p.editorState.getCurrentContent().getBlocksAsArray().map(b => ({ key: b.getKey(), type: b.getType(), text: b.getText() }));
    }

    case 'insertBefore': {
      // 漏掉的段落补回原位：以下一段为锚点，在它前面插入一个同类型的新块（行内格式不保留）
      const { anchorKey, text, type } = arg;
      let done = false;
      push((bm) => {
        const anchor = bm.get(anchorKey);
        const cl = plainChars(bm, text.length);
        if (!anchor || !cl) return bm;
        const nb = anchor.merge({ key: newKey(), type: type || 'unstyled', text, characterList: cl, data: anchor.getData().clear(), depth: 0 });
        let out = bm.clear();
        bm.forEach((b, k) => { if (k === anchorKey) out = out.set(nb.getKey(), nb); out = out.set(k, b); });
        done = true;
        return out;
      });
      return { ok: done };
    }

    case 'appendText': {
      // 补在文末
      const { text, type } = arg;
      push((bm) => {
        const last = bm.last();
        const cl = plainChars(bm, text.length);
        if (!cl) return bm;
        const nb = last.merge({ key: newKey(), type: type || 'unstyled', text, characterList: cl, data: last.getData().clear(), depth: 0 });
        return bm.set(nb.getKey(), nb);
      });
      return { ok: true };
    }

    case 'diag': {
      const out = { ok: true, href: location.href, title: document.title, ce: 0, ceLeaves: 0, ceInfo: [], ta: [], draftClass: 0, dataBlocks: 0, textbox: 0, buttons: 0, dialogs: 0, text: '' };
      try {
        const ces = [...document.querySelectorAll('[contenteditable="true"]')];
        const leaves = ces.filter(el => !ces.some(o => o !== el && el.contains(o)));
        out.ce = ces.length; out.ceLeaves = leaves.length;
        out.ceInfo = leaves.slice(0, 3).map(e => {
          const key = Object.keys(e).find(k => k.startsWith('__reactFiber'));
          let propKeys = null, fiberOk = false;
          try { if (key) { let f = e[key]; for (let i = 0; f && i < 15; i++, f = f.return) { if (f.memoizedProps && (f.memoizedProps.editorState || f.memoizedProps.onChange)) { propKeys = Object.keys(f.memoizedProps).slice(0, 14).join(','); fiberOk = true; break; } } } } catch (x) {}
          return { cls: String(e.className || '').slice(0, 90), block: e.querySelectorAll('[data-block="true"]').length, role: e.getAttribute('role') || '', al: (e.getAttribute('aria-label') || '').slice(0, 40), key: key || null, fiberOk, propKeys };
        });
        out.ta = [...document.querySelectorAll('textarea')].slice(0, 6).map(t => ({ al: (t.getAttribute('aria-label') || '').slice(0, 40), ph: (t.placeholder || '').slice(0, 40), len: (t.value || '').length }));
        out.draftClass = document.querySelectorAll('[class*="DraftEditor"]').length;
        out.dataBlocks = document.querySelectorAll('[data-block="true"]').length;
        out.textbox = document.querySelectorAll('[role="textbox"]').length;
        out.buttons = document.querySelectorAll('button').length;
        out.dialogs = document.querySelectorAll('[role="dialog"],[role="alertdialog"]').length;
        const textOf = el => String(el.innerText != null ? el.innerText : (el.textContent || '')).replace(/\s+/g, ' ').trim();
        out.alerts = [...document.querySelectorAll('[role="alert"],[role="status"],[data-testid="toast"],[data-testid*="toast" i]')]
          .slice(0, 6).map(el => ({
            role: el.getAttribute('role') || '',
            testid: el.getAttribute('data-testid') || '',
            text: textOf(el).slice(0, 120),
          }));
        out.mainCandidates = [...document.querySelectorAll('main button,main [role="button"],main a[href],[role="main"] button,[role="main"] [role="button"],[role="main"] a[href]')]
          .slice(0, 20).map(el => ({
            tag: String(el.tagName || '').toLowerCase(),
            label: label(el).slice(0, 80),
            aria: (el.getAttribute('aria-label') || '').slice(0, 80),
            text: textOf(el).slice(0, 80),
            href: (() => { try { const raw = el.getAttribute('href'); return raw ? new URL(raw, location.href).pathname : null; } catch { return null; } })(),
            disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
            inNav: !!(el.closest && el.closest('nav,[role="navigation"]')),
          }));
        out.text = ((document.body && document.body.innerText) || '').replace(/\s+/g, ' ').slice(0, 240);
      } catch (x) { out.err = String(x && x.message || x).slice(0, 120); }
      return out;
    }

    default:
      return { ok: false, error: `未知命令 ${cmd}` };
  }
}
