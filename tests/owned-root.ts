/**
 * Fixture roots one test process owns.
 *
 * A harness can stop a run between a fixture's creation and its `finally`. On shared scratch
 * (TMPDIR=/hh/var/s) the leftover then sits inside the tree custody scans read (39424), so the
 * completion path and an interrupted stop share one registry: `finally` releases the root, and
 * SIGINT/SIGTERM/SIGHUP/exit sweep whatever is still registered.
 *
 * Kept free of test-runner imports so a spawned child can prove the stop path end to end.
 */
import { rmSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { realpathSync } from "node:fs"

/** Git reports physical repository roots; Darwin's tmpdir is commonly a /var alias for /private/var. */
export function canonicalTmpdir(): string {
  return realpathSync(tmpdir())
}

const ownedRoots = new Set<string>()
let teardownHooked = false

const removeOwnedRoots = (): void => {
  for (const root of ownedRoots) {
    try {
      rmSync(root, { recursive: true, force: true })
    } catch (error) {
      // Best effort: the process is already leaving, so a failure here must not change the exit code — but it is
      // never silent: the surviving root is named on stderr, which is how the leftover gets found later.
      const reason = error instanceof Error ? error.message : String(error)
      process.stderr.write(`owned-root: could not remove ${root} at exit: ${reason}\n`)
    }
  }
  ownedRoots.clear()
}

const hookTeardown = (): void => {
  if (teardownHooked) return
  teardownHooked = true
  process.once("exit", removeOwnedRoots)
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["SIGHUP", 129],
  ] as const) {
    process.once(signal, () => {
      removeOwnedRoots()
      process.exit(code)
    })
  }
}

/** Create a fixture root owned by this process: released on completion, or swept when the run is stopped. */
export async function createOwnedTmpRoot(prefix: string): Promise<string> {
  const root = await mkdtemp(join(canonicalTmpdir(), prefix))
  ownedRoots.add(resolve(root))
  hookTeardown()
  return root
}

/** Release a root created by createOwnedTmpRoot on the normal path. */
export async function releaseOwnedTmpRoot(root: string): Promise<void> {
  ownedRoots.delete(resolve(root))
  await rm(root, { recursive: true, force: true })
}

/** Roots still registered in this process (test-only introspection). */
export function ownedRootsInProcess(): readonly string[] {
  return [...ownedRoots]
}
