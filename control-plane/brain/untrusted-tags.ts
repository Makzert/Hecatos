export const BRAIN_INTERNAL_CUSTOM_TOKEN = Symbol("BRAIN_INTERNAL_CUSTOM_TOKEN");
export const TRUSTED_CUSTOM_TYPES = new Set(["context-compaction", "brain-takeover"]);

export function sanitizeCustomType(customType: unknown): string {
  return String(customType ?? "custom").replace(/["\r\n<>]/g, "_");
}

export function sanitizeUntrustedTagType(tagType: unknown): string {
  const cleaned = String(tagType ?? "custom").replace(/[^A-Za-z0-9:._-]/g, "_");
  return cleaned || "custom";
}

export function sanitizeUntrustedRoleLabel(role: unknown): string {
  const cleaned = String(role ?? "message").replace(/[^A-Za-z0-9_-]/g, "_");
  return cleaned || "message";
}

function isOpenAngleChar(ch: string): boolean {
  return ch === "<" || ch === "＜" || ch === "﹤";
}

function isCloseAngleChar(ch: string): boolean {
  return ch === ">" || ch === "＞" || ch === "﹥";
}

function scanUntrustedRemoteTagAt(chars: readonly string[], startIdx: number): boolean {
  if (!isOpenAngleChar(chars[startIdx]!) || chars[startIdx + 1] === "\\") {
    return false;
  }
  let acc = "";
  let target = "";
  for (let j = startIdx + 1; j < chars.length; j++) {
    const rawCh = chars[j]!;
    if (isOpenAngleChar(rawCh) || isCloseAngleChar(rawCh)) {
      return false;
    }
    const normCh = rawCh
      .normalize("NFKC")
      .replace(/[\p{Cf}\s]+/gu, "")
      .replace(/[\u2044\u2215／]/g, "/")
      .toLowerCase();
    if (!normCh) continue;
    acc += normCh;
    if (!target) {
      target = acc.startsWith("/") ? "/untrusted_remote_event" : "untrusted_remote_event";
    }
    if (!target.startsWith(acc)) {
      return false;
    }
    if (acc.length >= target.length) {
      return acc.slice(0, target.length) === target;
    }
  }
  return false;
}

function normalizeTrailingTagProbe(candidate: string): string {
  return candidate
    .normalize("NFKC")
    .replace(/[\p{Cf}\s]+/gu, "")
    .replace(/[\u2044\u2215／]/g, "/")
    .toLowerCase();
}

export function containsUntrustedRemoteTagToken(text: string): boolean {
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    if (scanUntrustedRemoteTagAt(chars, i)) {
      return true;
    }
  }
  return false;
}

export function escapeAllUntrustedRemoteTags(text: string): string {
  const step1 = text.replace(/<(\s*\/?\s*)untrusted_remote_event/gi, "<\\$1untrusted_remote_event");
  const chars = [...step1];
  let out = "";
  for (let i = 0; i < chars.length; i++) {
    if (scanUntrustedRemoteTagAt(chars, i)) {
      out += `${chars[i]!}\\`;
    } else {
      out += chars[i]!;
    }
  }
  return out;
}

export function truncateSafeSnippet(raw: string, maxChars: number, untrusted: boolean): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  const sliced = limit === 0 ? "" : [...raw].slice(0, limit).join("");
  const escaped = escapeAllUntrustedRemoteTags(sliced);
  if (untrusted) {
    return escaped.replace(/([<＜﹤])(?!\\)([^<＜﹤>＞﹥]*)$/u, "$1\\$2");
  }
  return escaped.replace(/([<＜﹤])(?!\\)([^<＜﹤>＞﹥]*)$/u, (full, open: string, rest: string) => {
    const norm = normalizeTrailingTagProbe(full);
    const target = norm.startsWith("</") ? "</untrusted_remote_event" : "<untrusted_remote_event";
    if (norm.length >= 2 && target.startsWith(norm)) {
      return `${open}\\${rest}`;
    }
    return full;
  });
}

const HEAD_TAIL_SEPARATOR = " … ";

/**
 * Code-point-safe head+tail truncation with anti-laundering tag escaping.
 * Preserves both beginning and ending context (e.g. error tails and assistant conclusions)
 * using a single-line separator while ensuring no live <untrusted_remote_event> token can
 * form across the join boundary or at the trailing edge.
 */
export function truncateHeadTailSafeSnippet(raw: string, maxChars: number, untrusted: boolean): string {
  const limit = Number.isFinite(maxChars) ? Math.max(0, Math.floor(maxChars)) : 0;
  const cps = [...raw];
  if (limit <= 6 || cps.length <= limit) {
    return truncateSafeSnippet(raw, limit, untrusted);
  }
  const avail = limit - HEAD_TAIL_SEPARATOR.length;
  const headLen = Math.ceil(avail * 0.6);
  const tailLen = avail - headLen;
  if (tailLen <= 0) {
    return truncateSafeSnippet(raw, limit, untrusted);
  }
  const safeHead = truncateSafeSnippet(cps.slice(0, headLen).join(""), headLen, untrusted);
  const safeTail = truncateSafeSnippet(cps.slice(cps.length - tailLen).join(""), tailLen, untrusted);
  const joined = escapeAllUntrustedRemoteTags(`${safeHead}${HEAD_TAIL_SEPARATOR}${safeTail}`);
  if (untrusted) {
    return joined.replace(/([<＜﹤])(?!\\)([^<＜﹤>＞﹥]*)$/u, "$1\\$2");
  }
  return joined.replace(/([<＜﹤])(?!\\)([^<＜﹤>＞﹥]*)$/u, (full, open: string, rest: string) => {
    const norm = normalizeTrailingTagProbe(full);
    const target = norm.startsWith("</") ? "</untrusted_remote_event" : "<untrusted_remote_event";
    if (norm.length >= 2 && target.startsWith(norm)) {
      return `${open}\\${rest}`;
    }
    return full;
  });
}
