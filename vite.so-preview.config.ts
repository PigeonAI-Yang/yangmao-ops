import {defineConfig} from "vite";
const target = "http://127.0.0.1:8790";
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
  preview: {port: 8797, strictPort: true, host: "127.0.0.1", proxy},
});