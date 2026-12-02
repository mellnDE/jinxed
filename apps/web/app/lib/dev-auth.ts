import { cookies } from 'next/headers';

/**
 * DEV ONLY identity selection for the local stack. Mirrors the API's dev authenticator (header
 * x-jinxed-dev-user), which the API refuses to construct in production (ADR-0005). The web UI only offers it when
 * NODE_ENV is not production AND JINXED_DEV_AUTH is not disabled. The users are the seeded FICTIONAL fixtures
 * (packages/persistence SEED); the API decides what each may see.
 */
export const DEV_COOKIE = 'jinxed_dev_user';
export const DEV_USERS = [
  { subject: 'alice', label: 'alice — Acme owner (fictional)' },
  { subject: 'arno', label: 'arno — Acme Research contributor (fictional)' },
  { subject: 'vera', label: 'vera — Acme member, no project (fictional)' },
  { subject: 'bob', label: 'bob — Globex owner (fictional)' },
  { subject: 'nina', label: 'nina — no memberships (fictional)' },
] as const;

export function devAuthUiEnabled(): boolean {
  return process.env.NODE_ENV !== 'production' && process.env.JINXED_DEV_AUTH !== 'disabled';
}

export async function currentDevUser(): Promise<string | null> {
  if (!devAuthUiEnabled()) return null;
  const v = (await cookies()).get(DEV_COOKIE)?.value;
  return DEV_USERS.some((u) => u.subject === v) ? (v ?? null) : null;
}
