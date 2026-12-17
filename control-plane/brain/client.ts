import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sleep } from "../gateway/execution-policy.ts";
import { createEnvHecatosFetch } from "./tls-fetch.ts";

export class BrainAuthError extends Error {
  constructor(readonly status: number, message?: string) {
    super(message ?? `Brain authentication failed (HTTP ${status})`);
    this.name = "BrainAuthError";
  }
}

function assertNotAuthError(response: Response): void {
  if (response.status === 401 || response.status === 403) {
    throw new BrainAuthError(response.status);
  }
}

const STREAM_BACKOFF_INITIAL_MS = 250;
const STREAM_BACKOFF_MAX_MS = 5_000;
const MAX_PEER_SEEDS = 16;
const MAX_LOCATE_PEERS = 16;

export function normalizePeerOrigin(raw: string, requireHttps: boolean): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.includes("@") || trimmed.includes("?") || trimmed.includes("#")) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
  if (requireHttps && parsed.protocol !== "https:") return undefined;
  if (parsed.username || parsed.password) return undefined;
  if (parsed.pathname !== "/" || parsed.search || parsed.hash) return undefined;
  return parsed.origin;
}

export interface BrainClientOptions {
  caFile?: string;
  clientCertFile?: string;
  clientKeyFile?: string;
  fetchImpl?: typeof fetch;
}

/** User admission client. It never owns a Pi session or proposes runtime stages. */
export class BrainClient {
  private readonly seeds = new Set<string>();
  private readonly trustedOrigins = new Set<string>();
  private readonly requireHttps: boolean;
  private readonly fetchImpl: typeof fetch;
  constructor(
    private baseUrl: string,
    private readonly token?: string,
    peers: string[] = [],
    options: BrainClientOptions = {},
  ) {
    this.fetchImpl =
      options.fetchImpl ??
      createEnvHecatosFetch({
        caFile: options.caFile,
        clientCertFile: options.clientCertFile,
        clientKeyFile: options.clientKeyFile,
        includeClientCert: true,
      });
    const initialSeeds = [baseUrl, ...peers];
    this.requireHttps = initialSeeds.some((raw) => {
      try {
        return new URL(raw.trim()).protocol === "https:";
      } catch {
        return false;
      }
    });
    const normalizedBase = normalizePeerOrigin(baseUrl, this.requireHttps);
    for (const peer of initialSeeds) {
      const normalized = normalizePeerOrigin(peer, this.requireHttps);
      if (normalized) {
        this.trustedOrigins.add(normalized);
        if (this.seeds.size < MAX_PEER_SEEDS) this.seeds.add(normalized);
      }
    }
    this.baseUrl = normalizedBase ?? [...this.seeds][0] ?? baseUrl.replace(/\/$/, "");
  }
  get currentBaseUrl(): string {
    return this.baseUrl;
  }
  private headers() { return { "content-type": "application/json", ...(this.token ? { authorization: `Bearer ${this.token}` } : {}) }; }

  async locate(signal?: AbortSignal): Promise<any> {
    const visited = new Set<string>();
    const seen = new Set<string>();
    const pending: string[] = [];
    const enqueue = (target: string, front = false) => {
      if (!this.trustedOrigins.has(target)) return;
      if (seen.has(target) || seen.size >= MAX_LOCATE_PEERS) return;
      seen.add(target);
      if (front) pending.unshift(target);
      else pending.push(target);
    };
    const rememberSeed = (target: string) => {
      if (!this.trustedOrigins.has(target)) return;
      if (this.seeds.size < MAX_PEER_SEEDS) this.seeds.add(target);
    };

    const initialBase = normalizePeerOrigin(this.baseUrl, this.requireHttps);
    if (initialBase) enqueue(initialBase);
    for (const seed of this.seeds) enqueue(seed);

    while (pending.length > 0 && visited.size < MAX_LOCATE_PEERS) {
      signal?.throwIfAborted();
      const peer = pending.shift()!;
      if (visited.has(peer)) continue;
      visited.add(peer);
      try {
        const timeout = AbortSignal.timeout(3000);
        const response = await this.fetchImpl(`${peer}/health`, { headers: this.headers(), redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
        assertNotAuthError(response);
        const health = await response.json() as any;
        if (!response.ok) continue;
        if (typeof health.leaderHostUrl === "string") {
          const target = normalizePeerOrigin(health.leaderHostUrl, this.requireHttps);
          if (target && this.trustedOrigins.has(target)) {
            rememberSeed(target);
            enqueue(target, true);
          }
        }
        if (Array.isArray(health.peerHostUrls)) {
          for (const url of health.peerHostUrls) {
            if (typeof url !== "string") continue;
            const target = normalizePeerOrigin(url, this.requireHttps);
            if (!target || !this.trustedOrigins.has(target)) continue;
            rememberSeed(target);
            enqueue(target);
          }
        }
        if (health.executable && health.leadership?.protocolVersion === 2 && health.leadership?.capabilities?.includes("host-activation-v1") && health.activationId) {
          this.baseUrl = peer;
          return health;
        }
      } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof BrainAuthError) throw error;
        /* Try another known peer; no user write has been sent. */
      }
    }
    throw new Error("Brain leader is unavailable or still recovering");
  }

  async request(path: string, body?: unknown, signal?: AbortSignal, timeoutMs = 15_000): Promise<any> {
    await this.locate(signal);
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await this.fetchImpl(this.baseUrl + path, { method: body === undefined ? "GET" : "POST", headers: this.headers(), redirect: "error",
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    if (response.status === 401) {
      throw new BrainAuthError(response.status);
    }
    if (response.status === 403) {
      const parsed = await response.json().catch(() => undefined);
      if (parsed && typeof parsed === "object" && (parsed as any).error === "managed_local_resource_unsupported") {
        throw new Error(String((parsed as any).message || (parsed as any).error));
      }
      throw new BrainAuthError(response.status);
    }
    const value = await response.json();
    if (!response.ok) throw new Error(`Brain HTTP ${response.status}: ${JSON.stringify(value)}`);
    return value;
  }

  async getUnresolvedMcp(): Promise<any> {
    return this.request("/mcp/unresolved");
  }

  async reconcileMcp(input: {
    node: string;
    callInstanceId: string;
    decision: "failed" | "canceled";
    sessionId?: string;
    acknowledgeUnreached?: boolean;
    acknowledgeEpochReset?: boolean;
    acknowledgeNodeRemoved?: boolean;
    reason?: string;
  }): Promise<any> {
    return this.request("/mcp/reconcile", input);
  }

  /**
   * Session-scoped AG-UI SSE stream with automatic leader discovery, activation
   * health monitoring, and failover reconnection.
   */
  async *agUiEvents(sessionId: string, signal?: AbortSignal): AsyncGenerator<any> {
    const lifetime = new AbortController();
    const stop = () => lifetime.abort();
    signal?.addEventListener("abort", stop, { once: true });
    if (signal?.aborted) stop();
    let backoffMs = STREAM_BACKOFF_INITIAL_MS;
    try {
      while (!lifetime.signal.aborted) {
        const connection = new AbortController();
        const disconnect = () => connection.abort();
        lifetime.signal.addEventListener("abort", disconnect, { once: true });
        let monitor: ReturnType<typeof setInterval> | undefined;
        let monitoring = false;
        try {
          const health = await this.locate(connection.signal);
          const activationId = health.activationId;
          const base = this.baseUrl;
          const response = await this.fetchImpl(`${base}/sessions/${encodeURIComponent(sessionId)}/events`, {
            headers: this.headers(),
            redirect: "error",
            signal: connection.signal,
          });
          assertNotAuthError(response);
          if (!response.ok || !response.body) throw new Error(`Brain AG-UI events HTTP ${response.status}`);
          const reader = response.body.getReader();
          try {
            monitor = setInterval(() => {
              if (monitoring) return;
              monitoring = true;
              void this.fetchImpl(`${base}/health`, { headers: this.headers(), redirect: "error", signal: AbortSignal.timeout(2000) })
                .then(async (result) => {
                  const current = (await result.json()) as any;
                  if (!result.ok || !current.executable || current.activationId !== activationId) connection.abort();
                })
                .catch(() => connection.abort())
                .finally(() => {
                  monitoring = false;
                });
            }, 1000);
            const decoder = new TextDecoder();
            let pending = "";
            while (!connection.signal.aborted && !lifetime.signal.aborted) {
              const { value, done } = await reader.read();
              if (connection.signal.aborted || lifetime.signal.aborted) break;
              pending += decoder.decode(value, { stream: !done });
              let newline: number;
              while ((newline = pending.indexOf("\n")) >= 0) {
                const line = pending.slice(0, newline);
                pending = pending.slice(newline + 1);
                if (!line.startsWith("data: ")) continue;
                backoffMs = STREAM_BACKOFF_INITIAL_MS;
                yield JSON.parse(line.slice(6));
              }
              if (done) break;
            }
          } finally {
            await reader.cancel().catch(() => {});
          }
        } catch (error) {
          if (error instanceof BrainAuthError) throw error;
        } finally {
          if (monitor) clearInterval(monitor);
          connection.abort();
          lifetime.signal.removeEventListener("abort", disconnect);
        }
        if (!lifetime.signal.aborted) {
          yield { type: "CUSTOM", name: "brain_disconnect", sessionId, timestamp: Date.now(), value: {} };
          const delay = backoffMs;
          backoffMs = Math.min(STREAM_BACKOFF_MAX_MS, backoffMs * 2);
          await sleep(delay, lifetime.signal);
        }
      }
    } finally {
      lifetime.abort();
      signal?.removeEventListener("abort", stop);
    }
  }

  async *events(sessionId: string, signal?: AbortSignal): AsyncGenerator<any> {
    const lifetime=new AbortController();const stop=()=>lifetime.abort();signal?.addEventListener("abort",stop,{once:true});
    if(signal?.aborted)stop();
    let backoffMs = STREAM_BACKOFF_INITIAL_MS;
    try {
      while(!lifetime.signal.aborted){
        const connection=new AbortController();const disconnect=()=>connection.abort();lifetime.signal.addEventListener("abort",disconnect,{once:true});
        let monitor: ReturnType<typeof setInterval>|undefined;let monitoring=false;
        try{
          const health=await this.locate();const activationId=health.activationId;const base=this.baseUrl;
          const response=await this.fetchImpl(`${base}/events`,{headers:this.headers(),redirect:"error",signal:connection.signal});
          assertNotAuthError(response);
          if(!response.ok||!response.body)throw new Error(`Brain events HTTP ${response.status}`);
          const reader=response.body.getReader();
          try{
            // Subscribe first, then establish the confirmed cut. Buffered frames
            // represented by this cut are facts, not another user admission.
            const snapshotResponse=await this.fetchImpl(`${base}/sessions/${encodeURIComponent(sessionId)}`,{headers:this.headers(),redirect:"error",signal:connection.signal});
            assertNotAuthError(snapshotResponse);
            if(!snapshotResponse.ok)throw new Error(`Brain snapshot HTTP ${snapshotResponse.status}`);
            const view=await snapshotResponse.json() as any;const a=view.leadership?.activation;
            if(!a||`${a.clusterId}:${a.replicaId}:${a.activationIndex}`!==activationId)throw new Error("activation changed during snapshot");
            const formal=new Set<string>();
            for(const item of view.stages??[]){
              if(item.stage.historyDelta!==undefined)formal.add(JSON.stringify(["stage",item.stage.stageId]));
              if(item.receipt.queueEffect?.kind==="take")for(const entry of item.receipt.queueEffect.items??[])formal.add(JSON.stringify(["queue",item.stage.stageId,entry.itemId]));
            }
            backoffMs = STREAM_BACKOFF_INITIAL_MS;
            yield {type:"brain_reset",sessionId,leadership:activationId,view};
            monitor=setInterval(()=>{
              if(monitoring)return;monitoring=true;
              void this.fetchImpl(`${base}/health`,{headers:this.headers(),redirect:"error",signal:AbortSignal.timeout(2000)})
                .then(async result=>{const current=await result.json() as any;if(!result.ok||!current.executable||current.activationId!==activationId)connection.abort();})
                .catch(()=>connection.abort()).finally(()=>{monitoring=false;});
            },1000);
            const decoder=new TextDecoder();let pending="";let sequence=0;
            while(!connection.signal.aborted){
              const {value,done}=await reader.read();pending+=decoder.decode(value,{stream:!done});
              let newline:number;
              while((newline=pending.indexOf("\n"))>=0){
                const line=pending.slice(0,newline);pending=pending.slice(newline+1);if(!line.startsWith("data: "))continue;
                const event=JSON.parse(line.slice(6));if(event.sessionId!==sessionId||event.leadership!==activationId)continue;
                if(typeof event.sequence!=="number"||event.sequence<=sequence)continue;sequence=event.sequence;
                if(event.type==="message_end"){
                  if(typeof event.messageId!=="string")throw new Error("formal message identity missing");
                  if(event.index<=view.index||formal.has(event.messageId))continue;formal.add(event.messageId);
                }
                yield event;
              }
              if(done)break;
            }
          }finally{await reader.cancel().catch(()=>{});}
        }catch(error){
          if(error instanceof BrainAuthError)throw error;
          if(!lifetime.signal.aborted)yield {type:"brain_disconnect",sessionId};
        }
        finally{if(monitor)clearInterval(monitor);connection.abort();lifetime.signal.removeEventListener("abort",disconnect);}
        if(!lifetime.signal.aborted){
          const delay = backoffMs;
          backoffMs = Math.min(STREAM_BACKOFF_MAX_MS, backoffMs * 2);
          await sleep(delay, lifetime.signal);
        }
      }
    }finally{lifetime.abort();signal?.removeEventListener("abort",stop);}
  }
}

async function main(): Promise<void> {
  const [command = "health", id, ...args] = process.argv.slice(2);
  const peers = process.env.BRAIN_HOST_URLS ? JSON.parse(process.env.BRAIN_HOST_URLS) : [];
  const client = new BrainClient(process.env.BRAIN_HOST_URL ?? "http://127.0.0.1:9080", process.env.BRAIN_HOST_TOKEN, peers);
  let value: unknown;
  if (command === "health") value = await client.locate();
  else if (command === "sessions") value = await client.request("/sessions");
  else if (command === "create") value = await client.request("/sessions", { config: id ? JSON.parse(await readFile(id, "utf8")) : {} });
  else if (command === "show" && id) value = await client.request(`/sessions/${encodeURIComponent(id)}`);
  else if (command === "send" && id) {
    const operationId = process.env.BRAIN_OPERATION_ID ?? randomUUID();
    // Print the identity before sending, so a transport failure can be retried safely.
    process.stderr.write(`operationId=${operationId}\n`);
    value = await client.request(`/sessions/${encodeURIComponent(id)}/input`, { text: args.join(" "), operationId });
  } else if (["abort", "resume"].includes(command) && id) value = await client.request(`/sessions/${encodeURIComponent(id)}/${command}`, {});
  else if (command === "result" && id && args.length >= 2) value = await client.request(`/sessions/${encodeURIComponent(id)}/result`, {
    node: args[0], resultId: args[1], section: args[2] ?? "payload", offset: Number(args[3] ?? 0), limit: 1024,
  });
  else if (command === "watch" && id) {
    for await (const event of client.events(id)) {
      if (event.type === "message_end") console.log(JSON.stringify(event.message));
      else if (event.type === "brain_reset" || event.type === "brain_disconnect" || event.type === "host_error") console.log(JSON.stringify(event));
    }
    return;
  } else throw new Error("usage: brain:client health | sessions | create [config.json] | show ID | send ID TEXT | watch ID | abort ID | resume ID | result ID NODE RESULT_ID [SECTION OFFSET]");
  console.log(JSON.stringify(value, null, 2));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) void main().catch((error) => { console.error(error instanceof Error ? error.message : error); process.exitCode = 1; });
