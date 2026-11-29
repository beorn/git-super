import { realpathSync } from "node:fs"
import { resolve } from "node:path"

/**
 * Work this process started on a retained copy AFTER its registration: `compactRetainedModules` runs
 * `pack-refs --all` in every Git directory of the copy, and each of those children holds a transient
 * `packed-refs.lock`. A concurrent removal proves a sibling copy independent by walking its files
 * with `manifest()`, reads that in-flight lock as a blocking holder, and refuses (hh 38712, CI flake
 * at e413dcdc: the lock was gone by the time the error was built). A proof waits for this store's own
 * in-flight retention work instead of refusing on a lock it is still creating; a lock in a copy with
 * nothing in flight still refuses and names its holder.
 */
const inFlight = new Map<string, Set<Promise<void>>>()

/** The Git common directory as the filesystem names it; a path that does not exist yet is resolved lexically. */
function storeKey(common: string): string {
  try {
    return realpathSync(common)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return resolve(common)
    throw error
  }
}

/** Record `work` as in flight for the store at `common` until it settles, and return it for the caller to await. */
export function trackRetainedPreparation<T>(common: string, work: Promise<T>): Promise<T> {
  const key = storeKey(common)
  const settled = work.then(
    () => undefined,
    () => undefined,
  )
  const pending = inFlight.get(key) ?? new Set<Promise<void>>()
  pending.add(settled)
  inFlight.set(key, pending)
  const release = (): true => {
    pending.delete(settled)
    if (pending.size === 0 && inFlight.get(key) === pending) inFlight.delete(key)
    return true
  }
  void settled.then(release, release)
  return work
}

/**
 * Wait until every retained-copy write this process has in flight for `common` has settled. A write
 * that starts while this waits is joined by the next pass; a failed sibling is the sibling caller's
 * to report, and the proof that follows reads the copy's actual state either way.
 */
export async function awaitRetainedPreparations(common: string): Promise<void> {
  const key = storeKey(common)
  for (;;) {
    const pending = [...(inFlight.get(key) ?? [])]
    if (pending.length === 0) return
    await Promise.all(pending)
  }
}
