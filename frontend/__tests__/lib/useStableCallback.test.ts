import { renderHook } from '@testing-library/react';
import { useStableCallback } from '@/lib/useStableCallback';

describe('useStableCallback', () => {
  test('keeps one identity across renders and always calls the latest callback', () => {
    const { result, rerender } = renderHook(
      ({ multiplier }: { multiplier: number }) => useStableCallback((value: number) => value * multiplier),
      { initialProps: { multiplier: 2 } }
    );
    const first = result.current;
    expect(first(5)).toBe(10);

    rerender({ multiplier: 3 });
    expect(result.current).toBe(first);
    expect(first(5)).toBe(15);
  });

  test('passes every argument through and returns the callback result, including promises', async () => {
    const callback = jest.fn(async (a: string, b?: number) => `${a}:${b ?? 'none'}`);
    const { result } = renderHook(() => useStableCallback(callback));
    await expect(result.current('x', 7)).resolves.toBe('x:7');
    await expect(result.current('y')).resolves.toBe('y:none');
    expect(callback).toHaveBeenCalledTimes(2);
  });
});
