# Final acceptance dependency security — 2026-11-28

Status: OPEN. No risk acceptance or major upgrade has been authorized on the user's behalf.

Fresh registry audits used `npm audit --offline=false --ignore-scripts` (also `--omit=dev` for runtime).
The machine's default `offline=true` returns an empty audit report, so that earlier zero result is invalid.
Evidence is outside both repositories in `D:/MASSAJ-CRM/FINAL-ACCEPTANCE-2026-11-28/`.

| Finding | Reachability in this checkout | Disposition |
| --- | --- | --- |
| Effect ReDoS, GHSA-7589-6fvf-x4pw | Prisma config dependency, no direct HTTP application import | Fixed with scoped `@prisma/config` override: Effect 3.21.0 → 3.22.1. Only one locked package changed; Prisma 6 CLI schema validation and typecheck pass. |
| DeepmergeTS recursive graph stack exhaustion, GHSA-ggr8-5vv4-36mx | `prisma → @prisma/config → deepmerge-ts@7.1.5`; no request-body-to-merge path found. Importing `@prisma/client` does not load config/deepmerge. Plain JSON cannot encode the cyclic graph described by the advisory. | OPEN. Patch is deepmerge-ts 8 (major); automatic override across this boundary was not applied. Inherited high findings on `@prisma/config` and `prisma` remain too. |
| Zod oversized collection memory exhaustion, GHSA-mrhx-c7xc-m3w5 | Browser dependency 3.25.76 used by Login/CreateParent forms with scalar fields. No Zod array/map/set/record or server-side Zod input path found. This limits demonstrated exposure; it does not remove the advisory. | OPEN. Reported fix is Zod 4.6.6+ (major); no compatible v3 patch was established. |
| Glob/minimatch moderate advisories | Nest CLI/Jest/coverage tools; no HTTP runtime import found | OPEN build/test tooling risk; avoid untrusted filesystem patterns. Nest/Jest majors were not changed. |

Before the Effect fix: backend 4 high + 19 moderate (4 high with dev omitted); frontend 1 high.
After the fix, the final online runtime audit reports 3 high entries: deepmerge-ts, @prisma/config and prisma.
The frontend still reports 1 high. Four backend high entries originally represented two
underlying advisories, not four independently proven HTTP exploits.

Production remains blocked until the open high advisories receive a reviewed compatible remediation
or explicit, recorded risk disposition by the responsible owner. Local functional acceptance does not
constitute that decision. Do not use `npm audit fix --force`.

Primary advisories:

- https://github.com/advisories/GHSA-7589-6fvf-x4pw
- https://github.com/advisories/GHSA-ggr8-5vv4-36mx
- https://github.com/advisories/GHSA-mrhx-c7xc-m3w5
