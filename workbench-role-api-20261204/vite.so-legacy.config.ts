import {defineConfig} from "vite";
// 隔离静态代理：指向 8774 旧实例（social-overview/role-work/open 均 404 的旧后端），
// 仅用于只读 GET 验证前端降级路径。严格只读——前端对这两个接口本就是 GET；
// 本代理不改写方法、不转发 POST 到业务写路径，不写正式数据，不停 8774。
const target = "http://127.0.0.1:8774";
const proxy = {
  "/api": {
    target,
    changeOrigin: true,
    configure: (proxy) => {
      proxy.on("proxyReq", (proxyReq) => {
        if (proxyReq.getHeader("origin")) proxyReq.setHeader("origin", target);
      });
    },
  },
};
export default defineConfig({
  preview: {port: 8798, strictPort: true, host: "127.0.0.1", proxy},
});