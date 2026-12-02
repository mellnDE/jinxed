# ADR-0002 — Technical baseline, pinned versions and deviations

- Status: Accepted · Date: 2026-12-02 · Spec ref: §3, §19

## Decision (as implemented in WP-00)

| Layer           | Choice                                                            | Pin                                                                               |
| --------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| Runtime         | Node.js 22 LTS                                                    | `.nvmrc` = 22, `engines` `>=22.12 <23`                                            |
| Package manager | pnpm workspaces                                                   | `pnpm@10.28.0`, lockfile committed, `save-exact`                                  |
| Language        | TypeScript strict (+ `noUncheckedIndexedAccess`)                  | `typescript@5.9.3`                                                                |
| API             | Fastify 5, REST `/api/v1`, SSE                                    | `fastify@5.6.2`                                                                   |
| Web             | Next.js 15 App Router, React 19, Tailwind CSS 4                   | `next@15.5.6`, `react@19.1.1`, `tailwindcss@4.1.17`                               |
| DB              | PostgreSQL 16, plain SQL migrations, custom runner with checksums | image `postgres:16.6-alpine@sha256:1d04b9ba…eef`, `pg@8.16.3`                     |
| Messaging       | NATS JetStream + transactional outbox/inbox                       | image `nats:2.10.24-alpine@sha256:fd981e2a…314`, `nats@2.29.3`                    |
| Object storage  | S3 API (dev: SeaweedFS)                                           | image `chrislusf/seaweedfs:3.80@sha256:10559990…6a`, `@aws-sdk/client-s3@3.940.0` |
| Tests           | Vitest projects per suite, Playwright (pre-installed Chromium)    | `vitest@3.2.7`, `@playwright/test@1.63.0`                                         |
| Lint/arch       | ESLint 9 + typescript-eslint, Prettier, dependency-cruiser        | see `package.json`                                                                |
| App bundling    | esbuild bundles apps; workspace packages ship TS sources          | `esbuild@0.25.12`                                                                 |

Start as a modular monolith (api) + separate scheduler, worker and web processes. Packages are domain
boundaries; apps wire them. Architectural rules are enforced by `.dependency-cruiser.cjs` in `pnpm lint`; `tests/security/architecture-rules.test.ts`
proves with violation fixtures that the rules fire under pnpm's `.pnpm` layout (review finding WP-00 #2).

## Deviations and reasons

1. **SeaweedFS instead of MinIO for local S3.** MinIO images were not pullable from this environment
   (Docker Hub `minio/minio` denied, quay.io blocked by egress policy). SeaweedFS 3.80 provides the S3 API
   but **no bucket versioning / Object Lock** (`PutBucketVersioning` → `NotImplemented`, observed
   2026-12-02). Consequence: artifact immutability is enforced by the Artifact Gateway (content-addressed
   keys, write-once checks, DB-recorded hashes). The audit WORM sink is a _production blocker_: a real
   Object-Lock/WORM store must be configured by the operator (§21). Alternative: MinIO/AWS S3 with Object
   Lock — drop-in via the same S3 port.
2. **TypeScript 5.9 instead of 7.x**, **Vitest 3.2 instead of 5.x**: conservative, well-known majors for a
   reproducible toolchain; upgrade by ADR.
3. **Additional package `packages/config`** (not in §19 list): central fail-closed configuration shared by
   apps; contains no domain logic.
4. **Root workspace package `tests/`** (`@jinxed/tests`) holds cross-package suites and their deps.

## Open supply-chain item

GitHub Actions in `.github/workflows/ci.yml` are pinned by major tag, not commit SHA (SHAs could not be resolved
from this environment). Pin to full SHAs before relying on CI as a trusted gate.

## Production blockers (open operator decisions)

OIDC IdP, secret manager/KMS, WORM audit sink, host/region, TLS/mTLS PKI for NATS and workers. Production
profile refuses dev auth and dev placeholder credentials (`packages/config`).
