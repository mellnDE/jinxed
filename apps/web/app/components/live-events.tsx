'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useRef, useState } from 'react';

interface LiveEvent {
  seq: number;
  type: string;
  occurredAt: string;
  aggregateId: string;
}
type Conn = 'connecting' | 'live' | 'reconnecting' | 'offline' | 'revoked';

const LABEL: Record<Conn, string> = {
  connecting: 'Connecting…',
  live: 'Live',
  reconnecting: 'Reconnecting (resumes from the last event id)…',
  offline: 'Offline — live updates stopped',
  revoked: 'Access revoked — the stream was closed by the server',
};

/**
 * Live project events over SSE (same-origin proxy). Keyed by project id by its parent, so a project switch starts
 * from an empty list: no event of the previous project can be shown. Frames whose projectId differs from this
 * component's project are dropped (defence in depth; the server already filters). Each event triggers a debounced
 * server re-render (`router.refresh`), which re-authorizes and re-reads every panel (permission refresh).
 */
export function LiveEvents({ projectId, loadedAt }: { projectId: string; loadedAt: string }) {
  const router = useRouter();
  const [conn, setConn] = useState<Conn>('connecting');
  const [events, setEvents] = useState<LiveEvent[]>([]);
  const [since, setSince] = useState<number | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const es = new EventSource(`/api/stream/projects/${projectId}`);
    const refresh = () => {
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => router.refresh(), 600);
    };
    es.onopen = () => {
      setConn('live');
      setSince(null);
    };
    es.onerror = () => {
      setConn(es.readyState === EventSource.CLOSED ? 'offline' : 'reconnecting');
      setSince((s) => s ?? Date.now());
    };
    es.onmessage = (m) => {
      try {
        const d = JSON.parse(m.data) as Partial<LiveEvent> & { projectId?: string };
        if (d.projectId !== projectId || typeof d.type !== 'string') return;
        const e: LiveEvent = {
          seq: Number(d.seq),
          type: d.type,
          occurredAt: String(d.occurredAt ?? ''),
          aggregateId: String(d.aggregateId ?? ''),
        };
        setEvents((prev) => (prev.some((p) => p.seq === e.seq) ? prev : [e, ...prev].slice(0, 40)));
        refresh();
      } catch {
        /* malformed frame: ignored */
      }
    };
    es.addEventListener('end', (m) => {
      let reason = '';
      try {
        reason = String((JSON.parse((m as MessageEvent).data) as { reason?: string }).reason ?? '');
      } catch {
        /* ignore */
      }
      if (reason === 'scope_revoked') {
        es.close();
        setConn('revoked');
        router.refresh();
      }
      // max_duration / error: the browser reconnects with Last-Event-ID (retry interval from the server)
    });
    const tick = setInterval(() => setNow(Date.now()), 2000);
    return () => {
      es.close();
      clearInterval(tick);
      if (timer.current) clearTimeout(timer.current);
    };
  }, [projectId, router]);

  const stale = since !== null && now - since > 8000;
  return (
    <div data-testid="live-events" data-conn={conn}>
      <p className="text-sm" role="status" aria-live="polite">
        <span
          aria-hidden="true"
          className={
            conn === 'live' ? 'text-success' : conn === 'revoked' ? 'text-danger' : 'text-warning'
          }
        >
          {conn === 'live' ? '● ' : '○ '}
        </span>
        <span data-testid="live-status">{LABEL[conn]}</span>
        {stale ? (
          <span className="ml-2 text-warning" data-testid="stale">
            Stale: page data loaded at {loadedAt} may be outdated.
          </span>
        ) : null}
      </p>
      {events.length === 0 ? (
        <p className="mt-2 text-sm text-muted">No new events since this page was opened.</p>
      ) : (
        <ol
          role="log"
          aria-label="Live project events"
          className="mt-2 max-h-64 space-y-1 overflow-y-auto text-xs"
        >
          {events.map((e) => (
            <li
              key={e.seq}
              className="flex gap-2 border-t border-border pt-1"
              data-event-type={e.type}
            >
              <span className="font-mono text-muted">#{e.seq}</span>
              <span className="font-mono">{e.type}</span>
              <span className="text-muted">{e.occurredAt.replace('T', ' ').slice(0, 19)}</span>
              <span className="font-mono text-muted">{e.aggregateId.slice(0, 8)}</span>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
