/**
 * Strict JSONL framing for harness protocols (WP-06). Records are split on LF (0x0A) only — never on U+2028/U+2029
 * (Pi RPC docs: Node `readline` is not protocol-compliant) — a trailing CR is stripped, every record must be a JSON
 * OBJECT, and a record longer than `maxLineBytes` is rejected (and discarded up to the next LF) instead of buffered
 * without bound. Decoded values are untrusted data.
 */
export type JsonlRecord =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; reason: 'LINE_TOO_LONG' | 'INVALID_JSON' | 'NOT_OBJECT' };

export class JsonlDecoder {
  #parts: Buffer[] = [];
  #size = 0;
  #discarding = false;
  constructor(readonly maxLineBytes = 1024 * 1024) {}

  push(chunk: Buffer): JsonlRecord[] {
    const out: JsonlRecord[] = [];
    let start = 0;
    for (;;) {
      const nl = chunk.indexOf(0x0a, start);
      const end = nl < 0 ? chunk.length : nl;
      const piece = chunk.subarray(start, end);
      if (!this.#discarding) {
        if (this.#size + piece.length > this.maxLineBytes) {
          this.#parts = [];
          this.#size = 0;
          this.#discarding = true;
          out.push({ ok: false, reason: 'LINE_TOO_LONG' });
        } else if (piece.length > 0) {
          this.#parts.push(piece);
          this.#size += piece.length;
        }
      }
      if (nl < 0) break;
      if (this.#discarding) this.#discarding = false;
      else {
        const line = Buffer.concat(this.#parts).toString('utf8');
        this.#parts = [];
        this.#size = 0;
        const rec = decodeLine(line.endsWith('\r') ? line.slice(0, -1) : line);
        if (rec) out.push(rec);
      }
      start = nl + 1;
    }
    return out;
  }

  /** Bytes buffered without a terminating LF (a non-empty rest at process exit is a truncated record). */
  get pending(): number {
    return this.#size;
  }
}

function decodeLine(line: string): JsonlRecord | null {
  if (line.trim() === '') return null;
  let v: unknown;
  try {
    v = JSON.parse(line);
  } catch {
    return { ok: false, reason: 'INVALID_JSON' };
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return { ok: false, reason: 'NOT_OBJECT' };
  return { ok: true, value: v as Record<string, unknown> };
}

/** One JSONL record (JSON.stringify never emits a raw LF inside a value). */
export function encodeJsonl(value: Record<string, unknown>): string {
  return `${JSON.stringify(value)}\n`;
}
