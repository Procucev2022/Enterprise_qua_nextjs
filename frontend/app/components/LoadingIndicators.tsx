import React from 'react';
import { Loader2, RefreshCw } from 'lucide-react';
import { UI_STRINGS } from '@/lib/uiStrings';
import { LOADING_INDICATOR_SIZES, LOADING_INDICATOR_TEST_IDS } from '@/lib/constants';
import type {
  LoadingStateProps,
  LoadingTableRowProps,
  LoadingValueProps,
  SyncingIndicatorProps,
} from '@/lib/types';

/**
 * Shared loading indicators.
 *
 * A screen has three distinct states for any piece of fetched data:
 *  - still loading, with nothing loaded yet: show one of these indicators
 *  - loaded and empty: show the screen's real empty state (a zero, "No RFQs", ...)
 *  - loaded with data: show the data
 *
 * Showing a zero or an empty-list message during the first state is what made
 * values appear to jump when the response arrived, so these components stand in
 * for the value until it is known.
 */

/**
 * Inline spinner rendered in place of a count, amount or badge value that is still
 * being fetched. Renders `children` unchanged once `loading` is false.
 *
 * The spinner inherits the surrounding text colour, so it matches the value it
 * replaces (a dark KPI figure or white badge text). Pass `size` to match the font.
 */
export function LoadingValue({ loading, children, label, size, className, testId }: LoadingValueProps) {
  if (!loading) {
    return <>{children}</>;
  }
  const accessibleLabel = label || UI_STRINGS.loadingStates.value;
  return (
    <span
      role="img"
      aria-label={accessibleLabel}
      title={accessibleLabel}
      data-testid={testId || LOADING_INDICATOR_TEST_IDS.value}
      className={`inline-flex items-center justify-center align-middle ${className || ''}`.trim()}
    >
      <Loader2 size={size ?? LOADING_INDICATOR_SIZES.value} className="animate-spin" aria-hidden="true" />
    </span>
  );
}

/**
 * Block placeholder (spinner plus message) for a list, table body, chart or panel
 * whose data is still being fetched. Use it where the empty-state message would
 * otherwise appear.
 */
export function LoadingState({ message, size, compact, className, testId }: LoadingStateProps) {
  const iconSize = size ?? (compact ? LOADING_INDICATOR_SIZES.compact : LOADING_INDICATOR_SIZES.block);
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid={testId || LOADING_INDICATOR_TEST_IDS.state}
      className={`flex flex-col items-center justify-center gap-2 text-center text-slate-500 dark:text-gray-400 ${
        compact ? 'py-4' : 'py-10'
      } ${className || ''}`.trim()}
    >
      <Loader2 size={iconSize} className="animate-spin text-indigo-600 dark:text-indigo-400" aria-hidden="true" />
      <span className="text-xs font-medium">{message || UI_STRINGS.loadingStates.fetching}</span>
    </div>
  );
}

/** Full-width table row holding a compact `LoadingState`, for a table body that is still loading. */
export function LoadingTableRow({ colSpan, message, testId }: LoadingTableRowProps) {
  return (
    <tr data-testid={testId || LOADING_INDICATOR_TEST_IDS.tableRow}>
      <td colSpan={colSpan} className="px-4 py-6">
        <LoadingState message={message} compact />
      </td>
    </tr>
  );
}

/**
 * Small "Syncing…" badge for a background refresh. The data already on screen stays
 * visible; this only signals that a newer copy is on its way. Renders nothing when
 * `active` is false. Pass layout or spacing classes only through `className`.
 */
export function SyncingIndicator({ active, label, className, testId }: SyncingIndicatorProps) {
  if (!active) {
    return null;
  }
  return (
    <span
      role="status"
      aria-live="polite"
      data-testid={testId || LOADING_INDICATOR_TEST_IDS.syncing}
      className={`inline-flex items-center gap-1 text-[10px] font-semibold text-indigo-600 dark:text-indigo-400 ${
        className || ''
      }`.trim()}
    >
      <RefreshCw size={LOADING_INDICATOR_SIZES.syncing} className="animate-spin" aria-hidden="true" />
      <span>{label || UI_STRINGS.loadingStates.syncing}</span>
    </span>
  );
}
