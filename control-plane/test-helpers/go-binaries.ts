import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export type GoBinaryTarget = "brain-service" | "node-agent";

const REPO_ROOT = resolve(import.meta.dirname, "..", "..");
const BINARY_SPECS: Record<GoBinaryTarget, { dir: string; pkg: string; name: string }> = {
  "brain-service": {
    dir: join(REPO_ROOT, "brain-service"),
    pkg: "./cmd/brain-service",
    name: "brain-service",
  },
  "node-agent": {
    dir: join(REPO_ROOT, "node-agent"),
    pkg: ".",
    name: "node-agent",
  },
};

const cachedBinaries = new Map<GoBinaryTarget, string>();
let sharedBinDir: string | undefined;

function getSharedBinDir(): string {
  if (!sharedBinDir) {
    const dir = mkdtempSync(join(tmpdir(), "hecatos-test-bin-"));
    sharedBinDir = dir;
    process.once("exit", () => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup; Windows may still hold file handles briefly on abrupt exit.
      }
    });
  }
  return sharedBinDir;
}

function decodeOutput(value: unknown): string {
  if (typeof value === "string") return value.trim();
  if (Buffer.isBuffer(value)) return value.toString("utf8").trim();
  return "";
}

/**
 * Compile a Go binary from the current workspace once per test worker process.
 * Never reuses pre-existing binaries from PATH or user caches so tests always
 * validate current workspace Go source.
 */
export function ensureGoBinary(target: GoBinaryTarget): string {
  const cached = cachedBinaries.get(target);
  if (cached) return cached;

  const spec = BINARY_SPECS[target];
  const ext = process.platform === "win32" ? ".exe" : "";
  const binPath = join(getSharedBinDir(), `${spec.name}${ext}`);
  try {
    execFileSync("go", ["build", "-o", binPath, spec.pkg], {
      cwd: spec.dir,
      stdio: "pipe",
      encoding: "utf8",
    });
  } catch (error) {
    const stderr = decodeOutput((error as { stderr?: unknown } | undefined)?.stderr);
    const stdout = decodeOutput((error as { stdout?: unknown } | undefined)?.stdout);
    const detail = [stderr, stdout].filter(Boolean).join("\n");
    throw new Error(
      `failed to build Go binary "${target}" (${spec.pkg} in ${spec.dir})${detail ? `:\n${detail}` : ""}`,
      { cause: error },
    );
  }
  cachedBinaries.set(target, binPath);
  return binPath;
}
