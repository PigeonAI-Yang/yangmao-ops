// item 377 受管实例身份:扩展在受管浏览器内生成一次稳定实例 UUID 并持久
// 保存,profile 标记是稳定的非敏感标签(不是路径、不是账号)。服务端
// desktop_browser_runtime 表按引擎+实例+profile+新鲜心跳核对活实例,
// 身份四元组全部来自这里的自报,绝不接受服务端虚构值。
(() => {
  const KEY_UUID = "ym_instance_uuid";
  const KEY_TAG = "ym_profile_tag";
  const UUID_RE = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

  function create() {
    let pending;
    function fields() {
      return pending ??= load().catch(error => { pending = null; throw error; });
    }
    async function load() {
      const s = await chrome.storage.local.get([KEY_UUID, KEY_TAG]);
      let uuid = s[KEY_UUID];
      if (typeof uuid !== "string" || !UUID_RE.test(uuid)) {
        uuid = crypto.randomUUID();
        await chrome.storage.local.set({ [KEY_UUID]: uuid });
      }
      const tag = (typeof s[KEY_TAG] === "string" && s[KEY_TAG].trim())
        ? s[KEY_TAG].trim().slice(0, 96) : "ym-managed";
      return { instance_uuid: uuid, profile_tag: tag };
    }
    return { fields };
  }

  // 服务工作者是单例:模块级共享一个身份,所有直发调用与桌面通道同值。
  let shared = null;
  function sharedIdentity() {
    if (!shared) shared = create();
    return shared;
  }

  async function caller(engine) {
    const {instance_uuid,profile_tag}=await sharedIdentity().fields();
    return {engine,instance_id:instance_uuid,profile_id:profile_tag};
  }

  async function workWindow() {
    const windows=await chrome.windows.getAll({populate:true,windowTypes:["normal"]});
    // reader-blank is a disposable tab, not a property of the whole Chrome
    // window.  A workbench window may legitimately contain it alongside the
    // page being collected.  Rejecting the whole window made the screenshot
    // lane die as soon as that tab was left behind.
    const usable=windows.filter(w=>!w.incognito && Number.isSafeInteger(w.id) &&
      w.tabs?.some(t=>![t.url,t.pendingUrl].some(url=>url?.includes("/reader-blank#ym-"))));
    const workbench=usable.find(w=>w.tabs.some(t=>t.url?.startsWith("http://127.0.0.1:8774/")));
    const selected=workbench || usable.find(w=>w.focused) || usable[0];
    if(selected)return selected;
    // Recover inside the already-running, paired Chrome instance.  This does
    // not launch another browser process; it only restores a normal window
    // when Chrome currently has no usable one (for example after a window was
    // closed by the watchdog or an OS restore).
    try {
      const restored=await chrome.windows.create({focused:true,type:"normal",url:"http://127.0.0.1:8774/browser-extension"});
      if(restored && Number.isSafeInteger(restored.id))return restored;
    } catch {}
    throw Error("managed_window_unavailable");
  }
  globalThis.YangmaoDesktopIdentity = { create, shared: sharedIdentity, caller, workWindow };
})();
