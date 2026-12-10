# Credit History Metrics & Auto-Refresh Fix

This change fixes two behavioral issues in the billing-history page: incorrect credit metrics that showed hardcoded defaults instead of API data, and the transaction ledger failing to auto-refresh after RFQ downloads. The root causes were addressed by using the server-calculated `currentCreditBalance` instead of a client-side formula, replacing hardcoded defaults with null-driven loading states, and adding auto-refresh listeners for window focus, page visibility, and a custom cross-page event from opportunity-feed. The changes are covered by 11 test cases including happy paths, loading states, all three refresh mechanisms, and edge cases with incomplete API data.

**Watch for:** Auto-refresh behavior depends on custom event dispatch from opportunity-feed staying in sync; if that dispatch path breaks, the cross-page refresh silently stops working. Event listeners are cleaned up on component unmount but watch for any changes to component lifecycle that could leave listeners dangling.

**Verdict**: APPROVED

---

## High-level view

The metrics calculation logic now uses the server-calculated `currentCreditBalance` instead of trying to calculate remaining balance locally, eliminating the mismatch that caused wrong values to display. Metrics that are still loading show `"—"` and `"Loading…"` text instead of hardcoded defaults (5, 0), giving users clear feedback about data state.

The transaction ledger now refreshes automatically in three scenarios: when the browser tab regains focus, when the page becomes visible after being in the background, and when an RFQ is downloaded on the opportunity-feed page. The last mechanism uses a custom DOM event to signal between pages, keeping the communication pattern simple and avoiding tight coupling. The opportunity-feed component dispatches the event immediately after a successful download, before showing the success toast.

All cleanup is handled correctly—event listeners are removed in useEffect return functions, and there's a cancelled flag to prevent state updates on unmounted components. Test coverage for these mechanisms includes both firing the events and verifying that the fetch count increments.

---

<details>
<summary>Issues (2)</summary>

1. **Custom event as cross-page communication** — The refresh mechanism relies on opportunity-feed dispatching a custom event. If opportunity-feed's dispatch path is removed or broken, the auto-refresh silently stops. The pattern is explicit and testable (tests verify both dispatch and listen sides independently), but watch for accidental removal of the event dispatch line.

2. **Fallback to vendorFreeCreditsRemaining could mask incomplete API data** — The liveRemaining calculation chains three fallbacks: `creditSummary?.currentCreditBalance ?? vendorFreeCreditsRemaining ?? null`. If the API returns a summary but currentCreditBalance is missing, the display falls back to vendorFreeCreditsRemaining instead of `null`. The test suite covers this case. Acceptable since vendorFreeCreditsRemaining is a valid fallback for free-tier users, but be aware that incomplete API data won't surface as a validation error.

</details>

---

<details>
<summary>Details</summary>

### Metric Calculation & Loading State

The original metric cards displayed hardcoded defaults (5 allocated, 0 consumed) while creditSummary was loading or null. The fix removes those defaults and uses three nullable values: `totalAllocated`, `totalConsumed`, and `liveRemaining`. When any is null, the card displays `"—"` for the metric and `"Loading…"` for the status.

The key change is `liveRemaining` now using `creditSummary?.currentCreditBalance` (server-calculated) instead of `Math.max(0, totalAllocated - totalConsumed)`. The API provides the authoritative balance; the client-side formula was creating asymmetry. The fallback chain `currentCreditBalance ?? vendorFreeCreditsRemaining ?? null` preserves backward compatibility for free-tier users. The tab badge shows `"—"` while loading and the actual remaining count once data arrives.

### Auto-Refresh Listeners

Three event listeners are registered: window focus (tab regains foreground), visibility change (page becomes visible from background), and a custom `rfq-downloaded` event from opportunity-feed. Each calls `loadCreditHistory()` to fetch the latest transaction list. The focus listener ensures data stays current when users switch tabs; the visibility listener handles mobile and background window scenarios. The custom event bridges the two separate pages without requiring shared store logic or prop drilling. The visibility check filters for only the "show" event (not "hide") to prevent unnecessary double-refreshes.

All listeners are cleaned up in the effect return function, and the effect guards against `window` being undefined during SSR.

### Test Coverage

Eleven new test cases cover the credit tab: metrics render correct values, metrics show loading states and update on completion, window focus triggers refresh, page visibility change triggers refresh, custom rfq-downloaded event triggers refresh, incomplete API fields are handled gracefully, transactions filter by search and type, CSV export works with warnings for empty data, tab initialization from URL params, error state display, empty state display, and credits-exhausted notice. Each test mocks fetch and verifies that reload logic is triggered; mock data includes edge cases (undefined fields, zero-impact transactions, missing dates) to exercise fallback paths.

The invoice (payment links) tab is unchanged. All existing tests for invoice download, error handling, and edge cases continue to pass. The opportunity-feed.tsx change is minimal (6 lines dispatching the event after download succeeds) and is a no-op if billing-history isn't open.

</details>

---

<details>
<summary>File map</summary>

- **frontend/app/vendor/billing-history.tsx** — Metric calculation logic updated to use `currentCreditBalance` and null fallbacks; loading state now shows `"—"` and `"Loading…"` instead of hardcoded defaults; three new event listeners (focus, visibility, custom rfq-downloaded event) added to auto-refresh transaction ledger; cleanup functions added to remove listeners on unmount.

- **frontend/app/vendor/opportunity-feed.tsx** — After successful RFQ download, dispatches custom `rfq-downloaded` event to notify listening pages (specifically billing-history) to refresh their transaction lists.

- **frontend/__tests__/app/vendor/billing-history.test.tsx** — 11 new test cases added covering metrics display, loading states, all three auto-refresh mechanisms, filtering, CSV export, error handling, and edge cases with incomplete/missing API data. Existing invoice-tab tests remain unchanged.

- **.agents/tasks/credit-history/plan.md** — Plan document describing the two root issues and the solution strategy (included in commit).

- **.agents/tasks/credit-history/verification.md** — Verification report documenting all changes, test coverage, and verification steps performed (included in commit).

Full diff: `git diff origin/vendor-count-issue..HEAD`

</details>
