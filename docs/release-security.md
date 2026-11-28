# Dependency security disposition — 2026-11-28

Status: **PARTIALLY RESOLVED; production BLOCKED**. No direct dependency major
migration or risk acceptance was authorized. Prisma remains 6.19.3 and Zod
remains 3.25.76.

Actual online npm audits were run before and after cleanup and repeated on 2026-11-29, both full and
`--omit=dev`, with `--offline=false` and the public npm registry. This machine's
default `offline=true` empty reports are invalid. Evidence is stored outside
both Git repositories in `D:/MASSAJ-CRM/FINAL-CLEANUP-2026-11-28/`.

| Scope | Before: high / critical / moderate | After: high / critical / moderate |
| --- | --- | --- |
| Backend, all dependencies | 3 / 0 / 19 | 0 / 0 / 19 |
| Backend, dev omitted | 3 / 0 / 0 | 0 / 0 / 0 |
| Frontend, all dependencies | 1 / 0 / 0 | 1 / 0 / 0 |
| Frontend, dev omitted | 1 / 0 / 0 | 1 / 0 / 0 |

## Resolved: DeepmergeTS recursive graph exhaustion

[GHSA-ggr8-5vv4-36mx](https://github.com/advisories/GHSA-ggr8-5vv4-36mx),
npm advisory source `1145093`: affected `<8.0.0`, fixed `8.0.0`.
Installed chain was `prisma@6.19.3 -> @prisma/config@6.19.3 -> deepmerge-ts@7.1.5`.
The three npm high entries were one underlying advisory inherited by its two
parents. The chain also appears in the runtime audit because Prisma is an
optional peer of Prisma Client; omitting dev packages did not hide it.

The minimal fix is a scoped `@prisma/config -> deepmerge-ts: 8.0.0` override,
preserving the existing scoped `effect: 3.22.1` override for
[GHSA-7589-6fvf-x4pw](https://github.com/advisories/GHSA-7589-6fvf-x4pw).
Prisma and Prisma Client were not upgraded. No application code imports
DeepmergeTS, and no request-body-to-merge path was found; its observed use is
Prisma CLI config loading. Plain JSON cannot encode the advisory's cyclic graph.

Compatibility was reviewed before installation using the upstream 8.0.0
changelog and extracted tarball. Prisma consumes only `deepmerge` on plain
configuration records. Breaking changes concern metadata/Into APIs and colliding
Map values, which this checkout does not use. Both CJS and ESM exports remain.
Five representative merge fixtures matched 7.1.5; cyclic input terminated.
Three permanent regression tests exercise actual Prisma dependency resolution,
config merge behavior, the advisory's recursive graph and a real config load
through dynamic imports without any database connection. Schema validation,
typecheck, build and the full unit suite are recorded in final status.

## Open: Zod oversized collection exhaustion

[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5),
npm advisory source `1243066`: affected `<4.6.6`, fixed `4.6.6` (npm currently
suggests `4.6.7`). Direct browser dependency `zod@3.25.76` is used through
`@hookform/resolvers/zod` by Login and CreateParent scalar-field schemas.
No Zod array/map/set/record validation or backend Zod input path was found.
This limits demonstrated reachability; the high finding remains open.

Registry metadata confirms 3.25.76 is the latest published v3. No compatible v3
security patch was established. The minimal upstream remediation requires an
authorized Zod 4 migration plus form/resolver regressions. A cross-major override
of the direct dependency, audit ignore or removal of validation would conceal
or introduce risk and was not applied.

## Open: backend build/test tooling

Nineteen moderate entries propagate through Nest CLI/Jest/coverage tooling from
[Glob cancellation bypass](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4)
and [Minimatch amplification](https://github.com/advisories/GHSA-g3hv-75wg-m249).
They are absent from the runtime audit. Automated suggestions include Nest CLI
12 or Jest 29; those direct major changes were not applied. Avoid untrusted
filesystem patterns and review compatible upstream tooling fixes separately.

Never use offline audit output, `audit fix --force`, ignored advisories, removed
tests or disabled functionality as evidence of resolution.