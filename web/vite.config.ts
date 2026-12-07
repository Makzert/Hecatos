import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";

const brainHostTarget = process.env.VITE_BRAIN_HOST_PROXY ?? "http://127.0.0.1:9080";

const PRODUCTION_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self' http: https:; font-src 'self' data:; object-src 'none'; base-uri 'self';";

const PRODUCTION_CSP_META = `<meta http-equiv="Content-Security-Policy" content="${PRODUCTION_CSP}" />`;

/**
 * Inject a strict Content-Security-Policy meta tag only during production builds so
 * Vite's dev-server inline React Fast Refresh preamble continues to work in `vite dev`.
 */
function hecatosProductionCspPlugin(): Plugin {
  return {
    name: "hecatos-production-csp",
    apply: "build",
    transformIndexHtml(html) {
      if (html.includes('http-equiv="Content-Security-Policy"')) {
        return html;
      }
      return html.replace(/<head([^>]*)>/i, `<head$1>\n    ${PRODUCTION_CSP_META}`);
    },
  };
}

export default defineConfig({
  plugins: [react(), hecatosProductionCspPlugin()],
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: brainHostTarget,
        changeOrigin: true,
        rewrite: (path) => path.replace(/^\/api/, ""),
      },
    },
  },
});
