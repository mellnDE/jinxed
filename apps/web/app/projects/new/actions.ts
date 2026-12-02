'use server';
import { redirect } from 'next/navigation';
import { call } from '../../lib/api';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_RE = /^[A-Za-z0-9._:-]{8,200}$/;

/** Creates a project through the API (which re-authorizes); the idempotency key makes double submits safe. */
export async function createProject(form: FormData): Promise<void> {
  const workspaceId = String(form.get('workspaceId') ?? '');
  const key = String(form.get('idempotencyKey') ?? '');
  if (!UUID_RE.test(workspaceId) || !KEY_RE.test(key))
    redirect('/projects/new?error=VALIDATION_ERROR');
  const r = await call((c) =>
    c.post('/api/v1/workspaces/{workspaceId}/projects', {
      path: { workspaceId },
      headers: { 'idempotency-key': key },
      body: { name: String(form.get('name') ?? ''), goal: String(form.get('goal') ?? '') },
    }),
  );
  if (!r.ok) redirect(`/projects/new?error=${encodeURIComponent(r.code)}`);
  redirect(`/projects/${r.data.id}/overview`);
}
