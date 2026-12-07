import { readFileSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import tls from "node:tls";

export interface HecatosFetchTlsOptions {
  caFile?: string;
  clientCertFile?: string;
  clientKeyFile?: string;
}

const agentCache = new Map<string, https.Agent>();

function getCachedAgent(caFile: string, clientCertFile: string, clientKeyFile: string): https.Agent {
  const key = `${caFile}\0${clientCertFile}\0${clientKeyFile}`;
  const existing = agentCache.get(key);
  if (existing) return existing;
  const opts: https.AgentOptions = {
    // keepAlive: false ensures zero ref'd idle sockets that could hang CLI or test exit,
    // while maxCachedSessions preserves fast TLS handshakes and avoids globalAgent.getName()
    // serializing ~180 KiB of CA PEMs on every request.
    keepAlive: false,
    maxCachedSessions: 100,
    rejectUnauthorized: true,
  };
  if (caFile) {
    opts.ca = [...tls.rootCertificates, readFileSync(caFile, "utf8")];
  }
  if (clientCertFile && clientKeyFile) {
    opts.cert = readFileSync(clientCertFile, "utf8");
    opts.key = readFileSync(clientKeyFile, "utf8");
  }
  const agent = new https.Agent(opts);
  agentCache.set(key, agent);
  return agent;
}

function validateAndNormalizeTlsOptions(options?: HecatosFetchTlsOptions): {
  caFile: string;
  clientCertFile: string;
  clientKeyFile: string;
} {
  const caFile = options?.caFile?.trim() ?? "";
  const clientCertFile = options?.clientCertFile?.trim() ?? "";
  const clientKeyFile = options?.clientKeyFile?.trim() ?? "";
  if (Boolean(clientCertFile) !== Boolean(clientKeyFile)) {
    throw new Error("mTLS client configuration requires both clientCertFile and clientKeyFile");
  }
  return { caFile, clientCertFile, clientKeyFile };
}

async function fetchWithAgent(
  agent: https.Agent,
  input: string | URL | Request,
  init?: RequestInit,
): Promise<Response> {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  const parsed = new URL(rawUrl);
  if (parsed.protocol !== "https:") {
    return globalThis.fetch(input, init);
  }

  const method = (init?.method ?? (input instanceof Request ? input.method : "GET")).toUpperCase();
  const headersObj: Record<string, string> = {};
  const mergeHeaders = (src?: RequestInit["headers"]) => {
    if (!src) return;
    if (src instanceof Headers) {
      src.forEach((v, k) => { headersObj[k.toLowerCase()] = v; });
    } else if (Array.isArray(src)) {
      for (const [k, v] of src) headersObj[k.toLowerCase()] = v;
    } else {
      for (const [k, v] of Object.entries(src)) {
        if (v !== undefined) headersObj[k.toLowerCase()] = String(v);
      }
    }
  };
  if (input instanceof Request) mergeHeaders(input.headers);
  mergeHeaders(init?.headers);

  let bodyBuf: Buffer | undefined;
  const rawBody = init?.body;
  if (rawBody !== undefined && rawBody !== null) {
    if (typeof rawBody === "string") {
      bodyBuf = Buffer.from(rawBody, "utf8");
    } else if (rawBody instanceof Uint8Array) {
      bodyBuf = Buffer.from(rawBody);
    } else if (rawBody instanceof ArrayBuffer) {
      bodyBuf = Buffer.from(new Uint8Array(rawBody));
    } else {
      bodyBuf = Buffer.from(String(rawBody), "utf8");
    }
    if (!("content-length" in headersObj)) {
      headersObj["content-length"] = String(bodyBuf.byteLength);
    }
  }

  const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined);
  if (signal?.aborted) {
    throw signal.reason ?? new DOMException("The operation was aborted.", "AbortError");
  }

  return new Promise<Response>((resolve, reject) => {
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    const req: http.ClientRequest = https.request(
      {
        protocol: parsed.protocol,
        hostname,
        port: parsed.port || 443,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: headersObj,
        agent,
        rejectUnauthorized: true,
      },
      (res) => {
        const status = res.statusCode ?? 500;
        if (init?.redirect === "error" && status >= 300 && status < 400 && res.headers.location) {
          res.resume();
          reject(new TypeError(`redirect disallowed (HTTP ${status})`));
          return;
        }
        const respHeaders = new Headers();
        for (const [key, val] of Object.entries(res.headers)) {
          if (val === undefined) continue;
          if (Array.isArray(val)) {
            for (const item of val) respHeaders.append(key, item);
          } else {
            respHeaders.set(key, val);
          }
        }
        const isNullBody = status === 204 || status === 205 || status === 304 || method === "HEAD";
        if (isNullBody) {
          res.resume();
          resolve(new Response(null, { status, statusText: res.statusMessage ?? "", headers: respHeaders }));
          return;
        }
        const bodyStream = Readable.toWeb(res) as ReadableStream<Uint8Array>;
        resolve(new Response(bodyStream, { status, statusText: res.statusMessage ?? "", headers: respHeaders }));
      },
    );

    const onAbort = () => {
      req.destroy(signal?.reason instanceof Error ? signal.reason : new DOMException("The operation was aborted.", "AbortError"));
    };
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
      req.on("close", () => signal.removeEventListener("abort", onAbort));
    }
    req.on("error", reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

/**
 * Creates a fetch-compatible function supporting private CA PEM trust and optional
 * mutual TLS client certificates using a dedicated reusable https.Agent (without
 * keepAlive idle sockets that hang CLI/test exit).
 */
export function createHecatosFetch(options?: HecatosFetchTlsOptions): typeof fetch {
  const { caFile, clientCertFile, clientKeyFile } = validateAndNormalizeTlsOptions(options);
  if (!caFile && !clientCertFile) {
    // Delegate dynamically to globalThis.fetch so runtime/test mocks remain transparent.
    return ((input: string | URL | Request, init?: RequestInit) => globalThis.fetch(input, init)) as typeof fetch;
  }
  const agent = getCachedAgent(caFile, clientCertFile, clientKeyFile);
  return ((input: string | URL | Request, init?: RequestInit) => fetchWithAgent(agent, input, init)) as typeof fetch;
}

/**
 * Creates a fetch function that dynamically resolves HECATOS_BRAIN_CA_FILE (and optionally
 * HECATOS_BRAIN_CLIENT_CERT / HECATOS_BRAIN_CLIENT_KEY) on each request, caching agents
 * per unique TLS file tuple. Never leaks client certs when includeClientCert is false.
 */
export function createEnvHecatosFetch(options?: HecatosFetchTlsOptions & { includeClientCert?: boolean }): typeof fetch {
  const pinnedCa = options?.caFile;
  const pinnedCert = options?.clientCertFile;
  const pinnedKey = options?.clientKeyFile;
  const includeClientCert = options?.includeClientCert ?? false;
  // Fail closed eagerly if explicit options are half-configured.
  validateAndNormalizeTlsOptions({ caFile: pinnedCa, clientCertFile: pinnedCert, clientKeyFile: pinnedKey });

  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const caFile = pinnedCa ?? process.env.HECATOS_BRAIN_CA_FILE;
    const clientCertFile = pinnedCert ?? (includeClientCert ? process.env.HECATOS_BRAIN_CLIENT_CERT : undefined);
    const clientKeyFile = pinnedKey ?? (includeClientCert ? process.env.HECATOS_BRAIN_CLIENT_KEY : undefined);
    const normalized = validateAndNormalizeTlsOptions({ caFile, clientCertFile, clientKeyFile });
    if (!normalized.caFile && !normalized.clientCertFile) {
      return globalThis.fetch(input, init);
    }
    const agent = getCachedAgent(normalized.caFile, normalized.clientCertFile, normalized.clientKeyFile);
    return fetchWithAgent(agent, input, init);
  }) as typeof fetch;
}

/** Backward-compatible alias for CA-only TLS fetch. */
export function createCaAwareFetch(caFile?: string): typeof fetch {
  return createHecatosFetch({ caFile });
}
