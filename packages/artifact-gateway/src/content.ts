import { createHash } from 'node:crypto';
import { JinxedError } from '@jinxed/contracts';

/**
 * Upload validation for the Artifact Gateway (spec §8.2, ADR-0018): filename rules, size limit, a MIME allowlist
 * whose declared type must agree with the sniffed content, rejection of active content (HTML/SVG/XML/script) and
 * executables/archives, and a FAKE malware scanner (EICAR-like marker) that routes content into quarantine.
 */
export const ALLOWED_MIME = {
  'text/plain': ['txt', 'log'],
  'text/markdown': ['md'],
  'application/json': ['json'],
  'application/pdf': ['pdf'],
  'image/png': ['png'],
  'image/jpeg': ['jpg', 'jpeg'],
} as const satisfies Record<string, readonly string[]>;
export type AllowedMime = keyof typeof ALLOWED_MIME;

export const MAX_ARTIFACT_BYTES = 5 * 1024 * 1024;

const FILENAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const invalid = (reason: string, message = 'artifact rejected') =>
  new JinxedError('VALIDATION_ERROR', message, { reason });

/** A bare file name: no path separators, traversal, NUL, drive letters, leading dot or unknown extension. */
export function validateFilename(name: string, mime: AllowedMime): void {
  if (!FILENAME_RE.test(name) || name.includes('..')) throw invalid('INVALID_FILENAME');
  const ext = name.includes('.') ? name.slice(name.lastIndexOf('.') + 1).toLowerCase() : '';
  if (!(ALLOWED_MIME[mime] as readonly string[]).includes(ext)) {
    throw invalid('EXTENSION_MIME_MISMATCH');
  }
}

export const isAllowedMime = (m: string): m is AllowedMime => Object.hasOwn(ALLOWED_MIME, m);

const startsWith = (b: Uint8Array, sig: readonly number[]) => sig.every((v, i) => b[i] === v);

const FORBIDDEN_BINARY: readonly (readonly number[])[] = [
  [0x4d, 0x5a], // MZ (PE)
  [0x7f, 0x45, 0x4c, 0x46], // ELF
  [0xca, 0xfe, 0xba, 0xbe], // Mach-O fat / Java class
  [0xcf, 0xfa, 0xed, 0xfe], // Mach-O 64
  [0x50, 0x4b, 0x03, 0x04], // ZIP (also docx/jar)
  [0x1f, 0x8b], // gzip
];
const ACTIVE_TEXT = /^\s*(<!doctype\s+html|<html|<script|<svg|<\?xml|<iframe|<object|<embed)/i;

/** Returns the sniffed type, or throws for forbidden content. */
export function sniff(bytes: Uint8Array): AllowedMime | 'text' {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (startsWith(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) return 'application/pdf';
  if (FORBIDDEN_BINARY.some((s) => startsWith(bytes, s))) throw invalid('EXECUTABLE_OR_ARCHIVE');
  if (startsWith(bytes, [0x23, 0x21])) throw invalid('EXECUTABLE_OR_ARCHIVE'); // #! script
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw invalid('UNRECOGNIZED_BINARY');
  }
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being rejected
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text))
    throw invalid('CONTROL_CHARACTERS');
  if (ACTIVE_TEXT.test(text.replace(/^\uFEFF/, ''))) throw invalid('ACTIVE_CONTENT');
  return 'text';
}

/** Declared MIME must be allowlisted and agree with the sniffed content. */
export function checkContent(name: string, declared: string, bytes: Uint8Array): AllowedMime {
  if (bytes.byteLength === 0) throw invalid('EMPTY');
  if (bytes.byteLength > MAX_ARTIFACT_BYTES) throw invalid('TOO_LARGE');
  if (!isAllowedMime(declared)) throw invalid('MIME_NOT_ALLOWED');
  validateFilename(name, declared);
  const sniffed = sniff(bytes);
  if (sniffed === 'text') {
    if (declared === 'application/json') {
      try {
        JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw invalid('MIME_MISMATCH');
      }
      return declared;
    }
    if (declared === 'text/plain' || declared === 'text/markdown') return declared;
    throw invalid('MIME_MISMATCH');
  }
  if (sniffed !== declared) throw invalid('MIME_MISMATCH');
  return declared;
}

export const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

export interface ScanResult {
  verdict: 'CLEAN' | 'FAKE_MALWARE_MARKER';
}
export interface Scanner {
  scan(bytes: Uint8Array): Promise<ScanResult>;
}

/**
 * FAKE scanner (dev/test): flags content carrying the synthetic marker. The marker is assembled at runtime so the
 * repository never contains a literal that real scanners or the secret scanner would trip over.
 */
export const FAKE_MALWARE_MARKER = ['JINXED', 'FAKE', 'MALWARE', 'TEST', 'MARKER'].join('-');
export class FakeScanner implements Scanner {
  async scan(bytes: Uint8Array): Promise<ScanResult> {
    const hay = Buffer.from(bytes);
    return { verdict: hay.includes(FAKE_MALWARE_MARKER) ? 'FAKE_MALWARE_MARKER' : 'CLEAN' };
  }
}

/**
 * Scanner selection per profile. There is no production malware scanner yet (operator decision), so production
 * FAILS CLOSED instead of silently using the fake.
 */
export function createScanner(profile: string): Scanner {
  if (profile === 'production') {
    throw new Error('no production malware scanner configured (operator decision, ADR-0018)');
  }
  return new FakeScanner();
}
