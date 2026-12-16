import assert from "node:assert/strict";
import test from "node:test";
import {
  applyNodeMention,
  detectComposerTrigger,
  filterNodeMentions,
  filterSlashCommands,
  matchExactSlashCommand,
} from "./composer-commands.ts";

test("detectComposerTrigger handles slash and @node boundaries without false positives", () => {
  // Slash only at start with cursor >= 1 and no whitespace in text
  assert.equal(detectComposerTrigger("/new", 0), null);
  assert.deepEqual(detectComposerTrigger("/", 1), { kind: "slash", query: "", start: 0, end: 1, key: "slash:0:" });
  assert.deepEqual(detectComposerTrigger("/nod", 4), { kind: "slash", query: "nod", start: 0, end: 4, key: "slash:0:nod" });
  assert.equal(detectComposerTrigger("/new arg", 4), null);
  assert.equal(detectComposerTrigger("/new\nhello", 4), null);
  assert.equal(detectComposerTrigger("check /var/log", 14), null);
  // Attachments suppress slash trigger while still allowing @node mentions
  assert.equal(detectComposerTrigger("/clear", 6, { hasImages: true }), null);
  assert.deepEqual(detectComposerTrigger("@n1", 3, { hasImages: true }), { kind: "node", query: "n1", start: 0, end: 3, key: "node:0:n1" });

  // @node triggers at start or after whitespace, never inside email/URL or across slash
  assert.deepEqual(detectComposerTrigger("@", 1), { kind: "node", query: "", start: 0, end: 1, key: "node:0:" });
  assert.deepEqual(detectComposerTrigger("检查 @bog", 7), { kind: "node", query: "bog", start: 3, end: 7, key: "node:3:bog" });
  assert.equal(detectComposerTrigger("user@host", 9), null);
  assert.equal(detectComposerTrigger("https://user@host", 17), null);
  assert.equal(detectComposerTrigger("@bogon/etc", 10), null);

  // Out-of-bounds cursor clamps safely
  assert.deepEqual(detectComposerTrigger("@n1", 99), { kind: "node", query: "n1", start: 0, end: 3, key: "node:0:n1" });
});

test("filterSlashCommands and matchExactSlashCommand gate /abort and attachments safely", () => {
  const idleCmds = filterSlashCommands("", { isRunning: false });
  assert.equal(idleCmds.some((c) => c.id === "abort"), false);
  assert.equal(idleCmds.some((c) => c.id === "nodes"), true);

  const runningCmds = filterSlashCommands("ab", { isRunning: true });
  assert.deepEqual(runningCmds.map((c) => c.id), ["abort"]);

  // Exact match recognizes /abort even when idle (available: false) so it never leaks to LLM
  const idleAbort = matchExactSlashCommand("  /ABORT ", { isRunning: false });
  assert.deepEqual(idleAbort?.command.id, "abort");
  assert.equal(idleAbort?.available, false);

  const runningAbort = matchExactSlashCommand("/abort", { isRunning: true });
  assert.equal(runningAbort?.available, true);

  // Attachments bypass standalone slash matching
  assert.equal(matchExactSlashCommand("/nodes", { isRunning: false, hasImages: true }), null);
  // Unknown paths fall through
  assert.equal(matchExactSlashCommand("/etc/hosts", { isRunning: false }), null);
});

test("filterNodeMentions matches BrainNodeInfo fields, sorts online-first without mutating input, and applyNodeMention advances past space", () => {
  const nodes = Object.freeze([
    { name: "zeta", url: "http://10.0.0.2:7070", online: false, health: { os: "linux", arch: "amd64", hostname: "zeta-box" } },
    { name: "bogon", url: "http://10.0.0.1:7070", online: true, health: { os: "darwin", arch: "arm64", hostname: "mac-mini" } },
    { name: "alpha", url: "http://10.0.0.3:7070", online: true, health: { os: "linux", arch: "arm64" } },
  ]);

  assert.deepEqual(filterNodeMentions(nodes, "").map((n) => n.name), ["alpha", "bogon", "zeta"]);
  assert.deepEqual(filterNodeMentions(nodes, "darwin").map((n) => n.name), ["bogon"]);
  assert.deepEqual(filterNodeMentions(nodes, "zeta-box").map((n) => n.name), ["zeta"]);

  // Fresh insertion appends trailing space
  const res1 = applyNodeMention("检查 @bo", { start: 3, end: 6 }, "bogon");
  assert.deepEqual(res1, { nextText: "检查 @bogon ", nextCursor: 10 });
  assert.equal(detectComposerTrigger(res1.nextText, res1.nextCursor), null);

  // Existing trailing space is reused AND cursor advances past it so @ does not re-trigger
  const res2 = applyNodeMention("检查 @bo 的状态", { start: 3, end: 6 }, "bogon");
  assert.deepEqual(res2, { nextText: "检查 @bogon 的状态", nextCursor: 10 });
  assert.equal(detectComposerTrigger(res2.nextText, res2.nextCursor), null);
});
