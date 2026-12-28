---
name: visual-feedback-loading-rules
description: Mandatory loading spinners, fetching indicators, and sync progress states across all API- and store-backed UI components
---

# Antigravity Rule: Visual Feedback & Loading States

When creating or modifying any frontend component that fetches or displays async API/store data (see `AGENTS.md` section 25):
1. **Distinguish Three States**: (a) loading with nothing loaded yet, (b) loaded and empty, and (c) loaded with data.
2. **Never Flash Zeros or Empty States**: Never show `0`, currency zeros, `0%`, empty-state messages, or mock placeholders while data is being fetched. Track explicit loading flags (cleared in `finally`).
3. **Reuse Shared Indicators**: Use `LoadingValue`, `LoadingState`, `LoadingTableRow`, and `SyncingIndicator` from `frontend/app/components/LoadingIndicators.tsx`, sourcing labels from `UI_STRINGS.loadingStates` (`frontend/lib/uiStrings.ts`) and sizes/test IDs from `frontend/lib/constants.ts`.
4. **Prevent Layout Jumps & Verify**: Keep existing data visible with `SyncingIndicator` during background refreshes, show inline spinners on async mutation buttons, and cover both loading and settled states in unit tests.
