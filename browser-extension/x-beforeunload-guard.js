// 冻结三件套之二(2026-12-09 站长亲令修复,实证根因):X 的撰写页路由对
// 未发草稿挂 beforeunload。自动化导航(chrome.tabs.update)触发平台模态
// 「离开此网站?」对话框,冻结整个共享浏览器实例的 JS 面——executeScript
// 永悬、发布车道单线程饿死、扫描线连带停摆。本脚本在 document_start 于
// MAIN world 注册捕获型监听,阻止页面对 beforeunload 注册任何处理器;
// 没有处理器就没有模态,导航自由发生。
//
// 边界:只中和 beforeunload 这一类事件,不触碰 X 的其他逻辑;草稿内容
// 仍由 X 自身的自动保存/本地存储机制承担,与 beforeunload 提示无关。
// 自动化路径的草稿留存由发布链自身的 draft_retained 语义负责,不靠该
// 提示。用户手动关页/导航也不再弹提示——这是本扩展存在前提下的既定
// 取舍(本扩展专用浏览器由自动化全权使用)。
(function(){
  "use strict";
  try{
    window.addEventListener("beforeunload",function(event){
      event.stopImmediatePropagation();
    },true);
    // onbeforeunload 属性型挂载同样是死路:直接赋 returnValue 会触发
    // 模态。用 defineProperty 拦截赋值——写入被吞掉,读取恒 null。
    try{
      Object.defineProperty(window,"onbeforeunload",{
        configurable:true,
        get:function(){return null;},
        set:function(){/* 吞掉:属性型 beforeunload 挂载永不生效 */},
      });
    }catch(error){/* 属性已被占用时退一步,仅靠捕获监听兜底 */}
  }catch(error){/* 中和失败不致命:注入超时兜底仍然在场 */}
})();
