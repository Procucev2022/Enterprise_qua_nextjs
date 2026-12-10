# GitHub Copilot & Codex Instructions

## Mandatory Unit Testing & Coverage Benchmark
1. Every file in `app/` and `lib/` must have high-quality unit tests in `__tests__/`.
2. Coverage must meet or exceed **90% across Lines, Statements, Branches, and Functions** for every file.
3. Always verify changes using `npm run test:coverage`.
4. Tests must complete within the 20,000ms global timeout.

## Database Optimization & Streamlined Data Fetching (Cloudflare D1)
1. Production uses **Cloudflare D1** (SQLite); follow `AGENTS.md` sections 7 & 8 as the source of truth.
2. Audit every new or changed hot-path SQL statement with `EXPLAIN QUERY PLAN` in a `node:sqlite` test (`SEARCH ... USING INDEX`, never `SCAN` on `vendors`, `buyer_accounts`, `rfqs`, `notifications`, `event_outbox`, or queue tables). Match expression and partial indexes term-for-term.
3. Minimize D1 statements, rows read, and rows written per request: replace N+1 loops and `Promise.all` D1 bursts with chunked `IN (...)` (<= 100 params) or `batchD1()`, never run writes/backfills on `GET` routes, pass `skipCount: true` when `total` is discarded, use `vendor_stat_snapshots` for whole-table vendor counts/filters, register direct-DB routes in `STORE_HYDRATION_CONFIG`, cache read-mostly reads (<= 60 s TTL), and keep `* * * * *` cron ticks index-driven and cheap when idle.
4. Streamline frontend fetching: dedupe shared loaders with `dedupeRequest`, route-scope `ensureRouteData` for every role, exempt UI/read-only non-GET endpoints in `API_MUTATION_TRACKING_EXEMPT_PATHS`, debounce search inputs (>= 350 ms with `AbortController`), gate fetches during first-login onboarding, and run all polling through `startVisibleInterval` with tab-resume cooldown.
5. Ship schema changes as numbered `.d1.sql` + `.pg.sql` migration pairs, drop strictly redundant indexes after verifying plans, and run `npm run check:db-schema-parity` and `npm run test:db-schema-parity`.
