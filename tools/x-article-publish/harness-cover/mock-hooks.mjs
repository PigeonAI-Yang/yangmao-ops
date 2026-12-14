// B-014 离线仿真：node 模块解析钩子。把发布链对 cdp9368.mjs / node:child_process
// 的导入重定向到 mock，发布链本体一个字不改地跑——这正是验收要的：
// 测的是真实 publish-article.mjs 的判定逻辑，不是它的复印件。
import { fileURLToPath } from "node:url";

const dir = fileURLToPath(new URL(".", import.meta.url));

export async function resolve(specifier, context, nextResolve) {
  if (specifier === "node:child_process" || specifier === "child_process") {
    if (!context.parentURL || !context.parentURL.endsWith("mock-child-process.mjs")) {
      return { url: new URL("./mock-child-process.mjs", import.meta.url).href, shortCircuit: true };
    }
  }
  if (specifier.endsWith("cdp9368.mjs")) {
    return { url: new URL("./mock-cdp9368.mjs", import.meta.url).href, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
