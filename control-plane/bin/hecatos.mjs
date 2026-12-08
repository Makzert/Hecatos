#!/usr/bin/env node
import { existsSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

if (Number(process.versions.node.split(".")[0]) < 22) {
  process.stderr.write(`Hecatos requires Node.js 22+ (detected v${process.versions.node}).\n`);
  process.exit(1);
}

const entryFile = realpathSync(fileURLToPath(import.meta.url));
const entryDir = dirname(entryFile);
const packageRoot = resolve(entryDir, "..");
const requireFromEntry = createRequire(entryFile);
const isNestedInNodeModules = packageRoot.split(sep).includes("node_modules");
const requiredDeps = ["tsx", "@earendil-works/pi-ai", "typebox"];

let tsxLoaderUrl;
try {
  if (!isNestedInNodeModules) {
    for (const dep of requiredDeps) {
      if (!existsSync(resolve(packageRoot, "node_modules", dep, "package.json"))) {
        throw new Error(`missing ${dep}`);
      }
    }
  }
  tsxLoaderUrl = pathToFileURL(requireFromEntry.resolve("tsx")).href;
} catch {
  process.stderr.write("Install dependencies first: (cd control-plane && npm ci)\n");
  process.exit(1);
}

const tsconfigPath = resolve(packageRoot, "tsconfig.json");
if (!existsSync(tsconfigPath)) {
  process.stderr.write(`Missing control-plane tsconfig.json at ${tsconfigPath}\n`);
  process.exit(1);
}
process.env.TSX_TSCONFIG_PATH = tsconfigPath;

await import(tsxLoaderUrl);

const cliFile = resolve(packageRoot, "cli", "hecatos-cli.ts");
let runHecatosCli;
try {
  ({ runHecatosCli } = await import(pathToFileURL(cliFile).href));
} catch (error) {
  if (error && typeof error === "object" && "code" in error && error.code === "ERR_MODULE_NOT_FOUND" && existsSync(cliFile)) {
    process.stderr.write("Install dependencies first: (cd control-plane && npm ci)\n");
    process.exit(1);
  }
  throw error;
}

try {
  process.exitCode = await runHecatosCli(process.argv.slice(2));
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
