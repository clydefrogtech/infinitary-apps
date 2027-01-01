/** How many items are read at once. One after another waits a turn per item. */
export const READ_AT_ONCE = 16;

/**
 * Runs `read` on each item, at most `READ_AT_ONCE` at a time, in the given order.
 * A slice at a time keeps that order without a shared counter.
 */
export async function readTogether<T, R>(
  items: readonly T[],
  read: (item: T) => Promise<R>,
): Promise<R[]> {
  const readAt: R[] = [];
  for (let start = 0; start < items.length; start += READ_AT_ONCE) {
    const slice = items.slice(start, start + READ_AT_ONCE);
    readAt.push(...(await Promise.all(slice.map(read))));
  }
  return readAt;
}
