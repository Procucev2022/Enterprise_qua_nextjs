# KIRO Agent Guidelines

## Mandatory Unit Testing & Coverage Rules
- **Benchmark**: Achieve and maintain **>= 90% Unit Test Coverage per file** on Lines, Statements, Branches, and Functions across all code files in `frontend/` and `backend/`.
- **Global Timeout**: 20,000 ms.
- **Verification Command**:
  ```bash
  npm run test:coverage
  ```

## Database Optimization & Streamlined Data Fetching (Cloudflare D1)
- **Source of Truth**: Follow `AGENTS.md` sections 7 & 8. Production uses **Cloudflare D1** (SQLite), billing rows scanned and rows written (each index adds +1 write row) with single-query-at-a-time throughput.
- **Query Audit & Index Parity**: Verify new/changed hot-path SQL via `EXPLAIN QUERY PLAN` in `node:sqlite` tests (`SEARCH ... USING INDEX`, never `SCAN` on large tables). Match expression and partial index predicates exactly. Add schema changes as numbered `.d1.sql` + `.pg.sql` pairs, register hot-path indexes in `scripts/check-db-schema-parity.cjs`, and drop strictly redundant indexes after verifying plans.
- **Eliminate Redundant D1 Work**: Avoid N+1 loops and `Promise.all` D1 bursts (use chunked `IN (...)` <= 100 params or `batchD1()`), never execute writes/backfills on `GET` handlers, pass `skipCount: true` when `total` is unused, read whole-table vendor aggregates/filters from `vendor_stat_snapshots`, list direct-DB/zero-store routes in `STORE_HYDRATION_CONFIG`, cache read-mostly queries with short TTLs (<= 60 s), and keep `* * * * *` cron ticks index-driven and cheap when idle.
- **Streamlined Frontend Fetching**: Dedupe shared loaders via `dedupeRequest`, route-scope `ensureRouteData` for all roles, exempt UI/read-only non-GET calls in `API_MUTATION_TRACKING_EXEMPT_PATHS`, debounce server-backed search inputs (>= 350 ms with `AbortController`), gate fetches during first-login onboarding, and use `startVisibleInterval` with tab-resume cooldown for all polling.
