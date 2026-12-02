import { describe, expect, it } from 'vitest';
import {
  FAKE_MALWARE_MARKER,
  FakeScanner,
  MAX_ARTIFACT_BYTES,
  checkContent,
  validateFilename,
} from './content';

const enc = (s: string) => new TextEncoder().encode(s);
const reason = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    return (e as { details?: { reason?: string } }).details?.reason;
  }
  return 'NO_ERROR';
};

describe('artifact filename validation', () => {
  it.each([
    '../etc/passwd',
    '..',
    'a/../b.txt',
    'dir/file.txt',
    'dir\\file.txt',
    '/abs.txt',
    'C:\\x.txt',
    'C:x.txt',
    '\\\\server\\share.txt',
    '.hidden.txt',
    'nul\u0000.txt',
    'x..txt',
    '',
    'a'.repeat(200) + '.txt',
    'ünïcode.txt',
    'report.txt ',
  ])('rejects %j', (name) => {
    expect(reason(() => validateFilename(name, 'text/plain'))).toBe('INVALID_FILENAME');
  });
  it('requires the extension to match the MIME type', () => {
    expect(reason(() => validateFilename('report.html', 'text/plain'))).toBe(
      'EXTENSION_MIME_MISMATCH',
    );
    expect(reason(() => validateFilename('report', 'text/plain'))).toBe('EXTENSION_MIME_MISMATCH');
    expect(reason(() => validateFilename('report.txt', 'text/plain'))).toBe('NO_ERROR');
  });
});

describe('MIME allowlist + sniffing', () => {
  it('accepts matching text, json, png, pdf', () => {
    expect(checkContent('a.txt', 'text/plain', enc('hello\nworld\t!'))).toBe('text/plain');
    expect(checkContent('a.md', 'text/markdown', enc('# title'))).toBe('text/markdown');
    expect(checkContent('a.json', 'application/json', enc('{"a":1}'))).toBe('application/json');
    const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
    expect(checkContent('a.png', 'image/png', png)).toBe('image/png');
    expect(checkContent('a.pdf', 'application/pdf', enc('%PDF-1.7\n...'))).toBe('application/pdf');
  });
  it('rejects disallowed types, mismatches, active content and executables', () => {
    expect(reason(() => checkContent('a.html', 'text/html', enc('<p>x</p>')))).toBe(
      'MIME_NOT_ALLOWED',
    );
    expect(reason(() => checkContent('a.svg', 'image/svg+xml', enc('<svg/>')))).toBe(
      'MIME_NOT_ALLOWED',
    );
    // declared png but content is text
    expect(reason(() => checkContent('a.png', 'image/png', enc('not an image')))).toBe(
      'MIME_MISMATCH',
    );
    // declared text but content is a PDF
    expect(reason(() => checkContent('a.txt', 'text/plain', enc('%PDF-1.4')))).toBe(
      'MIME_MISMATCH',
    );
    expect(reason(() => checkContent('a.json', 'application/json', enc('{bad')))).toBe(
      'MIME_MISMATCH',
    );
    for (const active of [
      '<!DOCTYPE html><p>',
      '  <script>alert(1)</script>',
      '<svg onload=x>',
      '<?xml version="1.0"?>',
    ]) {
      expect(reason(() => checkContent('a.txt', 'text/plain', enc(active)))).toBe('ACTIVE_CONTENT');
    }
    expect(
      reason(() => checkContent('a.txt', 'text/plain', new Uint8Array([0x4d, 0x5a, 0x90]))),
    ).toBe('EXECUTABLE_OR_ARCHIVE');
    expect(
      reason(() =>
        checkContent('a.txt', 'text/plain', new Uint8Array([0x7f, 0x45, 0x4c, 0x46, 2])),
      ),
    ).toBe('EXECUTABLE_OR_ARCHIVE');
    expect(reason(() => checkContent('a.txt', 'text/plain', enc('#!/bin/sh\nrm -rf /')))).toBe(
      'EXECUTABLE_OR_ARCHIVE',
    );
    expect(
      reason(() => checkContent('a.txt', 'text/plain', new Uint8Array([0xff, 0xfe, 0x00]))),
    ).toBe('UNRECOGNIZED_BINARY');
    expect(reason(() => checkContent('a.txt', 'text/plain', enc('a\u0000b')))).toBe(
      'CONTROL_CHARACTERS',
    );
  });
  it('enforces the size limit and rejects empty content', () => {
    expect(reason(() => checkContent('a.txt', 'text/plain', new Uint8Array(0)))).toBe('EMPTY');
    const big = new Uint8Array(MAX_ARTIFACT_BYTES + 1).fill(0x61);
    expect(reason(() => checkContent('a.txt', 'text/plain', big))).toBe('TOO_LARGE');
  });
});

describe('fake scanner', () => {
  it('flags the runtime-assembled marker and passes clean content', async () => {
    const s = new FakeScanner();
    expect((await s.scan(enc(`prefix ${FAKE_MALWARE_MARKER} suffix`))).verdict).toBe(
      'FAKE_MALWARE_MARKER',
    );
    expect((await s.scan(enc('clean content'))).verdict).toBe('CLEAN');
  });
});
