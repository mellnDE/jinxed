// Bundles an app entrypoint with esbuild. Workspace packages (@jinxed/*) are inlined (they ship TS
// sources); third-party dependencies stay external and resolve from node_modules at runtime.
import { build } from 'esbuild';
import { resolve } from 'node:path';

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
      name: 'externalize-third-party',
      setup(b) {
        b.onResolve({ filter: /^[^./]/ }, (args) => {
          if (args.path.startsWith('@jinxed/')) return undefined;
          if (args.path.startsWith('node:')) return { external: true };
          return { path: args.path, external: true };
        });
      },
    },
  ],
});
