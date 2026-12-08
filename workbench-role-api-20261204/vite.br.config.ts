import {defineConfig} from "vite";
// 代理目标可用环境变量 BR_PROXY_TARGET 覆盖（隔离库联调时指向新版后端实例端口），默认 8786。
const target = process.env.BR_PROXY_TARGET || "http://127.0.0.1:8786";
const proxy = {
  "/api": {
    target,
    changeOrigin: true,
    // 后端 same_host 校验要求 Origin（若存在）为后端本机地址；
    // 浏览器经本代理时 Origin 是前端端口，需在代理层改写为后端本机地址，仅用于隔离库联调。
    configure: (proxy) => {
      proxy.on("proxyReq", (proxyReq) => {
        if (proxyReq.getHeader("origin")) {
          proxyReq.setHeader("origin", target);
        }
      });
    },
  },
};
export default defineConfig({
  server: {port: 8787, strictPort: true, host: "127.0.0.1", proxy},
  preview: {port: 8795, strictPort: true, host: "127.0.0.1", proxy},
});
