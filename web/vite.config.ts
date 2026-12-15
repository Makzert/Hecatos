import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { isSameOriginProxyRequest, resolveViteHost } from "./src/vite-tailscale.ts";

function resolveBrainHostProxy(raw: string | undefined): { target: string; origin: string } {
  const target = raw?.trim() || "http://127.0.0.1:9080";
  let parsed: URL;
  try {
    parsed = new URL(target);
  } catch {
    throw new Error(`Invalid VITE_BRAIN_HOST_PROXY URL: ${target}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`VITE_BRAIN_HOST_PROXY must use http:// or https:// (got ${parsed.protocol})`);
  }
  return { target, origin: parsed.origin };
}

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

export default defineConfig(({ command }) => {
  if (command !== "serve") {
    return {
      plugins: [react(), hecatosProductionCspPlugin()],
    };
  }
  const host = resolveViteHost(process.env.VITE_HOST, command);
  const { target: brainHostTarget, origin: brainHostOrigin } = resolveBrainHostProxy(
    process.env.VITE_BRAIN_HOST_PROXY,
  );
  return {
    plugins: [react(), hecatosProductionCspPlugin()],
    server: {
      ...(host ? { host } : {}),
      port: 5173,
      allowedHosts: [".ts.net"],
      proxy: {
        "/api": {
          target: brainHostTarget,
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ""),
          configure: (proxy) => {
            proxy.on("proxyReq", (proxyReq, req) => {
              if (
                req.headers.origin &&
                isSameOriginProxyRequest(
                  req.headers.origin,
                  req.headers.host,
                  req.headers["x-forwarded-proto"],
                )
              ) {
                proxyReq.setHeader("origin", brainHostOrigin);
              }
            });
          },
        },
      },
    },
  };
});
