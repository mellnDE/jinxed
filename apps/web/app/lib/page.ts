import { loadProject } from './loaders';
import { isUuid } from './format';

export type SearchParams = Promise<Record<string, string | string[] | undefined>>;
export type ProjectParams = Promise<{ projectId: string }>;

export const one = (v: string | string[] | undefined): string | undefined =>
  Array.isArray(v) ? v[0] : v;

/** The project of a page (memoised per request; the layout already rendered every failure state). */
export async function pageProject(params: ProjectParams) {
  const { projectId } = await params;
  if (!isUuid(projectId)) return null;
  const r = await loadProject(projectId);
  return r.ok ? r.data : null;
}

export const WRITERS = ['project_owner', 'project_admin', 'operator', 'contributor'];
export const MANAGERS = ['project_owner', 'project_admin'];
export const hasRole = (roles: readonly string[], allowed: string[]) =>
  roles.some((r) => allowed.includes(r));
