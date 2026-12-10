# Credit History Display & Auto-Refresh Fix Plan

## Issues to Fix

### 1. Available RFQ Credits & Credits Consumed Show Wrong Values
- **Problem**: Metrics display default fallback values (5, 0) instead of actual credit summary from API
- **Root Cause**: 
  - `creditSummary` is null until data loads
  - Hardcoded defaults used instead of showing "loading" state
  - Metrics not properly calculated from API response fields:
    - `totalCreditsAllocated` → "Available RFQ Credits"
    - `totalCreditsConsumed` → "Credits Consumed"

- **Solution**:
  1. Use correct fields from API: `remainingFreeCredits` (not calculated) or `currentCreditBalance`
  2. Show loading skeleton while `creditSummary` is null
  3. Update store to track credit summary properly
  4. Ensure metrics display correct values immediately after load

### 2. Transaction Table Doesn't Auto-Refresh After RFQ Download
- **Problem**: After downloading RFQ on opportunity-feed, balance decreases but no new entry appears in billing-history until manual refresh
- **Root Cause**:
  - Download handler calls `/api/rfqs/{rfqNumber}/download` and updates local state
  - This triggers `refreshVendorCredits()` in store but doesn't invalidate billing-history cache
  - Billing-history component has no listener for credit balance changes

- **Solution**:
  1. Add automatic refresh trigger after RFQ download (use `window.focus` event + stale-while-revalidate pattern)
  2. Add visibility change listener to refresh on page focus
  3. Optionally: Use query key invalidation pattern for SWR
  4. Update store: expose a method to trigger credit history refresh manually
  5. Call this method from opportunity-feed after successful download

## Files to Modify

1. **frontend/lib/supplierProfileClient.ts**
   - Ensure `fetchSupplierCreditHistory` returns all necessary fields
   - Consider adding cache invalidation method

2. **frontend/lib/store.tsx**
   - Update `refreshVendorCredits()` to also refresh billing-history data
   - Add hook for visibility/focus changes
   - Expose credit history refresh method

3. **frontend/app/vendor/billing-history.tsx**
   - Fix metric card display logic
   - Use correct summary fields
   - Add visibility change listener for auto-refresh
   - Remove hardcoded fallback values, show loading state instead

4. **frontend/app/vendor/opportunity-feed.tsx**
   - After RFQ download succeeds, trigger billing-history refresh
   - Add callback to trigger store credit history refresh

## Testing Strategy

- Unit tests for metrics calculation logic
- Tests for auto-refresh on visibility change
- Tests for correct API field mapping
- Integration tests for download + refresh flow

## Success Criteria

1. Metrics display correct values immediately when page loads
2. Metrics are correct after RFQ download (no manual refresh needed)
3. Transaction table auto-updates after download
4. All tests pass with >= 90% coverage
