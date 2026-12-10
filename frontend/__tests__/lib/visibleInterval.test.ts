import { startVisibleInterval } from '@/lib/visibleInterval';

function setVisibility(state: DocumentVisibilityState) {
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => state });
  document.dispatchEvent(new Event('visibilitychange'));
}

describe('startVisibleInterval', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  afterEach(() => {
    jest.useRealTimers();
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
  });

  it('runs the callback on every interval while the tab is visible', () => {
    const callback = jest.fn();
    const stop = startVisibleInterval(callback, 1000);

    expect(callback).not.toHaveBeenCalled();
    jest.advanceTimersByTime(3000);
    expect(callback).toHaveBeenCalledTimes(3);
    stop();
  });

  it('pauses while hidden, then catches up once and resumes when the tab is shown again', () => {
    const callback = jest.fn();
    const stop = startVisibleInterval(callback, 1000);

    setVisibility('hidden');
    jest.advanceTimersByTime(5000);
    expect(callback).not.toHaveBeenCalled();

    // A second hidden event while already paused changes nothing.
    setVisibility('hidden');

    setVisibility('visible');
    expect(callback).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1000);
    expect(callback).toHaveBeenCalledTimes(2);

    // A repeated visible event while already running neither re-runs the callback nor adds a timer.
    setVisibility('visible');
    expect(callback).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(1000);
    expect(callback).toHaveBeenCalledTimes(3);
    stop();
  });

  it('does not poll when started in a hidden tab until it becomes visible', () => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    const callback = jest.fn();
    const stop = startVisibleInterval(callback, 1000);

    jest.advanceTimersByTime(4000);
    expect(callback).not.toHaveBeenCalled();

    setVisibility('visible');
    expect(callback).toHaveBeenCalledTimes(1);
    stop();
  });

  it('does not immediately fire on a brief tab switch within the interval, waiting for remaining time instead', () => {
    const callback = jest.fn();
    const stop = startVisibleInterval(callback, 1000);

    // Hide after 300ms and return after another 200ms (total 500ms < 1000ms)
    jest.advanceTimersByTime(300);
    setVisibility('hidden');
    jest.advanceTimersByTime(200);
    setVisibility('visible');
    expect(callback).not.toHaveBeenCalled();

    // Waiting the remaining 500ms triggers the catch-up and resumes the regular interval
    jest.advanceTimersByTime(499);
    expect(callback).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1);
    expect(callback).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(1000);
    expect(callback).toHaveBeenCalledTimes(2);

    // Hiding while a catch-up timeout is pending cancels it cleanly
    jest.advanceTimersByTime(200);
    setVisibility('hidden');
    jest.advanceTimersByTime(200);
    setVisibility('visible');
    setVisibility('hidden');
    jest.advanceTimersByTime(2000);
    expect(callback).toHaveBeenCalledTimes(2);

    stop();
  });

  it('stops the timer and the visibility listener when cleaned up', () => {
    const callback = jest.fn();
    const stop = startVisibleInterval(callback, 1000);

    stop();
    jest.advanceTimersByTime(5000);
    setVisibility('hidden');
    setVisibility('visible');
    expect(callback).not.toHaveBeenCalled();

    // Cleaning up twice is harmless.
    stop();
  });
});
