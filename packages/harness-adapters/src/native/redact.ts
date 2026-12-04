/**
 * Secret redaction for native harness output (WP-06 review round 1, MAJOR 1 / MINOR 7).
 *
 * A `Redactor` is built from the ACTIVE credential material of a session and knows every needle derived from it:
 *
 * - the raw value and its JSON-string escaping;
 * - URL encoding (`encodeURIComponent`, upper- and lower-case percent escapes);
 * - hex of the UTF-8 bytes (lower and upper case);
 * - base64 and base64url at all three byte alignments: a value embedded at offset k (mod 3) of a larger encoded blob
 *   produces a different character sequence per k, so the alignment-stable middle of each is a needle.
 *
 * `scrub` replaces every needle (longest first); `contains` answers whether any is present; `maskDanglingPrefix`
 * masks a trailing PROPER prefix of a needle (used where text is clipped, so a cut never leaves part of a key).
 * `StreamScrubber` handles values split across chunks of a stream: it holds back the last (longest needle - 1)
 * characters until the next chunk or the end, so no complete needle can straddle what was already released.
 *
 * Residual risk (documented in ADR-0022 / the threat model): other transformations (compression, encryption, MIME
 * line-wrapped base64, base32, character-by-character interleaving, a model paraphrasing the key) are NOT detected,
 * and values shorter than 8 characters are never redacted (they would match ordinary text).
 */
export const REDACTED = '[REDACTED]';
const MIN_SECRET = 8;
const MIN_NEEDLE = 8;
const MIN_PREFIX = 4;

function b64Aligned(bytes: Buffer, url: boolean): string[] {
  const out: string[] = [];
  for (let o = 0; o < 3; o++) {
    const enc = Buffer.concat([Buffer.alloc(o), bytes]).toString(url ? 'base64url' : 'base64');
    // characters that mix in the pad bytes (start) or whatever follows the value (end) are not stable
    const start = Math.ceil((o * 8) / 6);
    const end = Math.floor(((o + bytes.length) * 8) / 6);
    const n = enc.slice(start, end).replace(/=+$/, '');
    if (n.length >= MIN_NEEDLE) out.push(n);
  }
  return out;
}

export function needlesOf(material: string): string[] {
  if (typeof material !== 'string' || material.length < MIN_SECRET) return [];
  const bytes = Buffer.from(material, 'utf8');
  const uri = encodeURIComponent(material);
  const set = new Set<string>([
    material,
    JSON.stringify(material).slice(1, -1),
    uri,
    uri.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()),
    material.replace(/ /g, '+'),
    bytes.toString('hex'),
    bytes.toString('hex').toUpperCase(),
    ...b64Aligned(bytes, false),
    ...b64Aligned(bytes, true),
  ]);
  return [...set].filter((n) => n.length >= MIN_NEEDLE);
}

export class Redactor {
  readonly #needles: string[];
  readonly #materials: readonly string[];
  constructor(materials: readonly string[] = []) {
    this.#materials = materials.filter((m) => typeof m === 'string' && m.length >= MIN_SECRET);
    const all = new Set<string>();
    for (const m of materials) for (const n of needlesOf(m)) all.add(n);
    // longest first: a needle that contains another is replaced as a whole
    this.#needles = [...all].sort((a, b) => b.length - a.length);
  }

  get empty(): boolean {
    return this.#needles.length === 0;
  }

  /** Longest needle length (0 when empty): the hold-back window of a stream scrubber. */
  get window(): number {
    return this.#needles[0]?.length ?? 0;
  }

  with(materials: readonly string[]): Redactor {
    return new Redactor([...new Set([...this.#materials, ...materials])]);
  }

  scrub(text: string): string {
    let t = text;
    for (const n of this.#needles) if (t.includes(n)) t = t.split(n).join(REDACTED);
    return t;
  }

  contains(text: string): boolean {
    return this.#needles.some((n) => text.includes(n));
  }

  /** Bytes may hold any encoding: checked as UTF-8 and as latin1 (byte-exact) text. */
  containsBytes(bytes: Buffer): boolean {
    return this.contains(bytes.toString('utf8')) || this.contains(bytes.toString('latin1'));
  }

  /** Masks a trailing proper prefix (>= 4 chars) of any needle: for text that was clipped or ends a stream. */
  maskDanglingPrefix(text: string): string {
    for (const n of this.#needles) {
      for (let k = Math.min(n.length - 1, text.length); k >= MIN_PREFIX; k--) {
        if (text.endsWith(n.slice(0, k))) return text.slice(0, text.length - k) + REDACTED;
      }
    }
    return text;
  }

  /** Scrub + clip to `maxChars` + mask a needle prefix the clip may have left behind. */
  scrubClip(text: string, maxChars: number): string {
    const s = this.scrub(text);
    if (s.length <= maxChars) return s;
    return `${this.maskDanglingPrefix(s.slice(0, maxChars))}…`;
  }
}

/** Rolling-buffer scrubber for chunked text (a value split across two chunks is still redacted). */
export class StreamScrubber {
  #held = '';
  constructor(private readonly redactor: () => Redactor) {}

  /** Returns the text that is safe to release now (possibly empty). */
  push(chunk: string): string {
    const r = this.redactor();
    const buf = r.scrub(this.#held + chunk);
    const hold = Math.max(0, r.window - 1);
    if (buf.length <= hold) {
      this.#held = buf;
      return '';
    }
    this.#held = buf.slice(buf.length - hold);
    return buf.slice(0, buf.length - hold);
  }

  /** Releases what is held at the end of the stream (scrubbed; a dangling needle prefix is masked). */
  flush(): string {
    const r = this.redactor();
    const out = r.maskDanglingPrefix(r.scrub(this.#held));
    this.#held = '';
    return out;
  }
}
