/**
 * How many of a project's working copies are read at once inside its queue of
 * worktree commands (`withWorktreeFiles`). Every merge and start in the project
 * waits for these reads, and on a busy app each waits for the main thread's
 * next turn, so reading one copy after another held them for minutes. Bounded,
 * since each read holds a file open.
 */
export const COPIES_AT_ONCE = 32;

/**
 * `run` over every item, `width` at a time, answering in the items' order.
 * After a failure no further item is taken, and it fails only once every
 * `run` it started has ended, so nothing of it goes on behind its caller.
 */
export async function inLanes<T, R>(
  items: readonly T[],
  width: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const done: R[] = [];
  const failed: unknown[] = [];
  let next = 0;
  const lane = async () => {
    while (next < items.length && failed.length === 0) {
      const at = next++;
      try {
        done[at] = await run(items[at] as T);
      } catch (caught) {
        failed.push(caught);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(width, items.length) }, lane));
  if (failed.length > 0) throw failed[0];
  return done;
}
