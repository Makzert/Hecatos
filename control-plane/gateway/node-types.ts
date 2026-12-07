export type NodeTransport = "https" | "tailscale" | "legacy-http";

export interface NodeConfig {
  name: string;
  url: string;
  token: string;
  approval?: boolean;
  transport?: NodeTransport;
  allowInsecureHttp?: boolean;
}
