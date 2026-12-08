import io
src = io.open('checks/identity-patch-check.cjs', encoding='utf-8').read()
old = '''function makeDom(html) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, { url: "https://x.com/home", runScripts: "outside-only" });
  dom.window.Element.prototype.getClientRects = function () { return [{}]; };
  dom.window.eval(inspectSrc);
  return dom;
}'''
new = '''function makeDom(html) {
  const dom = new JSDOM(`<!DOCTYPE html><html><body>${html}</body></html>`, { url: "https://x.com/home", runScripts: "outside-only" });
  dom.window.Element.prototype.getClientRects = function () { return [{}]; };
  // jsdom 无 innerText;生产 Chrome 中 innerText 反映视觉换行。
  // 最小桩:直接子元素间以换行连接,后代递归拼接(块级近似)。
  Object.defineProperty(dom.window.Element.prototype, "innerText", {
    get() {
      const parts = [];
      for (const child of this.childNodes) {
        if (child.nodeType === 3) parts.push(child.data);
        else if (child.nodeType === 1) parts.push(child.innerText || "");
      }
      return parts.filter(p => p).join("\\n");
    },
    configurable: true
  });
  dom.window.eval(inspectSrc);
  return dom;
}'''
assert old in src, "makeDom block not found"
src = src.replace(old, new)
io.open('checks/identity-patch-check.cjs', 'w', encoding='utf-8', newline='\n').write(src)
print('patched')
