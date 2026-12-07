import { createHash } from "node:crypto";
import * as fsp from "node:fs/promises";

export async function sha256File(p: string): Promise<string> {
  const h = createHash("sha256");
  const fh = await fsp.open(p, "r");
  try {
    const buf = Buffer.alloc(1024 * 1024);
    let pos = 0;
    for (; ;) {
      const { bytesRead } = await fh.read(buf, 0, buf.length, pos);
      if (!bytesRead) break;
      h.update(buf.subarray(0, bytesRead));
      pos += bytesRead;
    }
  } finally {
    await fh.close();
  }
  return h.digest("hex");
}
