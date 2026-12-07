import { closeSync, fstatSync, openSync, readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Credential } from "@earendil-works/pi-ai";
import type { EncryptedCredentialRecord } from "../http-stage-store.ts";

export interface CredentialsMasterKey {
  readonly key: Buffer;
  readonly keyId: string;
}

export function parseCredentialsMasterKey(raw: string): CredentialsMasterKey {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("HECATOS_CREDENTIALS_KEY is empty");
  }
  let key: Buffer;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    key = Buffer.from(trimmed, "hex");
  } else if (/^[A-Za-z0-9+/]{43}=?$/.test(trimmed) || /^[A-Za-z0-9_-]{43}=?$/.test(trimmed)) {
    const normalized = trimmed.replace(/-/g, "+").replace(/_/g, "/");
    key = Buffer.from(normalized, "base64");
    if (key.length !== 32 || key.toString("base64").slice(0, 43) !== normalized.slice(0, 43)) {
      throw new Error("HECATOS_CREDENTIALS_KEY contains non-canonical base64 encoding");
    }
  } else {
    throw new Error("HECATOS_CREDENTIALS_KEY must be 64 hex chars or canonical 32-byte base64");
  }
  if (key.length !== 32) {
    throw new Error(`HECATOS_CREDENTIALS_KEY must decode to exactly 32 bytes (got ${key.length})`);
  }
  const keyId = createHash("sha256").update(key).digest("hex").slice(0, 12);
  return { key: Buffer.from(key), keyId };
}

export function loadCredentialsMasterKey(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): CredentialsMasterKey | undefined {
  const rawInline = env.HECATOS_CREDENTIALS_KEY?.trim();
  const keyFile = env.HECATOS_CREDENTIALS_KEY_FILE?.trim();
  if (!rawInline && !keyFile) return undefined;
  if (rawInline && keyFile) {
    throw new Error("Specify either HECATOS_CREDENTIALS_KEY or HECATOS_CREDENTIALS_KEY_FILE, not both");
  }
  if (keyFile) {
    const fd = openSync(keyFile, "r");
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) {
        throw new Error(`HECATOS_CREDENTIALS_KEY_FILE is not a regular file: ${keyFile}`);
      }
      if (platform !== "win32" && (st.mode & 0o077) !== 0) {
        throw new Error(
          `HECATOS_CREDENTIALS_KEY_FILE (${keyFile}) must not be group/world accessible (mode 0${(st.mode & 0o777).toString(8)}; expected 0600 or 0400)`,
        );
      }
      const content = readFileSync(fd, "utf8");
      return parseCredentialsMasterKey(content);
    } finally {
      closeSync(fd);
    }
  }
  return parseCredentialsMasterKey(rawInline!);
}

function credentialAad(clusterId: string, providerId: string): Buffer {
  return Buffer.from(`${clusterId}\0${providerId}\0v1`, "utf8");
}

export function encryptCredentialRecord(
  providerId: string,
  credential: Credential,
  masterKey: CredentialsMasterKey,
  clusterId: string,
  updatedAt: number = Date.now(),
): EncryptedCredentialRecord {
  const pid = providerId.trim();
  if (!pid) throw new Error("providerId is required for credential encryption");
  if (!clusterId) throw new Error("clusterId is required for credential encryption");
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", masterKey.key, nonce, { authTagLength: 16 });
  cipher.setAAD(credentialAad(clusterId, pid));
  const plaintext = Buffer.from(JSON.stringify(credential), "utf8");
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    providerId: pid,
    keyId: masterKey.keyId,
    recordVersion: 0,
    nonceB64: nonce.toString("base64"),
    cipherB64: Buffer.concat([ciphertext, authTag]).toString("base64"),
    updatedAt,
  };
}

export function decryptCredentialRecord(
  record: EncryptedCredentialRecord,
  masterKey: CredentialsMasterKey,
  clusterId: string,
): Credential {
  if (!clusterId) throw new Error("clusterId is required for credential decryption");
  const nonce = Buffer.from(record.nonceB64, "base64");
  if (nonce.length !== 12) {
    throw new Error(`invalid AES-GCM nonce length for credential "${record.providerId}"`);
  }
  const combined = Buffer.from(record.cipherB64, "base64");
  if (combined.length < 16) {
    throw new Error(`invalid AES-GCM ciphertext for credential "${record.providerId}"`);
  }
  const ciphertext = combined.subarray(0, combined.length - 16);
  const authTag = combined.subarray(combined.length - 16);
  const decipher = createDecipheriv("aes-256-gcm", masterKey.key, nonce, { authTagLength: 16 });
  decipher.setAAD(credentialAad(clusterId, record.providerId));
  decipher.setAuthTag(authTag);
  const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
  const parsed = JSON.parse(plaintext) as Credential;
  if (!parsed || typeof parsed !== "object" || (parsed.type !== "api_key" && parsed.type !== "oauth")) {
    throw new Error(`decrypted credential for "${record.providerId}" is invalid`);
  }
  return parsed;
}
