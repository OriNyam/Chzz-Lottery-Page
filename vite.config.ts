import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [
    react(),
    {
      name: "public-chat-development-session",
      configureServer(server) {
        // Vite alone has no Pages Functions. Keep its existing public-chat workflow usable.
        // Real OAuth is exercised with `npm run dev:pages` instead.
        server.middlewares.use((request, response, next) => {
          if (request.url?.split("?")[0] !== "/api/auth/session") return next();
          response.writeHead(200, {
            "Content-Type": "application/json; charset=utf-8",
            "Cache-Control": "no-store",
          });
          response.end(JSON.stringify({ authenticated: false, available: false }));
        });
      },
    },
  ],
  server: {
    fs: {
      deny: [".env", ".env.*", "*.{crt,pem}", "**/.git/**", "**/.dev.vars", "**/.dev.vars.*"],
    },
    proxy: {
      "/api/proxy/chzzkBase": {
        target: "https://api.chzzk.naver.com",
        changeOrigin: true,
        configure: (proxy) => proxy.on("proxyReq", (request) => {
          request.removeHeader("cookie");
          request.removeHeader("authorization");
        }),
        rewrite: (path) => path.replace(/^\/api\/proxy\/chzzkBase/, ""),
      },
      "/api/proxy/gameBase": {
        target: "https://comm-api.game.naver.com",
        changeOrigin: true,
        configure: (proxy) => proxy.on("proxyReq", (request) => {
          request.removeHeader("cookie");
          request.removeHeader("authorization");
        }),
        rewrite: (path) => path.replace(/^\/api\/proxy\/gameBase/, "/nng_main"),
      },
    },
  },
});
