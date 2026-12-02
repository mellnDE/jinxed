/** Architectural dependency rules (spec §19). Enforced in `pnpm lint` and CI. */
module.exports = {
  forbidden: [
    {
      name: 'no-undeclared-npm',
      comment:
        'Imports must resolve to a declared dependency (not a hoisted @types or root package).',
      severity: 'error',
      from: { pathNot: '^apps/web/next-env' },
      to: { dependencyTypes: ['npm-no-pkg', 'npm-unknown'] },
    },
    {
      name: 'not-to-unresolvable',
      comment: 'Unresolvable imports hide undeclared dependencies from the other rules.',
      severity: 'error',
      from: {},
      to: { couldNotResolve: true, pathNot: '^next/image-types/' },
    },
    { name: 'no-circular', severity: 'error', from: {}, to: { circular: true } },
    {
      name: 'no-web-into-core',
      comment: 'Nothing may import from apps/web.',
      severity: 'error',
      from: { pathNot: '^apps/web' },
      to: { path: '^apps/web' },
    },
    {
      name: 'packages-not-apps',
      comment: 'Packages are domain boundaries; they never import apps.',
      severity: 'error',
      from: { path: '^packages/' },
      to: { path: '^apps/' },
    },
    {
      name: 'worker-no-db',
      comment: 'Execution plane has no direct database access (spec §3, §13).',
      severity: 'error',
      from: { path: '^apps/worker' },
      to: {
        path: [
          'node_modules/pg/',
          'node_modules/\\.pnpm/pg@',
          'node_modules/\\.pnpm/pg-',
          '^packages/persistence',
        ],
      },
    },
    {
      name: 'worker-runtime-no-db',
      comment:
        'The execution-plane runtime (path guard, egress, tool gateway, sandbox port; WP-03) never touches the DB.',
      severity: 'error',
      from: { path: '^packages/worker-runtime' },
      to: {
        path: [
          'node_modules/pg/',
          'node_modules/\\.pnpm/pg@',
          'node_modules/\\.pnpm/pg-',
          '^packages/persistence',
        ],
      },
    },
    {
      name: 'domain-contracts-pure',
      comment: 'contracts/domain are provider- and infrastructure-independent.',
      severity: 'error',
      from: { path: '^packages/(contracts|domain)/' },
      to: {
        path: [
          'node_modules/(pg|nats|@aws-sdk|fastify|next|react)/',
          '^packages/(persistence|communication|artifact-gateway|git-provider|harness-adapters)/',
        ],
      },
    },
    {
      name: 'no-cross-app',
      severity: 'error',
      from: { path: '^apps/([^/]+)/' },
      to: { path: '^apps/', pathNot: '^apps/$1/' },
    },
  ],
  options: {
    doNotFollow: { path: 'node_modules' },
    exclude: { path: ['\\.next', '(^|/)dist/'] },
    tsConfig: { fileName: 'tsconfig.json' },
    tsPreCompilationDeps: true,
    enhancedResolveOptions: {
      exportsFields: ['exports'],
      conditionNames: ['import', 'require', 'node', 'default'],
      extensions: ['.ts', '.tsx', '.js', '.mjs'],
    },
  },
};
