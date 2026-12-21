import { createCoalescedRunner } from '@/lib/coalescedRunner';

function deferred() {
  let resolve: () => void = () => undefined;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

describe('createCoalescedRunner', () => {
  test('runs at once when idle', async () => {
    const task = jest.fn().mockResolvedValue(undefined);
    const trigger = createCoalescedRunner(task);
    trigger();
    expect(task).toHaveBeenCalledTimes(1);
    await flush();
    trigger();
    expect(task).toHaveBeenCalledTimes(2);
  });

  test('turns any number of triggers during a run into one more run', async () => {
    const runs: Array<ReturnType<typeof deferred>> = [];
    const task = jest.fn(() => {
      const run = deferred();
      runs.push(run);
      return run.promise;
    });
    const trigger = createCoalescedRunner(task);

    trigger();
    trigger();
    trigger();
    trigger();
    expect(task).toHaveBeenCalledTimes(1);

    runs[0].resolve();
    await flush();
    expect(task).toHaveBeenCalledTimes(2);

    // Nothing was triggered during the second run, so it is the last one.
    runs[1].resolve();
    await flush();
    expect(task).toHaveBeenCalledTimes(2);

    trigger();
    expect(task).toHaveBeenCalledTimes(3);
    runs[2].resolve();
    await flush();
  });
});
