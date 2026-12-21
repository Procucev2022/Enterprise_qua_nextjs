/**
 * Returns a trigger that runs `task` at once, or, when a run is already in progress, runs it one
 * more time after that run settles. Any number of triggers during a run share that single extra run,
 * so a burst of N triggers costs at most two runs while the last one still sees every change.
 */
export function createCoalescedRunner(task: () => Promise<unknown>): () => void {
  let running = false;
  let rerunRequested = false;
  const start = (): void => {
    running = true;
    void task().finally(() => {
      running = false;
      if (!rerunRequested) return;
      rerunRequested = false;
      start();
    });
  };
  return () => {
    if (running) {
      rerunRequested = true;
      return;
    }
    start();
  };
}
