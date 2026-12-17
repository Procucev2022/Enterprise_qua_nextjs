import { useCallback, useRef } from 'react';

/**
 * A function that keeps one identity for the component's lifetime and always calls the latest
 * `callback`, so it sees the current render's state.
 *
 * The store recreates its plain functions on every provider render. A screen that lists one of them
 * as an effect dependency re-runs that effect after every store update, and an effect that loads
 * data then loads it again after each answer. Wrapping the function here gives effects a dependency
 * that never changes.
 */
export function useStableCallback<Args extends unknown[], Result>(
  callback: (...args: Args) => Result
): (...args: Args) => Result {
  const latestRef = useRef(callback);
  // Assigned while rendering, so a call made from any effect or handler uses this render's function.
  latestRef.current = callback;
  return useCallback((...args: Args) => latestRef.current(...args), []);
}
