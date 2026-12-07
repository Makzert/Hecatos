import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, writeFile, rm, mkdir, rmdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { mutateConfig } from "./onboarding/config.ts";

test("config transaction reloads after lock acquisition and preserves concurrent writers", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "hecatos-config-"));
  const file = join(dir, "nodes.json");
  const previous = process.env.PI_NODES_CONFIG;
  process.env.PI_NODES_CONFIG = file;
  t.after(async () => { if (previous === undefined) delete process.env.PI_NODES_CONFIG; else process.env.PI_NODES_CONFIG = previous; await rm(dir, { recursive: true, force: true }); });
  await writeFile(file, JSON.stringify({ nodes: [], bootstrap: { invites: ["old"] }, extra: "preserved" }));
  await mkdir(file + ".lock");
  const waiting = mutateConfig((cfg) => { (cfg as any).bootstrap.invites.push("new"); });
  await new Promise((resolve) => setTimeout(resolve, 50));
  await writeFile(file, JSON.stringify({ nodes: [{ name: "other-process" }], bootstrap: { invites: ["old"] }, extra: "preserved" }));
  await rmdir(file + ".lock");
  await waiting;
  const module = new URL("./onboarding/config.ts", import.meta.url).href;
  const children = Array.from({ length: 4 }, (_, index) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", `import { mutateConfig } from ${JSON.stringify(module)}; await mutateConfig(cfg => cfg.nodes.push({name: 'child-${index}'}));`], { env: { ...process.env, PI_NODES_CONFIG: file } });
    let stderr = "";
    child.stderr.on("data", (data) => { stderr += data; });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  }));
  await Promise.all(children);
  const cfg = JSON.parse(await readFile(file, "utf8"));
  assert.equal(cfg.nodes.length, 5);
  assert.deepEqual(cfg.bootstrap.invites, ["old", "new"]);
  assert.equal(cfg.extra, "preserved");
  await writeFile(file, "{broken");
  await assert.rejects(mutateConfig(() => {}));
  assert.equal(await readFile(file, "utf8"), "{broken");
});
