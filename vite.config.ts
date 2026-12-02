import {defineConfig} from "vite";
export default defineConfig({
  server: {
    port: 5199,
    strictPort: true,
    host: "127.0.0.1",
    proxy: {
      "/api": {target: "http://127.0.0.1:8774", changeOrigin: true},
    },
  },
});