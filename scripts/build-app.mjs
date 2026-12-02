// Bundles an app entrypoint with esbuild. Workspace packages (@jinxed/*) are inlined (they ship TS
// sources); third-party dependencies stay external and resolve from node_modules at runtime.
import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

// Only dependencies DECLARED by the app stay external (installed next to it at runtime). Everything else that a
// workspace package pulls in transitively is bundled, so `node dist/main.js` cannot fail on an undeclared
// module (review finding N1).
const pkg = JSON.parse(readFileSync(resolve('package.json'), 'utf8'));
const declared = new Set(
  Object.keys(pkg.dependencies ?? {}).filter((d) => !d.startsWith('@jinxed/')),
);
const pkgName = (spec) =>
  spec.startsWith('@') ? spec.split('/').slice(0, 2).join('/') : spec.split('/')[0];

const [entry, outfile] = process.argv.slice(2);
if (!entry || !outfile) {
  console.error('usage: build-app.mjs <entry> <outfile>');
  process.exit(2);
}
await build({
  entryPoints: [resolve(entry)],
  outfile: resolve(outfile),
  bundle: true,
  platform: 'node',
  target: 'node22',
  format: 'esm',
  sourcemap: true,
  logLevel: 'info',
  banner: {
    js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
  },
  plugins: [
    {
      name: 'externalize-declared-deps',
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith('@jinxed/')) return undefined;
          if (args.path.startsWith('node:')) return { external: true };
          if (declared.has(pkgName(args.path))) return { path: args.path, external: true };
          return undefined; // bundle undeclared transitive dependency
        });
      },
    },
  ],
});
