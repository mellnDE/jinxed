'use server';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { DEV_COOKIE, DEV_USERS, devAuthUiEnabled } from './dev-auth';

/** DEV ONLY: selects one of the fictional seeded users. Refused outside development. */
export async function selectDevUser(form: FormData): Promise<void> {
  if (!devAuthUiEnabled()) throw new Error('dev identity selection is disabled');
  const subject = String(form.get('subject') ?? '');
  const jar = await cookies();
  if (DEV_USERS.some((u) => u.subject === subject)) {
    jar.set(DEV_COOKIE, subject, { httpOnly: true, sameSite: 'strict', path: '/' });
  } else {
    jar.delete(DEV_COOKIE);
  }
  redirect(String(form.get('back') ?? '/global') === '/projects/new' ? '/projects/new' : '/global');
}
