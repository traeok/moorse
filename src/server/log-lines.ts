import type { LogLine } from "../shared/types";

/**
 * Split on LF before decoding so a limit in bytes holds across UTF-8 and chunk
 * boundaries. Only scan new bytes. Emit a long line once, then skip to its LF.
 */
export class ByteLines {
  private buffer = new Uint8Array(0);
  private used = 0;
  private skipping = false;
  private decoder = new TextDecoder();

  constructor(private readonly limit: number) {}

  *push(bytes: Uint8Array) {
    let start = 0;
    while (start < bytes.length) {
      const lf = bytes.indexOf(10, start);
      const end = lf < 0 ? bytes.length : lf;
      if (!this.skipping) {
        const truncated = this.used + end - start > this.limit;
        const count = Math.min(this.limit - this.used, end - start);
        if (this.used + count > this.buffer.length) {
          const size = Math.max(this.used + count, 256, this.buffer.length * 2);
          const next = new Uint8Array(Math.min(size, this.limit));
          next.set(this.buffer);
          this.buffer = next;
        }
        this.buffer.set(bytes.subarray(start, start + count), this.used);
        this.used += count;
        if (lf >= 0 || truncated) {
          const text = this.flush();
          this.skipping = truncated;
          yield { text, truncated };
        }
      }
      if (lf < 0) break;
      this.skipping = false;
      start = lf + 1;
    }
  }

  flush(): string {
    const text = this.decoder.decode(this.buffer.subarray(0, this.used));
    this.used = 0;
    return text;
  }
}

export const MAX_LOG_ROW_BYTES = 1024 * 1024;

/** Keep batches from a busy local Docker within the receiving agent's row limit. */
export function* encodeLogRows(lines: LogLine[]): Generator<Uint8Array> {
  const encoder = new TextEncoder();
  let parts: string[] = [];
  let size = 2; // brackets
  for (const line of lines) {
    const json = JSON.stringify(line);
    const bytes = Buffer.byteLength(json);
    if (parts.length && size + 1 + bytes > MAX_LOG_ROW_BYTES) {
      yield encoder.encode(`[${parts.join(",")}]\n`);
      parts = [];
      size = 2;
    }
    size += bytes + (parts.length ? 1 : 0);
    parts.push(json);
  }
  if (parts.length) yield encoder.encode(`[${parts.join(",")}]\n`);
}

/** Reject the whole batch on its first malformed entry, without echoing remote input. */
export function readLogRow(row: string, machine: string): LogLine[] {
  const invalid = () => new Error(`${machine} sent a log row moorse could not read`);
  let batch: unknown;
  try {
    batch = JSON.parse(row);
  } catch {
    throw invalid();
  }
  if (!Array.isArray(batch)) throw invalid();
  const lines: LogLine[] = [];
  for (const line of batch) {
    if (!line || typeof line !== "object") throw invalid();
    const { t, stream, text } = line;
    // Intl.DateTimeFormat throws for a timestamp outside the JavaScript Date range.
    if (
      (t !== null && (!Number.isFinite(t) || Math.abs(t) > 8.64e15)) ||
      (stream !== "stdout" && stream !== "stderr") ||
      typeof text !== "string"
    ) {
      throw invalid();
    }
    lines.push({ t, stream, text });
  }
  return lines;
}
