import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative, resolve, sep } from "node:path";

const CONTROL_PLANE_ROOT = resolve(import.meta.dirname, "..");
const SKIP_DIRS = new Set(["node_modules", "dist", "test-helpers"]);

const MODES = {
  unit: { root: CONTROL_PLANE_ROOT, suffix: ".test.ts" },
  "brain-integration": { root: join(CONTROL_PLANE_ROOT, "brain"), suffix: ".integration.ts" },
  "gateway-integration": { root: join(CONTROL_PLANE_ROOT, "gateway"), suffix: ".integration.ts" },
};

function discoverFiles(dir, suffix, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith(".") || SKIP_DIRS.has(entry.name)) continue;
      discoverFiles(join(dir, entry.name), suffix, out);
    } else if (entry.isFile() && entry.name.endsWith(suffix)) {
      const rel = relative(CONTROL_PLANE_ROOT, join(dir, entry.name)).split(sep).join("/");
      out.push(rel);
    }
  }
  return out;
}

const mode = process.argv[2];
if (!mode || !Object.hasOwn(MODES, mode)) {
  console.error(`Usage: node test-helpers/run-tests.mjs <${Object.keys(MODES).join("|")}> [node --test args...]`);
  process.exit(1);
}

const { root, suffix } = MODES[mode];
const files = discoverFiles(root, suffix).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
if (files.length === 0) {
  console.error(`No test files matching *${suffix} found under ${root}`);
  process.exit(1);
}

let tsxCli;
try {
  const require = createRequire(import.meta.url);
  tsxCli = require.resolve("tsx/cli");
} catch (error) {
  console.error(
    `Failed to resolve "tsx/cli" (${error instanceof Error ? error.message : String(error)}). Run "npm ci" in control-plane first.`,
  );
  process.exit(1);
}

const rawExtraArgs = process.argv.slice(3);
const extraArgs = rawExtraArgs[0] === "--" ? rawExtraArgs.slice(1) : rawExtraArgs;
const dashIdx = extraArgs.indexOf("--");
const preDashArgs = dashIdx === -1 ? extraArgs : extraArgs.slice(0, dashIdx);
const postDashArgs = dashIdx === -1 ? [] : extraArgs.slice(dashIdx);

const testEnv = { ...process.env };
delete testEnv.HECATOS_NODES_CONFIG;
delete testEnv.HECATOS_NODE_AGENT_DIR;
delete testEnv.PI_NODES_CONFIG;
delete testEnv.PI_NODE_AGENT_DIR;

const child = spawn(process.execPath, [tsxCli, "--test", ...preDashArgs, ...files, ...postDashArgs], {
  cwd: CONTROL_PLANE_ROOT,
  env: testEnv,
  stdio: "inherit",
});

const forwardSignal = (signal) => {
  if (child.exitCode === null && child.signalCode === null) {
    try {
      child.kill(signal);
    } catch {
      // Child already exited.
    }
  }
};

process.on("SIGINT", forwardSignal);
process.on("SIGTERM", forwardSignal);

child.on("error", (error) => {
  process.off("SIGINT", forwardSignal);
  process.off("SIGTERM", forwardSignal);
  console.error(`Failed to launch tsx test runner: ${error.message}`);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  process.off("SIGINT", forwardSignal);
  process.off("SIGTERM", forwardSignal);
  if (signal) {
    try {
      process.kill(process.pid, signal);
    } catch {
      process.exit(1);
    }
    return;
  }
  process.exit(code ?? 1);
});
