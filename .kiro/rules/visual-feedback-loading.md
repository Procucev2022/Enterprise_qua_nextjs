# Kiro Visual Feedback & Loading States Rules
- Follow `AGENTS.md` section 25 for all API- and store-backed UI components.
- Never show `0`, empty-state text, or mock values while data is loading; distinguish loading, loaded-and-empty, and loaded-with-data states.
- Reuse `LoadingValue`, `LoadingState`, `LoadingTableRow`, and `SyncingIndicator` from `frontend/app/components/LoadingIndicators.tsx` with labels from `UI_STRINGS.loadingStates` (`frontend/lib/uiStrings.ts`).
- Keep visible data on screen with `SyncingIndicator` on background refreshes, show inline spinners on async mutations, clear loading flags in `finally`, and cover loading + settled states in unit tests.
