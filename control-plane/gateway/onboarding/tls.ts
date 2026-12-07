import {
  createHash,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
  X509Certificate,
} from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { isIP } from "node:net";
import { hostname as osHostname } from "node:os";
import { join } from "node:path";
import { parseIpOctets } from "../node-client.ts";
import type { BootstrapConfig } from "./config.ts";
import { lanIP } from "./network.ts";

export { parseIpOctets };

const CERT_VALIDITY_MS = 30 * 24 * 60 * 60 * 1000;
const CERT_RENEW_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CERT_CLOCK_SKEW_MS = 5 * 60 * 1000;

export interface OnboardingTlsInfo {
  scheme: "https" | "http";
  spkiPin?: string;
  certSha256?: string;
}

export interface OnboardingTlsMaterial {
  certPem: string;
  keyPem: string;
  spkiPin: string;
  certSha256: string;
}

export interface OnboardingTlsOptions {
  tlsCertFile?: string;
  tlsKeyFile?: string;
  tlsDir?: string;
  allowInsecureHttp?: boolean;
}

export type ResolvedOnboardingTls =
  | { mode: "http"; info: OnboardingTlsInfo }
  | { mode: "https"; info: OnboardingTlsInfo; material: OnboardingTlsMaterial };

function derLength(len: number): Buffer {
  if (len < 0x80) return Buffer.from([len]);
  const bytes: number[] = [];
  let n = len;
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}

function derTlv(tag: number, content: Buffer): Buffer {
  return Buffer.concat([Buffer.from([tag]), derLength(content.length), content]);
}

function derSequence(...items: Buffer[]): Buffer {
  return derTlv(0x30, Buffer.concat(items));
}

function derSet(...items: Buffer[]): Buffer {
  return derTlv(0x31, Buffer.concat(items));
}

function derOid(dotted: string): Buffer {
  const parts = dotted.split(".").map((s) => Number(s));
  if (parts.length < 2 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid OID: ${dotted}`);
  }
  const out: number[] = [40 * parts[0]! + parts[1]!];
  for (let i = 2; i < parts.length; i++) {
    let val = parts[i]!;
    if (val === 0) {
      out.push(0);
      continue;
    }
    const octets: number[] = [];
    while (val > 0) {
      octets.unshift(val & 0x7f);
      val >>>= 7;
    }
    for (let j = 0; j < octets.length - 1; j++) {
      octets[j]! |= 0x80;
    }
    out.push(...octets);
  }
  return derTlv(0x06, Buffer.from(out));
}

/**
 * Encode an unsigned big-endian byte buffer as a minimal positive DER INTEGER:
 * strip redundant leading zeros, ensure non-zero, and prefix 0x00 only if MSB is set.
 */
export function encodeDerPositiveInteger(raw: Buffer): Buffer {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0x00) {
    start++;
  }
  let trimmed = raw.subarray(start);
  if (trimmed.length === 0 || (trimmed.length === 1 && trimmed[0] === 0x00)) {
    trimmed = Buffer.from([0x01]);
  }
  if ((trimmed[0]! & 0x80) !== 0) {
    trimmed = Buffer.concat([Buffer.from([0x00]), trimmed]);
  }
  return derTlv(0x02, trimmed);
}

function derSmallInteger(value: number): Buffer {
  if (!Number.isInteger(value) || value < 0 || value > 127) {
    throw new Error(`Unsupported small integer: ${value}`);
  }
  return derTlv(0x02, Buffer.from([value]));
}

function derBitString(bytes: Buffer, unusedBits = 0): Buffer {
  return derTlv(0x03, Buffer.concat([Buffer.from([unusedBits]), bytes]));
}

function derOctetString(bytes: Buffer): Buffer {
  return derTlv(0x04, bytes);
}

function derUtf8String(value: string): Buffer {
  return derTlv(0x0c, Buffer.from(value, "utf8"));
}

function derTime(date: Date): Buffer {
  const year = date.getUTCFullYear();
  const pad = (n: number, width = 2) => String(n).padStart(width, "0");
  const suffix = `${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  // RFC 5280 4.1.2.5: dates through 2049 MUST use UTCTime (0x17); >= 2050 use GeneralizedTime (0x18).
  if (year >= 1950 && year < 2050) {
    return derTlv(0x17, Buffer.from(`${pad(year % 100)}${suffix}`, "ascii"));
  }
  return derTlv(0x18, Buffer.from(`${pad(year, 4)}${suffix}`, "ascii"));
}

function derToPem(label: string, der: Buffer): string {
  const b64 = der.toString("base64");
  const lines = b64.match(/.{1,64}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join("\n")}\n-----END ${label}-----\n`;
}

// RFC 5758 Section 3.2: ecdsa-with-SHA256 MUST omit AlgorithmIdentifier parameters (no NULL).
const ECDSA_WITH_SHA256_ALG_ID = derSequence(derOid("1.2.840.10045.4.3.2"));

function derExtension(oid: string, critical: boolean, value: Buffer): Buffer {
  const parts = [derOid(oid)];
  if (critical) parts.push(Buffer.from([0x01, 0x01, 0xff]));
  parts.push(derOctetString(value));
  return derSequence(...parts);
}

export function computeCertPins(certPem: string): {
  spkiPin: string;
  certSha256: string;
  x509: X509Certificate;
} {
  const x509 = new X509Certificate(certPem);
  const spkiDer = x509.publicKey.export({ type: "spki", format: "der" });
  const spkiPin = "sha256//" + createHash("sha256").update(spkiDer).digest("base64");
  const certSha256 = createHash("sha256").update(x509.raw).digest("hex");
  return { spkiPin, certSha256, x509 };
}

/**
 * Pure node:crypto self-signed ECDSA P-256 X.509 v3 certificate generator.
 * Zero openssl CLI dependency; produces RFC 5758 / DER-compliant certs accepted
 * by Node https, OpenSSL, and Apple SecureTransport (curl on macOS).
 */
export function generateSelfSignedOnboardingCert(
  lanIp: string = lanIP(),
  hostname: string = osHostname(),
  nowMs: number = Date.now(),
): OnboardingTlsMaterial {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spkiDer = publicKey.export({ type: "spki", format: "der" });

  const name = derSequence(
    derSet(
      derSequence(derOid("2.5.4.3"), derUtf8String("hecatos-onboarding")),
    ),
  );

  const notBefore = new Date(nowMs - CERT_CLOCK_SKEW_MS);
  const notAfter = new Date(nowMs + CERT_VALIDITY_MS);
  const validity = derSequence(derTime(notBefore), derTime(notAfter));

  const sanEntries: Buffer[] = [];
  const seenIpHex = new Set<string>();
  for (const candidateIp of [lanIp, "127.0.0.1", "::1"]) {
    const octets = parseIpOctets(candidateIp);
    if (!octets) continue;
    const hex = octets.toString("hex");
    if (seenIpHex.has(hex)) continue;
    seenIpHex.add(hex);
    sanEntries.push(derTlv(0x87, octets));
  }

  const seenDns = new Set<string>();
  for (const candidateHost of ["localhost", hostname]) {
    const trimmed = candidateHost?.trim() ?? "";
    if (!trimmed || trimmed.length > 253) continue;
    if (isIP(trimmed.replace(/^\[|\]$/g, "").split("%")[0] ?? "")) continue;
    if (!/^[A-Za-z0-9.-]+$/.test(trimmed)) continue;
    const lower = trimmed.toLowerCase();
    if (seenDns.has(lower)) continue;
    seenDns.add(lower);
    sanEntries.push(derTlv(0x82, Buffer.from(trimmed, "ascii")));
  }

  const extensions = derSequence(
    // BasicConstraints (2.5.29.19, critical): cA = FALSE (default omitted)
    derExtension("2.5.29.19", true, derSequence()),
    // KeyUsage (2.5.29.15, critical): digitalSignature (bit 0 = 0x80, 7 unused bits)
    derExtension("2.5.29.15", true, derBitString(Buffer.from([0x80]), 7)),
    // ExtKeyUsage (2.5.29.37): id-kp-serverAuth (1.3.6.1.5.5.7.3.1)
    derExtension("2.5.29.37", false, derSequence(derOid("1.3.6.1.5.5.7.3.1"))),
    // SubjectAltName (2.5.29.17)
    derExtension("2.5.29.17", false, derSequence(...sanEntries)),
  );

  const tbsDer = derSequence(
    derTlv(0xa0, derSmallInteger(2)), // v3
    encodeDerPositiveInteger(randomBytes(16)),
    ECDSA_WITH_SHA256_ALG_ID,
    name, // issuer
    validity,
    name, // subject (self-signed)
    spkiDer,
    derTlv(0xa3, extensions),
  );

  const signature = sign("sha256", tbsDer, privateKey);
  const certDer = derSequence(
    tbsDer,
    ECDSA_WITH_SHA256_ALG_ID,
    derBitString(signature, 0),
  );
  const certPem = derToPem("CERTIFICATE", certDer);
  const keyPem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();

  // Verify generated certificate parses cleanly with Node's X509Certificate.
  const { spkiPin, certSha256 } = computeCertPins(certPem);
  return { certPem, keyPem, spkiPin, certSha256 };
}

function loadConfiguredCertPair(certFile: string, keyFile: string): OnboardingTlsMaterial {
  const certPem = readFileSync(certFile, "utf8");
  const keyPem = readFileSync(keyFile, "utf8");
  const { spkiPin, certSha256, x509 } = computeCertPins(certPem);
  const privKey = createPrivateKey(keyPem);
  if (!x509.checkPrivateKey(privKey)) {
    throw new Error(`Onboarding TLS key (${keyFile}) does not match certificate (${certFile})`);
  }
  return { certPem, keyPem, spkiPin, certSha256 };
}

function tryLoadPersistedCertPair(
  certPath: string,
  keyPath: string,
  currentLanIp: string,
  nowMs: number = Date.now(),
): OnboardingTlsMaterial | null {
  if (!existsSync(certPath) || !existsSync(keyPath)) return null;
  try {
    const keyStat = statSync(keyPath);
    if (!keyStat.isFile()) return null;
    if (process.platform !== "win32" && (keyStat.mode & 0o077) !== 0) {
      return null;
    }
    const certStat = statSync(certPath);
    if (!certStat.isFile()) return null;

    const certPem = readFileSync(certPath, "utf8");
    const keyPem = readFileSync(keyPath, "utf8");
    const { spkiPin, certSha256, x509 } = computeCertPins(certPem);
    const privKey = createPrivateKey(keyPem);
    if (!x509.checkPrivateKey(privKey)) return null;

    const notBefore = Date.parse(x509.validFrom);
    const notAfter = Date.parse(x509.validTo);
    if (!Number.isFinite(notBefore) || !Number.isFinite(notAfter)) return null;
    if (notBefore > nowMs || notAfter - nowMs < CERT_RENEW_WINDOW_MS) return null;

    if (!x509.checkIP(currentLanIp)) return null;
    if (!x509.checkIP("127.0.0.1")) return null;
    if (!x509.checkIP("::1")) return null;
    if (!x509.checkHost("localhost")) return null;

    return { certPem, keyPem, spkiPin, certSha256 };
  } catch {
    return null;
  }
}

function persistCertPair(tlsDir: string, material: OnboardingTlsMaterial): void {
  mkdirSync(tlsDir, { recursive: true });
  const certPath = join(tlsDir, "onboarding-tls.crt");
  const keyPath = join(tlsDir, "onboarding-tls.key");
  const suffix = randomUUID();
  const tmpCert = `${certPath}.tmp-${suffix}`;
  const tmpKey = `${keyPath}.tmp-${suffix}`;
  try {
    writeFileSync(tmpKey, material.keyPem, { mode: 0o600, flag: "wx" });
    if (process.platform !== "win32") chmodSync(tmpKey, 0o600);
    writeFileSync(tmpCert, material.certPem, { mode: 0o644, flag: "wx" });
    renameSync(tmpKey, keyPath);
    renameSync(tmpCert, certPath);
  } finally {
    for (const tmp of [tmpKey, tmpCert]) {
      try {
        if (existsSync(tmp)) unlinkSync(tmp);
      } catch {
        // Best-effort cleanup of temp cert/key files.
      }
    }
  }
}

function resolveConfiguredCertFiles(
  opts?: OnboardingTlsOptions,
  bootstrap?: BootstrapConfig,
  env: NodeJS.ProcessEnv = process.env,
): { certFile?: string; keyFile?: string } {
  if (opts?.tlsCertFile !== undefined || opts?.tlsKeyFile !== undefined) {
    return {
      certFile: opts.tlsCertFile?.trim() || undefined,
      keyFile: opts.tlsKeyFile?.trim() || undefined,
    };
  }
  if (bootstrap?.tlsCertFile !== undefined || bootstrap?.tlsKeyFile !== undefined) {
    return {
      certFile: bootstrap.tlsCertFile?.trim() || undefined,
      keyFile: bootstrap.tlsKeyFile?.trim() || undefined,
    };
  }
  if (env.HECATOS_ONBOARD_TLS_CERT !== undefined || env.HECATOS_ONBOARD_TLS_KEY !== undefined) {
    return {
      certFile: env.HECATOS_ONBOARD_TLS_CERT?.trim() || undefined,
      keyFile: env.HECATOS_ONBOARD_TLS_KEY?.trim() || undefined,
    };
  }
  return {};
}

function resolveAllowInsecureHttp(
  opts?: OnboardingTlsOptions,
  bootstrap?: BootstrapConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (opts?.allowInsecureHttp !== undefined) return Boolean(opts.allowInsecureHttp);
  if (bootstrap?.allowInsecureHttp !== undefined) return Boolean(bootstrap.allowInsecureHttp);
  return env.HECATOS_ONBOARD_ALLOW_INSECURE_HTTP === "1";
}

export function resolveOnboardingTls(
  opts?: OnboardingTlsOptions,
  bootstrap?: BootstrapConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedOnboardingTls {
  const { certFile, keyFile } = resolveConfiguredCertFiles(opts, bootstrap, env);
  if (Boolean(certFile) !== Boolean(keyFile)) {
    throw new Error("Onboarding TLS requires both tlsCertFile and tlsKeyFile");
  }

  const allowInsecureHttp = resolveAllowInsecureHttp(opts, bootstrap, env);
  if (allowInsecureHttp && (certFile || keyFile)) {
    throw new Error("Onboarding allowInsecureHttp cannot be combined with tlsCertFile/tlsKeyFile");
  }
  if (allowInsecureHttp) {
    return { mode: "http", info: { scheme: "http" } };
  }

  let material: OnboardingTlsMaterial;
  if (certFile && keyFile) {
    material = loadConfiguredCertPair(certFile, keyFile);
  } else if (opts?.tlsDir) {
    const certPath = join(opts.tlsDir, "onboarding-tls.crt");
    const keyPath = join(opts.tlsDir, "onboarding-tls.key");
    const currentIp = lanIP();
    material = tryLoadPersistedCertPair(certPath, keyPath, currentIp) ?? (() => {
      const generated = generateSelfSignedOnboardingCert(currentIp);
      persistCertPair(opts.tlsDir!, generated);
      return generated;
    })();
  } else {
    material = generateSelfSignedOnboardingCert();
  }

  return {
    mode: "https",
    info: {
      scheme: "https",
      spkiPin: material.spkiPin,
      certSha256: material.certSha256,
    },
    material,
  };
}
