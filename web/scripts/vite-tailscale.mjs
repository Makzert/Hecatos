import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptsDir = dirname(fileURLToPath(import.meta.url));
const webDir = resolve(scriptsDir, "..");
const require = createRequire(import.meta.url);
const viteBin = require.resolve("vite/bin/vite.js");

const child = spawn(process.execPath, [viteBin, ...process.argv.slice(2)], {
  cwd: webDir,
  stdio: "inherit",
  env: {
    ...process.env,
    VITE_HOST: "tailscale",
  },
});

const forwardSignal = (signal) => {
  if (child.exitCode === null && child.signalCode === null) {
    child.kill(signal);
  }
};

const onSigInt = () => forwardSignal("SIGINT");
const onSigTerm = () => forwardSignal("SIGTERM");

process.on("SIGINT", onSigInt);
process.on("SIGTERM", onSigTerm);

const cleanupSignals = () => {
  process.off("SIGINT", onSigInt);
  process.off("SIGTERM", onSigTerm);
};

child.on("error", (err) => {
  cleanupSignals();
  console.error(err.message);
  process.exit(1);
});

child.on("exit", (code, signal) => {
  cleanupSignals();
  if (signal) {
    if (process.platform !== "win32") {
      process.kill(process.pid, signal);
    } else {
      process.exit(1);
    }
    return;
  }
  process.exit(code ?? 1);
});
