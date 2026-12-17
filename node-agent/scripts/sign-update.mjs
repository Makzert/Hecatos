#!/usr/bin/env node
/**
 * Offline Ed25519 signing tool for Hecatos node-agent v3 updates.
 *
 * Usage:
 *   node sign-update.mjs --binary <path> (--key <hex|b64|pem> | --key-file <path>) \
 *     --os <linux|darwin|windows> --arch <amd64|arm64> --version <semver> --build-seq <int>=1+ [--out <path>]
 */

import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, sign } from "node:crypto";
import { createReadStream, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const UPDATE_SIGNATURE_DOMAIN = "hecatos-node-agent-update-v3\n";
const SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:-[A-Za-z0-9._-]+)?(?:\+[A-Za-z0-9._-]+)?$/;
const MAX_SEMVER_COMPONENT = 2147483647;

function isValidSemver(raw) {
  const m = SEMVER_RE.exec(raw);
  if (!m) return false;
  for (let i = 1; i <= 3; i++) {
    const n = Number(m[i]);
    if (!Number.isSafeInteger(n) || n < 0 || n > MAX_SEMVER_COMPONENT) return false;
  }
  return true;
}

function readDefaultBaseVersion() {
  const versionUrl = new URL("../VERSION", import.meta.url);
  let raw;
  try {
    raw = readFileSync(versionUrl, "utf8");
  } catch (err) {
    throw new Error(`Unable to read node-agent/VERSION fallback: ${err instanceof Error ? err.message : String(err)}`);
  }
  const base = raw.replace(/\r?\n$/, "");
  if (!/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.test(base) || !isValidSemver(base)) {
    throw new Error(`Invalid base version in node-agent/VERSION: ${JSON.stringify(base)}`);
  }
  return base;
}
const VALID_OS = new Set(["linux", "darwin", "windows"]);
const VALID_ARCH = new Set(["amd64", "arm64"]);
const ED25519_PKCS8_PREFIX = Buffer.from("302e020100300506032b657004220420", "hex");

function usage() {
  return [
    "Usage: sign-update.mjs --binary <path> (--key <key> | --key-file <path>) --os <os> --arch <arch> --version <semver> --build-seq <int> [--out <path>]",
    "",
    "Options:",
    "  --binary <path>      Path to compiled node-agent binary",
    "  --key <material>     Ed25519 private key (PKCS#8 PEM or 32-byte seed in hex/base64)",
    "  --key-file <path>    Path to Ed25519 private key file",
    "  --os <os>            Target OS: linux | darwin | windows",
    "  --arch <arch>        Target arch: amd64 | arm64",
    "  --version <semver>   Target agent version (X.Y.Z[-prerelease][+build])",
    "  --build-seq <int>    Monotonic positive integer build sequence (>= 1)",
    "  --out <path>         Output .sig sidecar path (default: <binary>.sig)",
    "  -h, --help           Show this help",
  ].join("\n");
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (!arg.startsWith("--")) {
      throw new Error(`Unexpected argument: ${arg}`);
    }
    const eq = arg.indexOf("=");
    let key;
    let val;
    if (eq >= 0) {
      key = arg.slice(2, eq);
      val = arg.slice(eq + 1);
    } else {
      key = arg.slice(2);
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for --${key}`);
      }
      val = argv[++i];
    }
    switch (key) {
      case "binary":
      case "key":
      case "key-file":
      case "os":
      case "arch":
      case "version":
      case "build-seq":
      case "out":
        if (Object.prototype.hasOwnProperty.call(opts, key)) {
          throw new Error(`Duplicate flag: --${key}`);
        }
        opts[key] = val;
        break;
      default:
        throw new Error(`Unknown flag: --${key}`);
    }
  }
  return opts;
}

export function parseEd25519PrivateKey(raw) {
  const trimmed = String(raw ?? "").trim();
  if (!trimmed) {
    throw new Error("Ed25519 private key is empty");
  }
  if (trimmed.includes("-----BEGIN")) {
    const keyObj = createPrivateKey({ key: trimmed, format: "pem" });
    if (keyObj.type !== "private" || keyObj.asymmetricKeyType !== "ed25519") {
      throw new Error(`Expected Ed25519 private key, got ${keyObj.asymmetricKeyType ?? keyObj.type}`);
    }
    return keyObj;
  }
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    const seed = Buffer.from(trimmed, "hex");
    return createPrivateKey({
      key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
      format: "der",
      type: "pkcs8",
    });
  }
  if (/^[A-Za-z0-9+/_-]+=*$/.test(trimmed)) {
    const stdB64 = trimmed.replaceAll("-", "+").replaceAll("_", "/");
    if (stdB64.length % 4 !== 1) {
      const seed = Buffer.from(stdB64, "base64");
      if (seed.length === 32 && seed.toString("base64").replace(/=+$/, "") === stdB64.replace(/=+$/, "")) {
        return createPrivateKey({
          key: Buffer.concat([ED25519_PKCS8_PREFIX, seed]),
          format: "der",
          type: "pkcs8",
        });
      }
    }
  }
  throw new Error("Invalid Ed25519 private key (expected PKCS#8 PEM or 32-byte raw seed in hex/base64)");
}

async function sha256File(filePath) {
  const st = statSync(filePath);
  if (!st.isFile()) {
    throw new Error(`Binary is not a regular file: ${filePath}`);
  }
  if (st.size === 0) {
    throw new Error(`Binary is empty: ${filePath}`);
  }
  const h = createHash("sha256");
  await new Promise((resolvePromise, rejectPromise) => {
    const stream = createReadStream(filePath);
    stream.on("data", (chunk) => h.update(chunk));
    stream.on("error", rejectPromise);
    stream.on("end", resolvePromise);
  });
  return h.digest("hex");
}

function buildGoToolEnv() {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((k) => k.toUpperCase() === "PATH") ?? "PATH";
  const parts = String(env[pathKey] ?? "").split(delimiter).filter(Boolean);
  if (process.platform !== "win32") {
    for (const extra of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/local/go/bin"]) {
      if (!parts.includes(extra)) parts.push(extra);
    }
  }
  env[pathKey] = parts.join(delimiter);
  return env;
}

function minimalProbeEnv() {
  const allowed = new Set(["PATH", "HOME", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]);
  const out = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && allowed.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  return out;
}

function parseLdflagsVars(rawLdflags) {
  let ldflags = rawLdflags;
  if (ldflags.startsWith('"') && ldflags.endsWith('"')) {
    ldflags = JSON.parse(ldflags);
  } else if (ldflags.startsWith("`") && ldflags.endsWith("`")) {
    ldflags = ldflags.slice(1, -1);
  }
  const tokens = [];
  const tokenRe = /'([^']*)'|"((?:\\.|[^"\\])*)"|(\S+)/g;
  for (const m of ldflags.matchAll(tokenRe)) {
    if (m[1] !== undefined) tokens.push(m[1]);
    else if (m[2] !== undefined) tokens.push(m[2].replace(/\\(.)/g, "$1"));
    else if (m[3] !== undefined) tokens.push(m[3]);
  }
  const vars = {};
  const stripOuterQuotes = (s) => {
    if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
      return s.slice(1, -1);
    }
    return s;
  };
  for (let i = 0; i < tokens.length; i++) {
    let kv = null;
    if ((tokens[i] === "-X" || tokens[i] === "--X") && i + 1 < tokens.length) {
      kv = stripOuterQuotes(tokens[++i]);
    } else if (tokens[i].startsWith("-X=")) {
      kv = stripOuterQuotes(tokens[i].slice(3));
    } else if (tokens[i].startsWith("--X=")) {
      kv = stripOuterQuotes(tokens[i].slice(4));
    }
    if (kv !== null) {
      const eq = kv.indexOf("=");
      if (eq > 0) {
        let varName = kv.slice(0, eq);
        if (varName.startsWith("node-agent.")) {
          varName = `main.${varName.slice("node-agent.".length)}`;
        }
        vars[varName] = kv.slice(eq + 1);
      }
    }
  }
  return vars;
}

function verifyCompiledBinaryMetadata(binaryPath, expectedOs, expectedArch, expectedVersion, expectedBuildSeq) {
  let goOut;
  try {
    goOut = execFileSync("go", ["version", "-m", binaryPath], {
      encoding: "utf8",
      env: buildGoToolEnv(),
      timeout: 10_000,
      windowsHide: true,
    });
  } catch (err) {
    const detail = err?.stderr ? String(err.stderr).trim() : (err instanceof Error ? err.message : String(err));
    throw new Error(`Failed to inspect Go binary metadata for ${binaryPath} via 'go version -m': ${detail}`);
  }

  let pkgPath;
  let binOs;
  let binArch;
  let hasTrimpath = false;
  let rawLdflags;
  for (const rawLine of goOut.split(/\r?\n/)) {
    if (!rawLine.startsWith("\t")) continue;
    const cols = rawLine.slice(1).split("\t");
    if (cols[0] === "path") {
      pkgPath = cols[1];
    } else if (cols[0] === "build" && cols[1]) {
      const eq = cols[1].indexOf("=");
      if (eq <= 0) continue;
      const k = cols[1].slice(0, eq);
      const v = cols[1].slice(eq + 1);
      if (k === "GOOS") binOs = v;
      else if (k === "GOARCH") binArch = v;
      else if (k === "-trimpath" && v === "true") hasTrimpath = true;
      else if (k === "-ldflags") rawLdflags = v;
    }
  }

  if (pkgPath !== "node-agent") {
    throw new Error(`Refusing to sign unexpected Go binary package ${JSON.stringify(pkgPath)} (expected "node-agent")`);
  }
  if (binOs !== expectedOs || binArch !== expectedArch) {
    throw new Error(`Binary compiled target ${binOs}/${binArch} does not match --os/--arch ${expectedOs}/${expectedArch}`);
  }
  if (!hasTrimpath && rawLdflags === undefined) {
    throw new Error(
      `Binary ${binaryPath} was compiled without -ldflags (missing -X main.buildSeq=${expectedBuildSeq}); refusing to sign default buildSeq=0 binary`,
    );
  }
  const expectedSeqStr = String(expectedBuildSeq);
  const expectedStamp = `hecatos-build-meta|${expectedVersion}|${expectedSeqStr}|end`;
  if (rawLdflags !== undefined) {
    const vars = parseLdflagsVars(rawLdflags);
    const embeddedVer = vars["main.version"] ?? readDefaultBaseVersion();
    const embeddedSeq = vars["main.buildSeq"];
    if (!embeddedSeq) {
      throw new Error(`Binary ${binaryPath} -ldflags omits -X main.buildSeq (expected ${expectedSeqStr})`);
    }
    if (embeddedVer !== expectedVersion) {
      throw new Error(`Binary embedded main.version=${JSON.stringify(embeddedVer)} does not match --version ${JSON.stringify(expectedVersion)}`);
    }
    if (embeddedSeq !== expectedSeqStr) {
      throw new Error(`Binary embedded main.buildSeq=${JSON.stringify(embeddedSeq)} does not match --build-seq ${expectedSeqStr}`);
    }
    if (vars["main.buildStamp"] !== undefined && vars["main.buildStamp"] !== "" && vars["main.buildStamp"] !== expectedStamp) {
      throw new Error(`Binary embedded main.buildStamp=${JSON.stringify(vars["main.buildStamp"])} does not match ${JSON.stringify(expectedStamp)}`);
    }
  }

  const hostOs = process.platform === "win32" ? "windows" : process.platform;
  const hostArch = process.arch === "x64" ? "amd64" : process.arch;
  if (hostOs === expectedOs && hostArch === expectedArch) {
    let probeRaw;
    try {
      probeRaw = execFileSync(resolve(binaryPath), ["--print-build-info"], {
        encoding: "utf8",
        env: minimalProbeEnv(),
        timeout: 5_000,
        windowsHide: true,
      });
    } catch (err) {
      const detail = err?.stderr ? String(err.stderr).trim() : (err instanceof Error ? err.message : String(err));
      throw new Error(`Binary ${binaryPath} failed --print-build-info verification: ${detail}`);
    }
    let info;
    try {
      info = JSON.parse(probeRaw.trim());
    } catch (err) {
      throw new Error(`Binary ${binaryPath} returned invalid --print-build-info JSON: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (
      info?.os !== expectedOs ||
      info?.arch !== expectedArch ||
      info?.version !== expectedVersion ||
      String(info?.buildSeq ?? "") !== expectedSeqStr
    ) {
      throw new Error(
        `Binary --print-build-info mismatch: got ${JSON.stringify(info)}, expected os=${expectedOs} arch=${expectedArch} version=${expectedVersion} buildSeq=${expectedSeqStr}`,
      );
    }
  } else {
    const latin1 = readFileSync(binaryPath).toString("latin1");
    const matches = [...latin1.matchAll(/hecatos-build-meta\|([A-Za-z0-9.+_-]+)\|([0-9]+)\|end/g)];
    if (matches.length !== 1) {
      throw new Error(
        `Cross-compiled binary ${binaryPath} must embed exactly one -X main.buildStamp=${expectedStamp} (found ${matches.length})`,
      );
    }
    if (matches[0][1] !== expectedVersion || matches[0][2] !== expectedSeqStr) {
      throw new Error(
        `Cross-compiled binary buildStamp (${matches[0][1]}, buildSeq=${matches[0][2]}) does not match (--version=${expectedVersion}, --build-seq=${expectedSeqStr})`,
      );
    }
  }
}

export async function signUpdateSidecar(params) {
  const binary = String(params.binary ?? "").trim();
  if (!binary) {
    throw new Error("--binary is required");
  }
  const inlineKey = params.key !== undefined ? String(params.key).trim() : "";
  const keyFile = params.keyFile !== undefined ? String(params.keyFile).trim() : "";
  if ((inlineKey === "") === (keyFile === "")) {
    throw new Error("Specify exactly one of --key or --key-file");
  }
  const os = String(params.os ?? "").trim();
  if (!VALID_OS.has(os)) {
    throw new Error(`Invalid --os ${JSON.stringify(params.os)} (expected linux, darwin, or windows)`);
  }
  const arch = String(params.arch ?? "").trim();
  if (!VALID_ARCH.has(arch)) {
    throw new Error(`Invalid --arch ${JSON.stringify(params.arch)} (expected amd64 or arm64)`);
  }
  const version = String(params.version ?? "").trim();
  if (!isValidSemver(version)) {
    throw new Error(`Invalid --version ${JSON.stringify(params.version)} (expected X.Y.Z semver with 32-bit numeric components)`);
  }
  const rawBuildSeq = String(params.buildSeq ?? "").trim();
  if (!/^[1-9][0-9]*$/.test(rawBuildSeq)) {
    throw new Error(`Invalid --build-seq ${JSON.stringify(params.buildSeq)} (expected positive integer >= 1)`);
  }
  const buildSeq = Number(rawBuildSeq);
  if (!Number.isSafeInteger(buildSeq) || buildSeq < 1) {
    throw new Error(`--build-seq out of safe integer range: ${rawBuildSeq}`);
  }

  let keyRaw = inlineKey;
  if (keyFile) {
    const st = statSync(keyFile);
    if (!st.isFile()) {
      throw new Error(`Key file is not a regular file: ${keyFile}`);
    }
    keyRaw = readFileSync(keyFile, "utf8");
  }
  const privateKey = parseEd25519PrivateKey(keyRaw);
  const sha256 = await sha256File(binary);
  verifyCompiledBinaryMetadata(binary, os, arch, version, buildSeq);
  const canonicalPayload = `${UPDATE_SIGNATURE_DOMAIN}${sha256}\n${os}/${arch}\n${version}\n${String(buildSeq)}`;
  const signature = sign(null, Buffer.from(canonicalPayload, "utf8"), privateKey).toString("base64");

  const sidecar = {
    version,
    buildSeq,
    os,
    arch,
    sha256,
    signature,
  };
  const outPath = params.out && String(params.out).trim() !== "" ? String(params.out).trim() : `${binary}.sig`;
  writeFileSync(outPath, `${JSON.stringify(sidecar, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
  return { outPath, sidecar };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(`${usage()}\n`);
    return;
  }
  const { outPath, sidecar } = await signUpdateSidecar({
    binary: opts.binary,
    key: opts.key,
    keyFile: opts["key-file"],
    os: opts.os,
    arch: opts.arch,
    version: opts.version,
    buildSeq: opts["build-seq"],
    out: opts.out,
  });
  process.stdout.write(`Signed ${outPath} (${sidecar.os}/${sidecar.arch} v${sidecar.version} buildSeq=${sidecar.buildSeq} sha256=${sidecar.sha256})\n`);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  main().catch((err) => {
    process.stderr.write(`sign-update error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
