# CLAUDE Agent Guidelines

## Mandatory Unit Testing & Coverage Rules
- **Benchmark**: Achieve and maintain **>= 90% Unit Test Coverage per file** on Lines, Statements, Branches, and Functions across all code files in `frontend/` and `backend/`.
- **Global Timeout**: 20,000 ms.
- **Verification Command**:
  ```bash
  npm run test:coverage
  ```
- **Strict Error Enforcement**: If any single file falls below 90% in statements, branches, functions, or lines, the coverage verifier script will exit with error code 1.
- **AI Agent Obligation**: Before concluding any task or reporting completion to the user, run `npm run test:coverage` and ensure 0 failures and 90%+ coverage on every single file.

## Database Optimization & Streamlined Data Fetching (Cloudflare D1)
- **Source of Truth**: Follow `AGENTS.md` sections 7 & 8 in full. Production runs on **Cloudflare D1** (SQLite), which bills **rows scanned** and **rows written** (every index adds +1 row written per mutation) and executes one query at a time per database.
- **Mandatory Query Audit**: Verify every new or changed hot-path SQL statement with `EXPLAIN QUERY PLAN` in a `node:sqlite` unit test (`SEARCH ... USING INDEX`, never `SCAN <table>` on `vendors`, `buyer_accounts`, `rfqs`, `notifications`, `event_outbox`, or queue tables). Match expression/partial indexes term-for-term (`lower(...)`, `COLLATE NOCASE`, `json_extract(raw, '$.field')`, partial `WHERE` clauses).
- **Eliminate Unnecessary Queries, Counts & Writes**:
  - Keep `d1Queries`, `d1RowsRead`, and `d1RowsWritten` minimal per request; replace N+1 loops and `Promise.all` D1 bursts with chunked `IN (...)` (<= 100 params) or `batchD1()`.
  - Never run `INSERT`/`UPDATE` backfills, no-op status rewrites, or unthrottled activity writes inside `GET` handlers.
  - Always pass `skipCount: true` when paged callers discard `total`; read whole-table vendor counts and public filters from `vendor_stat_snapshots` instead of scanning `vendors`.
  - List direct-DB and zero-store routes in `STORE_HYDRATION_CONFIG` (`SKIP_PATHS` / `DIRECT_GET_PATH_PATTERNS`) to prevent cold-isolate 8-table `hydrateFromDB()` loads.
  - Cache read-mostly queries with short TTLs (<= 60 s) and proper invalidation (including quoted table names like `"user"` and `batchD1()` writes); keep `* * * * *` cron queries index-driven and cheap when idle.
- **Streamlined Frontend Data Fetching**:
  - Share in-flight loaders via `dedupeRequest` (`frontend/lib/store.tsx`), route-scope `ensureRouteData` for every role, reuse cached route collections for `ROUTE_DATA_FRESH_MS` unless a collection-mutating write settles (exempt UI/read-only non-GET endpoints in `API_MUTATION_TRACKING_EXEMPT_PATHS`), debounce server-backed search inputs (>= 350 ms with `AbortController`), gate fetches during first-login onboarding, and poll via `startVisibleInterval` with tab-resume cooldown.
- **Schema Migrations & Parity**: Ship numbered `.d1.sql` + `.pg.sql` migration pairs, register hot-path indexes in `scripts/check-db-schema-parity.cjs`, drop strictly redundant indexes after verifying query plans, and run `npm run check:db-schema-parity` and `npm run test:db-schema-parity`.

## Visual Feedback & Loading States
- **Source of Truth**: Follow `AGENTS.md` section 25. Every API- or store-backed UI element must distinguish (1) loading before first payload, (2) loaded and empty, and (3) loaded with data.
- **No Zero/Empty/Mock Flashes**: Never render `0`, currency zeros, `0%`, empty-state messages, or mock placeholders while data is being fetched. Wire explicit loading flags (store `isLoading*` flags or local `loading` state initialized to `true` for mount fetches, cleared in `finally`).
- **Shared Components**: Use `LoadingValue` (inline counts/KPIs/badges), `LoadingState` (lists/charts/panels), `LoadingTableRow` (tables), and `SyncingIndicator` (background refreshes preserving visible data) from `frontend/app/components/LoadingIndicators.tsx`, with strings from `UI_STRINGS.loadingStates` (`frontend/lib/uiStrings.ts`) and constants from `frontend/lib/constants.ts`.
- **Verification**: Add inline spinners on async mutation buttons to prevent double submits and layout jumps, and assert both loading (no premature zeros/empty copy) and settled states in unit tests.
