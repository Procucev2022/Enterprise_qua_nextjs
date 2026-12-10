import { useEffect, useState } from 'react';
import { SEARCH_DEBOUNCE_MS } from './constants';

/**
 * Returns a debounced copy of `value` so server-backed search inputs do not fire
 * an API / D1 query on every keystroke. The initial value is returned synchronously
 * so initial mount fetches are never delayed.
 */
export function useDebouncedValue<T>(value: T, delayMs: number = SEARCH_DEBOUNCE_MS): T {
  const [debounced, setDebounced] = useState<T>(value);

  useEffect(() => {
    if (value === debounced) return;
    const timer = setTimeout(() => {
      setDebounced(value);
    }, delayMs);
    return () => {
      clearTimeout(timer);
    };
  }, [value, delayMs, debounced]);

  return debounced;
}
