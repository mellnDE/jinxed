import { API_URL, apiHeaders } from '../../../../lib/api';
import { isUuid } from '../../../../lib/format';

export const dynamic = 'force-dynamic';

const CURSOR_RE = /^\d{1,18}$/;

/**
 * Same-origin SSE proxy for the project event feed. The browser never holds an API credential: this handler adds the
 * caller's identity server-side, and the API authorizes on subscribe and re-checks membership on every poll
 * (scope_revoked → `end`). Frames are re-emitted as unnamed messages (the type stays inside `data`) so the client can
 * listen generically; `end` frames keep their name. Last-Event-ID is forwarded for gap-free reconnects.
 */
export async function GET(req: Request, ctx: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await ctx.params;
  const headers = await apiHeaders();
  if (!headers) return Response.json({ error: { code: 'UNAUTHENTICATED' } }, { status: 401 });
  if (!isUuid(projectId)) return Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 });
  const last = req.headers.get('last-event-id');
  let upstream: Response;
  try {
    upstream = await fetch(`${API_URL}/api/v1/projects/${projectId}/events`, {
      headers: { ...headers, ...(last && CURSOR_RE.test(last) ? { 'last-event-id': last } : {}) },
      cache: 'no-store',
      signal: req.signal,
    });
  } catch {
    return Response.json({ error: { code: 'DEPENDENCY_UNAVAILABLE' } }, { status: 503 });
  }
  if (!upstream.ok || !upstream.body) {
    // 404 for non-members (identical to unknown ids); never a stream
    const status = upstream.status === 200 ? 502 : upstream.status;
    return Response.json(
      { error: { code: status === 404 ? 'NOT_FOUND' : `HTTP_${status}` } },
      { status },
    );
  }
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  const reader = upstream.body.getReader();
  let buf = '';
  // Re-frames upstream frames; a client disconnect (abort) or upstream reset ends the stream quietly.
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) return controller.close();
        buf += decoder.decode(value, { stream: true });
        let i: number;
        while ((i = buf.indexOf('\n\n')) >= 0) {
          const frame = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const lines = frame.split('\n');
          const isEnd = lines.includes('event: end');
          const kept = lines.filter((l) => isEnd || !l.startsWith('event:'));
          controller.enqueue(encoder.encode(`${kept.join('\n')}\n\n`));
        }
      } catch {
        try {
          controller.close();
        } catch {
          // already closed or cancelled by the client
        }
      }
    },
    cancel() {
      void reader.cancel().catch(() => undefined);
    },
  });
  return new Response(body, {
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  });
}
