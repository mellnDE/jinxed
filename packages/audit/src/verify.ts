import type { KeyObject } from 'node:crypto';
import { GENESIS_HASH } from '@jinxed/contracts';
import { computeEventHash, type AuditEventRecord } from './chain';
import { checkpointPrefix, verifyCheckpointSignature, type CheckpointSink } from './checkpoint';

export type VerifyIssueCode =
  | 'HASH_MISMATCH'
  | 'SEQUENCE_GAP'
  | 'PREV_HASH_MISMATCH'
  | 'STREAM_SCOPE_MISMATCH'
  | 'CHECKPOINT_MALFORMED'
  | 'CHECKPOINT_UNKNOWN_KEY'
  | 'CHECKPOINT_SIGNATURE_INVALID'
  | 'CHECKPOINT_SCOPE_MISMATCH'
  | 'CHECKPOINT_HEAD_MISMATCH'
  | 'CHECKPOINT_BEYOND_CHAIN'
  | 'CHECKPOINT_MISSING_IN_SINK'
  | 'STREAM_UNANCHORED';

export interface VerifyIssue {
  code: VerifyIssueCode;
  stream: string;
  sequence?: number;
}

export interface VerifyReport {
  ok: boolean;
  streams: number;
  events: number;
  checkpointsVerified: number;
  unanchoredStreams: number;
  issues: VerifyIssue[];
}

function expectedStream(r: AuditEventRecord): string {
  if (r.projectId) return `project:${r.projectId}`;
  if (r.organizationId) return `org:${r.organizationId}`;
  return `principal:${r.actor}`;
}

/**
 * Recomputes every chain: each stream must be 1..n without gaps, each prev_hash must equal the previous event hash
 * (genesis = 64 zeros) and each stored hash must equal SHA-256 of the canonical body. Any UPDATE of a hashed field,
 * a deleted middle row or reordered sequence numbers is reported. A deleted TAIL is only detectable with a
 * checkpoint (see verifyAgainstCheckpoints).
 */
export function verifyChains(records: readonly AuditEventRecord[]): {
  heads: Map<string, AuditEventRecord[]>;
  issues: VerifyIssue[];
} {
  const byStream = new Map<string, AuditEventRecord[]>();
  for (const r of records) {
    const list = byStream.get(r.stream) ?? [];
    list.push(r);
    byStream.set(r.stream, list);
  }
  const issues: VerifyIssue[] = [];
  for (const [stream, list] of byStream) {
    list.sort((a, b) => a.sequence - b.sequence);
    let prevHash = GENESIS_HASH;
    list.forEach((r, i) => {
      if (r.sequence !== i + 1) issues.push({ code: 'SEQUENCE_GAP', stream, sequence: r.sequence });
      if (expectedStream(r) !== stream) {
        issues.push({ code: 'STREAM_SCOPE_MISMATCH', stream, sequence: r.sequence });
      }
      if (r.prevHash !== prevHash) {
        issues.push({ code: 'PREV_HASH_MISMATCH', stream, sequence: r.sequence });
      }
      const { eventHash, ...body } = r;
      if (computeEventHash(body) !== eventHash) {
        issues.push({ code: 'HASH_MISMATCH', stream, sequence: r.sequence });
      }
      prevHash = eventHash;
    });
  }
  return { heads: byStream, issues };
}

export async function verifyAudit(input: {
  records: readonly AuditEventRecord[];
  /** Index rows from jinxed.audit_checkpoints (object keys). */
  checkpointIndex: readonly { stream: string; sequence: number; objectKey: string }[];
  sink: CheckpointSink;
  keys: ReadonlyMap<string, KeyObject>;
  scope: string;
  requireCheckpoints?: boolean;
}): Promise<VerifyReport> {
  const { heads, issues } = verifyChains(input.records);
  const keysInSink = await input.sink.list(checkpointPrefix(input.scope));
  const anchored = new Set<string>();
  let verified = 0;
  for (const key of keysInSink) {
    let raw: unknown;
    try {
      raw = JSON.parse(await input.sink.get(key));
    } catch {
      issues.push({ code: 'CHECKPOINT_MALFORMED', stream: key });
      continue;
    }
    const check = verifyCheckpointSignature(raw, input.keys);
    if (!check.ok) {
      issues.push({ code: check.code, stream: (raw as { stream?: string })?.stream ?? key });
      continue;
    }
    const doc = check.doc;
    if (doc.scope !== input.scope) {
      issues.push({
        code: 'CHECKPOINT_SCOPE_MISMATCH',
        stream: doc.stream,
        sequence: doc.sequence,
      });
      continue;
    }
    const chain = heads.get(doc.stream) ?? [];
    const ev = chain.find((e) => e.sequence === doc.sequence);
    if (!ev) {
      // Events up to a signed checkpoint were deleted (e.g. a truncated tail).
      issues.push({ code: 'CHECKPOINT_BEYOND_CHAIN', stream: doc.stream, sequence: doc.sequence });
      continue;
    }
    if (ev.eventHash !== doc.headHash) {
      issues.push({ code: 'CHECKPOINT_HEAD_MISMATCH', stream: doc.stream, sequence: doc.sequence });
      continue;
    }
    anchored.add(doc.stream);
    verified += 1;
  }
  const inSink = new Set(keysInSink);
  for (const c of input.checkpointIndex) {
    if (!inSink.has(c.objectKey)) {
      issues.push({ code: 'CHECKPOINT_MISSING_IN_SINK', stream: c.stream, sequence: c.sequence });
    }
  }
  let unanchored = 0;
  for (const stream of heads.keys()) {
    if (!anchored.has(stream)) {
      unanchored += 1;
      if (input.requireCheckpoints) issues.push({ code: 'STREAM_UNANCHORED', stream });
    }
  }
  return {
    ok: issues.length === 0,
    streams: heads.size,
    events: input.records.length,
    checkpointsVerified: verified,
    unanchoredStreams: unanchored,
    issues,
  };
}
