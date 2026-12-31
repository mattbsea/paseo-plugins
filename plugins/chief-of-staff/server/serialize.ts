/**
 * Runs read-check-write sequences one at a time per key within this daemon
 * process so concurrent RPCs cannot overwrite one another.
 */
const tails = new Map<string, Promise<unknown>>();

export function serialized<T>(key: string, task: () => Promise<T>): Promise<T> {
  const previous = tails.get(key) ?? Promise.resolve();
  const run = previous.then(task);
  const tail = run.catch(() => undefined);
  tails.set(key, tail);
  void tail.then(function () {
    if (tails.get(key) === tail) tails.delete(key);
  });
  return run;
}
