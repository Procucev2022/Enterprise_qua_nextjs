# Universal AI Coding Agent Instructions & Engineering Standards

All AI coding assistants (including Antigravity, Gemini, Cursor, Claude, Codex, GitHub Copilot, Kiro, etc.) working on this repository **MUST** strictly adhere to the following mandatory protocols:

---

## 1. 90% Unit Test Code Coverage Benchmark (Strict Per-File Enforcement)
- Every single application code file in `frontend/` and `backend/` **MUST** achieve at least **90% unit test coverage** individually across all four metrics:
  - **Statements: >= 90%**
  - **Branches: >= 90%**
  - **Functions: >= 90%**
  - **Lines: >= 90%**
- **Zero file exclusions**: Do not skip or exclude any application file from testing or coverage thresholds.
- If even a single file falls below 90% in any of the four parameters, the test run fails, an error is thrown, and it must be corrected before concluding the task.

---

## 2. Automated Test Verification on Every Change
Whenever making any code changes or adding new features:
1. Immediately write or update corresponding unit tests in `frontend/__tests__/` or `backend/__tests__/`.
2. For rapid iterative feedback during active edits, run targeted tests with coverage or the fast check command:
   ```bash
   # Rapid test & coverage on modified file (~1-3s):
   npm test --prefix frontend -- --coverage --collectCoverageFrom="app/path/to/file.tsx" --coverageThreshold="{}" __tests__/path/to/test.test.tsx
   # Or run fast check for all changed files (~3-7s):
   npm run check:fast   # or: npm run qc:fast
   ```
3. Verify that the modified file meets `>= 90%` coverage across lines, statements, branches, and functions with zero test failures.
4. Run the full workspace coverage check (`npm run test:coverage` and `npm run check:coverage`) when preparing a pull request, pre-commit, or workspace-wide release.

---

## 3. Global Test Timeout
- All tests must respect the global timeout of **20,000 ms** (20 seconds) defined in `jest.config.js`.
- Async tests and API mock calls must settle quickly and reliably without hanging.

---

## 4. User Prompt History Maintenance (`prompts.md`)
- Maintain a file in the workspace root named `prompts.md` for saving user-provided prompts.
- **Rule**: Save **ONLY** user-provided prompts in `prompts.md`. Do **NOT** record AI-generated conversations or assistant responses in this file.
- Each user prompt must be appended with its timestamp and exact user prompt text.

---

## 5. Structured Centralized Logging & Logs Storage
- Implement and maintain a structured, centralized logging system for persistence, searchability, and automatic purging to manage storage and compliance.
- When running locally, all backend logs must be persisted in the file system under `backend/logs/` (e.g. `app.log`, `error.log`, `audit.log`) for future reference and debugging.
- **Frontend logs are stored only by Cloudflare**: entries the browser logger (`frontend/lib/logger.ts`) sends to `POST /api/logs` and `POST /api/logs/client-error` are written to the backend console only (`logger.logToConsoleOnly`), which Cloudflare Workers Logs keeps. Never write them to D1, `backend/logs/` or the backend's in-memory log buffer; the log purge (`purgeExpiredLogs`) deletes any stored copy.
- Implement automatic purging with retention policies (e.g. max age, max size) to manage disk space and compliance.

---

## 6. Detailed Application Logging Standard
- Apply detailed, structured logging across all layers of the application:
  - **Backend**: Log controller entries, service operations, database query executions, incoming HTTP requests, and error traces with structured metadata (timestamps, levels, categories, request IDs).
  - **Frontend**: Log user actions, store state changes, API calls, and error handling via the centralized frontend logger.
- Never strip or bypass logging when adding or refactoring features.

---

## 7. Database Optimization & Query Efficiency Standard (Cloudflare D1)
The production database is **Cloudflare D1** (SQLite). The PostgreSQL pool in `backend/src/db/pool.js` is a local/legacy path. Every query change is judged against how D1 works:
- **D1 cost and capacity model**: D1 bills **rows read** (rows scanned, not rows returned) and **rows written** (each index on a written column adds one). Each database processes **one query at a time**, so throughput is roughly `1 / query duration`, and every statement is a separate round trip from the Worker. A full scan of a large table (`vendors` holds ~630k rows) blocks every other request and causes `D1 DB is overloaded` errors.
- **Mandatory query audit for every new or changed SQL statement**:
  - Verify the plan with `EXPLAIN QUERY PLAN` in a `node:sqlite` unit test that runs the real migration files (pattern: `backend/__tests__/buyerAccountEmailLowerIndex.test.js`). Hot-path queries must show `SEARCH ... USING INDEX`, never `SCAN <table>` on `vendors`, `buyer_accounts`, `rfqs`, `notifications`, `event_outbox` or the queue tables.
  - SQLite uses an expression index only when the query repeats the indexed expression exactly: `lower(corporate_email) = lower(?)` needs an index on `lower(corporate_email)`; a `COLLATE NOCASE` index only serves `col = ? COLLATE NOCASE`. The same applies to `json_extract(raw, '$.field')`. A partial index is used only when the query repeats the index's `WHERE` terms.
  - D1 has no `ANALYZE` statistics, so check plans without them: `backend/__tests__/fixtures/d1SqliteDatabase.js` builds the real schema (schema plus every migration) and records each statement's plan. Without statistics, an `OR` whose every branch has an index becomes a `MULTI-INDEX OR` that gathers every match and then sorts. When one branch matches most rows (for example "no buyer owns the vendor"), prefix that branch with unary `+` so the page walks its `ORDER BY` index and stops at `LIMIT` (see the buyer-scoped filter in `buildVendorsPageQuerySpec`).
  - Do not add `COALESCE(json_extract(raw, ...), column)`, an unguarded `OR EXISTS (SELECT ... FROM json_each(...))`, leading-wildcard `LIKE '%term%'` or `lower(raw) LIKE` to hot paths: each forces a full scan. Filter on real indexed columns, or on `json_extract(raw, ...)` expressions that have an expression index (using `UNION` on `rowid` when combining multiple indexed JSON/column predicates, as in `getAssociatedBuyersForVendorFromDB` and `resolveBuyerAccount`). Always table-qualify every column in `WHERE` clauses of `JOIN` queries (`t.description`, `t.status`, etc.) so SQLite never throws `ambiguous column name` when both tables share a column name, and provide explicit `d1Text` using `json_extract(...)` / `LOWER(...) LIKE LOWER(...)` rather than PostgreSQL `->>` / `ILIKE`. An `EXISTS (... json_each(...))` branch of an `OR` needs an indexed guard term in front of it so SQLite can plan a `MULTI-INDEX OR` (see `getRFQsFromDB` and migration `0049`).
- **Statement count per request**: The `HTTP_REQUEST` access log records `d1Queries`, `d1RowsRead` and `d1RowsWritten` for every request; check them for the routes you touch. No N+1 loops: use one `IN (...)` statement (at most 100 bound parameters per statement, or `WHERE id IN (...) OR rfq_number IN (...)` when keys span both columns) or `batchD1()`. Read a list and its count in one statement where possible (for example `COUNT(*) OVER() AS total_count` or a scalar subquery, falling back to a count query only when `rows.length === 0 && offset > 0`). Avoid self-joins on static tables (read once and sort/group in JS, as in `findCategoryTaxonomy`), and skip duplicate all-time KPI scans when a monthly aggregation already scans the full table. Independent reads that one step needs go in a single `db.batch` round trip (as `getHydrationSnapshotFromDB` does for store hydration) or run sequentially on D1 (never `Promise.all` / `Promise.allSettled` of concurrent D1 queries across mailboxes or collections, which puts the whole burst into one overload window).
- **No unused reads or counts**: Do not read data the response does not use: no "sync the in-memory store, then answer from a separate paged DB read", no 500-row directory pages for a caller that needs one record, no `raw` column when a few real columns suffice, skip unrequested source tables (e.g., skip `account_documents` when `source=vault`), and always pass `skipCount: true` to paged queries (`getVendorsPageFromDB`, `getTickets`) when the caller discards `total` (such as GraphQL `vendors`, scorecard, or reports). Routes that read D1 directly (or use no store state) — including `/api/bootstrap`, `/api/rfqs`, `/api/rfqs/all`, `/api/rfqs/:id`, `/api/rfqs/call-webhook`, `/api/buyer-accounts`, and `/api/buyer-accounts/kpi-stats` — must be listed in `STORE_HYDRATION_CONFIG.SKIP_PATHS` or `DIRECT_GET_PATH_PATTERNS` so a cold Worker isolate does not run the multi-table `hydrateFromDB()` load first (avoiding duplicate reads and Worker OOM crashes).
- **Zero writes on GET paths**: Never execute unconditional `INSERT`/`UPDATE` backfills, no-op status rewrites, or per-request session activity writes inside `GET` handlers. Throttle session activity updates (e.g. `>= 60 s` intervals when timeout is 300 s), skip persistence writes when reconciled state is unchanged, and move historical backfills or approval/task reconciliations to write boundaries, migrations, or scheduled crons.
- **Caching & invalidation hygiene**: Use `pool.query(sql, params, { d1: true, useCache: true, tag, ttlMs })` for read-mostly `SELECT` data (taxonomy, static master lookups like `role`/`org_types`/`master_status`, configuration, user preferences, document vault, upload email lists, identity lookups). Never pass `useCache: true` on `INSERT`/`UPDATE`/`DELETE` statements. Keep `queryAuditor.detectTable()` quote-aware (`"user"` -> `user`) so writes auto-invalidate cached reads, scope cache tags accurately (e.g. tag staff-user queries with `'user'`, not `'internal_tasks'`), explicitly invalidate cache tags after `batchD1()` writes, keep TTLs short (≤ 60 s), and never lengthen security-sensitive TTLs such as the 30 s revocation cache.
- **Scheduled work**: A `* * * * *` cron statement runs 1,440 times a day. It must be index-driven, omit unused optional `json_each`/subquery branches when parameters are null, avoid running identical retry claims once per mailbox, and stay cheap when there is nothing to do. Jobs run in sequence (`runCronJobsInTurn`) so their queries do not share one overload window. Housekeeping (outbox purge, webhook event purge) belongs in the daily `30 0 * * *` cron.
- **Whole-table aggregates**: Never run a `COUNT`, `SELECT DISTINCT`, or other aggregate over every vendor on a request path. The supplier KPI cards, vendor growth chart, public directory filters, and directory/category totals read the daily snapshot in `vendor_stat_snapshots`, plus the vendors created since its cutoff (`backend/src/db/vendorStatSnapshotQueries.js`, refreshed by the daily cron). Follow that pattern for any new whole-table figure.
- **Large changes and redundant indexes**: D1 stops a statement after 30 seconds, so a backfill over a large table runs in chunks of about 1,000 rows. Drop an index that another index on the same table already covers (same leading columns and collation, including a `UNIQUE` or `PRIMARY KEY` automatic index — verifying with `EXPLAIN QUERY PLAN` first that no `ORDER BY rowid` plan depends on the shorter index); every index adds a written row to each write. `vendors_search_fts` was removed after `SQLITE_CORRUPT_VTAB` broke vendor writes (2026-11-16), and `migrate-d1` drops it on every run: do not add FTS triggers on `vendors` again without a recovery plan. Statistics from `PRAGMA optimize` change every plan at once, so try it on the dev clone and compare `wrangler d1 insights` before running it on prod.
- **Frontend fetching**: Route and session loaders share in-flight requests through `dedupeRequest` (`frontend/lib/store.tsx`); never call a loader twice for the same data in one navigation, and gate session/notification fetches while mandatory first-login onboarding (`passwordChangeRequired` / `onboardingRequired`) is active. Scope `ensureRouteData` per route for every role (including `category_manager`, `admin`, and `vendor`) so standalone dashboards never fetch 500 RFQs or `/api/bootstrap` unnecessarily. `ensureRouteData` reuses a collection loaded less than `ROUTE_DATA_FRESH_MS` (30 s) ago unless a data-mutating API write has settled since (`frontend/lib/apiMutationTracker.ts`); non-GET endpoints that change no page collections (notification read ticks, user preferences, support chat, pre-creation extraction, OTP requests, read-only GraphQL queries) belong in `API_MUTATION_TRACKING_EXEMPT_PATHS` / prefix exemptions. Debounce server-backed search inputs (`>= 350 ms`) with `AbortController`, avoid triggering full `refreshFromDB()`/`refreshRFQs()` after single-record mutations when the response already contains the updated record, and run every polling loop through `startVisibleInterval` (`frontend/lib/visibleInterval.ts`) with tab-resume cooldown so hidden tabs and rapid tab switches never storm D1.
- **Placement and read replicas**: `backend/wrangler.jsonc` runs the Worker near `gcp:us-east4`, which stopped Gemini's "User location is not supported" errors; do not remove that hint to shorten D1 round trips. Every D1 statement is a round trip to the database's primary region, which is why statement count per request matters. `D1_READ_REPLICATION_ENABLED=true` (with read replication enabled on the database) runs each request in one D1 session (`getRequestD1Session` in `backend/src/db/d1Bridge.js`): the first query goes to the primary and later reads may be served by a replica near the Worker.
- **Schema changes**: Add a numbered migration pair `NNNN_name.d1.sql` + `NNNN_name.pg.sql`; never edit `schema.d1.sql`, `schema.sql` or an applied migration. Add the matching `db:migrate:d1:local:*` script in `backend/package.json`, update the version list in `backend/__tests__/migrate.test.js`, register hot-path indexes in `REQUIRED_ACCESS_PATHS` of `scripts/check-db-schema-parity.cjs`, and run `npm run check:db-schema-parity` and `npm run test:db-schema-parity`.
- **Slow-query logging**: Queries slower than `SLOW_QUERY_THRESHOLD_MS` or reading at least `D1_QUERY_HIGH_READ_ROWS_THRESHOLD` rows are logged under `DATABASE_PERFORMANCE` / `DATABASE_QUERY` with a `sqlPreview`. Review these categories when auditing and fix the highest `rowsRead x frequency` statements first.

---

## 8. GraphQL Integration & Streamlined Data Fetching Standard
- **Unified & Streamlined Fetching**: Maintain the GraphQL API (`/graphql`, also mounted at `/api/graphql`) so clients request exactly the fields they need, and support batched operations (at most `GRAPHQL_CONFIG.MAX_BATCH_OPERATIONS` per request) across RFQs, Vendors, Buyer Accounts, Evaluations, Audit Logs, System Config, Catalogue and Infrastructure Health.
- **Resolvers read D1 efficiently**: Push filters, limits and offsets into SQL (as the `vendors` resolver does with `getVendorsPageFromDB`). Never load a whole collection and filter it in JavaScript. Resolve identity lookups (for example the caller's buyer account) once per request and reuse them across the resolvers of a batch.
- **Same scope and freshness as REST**: A resolver applies the same access scoping and privacy sanitisation as the matching REST controller (`resolveRfqReadScope`, `sanitizePublicVendor`, quote visibility rules). Resolvers that still answer from the isolate's in-memory store (`rfqs`, `rfq`, `evaluations`, `auditLogs`, `catalogue`, and the buyer RFQ filter in `aiFeed`) must move to scoped, paged D1 reads before any frontend screen is switched to them.
- **Frontend adoption**: Replace several REST calls on one screen with a single `graphqlClient.batchQuery` only after the resolvers above meet these rules and `graphqlClient` sends the session token the way `authFetchHeaders()` does. Measure the change with the `d1Queries` and `d1RowsRead` fields of the access log.

---

## 9. Tech Stack LTS/Stable Version Upgrade & Dependency Maintenance Protocol
- **Regular Stack & Dependency Auditing**: Regularly audit, upgrade, and maintain all core tech stack components, runtime environments, framework dependencies, and third-party libraries to their latest Long-Term Support (LTS) or stable versions.
- **Refactoring Breaking Changes & Deprecations**: Ensure that all breaking changes, deprecation warnings, and API updates from upgraded packages are systematically refactored across the entire codebase.
- **Verification & Compatibility Gate**: Validate all upgrades by executing the full test suite, linting, typechecks, and the per-file 90% coverage benchmark to guarantee backward compatibility, operational stability, and optimal performance.

---

## 10. Auto-Resolve Bugs & Errors in Logs Standard
- **Continuous Log Auditing & Parsing**: Continuously monitor and analyze application bugs, uncaught exceptions, and error codes captured in log files (`app.log`, `error.log`, `audit.log`) and runtime console streams.
- **Root-Cause Diagnosis & Automated Remediation**: Parse stack traces, error payloads, and fault origins to automatically diagnose underlying failure mechanisms, implement verified code fixes, and prevent recurring failures.
- **Zero-Regression Verification**: Validate all bug fixes through the full quality pipeline (typechecking, linting, unit test suites, and the strict per-file 90% coverage threshold) to ensure complete stability without side effects.

---

## 11. Auto-Resolve Warnings Standard
- **Comprehensive Warning Detection**: Automatically identify, inspect, and resolve all compiler, linter, runtime, React hook, and dependency warnings across frontend and backend codebases.
- **Safe Proactive Refactoring**: Proactively refactor deprecation notices, unused imports, type mismatches, non-standard syntax, unhandled promises, and React DOM/hook warnings without disrupting business logic.
- **Verification Gate**: Re-run the full test suite, build pipeline, and coverage verifier to confirm that all warnings are resolved cleanly with zero regressions.

---

## 12. Automated Performance Optimization Standard
- **Continuous Performance Auditing**: Continuously profile and audit critical execution paths, database query latencies, API payload sizes, and frontend rendering performance across the entire codebase.
- **Automated Optimizations**: Proactively implement code-splitting, lazy-loading, resource caching (HTTP cache headers, LRU query caching, client-side store memoization), and payload minification.
- **Benchmark Validation**: Validate all optimizations against established bundle size and latency benchmarks via the quality check pipeline, ensuring optimal load times and minimal compute consumption.

---

## 13. Quality Check Pipeline & Multi-Project Verification Protocol
- **Fast Change Verification (Active Iterations & Small Changes)**:
  - For rapid feedback during active code edits, AI agents **MUST** use the fast verification command to validate modified files in **~3-7s**:
    ```bash
    npm run check:fast
    # Or shorthand:
    npm run qc:fast
    ```
  - This automatically checks Git status, skips untouched backend/frontend subsystems, executes tests only for changed files (`--onlyChanged`), runs TypeScript typechecking, and performs linting.
- **Comprehensive Workspace Quality Check Execution (`npm run qc`)**:
  - Run the full workspace pipeline (`npm run build`, full `npm run test:coverage`, `check:coverage`, `typecheck`, `lint`, `db:migrate`) before concluding a major task, creating pull requests, or running pre-commit verification:
    ```bash
    npm run check:quality
    # Or shorthand:
    npm run qc
    ```
- **Strict Verification Sequence (Full Pipeline)**:
  1. **Production Build & Asset Verification**: `npm run build` (Ensures compilation, bundling, and prerendering succeed).
  2. **Unit Test & 90% Per-File Coverage Enforcement**: `npm run test:coverage` and `npm run check:coverage` (Enforces per-file $\ge 90\%$ benchmarks across statements, branches, functions, and lines with 0 failures).
  3. **TypeScript Static Typecheck**: `npm run typecheck` (Ensures zero type errors).
  4. **Linting & Code Style Analysis**: `npm run lint` (Ensures zero ESLint warnings and errors).
  5. **Database Schema & Migrations Verification**: `npm run db:migrate` (Applies and verifies pending schema updates and seed integrity).

---

## 14. CI/CD Quality Gate & Pull Request Reporting Protocol
- **Continuous Integration Gate (`.github/workflows/ci.yml`)**: Every pull request and push to main branches must automatically trigger the comprehensive quality pipeline (linting, build verification, TypeScript typecheck, database migrations, and unit test execution).
- **Strict Per-File 90% Enforcement in CI**: If any unit test fails or if even a single file falls below 90% coverage in lines, statements, branches, or functions, the CI workflow run MUST fail.
- **Automated Pull Request Summary Comments**: The CI workflow must automatically generate and post a formatted markdown comment on each pull request detailing:
  - Total unit tests executed, passed, failed, and skipped.
  - Overall coverage breakdown (Statements, Branches, Functions, Lines).
  - Per-file coverage status confirming 100% compliance across all workspace projects.
  - Status of build, lint, typecheck, and database schema migrations.

---

## 15. Environment Variables Example & Secrets Sanitation Standard
- **Centralized `.env.example` Maintenance**: Maintain and regularly update `.env.example` at the workspace root, `backend/.env.example`, and `frontend/.env.example` with all configuration variables used across the application.
- **Zero Hardcoded Secrets or Credentials**: Never hardcode sensitive data, API keys, passwords, database credentials, or secret tokens anywhere in the codebase. All runtime configuration values must be read from `process.env` with safe default fallbacks.
- **Synchronization Gate**: Whenever new environment variables are introduced or refactored, immediately document them with descriptions and safe placeholder values in all `.env.example` files.

---

## 16. Comprehensive and Descriptive UI Error Messaging Standard
- **Context-Rich, Actionable Error Messages**: Always implement user-facing error messages that clearly present actionable context, specific failure details, and recovery guidance rather than generic error codes or uninformative alerts.
- **Categorized Error Architecture**:
  - **Form & Validation Errors**: Highlight offending inputs, explain precise formatting or boundary violations (e.g. GSTIN regex, missing line items, invalid phone numbers), and provide correction examples.
  - **Network & API Connectivity**: Clarify whether the network is offline or the backend service is unreachable, display retry countdowns/actions, and activate graceful local-cache fallback indicators.
  - **Database & Sync Failures**: Indicate whether PostgreSQL synchronization failed, explain temporary operational mode (e.g., local state active), and provide a direct "Retry Sync" action.
  - **Authentication & Permissions**: Provide explicit guidance for session timeouts, invalid credentials, or unauthorized role access with direct navigation to login or role-selection screens.
  - **Business Logic & Workflow Constraints**: Detail exactly why an operation cannot proceed (e.g., budget exceeded, deadline expired, minimum vendor quote requirement unmet) and outline the specific remediation steps required.

---

## 17. Strict Input Schema Validation Standard
- **Centralized Schema Definition in Constants**: All input validation schemas for user and system inputs (frontend forms, API routes, controller bodies, query parameters, and headers) **MUST** be defined in dedicated constants/schema modules (`backend/src/config/validationSchemas.js` and `frontend/lib/validationSchemas.ts`) rather than being declared inline.
- **Single Source of Truth**: Schemas in constants modules serve as the single source of truth for field types, boundaries, regular expressions, and mandatory constraint rules across all project layers.
- **Mandatory Validation Gate on Code Changes**: Whenever making changes that touch user or system inputs:
  1. Define or update the corresponding schema in the dedicated constants module.
  2. Enforce schema validation on incoming payloads, query parameters, and headers at the entry boundary before executing downstream business logic or database operations.
  3. Reject invalid inputs with structured, descriptive validation errors detailing the exact offending fields and formatting requirements.

---

## 18. Dedicated Separate Constants Standard
- **Centralized Constants Modules**: Keep all constants, configuration values, enum mappings, taxonomy dictionaries, and UI strings strictly separated in dedicated constants files:
  - Backend: `backend/src/config/constants.js` and `backend/src/config/validationSchemas.js`
  - Frontend: `frontend/lib/constants.ts`, `frontend/lib/uiStrings.ts`, and `frontend/lib/validationSchemas.ts`
- **Zero Hardcoded Constants**: Eliminate all magic numbers, hardcoded URLs, and inline literals across application controllers, models, React components, and services.

---

## 19. Dedicated Separate Types & Interfaces Standard
- **Centralized Type Definitions**: All domain data models, payload types, state interfaces, and API response contracts **MUST** reside in dedicated type definition files:
  - Frontend: `frontend/lib/types.ts`
  - Backend: `backend/src/config/types.js` (or JSDoc typedef declarations)
- **Zero Inline Type Declarations**: Prohibit inline interface/type definitions in pages, components, or routes. Use `import type` for explicit, isolated type imports.

---

## 20. Strictest Linter & Code Quality Standard
- **A. Strong Typing and Error Prevention**:
  - Enforce `@typescript-eslint/no-explicit-any` (disallow any), `@typescript-eslint/no-non-null-assertion` (disallow `!`), `@typescript-eslint/consistent-type-imports` (enforce `import type`), and `@typescript-eslint/prefer-optional-chain`.
  - Enforce `@typescript-eslint/no-unused-vars` and `@typescript-eslint/naming-convention` (PascalCase for types/interfaces, camelCase for variables/functions).
- **B. React & Next.js Rules**:
  - Enforce React hooks rules (`react-hooks/rules-of-hooks`, `react-hooks/exhaustive-deps`), secure rendering practices, and consistent boolean property handling.
  - Enforce accessibility rules via `jsx-a11y` (`jsx-a11y/alt-text`, `jsx-a11y/no-redundant-roles`, `jsx-a11y/anchor-is-valid`).
- **C. General Code Quality, Style & Formatting**:
  - ES6+ formatting: Enforce single quotes (`quotes: ['error', 'single']`), semicolons (`semi: ['error', 'always']`), `prefer-const`, `no-var`, `object-shorthand`, and `comma-dangle`.
  - Maintainability: Enforce modular files, clean function structure, and UI string separation via `frontend/lib/uiStrings.ts`.
  - Continuous Gate: Linter verification (`npm run lint`) is strictly integrated into primary build and CI/CD workflows, blocking any merges with warnings or errors.

---

## 21. Pre-Commit Quality Gate & Git Hooks Protocol
- **Mandatory Pre-Commit Verification**: All git commits **MUST** pass automated pre-commit hook checks (`.husky/pre-commit` or `.git/hooks/pre-commit`) before being recorded in git history.
- **Pre-Commit Execution Sequence**:
  1. **Linting & Code Style**: Run `npm run lint` to enforce zero ESLint warnings and errors.
  2. **TypeScript Static Typecheck**: Run `npm run typecheck` (`tsc --noEmit`) to ensure zero type errors.
  3. **Unit Tests & 90% Per-File Code Coverage**: Run `npm run test:coverage` and `npm run check:coverage` enforcing $\ge 90\%$ on Statements, Branches, Functions, and Lines.
  4. **Production Build & Asset Verification**: Run `npm run build` to confirm clean compilation and prerendering.
- **Fail-Safe Gate**: If any test fails, coverage falls below 90% on any file, or linter/typecheck reports warnings/errors, the commit operation is automatically aborted.
- **Workspace Pre-Commit Command**:
  ```bash
  npm run pre-commit
  ```
- **Mandatory Post-Change Commit-Issue Check (AI Assistants)**: After making any code, config, or test changes, AI assistants **MUST** verify the exact commit gate before concluding the task: check `git status --short` / `git diff` for stale, reverted, or mismatched staged vs. working-tree hunks, run `npm run pre-commit -- --staged` (when changes are staged) or `npm run pre-commit` (when unstaged), and fix every failing test, coverage, lint, typecheck, parity, or build error before reporting completion.

---

## 22. Strict Declarative UI & Prohibition of Direct DOM Manipulation Standard
- **Prohibition of Low-Level DOM Manipulation**: Strictly prohibit direct DOM manipulation methods (e.g. `document.getElementById`, `document.querySelector`, `element.innerHTML`, `element.appendChild`, `element.removeChild`, `element.style.*`, jQuery, or low-level DOM mutation libraries) within application code.
- **Framework State as Single Source of Truth**: All UI updates, animations, class changes, visibility toggles, and modal states **MUST** be driven declaratively through React state (`useState`, `useReducer`, Context API, Zustand/store) or standard CSS classes.
- **Virtual DOM Integrity**: Preserving declarative state management guarantees that React's view engine remains the single source of truth, preventing virtual DOM desynchronization, layout thrashing, memory leaks, and hydration mismatch errors.

---

## 23. i18n Language Internationalization & Centralized UI Strings Standard
- **Centralized `UI_STRINGS` Dictionary**: All user-facing literal strings, screen titles, headings, action button labels, badge texts, modal descriptions, and notification messages **MUST** reside in dedicated constants modules (`frontend/lib/uiStrings.ts` and `backend/src/config/constants.js`) and be referenced via a centralized `UI_STRINGS` object.
- **Zero Hardcoded User-Facing Literals**: Prohibit embedding raw user-facing literal strings directly in JSX/TSX components, store actions, or handlers.
- **Dynamic Template Placeholders & Interpolation**: Use template placeholders (e.g. `{param}`) and interpolation helper functions (`formatString(template, values)`) for runtime parameter substitution, ensuring the entire application is fully i18n-ready.
- **Robust Constant-Driven Test Assertions**: All frontend unit tests **MUST** assert against `UI_STRINGS` constants rather than brittle hardcoded strings to guarantee test resiliency against copy and locale adjustments.

---

## 24. AES Encryption & Cryptographic Security Standard
- **AES-256-GCM Authenticated Encryption**: All sensitive application data (e.g. vendor banking credentials, tax identifiers, confidential RFQ budget ceilings, quote notes, and private payload attachments) **MUST** be protected using AES-256-GCM (Galois/Counter Mode) authenticated encryption.
- **Cryptographic Parameter Enforcement**:
  - **Key Derivation**: 256-bit symmetric keys derived using PBKDF2 (HMAC-SHA256, >= 100,000 iterations, 16-byte random salt) or 32-byte cryptographically secure keys provided via environment variables (`AES_ENCRYPTION_KEY`).
  - **Unique Initialization Vectors**: Every encryption operation **MUST** generate a fresh 96-bit (12-byte) cryptographically secure random IV (`crypto.randomBytes(12)`). IV reuse is strictly prohibited.
  - **128-bit Authentication Tags**: Always generate and verify 128-bit (16-byte) authentication tags (`getAuthTag()` / `setAuthTag()`) to guarantee ciphertext integrity and AEAD tamper-resistance.
- **Blind Indexing & Searchable Encryption**: Use deterministic HMAC-SHA256 blind indexing (`generateBlindIndex`) for searchable encrypted fields to enable database querying without exposing plaintexts.
- **Cross-Platform Interoperability**: Maintain cross-platform encryption compatibility between Node.js `crypto` (backend) and Web Crypto API `crypto.subtle` (frontend).

---

## 25. Visual Feedback & Loading States Standard
- **Three Distinct UI States for Every Fetched Value**: Every screen, card, badge, chart, modal, and table backed by API or async store data **MUST** distinguish between:
  1. **Loading (no data loaded yet)**: Render an explicit loading/fetching indicator in place of the target data.
  2. **Loaded & empty**: Render the real zero value (`0`, `₹0`, `0%`) or empty-state message (e.g. "No RFQs") only after the fetch settles.
  3. **Loaded with data**: Render the real data (and show a subtle background-refresh indicator while re-fetching without wiping visible data).
- **Never Flash Zeros, Empty States, or Mock Values During Latency**: Do **NOT** initialize numeric metrics, counts, balances, charts, or lists to `0`, empty-state text, or placeholder/mock records while an API request is still in flight or has not yet settled. Track explicit loading flags (e.g., `isLoadingDB`, `isLoadingRFQs`, `isLoadingVendors`, `isLoadingAIFeed`, `isLoadingActiveBuyerAccount`, `isLoadingVendorCredits`, `isLoadingAdminAccounts`, `isLoadingCategoryTaxonomy`, or local `loading`/`isLoading` state initialized to `true` when fetching on mount) and reset them in `finally` blocks.
- **Reuse Shared Accessible Loading Components (`frontend/app/components/LoadingIndicators.tsx`)**:
  - `LoadingValue`: Inline spinner replacing a KPI figure, count, amount, or badge until loaded (inherits surrounding text color; provides `role="img"` + `aria-label` + `title`).
  - `LoadingState`: Block spinner + descriptive message replacing empty-state messages, charts, panels, or card grids while fetching (`role="status"` + `aria-live="polite"`).
  - `LoadingTableRow`: Full-width table row holding a compact `LoadingState` inside loading `<tbody>` elements.
  - `SyncingIndicator`: Compact `RefreshCw` spinning badge (`Syncing…`) for background refreshes while keeping previously loaded data visible (preventing layout jumps).
- **Layout Stability & Progress Feedback**: Reserve container height/alignment so transitions from loading indicator to payload do not trigger abrupt layout shifts, disable duplicate submissions with inline button spinners during async mutations (create/update/delete/upload/export/AI extraction), and centralize all loading copy in `UI_STRINGS.loadingStates` (`frontend/lib/uiStrings.ts`), sizes/test IDs in `LOADING_INDICATOR_SIZES` / `LOADING_INDICATOR_TEST_IDS` (`frontend/lib/constants.ts`), and prop types in `frontend/lib/types.ts`.
- **Test Coverage for Loading States**: Unit tests for data-fetching components **MUST** cover both the initial loading state (asserting the loading indicator renders and premature zero/empty text does **not** render) and the settled state (empty or populated).

