import { act, renderHook } from '@testing-library/react';
import { SEARCH_DEBOUNCE_MS } from '@/lib/constants';
import { useDebouncedValue } from '@/lib/useDebouncedValue';

describe('useDebouncedValue', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('returns the initial value immediately without waiting for a debounce timer', () => {
    const { result } = renderHook(({ value }) => useDebouncedValue(value), {
      initialProps: { value: 'initial' },
    });
    expect(result.current).toBe('initial');
  });

  it('coalesces rapid value changes and commits only after the default SEARCH_DEBOUNCE_MS delay', () => {
    const { result, rerender } = renderHook(({ value }) => useDebouncedValue(value), {
      initialProps: { value: '' },
    });

    rerender({ value: 'p' });
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(result.current).toBe('');

    rerender({ value: 'pu' });
    act(() => {
      jest.advanceTimersByTime(100);
    });
    expect(result.current).toBe('');

    rerender({ value: 'pump' });
    act(() => {
      jest.advanceTimersByTime(SEARCH_DEBOUNCE_MS - 1);
    });
    expect(result.current).toBe('');

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(result.current).toBe('pump');
  });

  it('respects a custom delay and clears pending timers on unmount', () => {
    const { result, rerender, unmount } = renderHook(
      ({ value, delay }) => useDebouncedValue(value, delay),
      { initialProps: { value: 'a', delay: 200 } }
    );

    rerender({ value: 'b', delay: 200 });
    act(() => {
      jest.advanceTimersByTime(199);
    });
    expect(result.current).toBe('a');

    act(() => {
      jest.advanceTimersByTime(1);
    });
    expect(result.current).toBe('b');

    rerender({ value: 'c', delay: 200 });
    unmount();
    act(() => {
      jest.advanceTimersByTime(500);
    });
    expect(result.current).toBe('b');
  });
});
