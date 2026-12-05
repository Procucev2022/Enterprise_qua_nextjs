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
  const isVisible = () => document.visibilityState !== 'hidden';

  // Only called while no timer is running: at start-up and from the visible branch below.
  const start = () => {
    timer = setInterval(callback, intervalMs);
  };
  const stop = () => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
  };
  const handleVisibilityChange = () => {
    if (isVisible()) {
      if (timer === null) {
        callback();
        start();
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
