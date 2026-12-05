import { cache } from 'react';
import { call } from './api';

/**
 * Per-REQUEST memoised loaders (React `cache` is scoped to one server render): the shell and the page share one API
 * call. Nothing survives the request, so a scope or identity change is always seen on the next render.
 */
export const loadOverview = cache(() => call((c) => c.get('/api/v1/global/overview')));

export const loadProject = cache((projectId: string) =>
  call((c) => c.get('/api/v1/projects/{projectId}', { path: { projectId } })),
);
