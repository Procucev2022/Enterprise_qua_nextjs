# Antigravity & Gemini Agent Guidelines

## 1. Mandatory Unit Testing & Coverage Rules
- **Benchmark**: Achieve and maintain **>= 90% Unit Test Coverage per file** on Lines, Statements, Branches, and Functions across all code files in `frontend/` and `backend/`.
- **Global Timeout**: 20,000 ms.
- **Verification Commands**:
  - **Fast Verification on Active Changes (~3-7s)**:
    ```bash
    npm run qc:fast   # or: npm run check:fast
    ```
  - **Targeted Single-File Coverage (~1-3s)**:
    ```bash
    npm test --prefix frontend -- --coverage --collectCoverageFrom="app/path/to/file.tsx" --coverageThreshold="{}" __tests__/path/to/test.test.tsx
    ```
  - **Full Release / PR Gate**:
    ```bash
    npm run test:coverage
    npm run check:coverage
    ```
- **Strict Error Enforcement**: If any single file falls below 90% in statements, branches, functions, or lines, the coverage verifier script will exit with error code 1.
- **AI Agent Obligation**: Before concluding any task or reporting completion to the user, verify that all modified code achieves 90%+ coverage across all 4 metrics with 0 failures.

---

## 2. User Prompt History Maintenance (`prompts.md`)
- Maintain a file in the workspace root named `prompts.md`.
- **Strict Requirement**: Save **ONLY** user-provided prompts in `prompts.md`. Do **NOT** include AI-generated conversational output.
- Update `prompts.md` whenever new user prompts are provided.

---

## 3. Logs Storage & Detailed Application Logging
- **Centralized Structured Logging**: Persist backend logs in local file system under `backend/logs/` (`app.log`, `error.log`, `audit.log`) with automatic purging policies and searchability.
- **Frontend Logs**: Entries the browser logger sends to `POST /api/logs` are written to the backend console only, which Cloudflare Workers Logs keeps. Never store them in D1, `backend/logs/` or the backend's in-memory log buffer.
- **Detailed Logs**: Log detailed contextual information (actions, parameters, state changes, errors) across backend controllers, services, database middleware, and frontend store actions.

---

## 4. Database Optimization & Query Efficiency Standard (Cloudflare D1)
- The production database is Cloudflare D1 (SQLite). Follow AGENTS.md section 7 in full; it is the source of truth.
- D1 bills rows scanned and rows written (each index adds a written row), and runs one query at a time per database. Verify every new or changed hot-path statement with `EXPLAIN QUERY PLAN` in a `node:sqlite` test (`SEARCH ... USING INDEX`, never `SCAN` on large tables). Expression and partial indexes must match the query expression and `WHERE` terms exactly (`lower(col)`, `COLLATE NOCASE`, `json_extract(raw, '$.field')`), use `UNION` on `rowid` when combining multiple indexed branches, and table-qualify all columns in `JOIN`ed `WHERE` clauses (`t.description`) with explicit D1 SQL (`json_extract(...)`, `LOWER(...) LIKE LOWER(...)`).
- Keep statements per request low (check `d1Queries` / `d1RowsRead` / `d1RowsWritten` in the `HTTP_REQUEST` log), avoid N+1 loops and `Promise.all`/`Promise.allSettled` D1 bursts (use `IN (...)` <= 100 params, `batchD1()`, or sequential execution on D1), combine list + count via `COUNT(*) OVER()`, avoid self-joins on static tables, pass `skipCount: true` when `total` is unused, read whole-table vendor aggregates/filters from `vendor_stat_snapshots`, never run writes/backfills on `GET` paths, list all direct-DB routes (`/api/bootstrap`, `/api/rfqs`, `/api/rfqs/all`, `/api/rfqs/call-webhook`, etc.) in `STORE_HYDRATION_CONFIG`, cache read-mostly `SELECT` data with short TTLs (<= 60 s) with proper invalidation (never `useCache: true` on writes/DELETEs; quote-aware table detection and explicit invalidation after `batchD1()`), and keep per-minute cron statements index-driven and cheap when idle (daily housekeeping in `30 0 * * *`).
- Frontend loaders share in-flight requests through `dedupeRequest`, route-scope `ensureRouteData` for every role, reuse route data for `ROUTE_DATA_FRESH_MS` unless a collection-mutating write has settled since (exempt UI/read-only non-GET paths in `API_MUTATION_TRACKING_EXEMPT_PATHS`), debounce server-backed search inputs (>= 350 ms with `AbortController`), gate fetches during mandatory first-login onboarding, and poll through `startVisibleInterval` with tab-resume cooldown so hidden tabs and tab switches never storm D1.
- Schema changes are numbered `.d1.sql` + `.pg.sql` migration pairs, registered in `scripts/check-db-schema-parity.cjs` when they serve a hot path; drop strictly redundant indexes covered by longer indexes after verifying plans with `EXPLAIN QUERY PLAN`.

---

## 5. GraphQL Integration & Streamlined Fetching
- Provide a `/graphql` interface for fine-grained field selection and batched fetching across all enterprise domains. Follow AGENTS.md section 8.
- Resolvers push filters and pagination into SQL, apply the same scoping as the REST controllers, and resolve identity lookups once per request. Move resolvers that answer from in-memory store data to scoped D1 reads before frontend screens adopt them.

---

## 6. Tech Stack LTS/Stable Version Upgrade & Dependency Maintenance Protocol
- Regularly audit, upgrade, and maintain all core tech stack components, runtime environments, framework dependencies, and libraries to their latest Long-Term Support (LTS) or stable releases.
- Systematically refactor breaking changes, deprecation warnings, and API updates.
- Verify stability and backward compatibility via full unit tests, linting, typecheck, and coverage verification.

---

## 7. Auto-Resolve Bugs & Errors in Logs Standard
- Continuously monitor, parse, and analyze runtime log outputs, stack traces, and error codes in log files (`app.log`, `error.log`, `audit.log`) to diagnose root causes and implement verified fixes.
- Enforce full test suite, linting, and coverage verification on all bug fixes to prevent regressions.

---

## 8. Auto-Resolve Warnings Standard
- Proactively detect and resolve all compiler, linter, runtime, React hook, and dependency warnings across the entire repository.
- Apply safe refactoring for deprecation notices, unused imports, type mismatches, and syntax warnings without disrupting core behavior.

---

## 9. Automated Performance Optimization Standard
- Continuously profile and optimize critical paths, API payloads, database query latency, code-splitting, lazy-loading, and multi-tier resource caching.
- Validate improvements against bundle size, load time, and compute consumption benchmarks.

---

## 10. Quality Check Pipeline & Multi-Project Verification Protocol
- **Fast Change Verification (`npm run qc:fast` / `npm run check:fast`)**:
  - Run during active iterative edits to get instant feedback in **~3-7 seconds**. Automatically detects Git modifications, tests only touched files via `--onlyChanged`, typechecks, and lints.
- **Full Workspace Quality Check (`npm run qc` / `npm run check:quality`)**:
  - Run before final pull requests, pre-commit, or releases.
  - **Sequence**: Build and Unit Test Coverage MUST be verified first, followed by TypeScript Typecheck, Linting, and Database Migrations.
- **Global Workspace Commands**:
  - `npm run check:quality` or `npm run qc`: Full workspace quality check pipeline.
  - `npm run check:fast` or `npm run qc:fast`: Fast incremental check for active changes.

---

## 11. CI/CD Quality Gate & Pull Request Reporting Protocol
- CI/CD workflow (`.github/workflows/ci.yml`) runs on PRs and pushes to enforce linting, build, typecheck, migrations, and strict per-file 90% unit test coverage.
- Automatically generates and posts detailed PR summary comments with test failure/success stats, suite metrics, and per-file coverage tables.

---

## 12. Environment Variables Example & Secrets Sanitation Standard
- Maintain `.env.example`, `backend/.env.example`, and `frontend/.env.example` with all configuration variables without exposing secrets or credentials.
- Read all configurable parameters from `process.env` with safe default fallbacks.

---

## 13. Comprehensive and Descriptive UI Error Messaging Standard
- Implement user-facing error messages with specific failure details, clear context, and actionable resolution steps across all error categories (Form Validation, Network Failures, Database/Sync, Authentication, and Business Logic constraints).

---

## 14. Strict Input Schema Validation Standard
- Define all input validation schemas in dedicated constants modules (`backend/src/config/validationSchemas.js` and `frontend/lib/validationSchemas.ts`) as a single source of truth.
- Validate all user and system inputs (forms, API routes, controller bodies, query params, headers) against schema constants before executing business logic.

---

## 15. Dedicated Separate Constants Standard
- Store all constants, taxonomies, and UI strings in dedicated separate constants files (`backend/src/config/constants.js`, `frontend/lib/constants.ts`, `frontend/lib/uiStrings.ts`).
- Avoid hardcoded values in components or route handlers.

---

## 16. Dedicated Separate Types & Interfaces Standard
- Centralize all TypeScript interfaces, types, and domain models in `frontend/lib/types.ts` and `backend/src/config/types.js`.
- Use `import type` for strict isolation.

---

## 17. Strictest Linter & Code Quality Standard
- Enforce strict typing (`@typescript-eslint/no-explicit-any`, `@typescript-eslint/no-non-null-assertion`, `@typescript-eslint/consistent-type-imports`, `@typescript-eslint/prefer-optional-chain`).
- Enforce React hooks safety, accessibility (`jsx-a11y`), and ES6+ style standards (`prefer-const`, `no-var`, `object-shorthand`, single quotes, semicolons).
- Block all merges and builds with unhandled linting errors.

---

## 18. Pre-Commit Quality Gate & Git Hooks Protocol
- Enforce git pre-commit hooks (`.husky/pre-commit` or `npm run pre-commit`) executing linting, typechecking, building, and unit tests with 90% per-file coverage before allowing any commit to proceed.
- **Mandatory Post-Change Commit-Issue Check**: After any change, inspect `git status --short` / `git diff` for drifted or mismatched staged vs. working-tree hunks, run `npm run pre-commit -- --staged` (when changes are staged) or `npm run pre-commit` (when unstaged), and resolve all commit-blocking errors before reporting completion.

---

## 19. Strict Declarative UI & Prohibition of Direct DOM Manipulation Standard
- Prohibit direct DOM manipulation (e.g. `document.getElementById`, `document.querySelector`, `element.innerHTML`, `element.appendChild`, `element.removeChild`, `element.style.*`, jQuery).
- Enforce declarative state management via React state (`useState`, `useReducer`, Context API, Zustand/store) as the single source of truth for all UI mutations.

---

## 20. i18n Language Internationalization & Centralized UI Strings Standard
- Centralize all user-facing literal strings, screen titles, headings, action button labels, badge texts, modal descriptions, and notification messages in `frontend/lib/uiStrings.ts` and reference them via `UI_STRINGS`.
- Prohibit hardcoded strings and use template placeholders with `formatString(template, values)` interpolation.
- Enforce test assertions against `UI_STRINGS` constants instead of brittle hardcoded text.

---

## 21. AES Encryption & Cryptographic Security Standard
- Protect all sensitive application data, vendor banking/tax documents, budget ceilings, and private payload attachments with AES-256-GCM (Galois/Counter Mode) authenticated encryption.
- Enforce 256-bit symmetric keys, PBKDF2 (SHA-256) key derivation, unique 96-bit random IVs per operation, and 128-bit authentication tags.
- Provide searchable encryption through HMAC-SHA256 deterministic blind indexing.
- Ensure cross-platform compatibility between Node.js `crypto` and Web Crypto API `crypto.subtle`.

---

## 22. Visual Feedback & Loading States Standard
- **Three Distinct UI States**: Distinguish (1) loading with no data yet, (2) loaded and empty, and (3) loaded with data on every API- or store-backed KPI, count, badge, chart, list, table, and modal.
- **No Premature Zeros, Empty States, or Mock Values**: Never show `0`, `₹0`, `0%`, "No items", or mock placeholders while a fetch is in flight or before its first load settles. Initialize fetch-on-mount loading flags to `true`, track per-collection store flags (`isLoadingRFQs`, `isLoadingVendors`, `isLoadingAIFeed`, `isLoadingActiveBuyerAccount`, `isLoadingVendorCredits`, `isLoadingAdminAccounts`, `isLoadingCategoryTaxonomy`, `isLoadingDB`), and clear them in `finally`.
- **Shared Loading Primitives**: Reuse `LoadingValue`, `LoadingState`, `LoadingTableRow`, and `SyncingIndicator` from `frontend/app/components/LoadingIndicators.tsx`, sourcing copy from `UI_STRINGS.loadingStates` (`frontend/lib/uiStrings.ts`) and constants from `LOADING_INDICATOR_SIZES` / `LOADING_INDICATOR_TEST_IDS` (`frontend/lib/constants.ts`).
- **Smooth Transitions & Mutation Progress**: Keep previously loaded data visible behind `SyncingIndicator` during background refreshes to prevent layout jumps, show inline spinners on async mutation buttons, and test both loading (indicator visible, no premature zero/empty text) and settled states in unit tests.

