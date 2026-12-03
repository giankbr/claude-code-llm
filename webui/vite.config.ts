import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

// Dev server proxies the podyum web API/SSE to a running `podyum web` instance.
// Start one with: podyum web --port 5199
const API_TARGET = process.env.PODYUM_WEB || "http://127.0.0.1:5199";

// The podyum web server refuses a request whose Origin is not its own host:port.
// In dev the browser's Origin is the Vite dev server, so rewrite it on the proxy.
const fixOrigin = (proxy: any) => {
  proxy.on("proxyReq", (p: any) => p.setHeader("origin", API_TARGET));
};

export default defineConfig({
  plugins: [react()],
  base: "/",
  build: {
    outDir: "../src/orchestrator/web/ui",
    emptyOutDir: true,
    chunkSizeWarningLimit: 2000,
  },
  server: {
    port: 5173,
    proxy: {
      "/api": { target: API_TARGET, changeOrigin: true, ws: true, configure: fixOrigin },
      "/vendor": { target: API_TARGET, changeOrigin: true, configure: fixOrigin },
    },
  },
});
