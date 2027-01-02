/**
 * A short memory for reads that are the same for every visitor.
 *
 * The header, the menus and the home page's bands are asked for on every visit
 * and change a few times a week. Holding them for a minute turns a busy
 * morning's thousand identical queries into one.
 *
 * Two rules keep it honest:
 *
 *   1. **Nothing that depends on who is asking goes in.** A price for one
 *      shopper's location, a cart or a wallet would be served to the next
 *      person. Cache the shared rows and apply the personal part afterwards, as
 *      `getHomeFeed` and `suggestProducts` do.
 *   2. **Keys come from us, never from a caller.** There is no size limit here,
 *      so a key built from request input could grow without end.
 *
 * Per process. An admin save clears it (see `adminProcedure` in `api/src/trpc.ts`);
 * anything written elsewhere — stock taken by an order, a scheduled job, another
 * instance — shows up when the minute runs out.
 */
export const READ_CACHE_TTL_MS = 60_000;

const entries = new Map<string, { at: number; value: Promise<unknown> }>();

/**
 * The remembered answer for `key`, or a fresh one from `load`.
 *
 * The *promise* is stored, not the result, so visitors arriving while the first
 * load is still running wait on it instead of starting their own. Age counts
 * from when the load began, because that is how old its data can be.
 *
 * The value is shared between requests: treat it as read-only.
 */
export function cachedRead<T>(key: string, load: () => Promise<T>): Promise<T> {
  const hit = entries.get(key);
  if (hit && Date.now() - hit.at < READ_CACHE_TTL_MS) return hit.value as Promise<T>;

  const entry = { at: Date.now(), value: load() };
  entries.set(key, entry);
  // A failure is not an answer. Dropped only if it is still ours to drop — a
  // clear or a newer load may have replaced it while this one was failing.
  entry.value.catch(() => {
    if (entries.get(key) === entry) entries.delete(key);
  });
  return entry.value;
}

/**
 * Forgets everything.
 *
 * A load already running is forgotten too: whoever is waiting on it still gets
 * their answer, but it is never handed to a later visitor, so a read that began
 * before a save cannot outlive it.
 */
export function clearReadCache(): void {
  entries.clear();
}
