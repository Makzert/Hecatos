import { writeFileSync } from "node:fs";
const { stageHash } = await import(new URL("../../control-plane/brain/stage-store.ts", import.meta.url).href);
const values = [
  { text: "普通消息 <>& \u2028 \u2029", optional: undefined },
  { "2": "two", "10": "ten", "01": "one", z: "🧠", a: "\ud800", paired: "\ud83d\ude00" },
  [0, 1e-7, 1e-6, 1e20, 1e21, 1.2345678901234567, 5e-324, 9007199254740991],
  { escaped: "line\n\t\"\\", nested: { b: false, a: null }, arr: [1, {}, []] },
  null,
];
const fixtures = values.map((payload, i) => {
  const stage = { schemaVersion: 1 as const, stageId: `golden-${i}`, sessionId: "session-中文", branchId: "main", kind: "user_message" as const, payload };
  return { stage: { ...stage, contentHash: stageHash(stage) }, hash: stageHash(stage) };
});
writeFileSync(new URL("./canonical-golden.json", import.meta.url), JSON.stringify(fixtures, null, 2) + "\n");
