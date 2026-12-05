/**
 * Polling that pauses while the browser tab is hidden.
 *
 * A plain setInterval keeps firing in a background tab, so every open but unwatched tab kept
 * reaching the backend and its D1 database on each tick. This runs `callback` every
 * `intervalMs` only while the page is visible. When the tab becomes visible again it runs
 * `callback` once at once, so the screen catches up, and then resumes the interval.
 *
 * Call it from an effect and return the function it gives back as the effect's cleanup.
 */
export function startVisibleInterval(callback: () => void, intervalMs: number): () => void {
  let timer: ReturnType<typeof setInterval> | null = null;
  let catchUpTimeout: ReturnType<typeof setTimeout> | null = null;
  let lastRunAt = Date.now();
  const isVisible = () => document.visibilityState !== 'hidden';

  const run = () => {
    lastRunAt = Date.now();
    callback();
  };

  // Only called while no timer is running: at start-up and from the visible branch below.
  const start = () => {
    timer = setInterval(run, intervalMs);
  };
  const stop = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    if (catchUpTimeout !== null) {
      clearTimeout(catchUpTimeout);
      catchUpTimeout = null;
    }
  };
  const handleVisibilityChange = () => {
    if (isVisible()) {
      if (timer === null && catchUpTimeout === null) {
        const elapsed = Date.now() - lastRunAt;
        if (elapsed >= intervalMs) {
          run();
          start();
        } else {
          // Avoid immediate polling/heartbeat storms when switching tabs briefly within the cadence.
          catchUpTimeout = setTimeout(() => {
            catchUpTimeout = null;
            if (isVisible() && timer === null) {
              run();
              start();
            }
          }, Math.max(0, intervalMs - elapsed));
        }
      }
    } else {
      stop();
    }
  };

  if (isVisible()) start();
  document.addEventListener('visibilitychange', handleVisibilityChange);

  return () => {
    stop();
    document.removeEventListener('visibilitychange', handleVisibilityChange);
  };
}
