/**
 * Line-by-line parser and redaction helpers for `.env` files.
 * Shared between the server (for extracting keys and redacting values for
 * read-only viewers) and the client (for syntax highlighting and visual masking).
 */

export interface EnvLine {
  /** 0-based line index. */
  lineIndex: number;
  /** Inclusive start offset in the full document. */
  from: number;
  /** Exclusive end offset in the full document (excluding trailing newline). */
  to: number;
  kind: "empty" | "comment" | "entry" | "other";
  exportFrom?: number;
  exportTo?: number;
  key?: string;
  keyFrom?: number;
  keyTo?: number;
  eqPos?: number;
  /** Raw value slice (excluding any trailing inline comment for unquoted values). */
  value?: string;
  /** Start offset of the value segment (right after `=`). */
  valueFrom?: number;
  /** End offset of the value segment (before inline comment / end of line). */
  valueTo?: number;
  /** True when the entry has a non-empty value that should be visually censored. */
  hasValue?: boolean;
  commentFrom?: number;
  commentTo?: number;
}

const ENTRY_HEAD = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)(\s*)=/;
export const MASK_DOTS = "••••••••";

/**
 * Splits a `.env` value slice into the actual value range and an optional
 * trailing inline `# comment` (only outside single or double quotes).
 */
function splitValueAndComment(
  raw: string,
  baseOffset: number,
): { valueEnd: number; commentStart: number | null } {
  const trimmedStart = raw.length - raw.trimStart().length;
  const first = raw[trimmedStart];

  if (first === '"' || first === "'") {
    let escaped = false;
    for (let i = trimmedStart + 1; i < raw.length; i++) {
      const ch = raw[i];
      if (first === '"' && ch === "\\" && !escaped) {
        escaped = true;
        continue;
      }
      if (ch === first && !escaped) {
        // Look for an inline `# comment` after the closing quote.
        const rest = raw.slice(i + 1);
        const hash = rest.indexOf("#");
        if (hash !== -1 && rest.slice(0, hash).trim() === "") {
          return { valueEnd: baseOffset + i + 1, commentStart: baseOffset + i + 1 + hash };
        }
        return { valueEnd: baseOffset + raw.length, commentStart: null };
      }
      escaped = false;
    }
    return { valueEnd: baseOffset + raw.length, commentStart: null };
  }

  // Unquoted value: ` #` starts a trailing comment.
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] === "#" && i > 0 && /\s/.test(raw[i - 1] ?? "")) {
      let end = i;
      while (end > 0 && /\s/.test(raw[end - 1] ?? "")) end--;
      return { valueEnd: baseOffset + end, commentStart: baseOffset + i };
    }
  }
  return { valueEnd: baseOffset + raw.length, commentStart: null };
}

/** Parses every line of a `.env` document with exact character offsets. */
export function parseEnvLines(text: string): EnvLine[] {
  const lines: EnvLine[] = [];
  let offset = 0;
  let lineIndex = 0;

  while (offset <= text.length) {
    const nl = text.indexOf("\n", offset);
    const rawEnd = nl === -1 ? text.length : nl;
    const to = rawEnd > offset && text[rawEnd - 1] === "\r" ? rawEnd - 1 : rawEnd;
    const line = text.slice(offset, to);
    const trimmed = line.trim();

    if (trimmed === "") {
      lines.push({ lineIndex, from: offset, to, kind: "empty" });
    } else if (trimmed.startsWith("#")) {
      lines.push({ lineIndex, from: offset, to, kind: "comment" });
    } else {
      const match = ENTRY_HEAD.exec(line);
      if (match) {
        const indent = match[1] ?? "";
        const exp = match[2] ?? "";
        const key = match[3] ?? "";
        const postKeySpace = match[4] ?? "";
        const exportFrom = exp ? offset + indent.length : undefined;
        const exportTo = exp ? offset + indent.length + exp.trimEnd().length : undefined;
        const keyFrom = offset + indent.length + exp.length;
        const keyTo = keyFrom + key.length;
        const eqPos = keyTo + postKeySpace.length;
        const valueFrom = eqPos + 1;
        const afterEq = line.slice(eqPos - offset + 1);
        const { valueEnd, commentStart } = splitValueAndComment(afterEq, valueFrom);
        const value = text.slice(valueFrom, valueEnd);

        lines.push({
          lineIndex,
          from: offset,
          to,
          kind: "entry",
          exportFrom,
          exportTo,
          key,
          keyFrom,
          keyTo,
          eqPos,
          value,
          valueFrom,
          valueTo: valueEnd,
          hasValue: value.trim().length > 0,
          commentFrom: commentStart ?? undefined,
          commentTo: commentStart !== null ? to : undefined,
        });
      } else {
        lines.push({ lineIndex, from: offset, to, kind: "other" });
      }
    }

    if (nl === -1) break;
    offset = nl + 1;
    lineIndex++;
  }

  return lines;
}

/** Extracts unique variable names from a `.env` file without exposing any values. */
export function extractEnvKeys(text: string): string[] {
  const keys = new Set<string>();
  for (const line of parseEnvLines(text)) {
    if (line.kind === "entry" && line.key) keys.add(line.key);
  }
  return [...keys];
}

/**
 * Replaces every non-empty value side in a `.env` file with fixed-width dots so
 * read-only viewers never receive raw secret values over the network.
 */
export function redactEnvContent(text: string): string {
  const lines = parseEnvLines(text);
  let out = "";
  let cursor = 0;

  for (const line of lines) {
    if (
      line.kind === "entry" &&
      line.hasValue &&
      line.valueFrom !== undefined &&
      line.valueTo !== undefined
    ) {
      out += text.slice(cursor, line.valueFrom);
      out += MASK_DOTS;
      cursor = line.valueTo;
    }
  }
  out += text.slice(cursor);
  return out;
}
