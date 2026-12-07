import type { IncomingMessage } from "node:http";

export function isJsonContentType(header: string | string[] | undefined): boolean {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== "string") return false;
  const mediaType = value.split(";")[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

export class RequestBodyTooLargeError extends Error {
  constructor() {
    super("request too large");
    this.name = "RequestBodyTooLargeError";
  }
}

export async function readJson(request: IncomingMessage): Promise<any> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 4 * 1024 * 1024) throw new RequestBodyTooLargeError();
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

export async function readJsonObject(
  request: IncomingMessage,
  send: (status: number, value: unknown) => void,
  options?: { invalidJsonEnvelope?: "simple" | "detailed" },
): Promise<Record<string, any> | undefined> {
  if (!isJsonContentType(request.headers["content-type"])) {
    send(415, { error: "unsupported_media_type", message: "Content-Type must be application/json" });
    return undefined;
  }
  let input: unknown;
  try {
    input = await readJson(request);
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      send(413, { error: "request_too_large" });
      return undefined;
    }
    if (options?.invalidJsonEnvelope === "detailed") {
      if (error instanceof SyntaxError) {
        send(400, { error: "invalid_json", message: error.message });
        return undefined;
      }
      throw error;
    }
    send(400, { error: "invalid JSON body" });
    return undefined;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    send(400, { error: "JSON object body is required" });
    return undefined;
  }
  return input as Record<string, any>;
}
