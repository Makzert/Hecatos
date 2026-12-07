import { isValidElement, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform } from "react-markdown";
import rehypeHighlight from "rehype-highlight";
import remarkGfm from "remark-gfm";
import { Check, Copy } from "lucide-react";
import { useCopyFeedback } from "./useCopyFeedback.ts";

// ASCII control characters (0x00-0x1F, 0x7F) are rejected in relative image paths.
const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;

function isSafeDataImageUrl(src: string): boolean {
  return /^data:image\//i.test(src);
}

function isSafeRelativeImagePath(src: string): boolean {
  return src.startsWith("/") && !src.startsWith("//") && !src.startsWith("/\\") && !CONTROL_CHAR_RE.test(src);
}

/**
 * Prevent Markdown image tags from silently exfiltrating data to external origins:
 * allow inline `data:image/` URIs and same-origin `/` paths as `<img>`, downgrade
 * external `http(s)://` URLs to user-initiated links, and strip other schemes to text.
 */
function SafeMarkdownImage({ src, alt, title }: { src?: string; alt?: string; title?: string }) {
  const trimmed = typeof src === "string" ? src.trim() : "";
  const cleanAlt = typeof alt === "string" ? alt.trim() : "";

  if (trimmed && (isSafeDataImageUrl(trimmed) || isSafeRelativeImagePath(trimmed))) {
    return (
      <img
        src={trimmed}
        alt={alt ?? ""}
        title={title}
        style={{ maxWidth: "100%", height: "auto" }}
      />
    );
  }

  if (trimmed) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") {
        const label = cleanAlt || parsed.hostname || "external URL";
        return (
          <a
            href={parsed.href}
            target="_blank"
            rel="noopener noreferrer"
            title={title || parsed.href}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              padding: "2px 8px",
              borderRadius: "6px",
              border: "1px solid var(--border, #334155)",
              background: "var(--panel-elev, rgba(148, 163, 184, 0.12))",
              fontSize: "0.85em",
            }}
          >
            External image blocked: {label}
          </a>
        );
      }
    } catch {
      // Fall through to plain text fallback for malformed or relative non-slash URLs.
    }
  }

  return <span>{cleanAlt || "[blocked image]"}</span>;
}

function extractNodeText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractNodeText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return extractNodeText(node.props.children);
  }
  return "";
}

function CodeBlock({ children, className }: { children?: ReactNode; className?: string }) {
  const { copied, copy } = useCopyFeedback(1600);

  const codeChild = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : null;
  const langMatch = /language-([\w-]+)/.exec(codeChild?.props.className || className || "");
  const language = langMatch?.[1] || "text";
  const rawText = extractNodeText(codeChild ? codeChild.props.children : children).replace(/\n$/, "");

  const handleCopy = () => {
    copy(rawText);
  };

  return (
    <div className="md-codeblock">
      <div className="md-codeblock-header">
        <span className="md-codeblock-lang">{language}</span>
        <button type="button" className="md-copy-btn" onClick={handleCopy} title="Copy code">
          {copied ? <Check size={13} /> : <Copy size={13} />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>
      </div>
      <pre className="md-pre">{children}</pre>
    </div>
  );
}

export function MarkdownText({ text }: { text: string }) {
  return (
    <div className="md-body">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeHighlight]}
        urlTransform={(url, key, node) => {
          // ReactMarkdown's defaultUrlTransform strips `data:` URLs; preserve `data:image/`
          // exclusively on `<img src>` so SafeMarkdownImage can render inline images.
          if (key === "src" && node.tagName === "img" && isSafeDataImageUrl(url.trim())) {
            return url.trim();
          }
          return defaultUrlTransform(url);
        }}
        components={{
          pre({ children }) {
            return <CodeBlock>{children}</CodeBlock>;
          },
          table({ children }) {
            return (
              <div className="md-table-wrap">
                <table>{children}</table>
              </div>
            );
          },
          a({ href, children }) {
            return (
              <a href={href} target="_blank" rel="noopener noreferrer">
                {children}
              </a>
            );
          },
          img({ src, alt, title }) {
            return <SafeMarkdownImage src={src} alt={alt} title={title} />;
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
