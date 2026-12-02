import { createHash } from 'node:crypto';

/**
 * Deterministic canonical JSON (ADR-0009): recursively sorted object keys (UTF-16 code unit order, as
 * Array.prototype.sort), no insignificant whitespace, UTF-8. Only JSON-safe values are accepted: non-finite numbers,
 * unsafe integers, bigint, functions and symbols throw, so that a value can never hash differently after a
 * database round trip. Object keys with value `undefined` are omitted (as JSON does); `undefined` in arrays throws.
 */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(normalize(value, 0));
}

function normalize(v: unknown, depth: number): unknown {
  if (depth > 32) throw new TypeError('canonicalJson: nesting too deep');
  if (v === null) return null;
  switch (typeof v) {
    case 'string':
    case 'boolean':
      return v;
    case 'number':
      if (!Number.isFinite(v)) throw new TypeError('canonicalJson: non-finite number');
      if (Number.isInteger(v) && !Number.isSafeInteger(v)) {
        throw new TypeError('canonicalJson: unsafe integer');
      }
      return v;
    case 'object': {
      if (Array.isArray(v)) {
        return v.map((x) => {
          if (x === undefined) throw new TypeError('canonicalJson: undefined in array');
          return normalize(x, depth + 1);
        });
      }
      if (v instanceof Date)
        throw new TypeError('canonicalJson: Date must be serialized explicitly');
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as object).sort()) {
        const x = (v as Record<string, unknown>)[k];
        if (x === undefined) continue;
        out[k] = normalize(x, depth + 1);
      }
      return out;
    }
    default:
      throw new TypeError(`canonicalJson: unsupported type ${typeof v}`);
  }
}

export const sha256Hex = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

/** Digest of an arbitrary JSON-safe payload. Audit rows store this digest, never the payload. */
export const payloadDigest = (payload: unknown): string => sha256Hex(canonicalJson(payload));
