/**
 * Gate 3 of the #27443(b) retirement proof: ONE read-only inverted alternate/objects-link index
 * for a whole pass, built from the declared managed namespace `N` and the removal set `R`.
 *
 * It reads declarations and reverse links; it never writes, prunes, gc's or "repairs" one. An
 * unreadable registry, a missing or redirected alternate target, an incomplete scan or a bound
 * hit is `unknown`, never a silent skip. A survivor (outside `R`) that borrows into an object
 * directory under `R` is `blocked`.
 *
 * A DANGLING alternates line (its resolved path does not exist) is excluded BY NAME and the pass continues (#33010,
 * @cto e497078d): a path that does not exist cannot be a loan from any store that does, so excluding it loses no
 * lender fact, and it must not end the inventory for every other entry. Exclusion is per line: the same file's
 * resolvable lines still count. Any other unreadable or non-directory target still ends the pass as `unknown`.
 */
import { spawn } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, statSync } from "node:fs"
import {
  lstat as lstatAsync,
  readdir,
  readFile as readFileAsync,
  realpath as realpathAsync,
  stat as statAsync,
} from "node:fs/promises"
import { cpus } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { alternateEntries } from "./alternates.ts"

export interface EstateScanBounds {
  /** 60,000 in the contract's initial pass. */
  readonly maxAlternatesFiles: number
  /** 180 s in the contract's initial pass. */
  readonly scanMs: number
  /**
   * How many directories the walk reads at once; the production default is `min(16, cpus)`.
   * A test that depends on the order directories are read pins this to 1, which is the serial
   * walk the scan used before #34270 — the node set is identical either way.
   */
  readonly workers?: number
  /** Test seam: the fd binary the walk lists directories with (#42533); production runs `fd` from PATH. */
  readonly fd?: string
}

export const DEFAULT_ESTATE_BOUNDS: EstateScanBounds = { maxAlternatesFiles: 60_000, scanMs: 180_000 }

/**
 * The raised bounds for the ONE scan a retirement batch reuses (#33010, @cto dc77f630 condition 5); an ordinary
 * verify keeps {@link DEFAULT_ESTATE_BOUNDS}. Measured 2026-11-10 on the live estate: 149,443 alternates files, 469-496 s.
 * #41781 (@cto a0d40855): on 2026-12-07 the scan stopped at 900 s after 264,207 alternates files, with 14,182 of the
 * 14,344 retained stores expired. Those stores are most of the estate, and a batch that cannot scan retires none, so
 * the estate only grew. An hour and 1M files clear that backlog once; the nightly run must then fit well under 900 s.
 */
export const BATCH_ESTATE_BOUNDS: EstateScanBounds = { maxAlternatesFiles: 1_000_000, scanMs: 3_600_000 }

/**
 * What one scan saw, so a lease-held {@link estateDelta} can prove the estate's SET unchanged without a second walk
 * (#33010, @cto dc77f630 condition 1). Stamps carry the inode and the change time, never the modification time
 * alone, which any writer can set back.
 */
export interface EstateWalkRecord {
  /** Every reached object directory's `info/alternates`, by path: `ino:size:ctimeMs`, or `absent`. */
  readonly alternates: Map<string, string>
  /** Every `objects` symlink the walk met, by path: its resolved target. */
  readonly objectLinks: Map<string, string>
  /** Every borrower registry directory, by path: a digest of its record names and bytes. */
  readonly registries: Map<string, string>
}

export function newEstateWalkRecord(): EstateWalkRecord {
  return { alternates: new Map(), objectLinks: new Map(), registries: new Map() }
}

function fileStamp(path: string): string {
  const link = lstatSync(path, { throwIfNoEntry: false })
  if (link === undefined) return "absent"
  const stat = link.isSymbolicLink() ? statSync(path) : link
  return `${link.dev}:${link.ino}:${link.size}:${link.ctimeMs}/${stat.dev}:${stat.ino}:${stat.size}:${stat.ctimeMs}`
}

function registryDigest(dir: string): string {
  const hash = createHash("sha256")
  for (const name of readdirSync(dir)
    .filter((entry) => entry.endsWith(".json"))
    .sort()) {
    hash
      .update(`${name}\0`)
      .update(readFileSync(join(dir, name)))
      .update("\0")
  }
  return hash.digest("hex")
}

// The walk's own copy of the file and registry stamps, and of the canonical/object-dir reads, in async form. A `*Sync` call made
// from inside an async worker blocks the one thread every worker shares, so the pool still ran at about two cores: the
// first concurrent version scanned the whole estate in 346 s that way, against a 180 s target (#34272). `estateDelta`
// keeps the sync forms above — it runs after the scan, on the apply path, and is not what a dry-run waits for.
async function fileStampAsync(path: string): Promise<string> {
  // ENOENT is handled here, in words, rather than left to `throwIfNoEntry` on the promises API (@cto 7a5c26cd B3): the
  // package also supports a Node whose promises option I have not verified, and "absent" must not rest on a quirk.
  let link
  try {
    link = await lstatAsync(path)
  } catch (error) {
    if (absent(error)) return "absent"
    throw error
  }
  // A symlink whose target is gone is NOT an absence (@cto R1): the alternates file is declared through a link that
  // leads nowhere, so the read failure must reach `processStore`'s `unknown`. The sync `fileStamp` used by the delta
  // throws on the same link; the two must agree, and answering "absent" here would hide it from both.
  const stamp = link.isSymbolicLink() ? await statAsync(path) : link
  return `${link.dev}:${link.ino}:${link.size}:${link.ctimeMs}/${stamp.dev}:${stamp.ino}:${stamp.size}:${stamp.ctimeMs}`
}

/** A path that is not there: absent, or a parent that is not a directory. Any other error is a read failure. */
function absent(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === "ENOENT" || code === "ENOTDIR"
}

async function registryDigestAsync(dir: string): Promise<string> {
  const hash = createHash("sha256")
  for (const name of (await readdir(dir)).filter((entry) => entry.endsWith(".json")).sort()) {
    hash
      .update(`${name}\0`)
      .update(await readFileAsync(join(dir, name)))
      .update("\0")
  }
  return hash.digest("hex")
}

export interface EstateBorrower {
  /** The object directory that declares the alternate (the borrower). */
  readonly borrower: string
  /** The object directory the alternate names (the lender). */
  readonly target: string
}

function compareEstateEdges(left: EstateBorrower, right: EstateBorrower): number {
  if (left.borrower !== right.borrower) return left.borrower < right.borrower ? -1 : 1
  return left.target < right.target ? -1 : left.target > right.target ? 1 : 0
}

/** One excluded alternates line: the store declaring it lost the objects that line named. */
export interface DanglingAlternate {
  /** The object directory whose `info/alternates` holds the line. */
  readonly store: string
  readonly alternatesFile: string
  /** The line as written (trimmed). */
  readonly line: string
  /** The line resolved the way git does, relative lines against `store`. */
  readonly target: string
}

export interface EstateScan {
  readonly status: "pass" | "blocked" | "unknown"
  readonly detail: string
  readonly roots: readonly string[]
  readonly objectDirs: readonly string[]
  readonly alternatesFiles: number
  readonly borrowers: readonly EstateBorrower[]
  readonly registries: readonly string[]
  /** Survivors outside R that borrow into an object directory inside R. */
  readonly survivorIntoRemoval: readonly EstateBorrower[]
  /** Alternates lines naming a path that does not exist, excluded by name (#33010). */
  readonly danglingAlternates: readonly DanglingAlternate[]
  /**
   * Every borrower-registry directory or record the walk could not read or reconcile (#39425). The walk finishes and
   * names them all; any entry makes the scan `unknown`, so a caller that requires `pass` still refuses.
   */
  readonly unreadableRegistries: readonly UnreadableRegistry[]
}

/** A borrower-registry directory or record that is no proof: its path and why (#39425). */
export interface UnreadableRegistry {
  readonly path: string
  readonly reason: string
}

/** Complete estate identity: only the named top-level sets are unordered; no fields or duplicates are omitted. */
export function canonicalEstateScan(scan: object): string {
  const sets = new Set([
    "roots",
    "objectDirs",
    "registries",
    "borrowers",
    "survivorIntoRemoval",
    "danglingAlternates",
    "unreadableRegistries",
  ])
  const compare = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0)
  const edgePart = (value: unknown, field: string): string => {
    if (value !== null && typeof value === "object") {
      const part: unknown = Reflect.get(value, field)
      if (typeof part === "string") return part
    }
    return JSON.stringify(value)
  }
  const stable = (value: unknown, depth: number, key: string): unknown => {
    if (Array.isArray(value)) {
      const items = value.map((item) => stable(item, depth + 1, ""))
      if (depth !== 1 || !sets.has(key)) return items
      return items.sort((left, right) => {
        if (key === "borrowers" || key === "survivorIntoRemoval") {
          const pair = compareEstateEdges(
            { borrower: edgePart(left, "borrower"), target: edgePart(left, "target") },
            { borrower: edgePart(right, "borrower"), target: edgePart(right, "target") },
          )
          if (pair !== 0) return pair
        }
        return compare(
          typeof left === "string" ? left : JSON.stringify(left),
          typeof right === "string" ? right : JSON.stringify(right),
        )
      })
    }
    if (value === null || typeof value !== "object") return value
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => compare(left, right))
        .map(([field, item]) => [field, stable(item, depth + 1, field)]),
    )
  }
  return JSON.stringify(stable(scan, 0, ""))
}

function within(parent: string, path: string): boolean {
  const part = relative(parent, path)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

function canonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

async function canonicalAsync(path: string): Promise<string> {
  try {
    return await realpathAsync(path)
  } catch {
    return resolve(path)
  }
}

/** A directory is an object store when it is named `objects` and carries pack/info (or is a symlink to one). */
function isObjectDir(path: string): boolean {
  if (!existsSync(path)) return false
  const stat = statSync(path)
  if (!stat.isDirectory()) return false
  return existsSync(join(path, "pack")) || existsSync(join(path, "info"))
}

/** The walk's async form of {@link isObjectDir}: same answer, and no thread-blocking call inside a pool worker. */
async function isObjectDirAsync(path: string): Promise<boolean> {
  let store
  try {
    store = await statAsync(path)
  } catch (error) {
    if (absent(error)) return false
    throw error
  }
  if (!store.isDirectory()) return false
  const parts = await Promise.all(
    ["pack", "info"].map(async (name) => {
      try {
        return await statAsync(join(path, name))
      } catch (error) {
        if (absent(error)) return undefined
        throw error
      }
    }),
  )
  return parts.some((part) => part !== undefined)
}

export async function scanEstate(
  namespace: readonly string[],
  removal: readonly string[],
  bounds: EstateScanBounds = DEFAULT_ESTATE_BOUNDS,
  clock: () => number = Date.now,
  record?: EstateWalkRecord,
): Promise<EstateScan> {
  const started = clock()
  const roots: string[] = []
  for (const root of namespace) {
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      return {
        status: "unknown",
        detail: `managed namespace root ${root} is absent or not a directory; the inventory cannot be proven complete`,
        roots,
        objectDirs: [],
        alternatesFiles: 0,
        borrowers: [],
        registries: [],
        survivorIntoRemoval: [],
        danglingAlternates: [],
        unreadableRegistries: [],
      }
    }
    roots.push(canonical(root))
  }
  const removalRoots = removal.map(canonical)
  const objectDirs = new Set<string>()
  const registryDirs = new Set<string>()
  const borrowers: EstateBorrower[] = []
  const danglingAlternates: DanglingAlternate[] = []
  const unreadableRegistries: UnreadableRegistry[] = []
  let alternatesFiles = 0
  let vanishedDuringWalk = 0

  const unknown = (detail: string): EstateScan => ({
    status: "unknown",
    detail,
    roots,
    objectDirs: [...objectDirs].sort(),
    alternatesFiles,
    borrowers,
    registries: [...registryDirs].sort(),
    survivorIntoRemoval: [],
    danglingAlternates,
    unreadableRegistries: [...unreadableRegistries].sort(compareUnreadable),
  })

  // One worklist of object directories, seeded from the filesystem walk AND from every alternate /
  // objects-link target reached. Scanning a reached target is what makes the inventory the closed
  // transitive set the contract requires; it reads only `info/alternates`, never a pack store walk.
  const processedStores = new Set<string>()
  const processStore = async (store: string): Promise<EstateScan | undefined> => {
    if (processedStores.has(store)) return undefined
    processedStores.add(store)
    objectDirs.add(store)
    const alternatesFile = join(store, "info", "alternates")
    // Stamped before the read, so a write racing the read shows as a change at the delta.
    try {
      const stamp = await fileStampAsync(alternatesFile)
      if (record !== undefined) record.alternates.set(alternatesFile, stamp)
    } catch (error) {
      return unknown(
        `cannot read alternates metadata ${alternatesFile}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    if (!existsSync(alternatesFile)) return undefined
    alternatesFiles += 1
    if (alternatesFiles > bounds.maxAlternatesFiles) {
      return unknown(
        `estate declaration scan hit the alternates-file bound (${alternatesFiles} recorded, cap ${bounds.maxAlternatesFiles})`,
      )
    }
    let content: string
    try {
      content = await readFileAsync(alternatesFile, "utf8")
    } catch (error) {
      return unknown(`cannot read ${alternatesFile}: ${error instanceof Error ? error.message : String(error)}`)
    }
    const declared: { line: string; target: string }[] = []
    alternateEntries(content, store, true, (entry, rawLine) => declared.push({ line: rawLine.trim(), target: entry }))
    for (const { line, target } of declared) {
      let isDirectory: boolean
      try {
        isDirectory = (await statAsync(target)).isDirectory()
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ENOTDIR") {
          danglingAlternates.push({ store: canonical(store), alternatesFile, line, target })
          continue
        }
        return unknown(
          `cannot read alternate ${target} named by ${alternatesFile}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
      if (!isDirectory) return unknown(`${alternatesFile} names a non-directory alternate ${target}`)
      const actual = await canonicalAsync(target)
      borrowers.push({ borrower: await canonicalAsync(store), target: actual })
      const nested = await processStore(actual)
      if (nested !== undefined) return nested
    }
    return undefined
  }

  // Read every borrower-registry record. The record names a survivor retained borrower of the holder's stores, so it is
  // recorded as a reverse link and a survivor-into-R is blocked without invoking the mutating lender guard. An
  // unreadable, malformed or stale proof is no proof (#39425): it is named in `unreadableRegistries` and the walk goes
  // on, so one run reports every such registry; any one of them leaves the whole scan `unknown` below.
  const readRegistry = async (dir: string): Promise<void> => {
    registryDirs.add(dir)
    const unreadable = (path: string, reason: string): void => {
      unreadableRegistries.push({ path, reason })
    }
    let names: string[]
    try {
      const digest = await registryDigestAsync(dir)
      if (record !== undefined) record.registries.set(dir, digest)
      names = (await readdir(dir)).filter((name) => name.endsWith(".json")).sort()
    } catch (error) {
      unreadable(dir, `cannot read borrower registry ${dir}: ${error instanceof Error ? error.message : String(error)}`)
      return
    }
    const holder = await canonicalAsync(dirname(dir))
    for (const name of names) {
      const file = join(dir, name)
      let bytes: string
      try {
        bytes = await readFileAsync(file, "utf8")
      } catch (error) {
        unreadable(
          file,
          `cannot read borrower registry record ${file}: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      let record: unknown
      try {
        record = JSON.parse(bytes)
      } catch (error) {
        unreadable(
          file,
          `borrower registry record ${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      if (record === null || typeof record !== "object" || Array.isArray(record)) {
        unreadable(file, `borrower registry record ${file} is not a JSON object`)
        continue
      }
      const row = record as Record<string, unknown>
      if (
        typeof row.retained !== "string" ||
        row.retained.trim() === "" ||
        typeof row.manifest !== "string" ||
        row.manifest.trim() === ""
      ) {
        unreadable(file, `borrower registry record ${file} lacks a retained path and a manifest path`)
        continue
      }
      // Reconcile the record with the manifest it names: a stale or unreadable proof is no proof.
      let manifestBytes: string
      try {
        manifestBytes = await readFileAsync(row.manifest as string, "utf8")
      } catch (error) {
        unreadable(
          file,
          `borrower registry record ${file} names an unreadable manifest ${row.manifest}: ${error instanceof Error ? error.message : String(error)}`,
        )
        continue
      }
      try {
        JSON.parse(manifestBytes)
      } catch {
        unreadable(file, `borrower registry record ${file} names a manifest that is not valid JSON: ${row.manifest}`)
        continue
      }
      borrowers.push({ borrower: await canonicalAsync(row.retained as string), target: holder })
    }
  }

  // The walk lists directories through fd (#42533, @cto eaf8f3cd). On hab1 a JS readdir pool took 457-874 s over 17.8M
  // directories; fd lists the same tree about 7x faster per directory. fd REPLACES that pool, it does not sit beside it.
  // It returns only the entries the walk acts on, every `objects` entry and every borrower registry, and each is handled
  // as the pool handled it. The walk applies no depth bound and prunes nothing but those two names. It includes hidden
  // entries and ignores every ignore file. It never follows a symlinked directory, and it crosses mount points.
  // `--prune` stops fd at a match, so an `objects` directory that is not a store is listed again from inside, as the
  // pool descended into it. Every collected set is sorted below, so the bytes this produces do not depend on scheduling.
  const queuedRoots = new Set(roots)
  const workers = Math.max(1, bounds.workers ?? Math.min(16, Math.max(2, cpus().length)))
  const listedEntries = new Set<string>()
  let walkFailure: EstateScan | undefined
  const exceeded = (): EstateScan =>
    unknown(`estate declaration scan exceeded ${bounds.scanMs} ms after ${alternatesFiles} alternates file(s)`)

  // One fd error is one directory the walk could not read. A recorded walk tolerates a vanished child: it lends nothing
  // at that path, and the held delta checks known stores and discovers new ones within its bounded search (#33010).
  const placeError = async (failure: EstateWalkError): Promise<void> => {
    if (record !== undefined && !queuedRoots.has(failure.path)) {
      let vanished = failure.errno === ENOENT_ERRNO
      if (
        failure.errno === ENOTDIR_ERRNO &&
        !removalRoots.some((root) => within(root, failure.path) || within(failure.path, root))
      ) {
        try {
          vanished = (await lstatAsync(failure.path)).isFile()
        } catch (replacementError) {
          walkFailure ??= unknown(
            `cannot confirm replacement for ${failure.path} after ENOTDIR: ${replacementError instanceof Error ? replacementError.message : String(replacementError)}`,
          )
          return
        }
      }
      if (vanished) {
        vanishedDuringWalk += 1
        return
      }
    }
    walkFailure ??= unknown(`cannot read ${failure.path}: ${failure.message}`)
  }

  const nextRoots: string[] = []
  const handle = async (path: string): Promise<void> => {
    let entry
    try {
      entry = await lstatAsync(path)
    } catch (error) {
      if (record !== undefined && absent(error)) {
        vanishedDuringWalk += 1
        return
      }
      throw error
    }
    if (basename(path) === "git-super-retained-borrowers") {
      if (entry.isDirectory()) await readRegistry(path)
      return
    }
    if (entry.isSymbolicLink()) {
      let target: string
      try {
        target = await realpathAsync(path)
        if (!(await statAsync(target)).isDirectory()) throw new Error("target is not a directory")
      } catch (error) {
        walkFailure ??= unknown(
          `objects link ${path} has an unavailable or redirected target: ${error instanceof Error ? error.message : String(error)}`,
        )
        return
      }
      record?.objectLinks.set(path, target)
      borrowers.push({ borrower: path, target })
      const nested = await processStore(target)
      if (nested !== undefined) walkFailure ??= nested
      return
    }
    if (!entry.isDirectory()) return
    if (await isObjectDirAsync(path)) {
      const nested = await processStore(path)
      if (nested !== undefined) walkFailure ??= nested
      return
    }
    nextRoots.push(path)
  }

  // Roots nest (the batch scans /hh/var/wt and the retained root inside /hh/var), and fd walks every root it is
  // given: only the outermost go to fd, as the pool never re-read a queued root it met inside another. Every root
  // still counts as queued for the error policy above.
  let walkRoots = [...queuedRoots].filter(
    (root) => ![...queuedRoots].some((other) => other !== root && within(other, root)),
  )
  while (walkRoots.length > 0 && walkFailure === undefined) {
    const remainingMs = bounds.scanMs - (clock() - started)
    if (remainingMs <= 0) return exceeded()
    const listing = await listEstateEntries(walkRoots, workers, remainingMs, bounds.fd ?? "fd")
    if (listing.status === "timeout") return exceeded()
    if (listing.status === "refused") return unknown(listing.detail)
    for (const failure of listing.errors) await placeError(failure)
    const fresh = listing.paths.filter((path) => {
      if (listedEntries.has(path)) return false
      listedEntries.add(path)
      return true
    })
    nextRoots.length = 0
    let next = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        if (walkFailure !== undefined) return
        if (clock() - started > bounds.scanMs) {
          walkFailure ??= exceeded()
          return
        }
        const path = fresh[next]
        next += 1
        if (path === undefined) return
        try {
          await handle(path)
        } catch (error) {
          // A read that fails outside handle's own try blocks (an `objects` probe on ELOOP or EACCES is one) is a
          // verdict, not a crash (@cto 7a5c26cd B2): the walk answers `unknown`, naming the entry.
          walkFailure ??= unknown(`cannot read ${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    await Promise.all(Array.from({ length: workers }, () => worker()))
    walkRoots = [...nextRoots].sort()
  }
  if (walkFailure !== undefined) return walkFailure
  if (unreadableRegistries.length > 0) {
    const sorted = [...unreadableRegistries].sort(compareUnreadable)
    const first = sorted[0] as UnreadableRegistry
    return unknown(
      `${sorted.length} borrower registry director(ies) or record(s) unreadable, so the inventory is incomplete; first: ${first.reason}` +
        ` (walk finished: ${objectDirs.size} object dir(s), ${alternatesFiles} alternates file(s))`,
    )
  }

  borrowers.sort(compareEstateEdges)
  danglingAlternates.sort((left, right) => {
    if (left.alternatesFile !== right.alternatesFile) return left.alternatesFile < right.alternatesFile ? -1 : 1
    return left.line < right.line ? -1 : left.line > right.line ? 1 : 0
  })
  const scan = projectEstateRemoval(
    {
      status: "pass",
      detail: `${objectDirs.size} object dir(s), ${alternatesFiles} alternates file(s), ${borrowers.length} reverse link(s)`,
      roots,
      objectDirs: [...objectDirs].sort(),
      alternatesFiles,
      borrowers,
      registries: [...registryDirs].sort(),
      survivorIntoRemoval: [],
      danglingAlternates,
      unreadableRegistries: [],
    },
    removalRoots,
  )
  return {
    ...scan,
    detail:
      scan.detail +
      (danglingAlternates.length === 0 ? "" : `; ${danglingAlternates.length} dangling alternates line(s) excluded`) +
      (vanishedDuringWalk === 0 ? "" : `; ${vanishedDuringWalk} director(ies) vanished during the walk`),
  }
}

/** The two entry names the estate walk acts on: an object store (or a link to one) and a borrower registry. */
const ESTATE_ENTRY_PATTERN = "^(objects|git-super-retained-borrowers)$"
const ENOENT_ERRNO = 2
const ENOTDIR_ERRNO = 20
const ERRNO_NAMES: Readonly<Record<number, string>> = { 2: "ENOENT", 13: "EACCES", 20: "ENOTDIR", 40: "ELOOP" }

/** One directory fd could not read, as fd names it: `[fd error]: <path>: <message> (os error <errno>)`. */
interface EstateWalkError {
  readonly path: string
  readonly message: string
  readonly errno: number
}

type EstateListing =
  | { readonly status: "listed"; readonly paths: readonly string[]; readonly errors: readonly EstateWalkError[] }
  | { readonly status: "timeout" }
  | { readonly status: "refused"; readonly detail: string }

const FD_ERROR_LINE = /^\[fd error\]: (.+): ([^:]+) \(os error (\d+)\)$/
// fd 10.5 quotes the path with "…"; fd 10.3 (Ubuntu's fd-find, the GitHub runner's) with '…' (#42533).
const FD_SEARCH_PATH_LINE = /^\[fd error\]: Search path (["'])(.+)\1 is not a directory\.$/
const FD_NO_SEARCH_PATH_LINE = "[fd error]: No valid search paths given."

/**
 * List every `objects` entry and borrower registry under `roots` with fd (#42533, @cto eaf8f3cd): hidden entries
 * included, no ignore file read, names matched exactly, symlinks not followed, and no descent below a match. fd missing,
 * an fd error line the walk cannot place, or a non-zero exit with nothing to place, refuses the scan BY NAME: there is
 * no other walker to fall back to.
 */
async function listEstateEntries(
  roots: readonly string[],
  threads: number,
  timeoutMs: number,
  fd: string,
): Promise<EstateListing> {
  const args = [
    // fd hides every read error unless asked: without this an unreadable directory is skipped with exit 0.
    "--show-errors",
    "--hidden",
    "--no-ignore",
    "--no-ignore-vcs",
    "--case-sensitive",
    "--absolute-path",
    "--print0",
    "--prune",
    "--threads",
    String(threads),
    "--regex",
    "--",
    ESTATE_ENTRY_PATTERN,
    ...roots,
  ]
  return await new Promise<EstateListing>((resolveListing) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | undefined
    const settle = (listing: EstateListing): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolveListing(listing)
    }
    let child: ReturnType<typeof spawn>
    try {
      child = spawn(fd, args, { stdio: ["ignore", "pipe", "pipe"] })
    } catch (error) {
      settle({ status: "refused", detail: fdMissing(fd, error) })
      return
    }
    timer = setTimeout(() => {
      child.kill("SIGKILL")
      settle({ status: "timeout" })
    }, timeoutMs)
    const out: Buffer[] = []
    const err: Buffer[] = []
    child.stdout?.on("data", (chunk: Buffer) => out.push(chunk))
    child.stderr?.on("data", (chunk: Buffer) => err.push(chunk))
    child.on("error", (error) => settle({ status: "refused", detail: fdMissing(fd, error) }))
    child.on("close", (code, signal) => {
      const stderr = Buffer.concat(err).toString("utf8")
      const errors: EstateWalkError[] = []
      for (const line of stderr.split("\n")) {
        if (line.trim() === "") continue
        const searchPath = FD_SEARCH_PATH_LINE.exec(line)
        if (searchPath !== null) {
          // A listed root that is no longer a directory: gone, or replaced (a file, a dangling link). Named like a
          // directory read that failed, so the walk's vanished policy decides it.
          const path = searchPath[2] as string
          const gone = lstatSync(path, { throwIfNoEntry: false }) === undefined
          errors.push({
            path,
            message: `is not a directory (${gone ? "ENOENT: absent" : "ENOTDIR: replaced"})`,
            errno: gone ? ENOENT_ERRNO : ENOTDIR_ERRNO,
          })
          continue
        }
        if (line === FD_NO_SEARCH_PATH_LINE && roots.every((root) => errors.some((error) => error.path === root)))
          continue
        const match = FD_ERROR_LINE.exec(line)
        if (match === null) {
          settle({
            status: "refused",
            detail: `the estate walk's fd wrote a line it cannot place, so the inventory cannot be proven complete: ${line}`,
          })
          return
        }
        const errno = Number(match[3])
        const name = ERRNO_NAMES[errno]
        errors.push({
          path: match[1] as string,
          message: `${match[2]} (${name === undefined ? "" : `${name}, `}os error ${errno})`,
          errno,
        })
      }
      if (code !== 0 && errors.length === 0) {
        settle({
          status: "refused",
          detail: `the estate walk's fd ${signal === null ? `exited ${code}` : `was killed by ${signal}`} without naming a directory, so the inventory cannot be proven complete`,
        })
        return
      }
      const paths = Buffer.concat(out)
        .toString("utf8")
        .split("\0")
        .filter((path) => path !== "")
        // fd marks a directory with a trailing separator; the walk's paths carry none.
        .map((path) => (path.length > 1 && path.endsWith(sep) ? path.slice(0, -1) : path))
      settle({ status: "listed", paths, errors })
    })
  })
}

function fdMissing(fd: string, error: unknown): string {
  return `the estate walk lists directories with fd, and ${fd} could not run (flake.nix declares fd): ${error instanceof Error ? error.message : String(error)}`
}

function estateSelection(roots: readonly string[]): (path: string) => boolean {
  // Match the case-insensitive comparison of Windows relative paths.
  const key = sep === "\\" ? (path: string) => path.toLowerCase() : (path: string) => path
  const selected = new Set(roots.map(key))
  return (path: string): boolean => {
    for (;;) {
      if (selected.has(key(path))) return true
      const parent = dirname(path)
      if (parent === path) return false
      path = parent
    }
  }
}

/** Apply a chunk's removal set to the borrower edges of a recorded report scan. Paths are absolute. */
export function projectEstateRemoval(scan: EstateScan, removalRoots: readonly string[]): EstateScan {
  if (scan.status === "unknown") return scan
  const inSelection = estateSelection(removalRoots)
  const survivorIntoRemoval = scan.borrowers.filter((edge) => inSelection(edge.target) && !inSelection(edge.borrower))
  const firstSurvivor = survivorIntoRemoval[0]
  return {
    ...scan,
    status: firstSurvivor === undefined ? "pass" : "blocked",
    detail:
      firstSurvivor === undefined
        ? `${scan.objectDirs.length} object dir(s), ${scan.alternatesFiles} alternates file(s), ${scan.borrowers.length} reverse link(s)`
        : `${survivorIntoRemoval.length} survivor borrower(s) into the removal set, e.g. ${firstSurvivor.borrower} -> ${firstSurvivor.target}`,
    survivorIntoRemoval,
  }
}

/** Drop paths beneath stores this run verified it removed. Later reports still treat other census facts as hints. */
export function forgetRetiredEstatePaths(scan: EstateScan, retired: readonly string[]): EstateScan {
  const removed = estateSelection(retired)
  return {
    ...scan,
    objectDirs: scan.objectDirs.filter((path) => !removed(path)),
    registries: scan.registries.filter((path) => !removed(path)),
    borrowers: scan.borrowers.filter((edge) => !removed(edge.borrower)),
    survivorIntoRemoval: scan.survivorIntoRemoval.filter((edge) => !removed(edge.borrower)),
    danglingAlternates: scan.danglingAlternates.filter((row) => !removed(row.store)),
  }
}

/**
 * #43140 (@cto cdf0aac0): drop a live walk record's paths beneath stores this run verified it removed, so every later
 * chunk's delta never stats the gone alternates files and never counts the run's own retirements as vanished stores.
 */
export function forgetRetiredEstateRecord(record: EstateWalkRecord, retired: readonly string[]): void {
  const removed = estateSelection(retired)
  for (const file of record.alternates.keys()) if (removed(dirname(dirname(file)))) record.alternates.delete(file)
  for (const link of record.objectLinks.keys()) if (removed(link)) record.objectLinks.delete(link)
  for (const dir of record.registries.keys()) if (removed(dir)) record.registries.delete(dir)
}

function compareUnreadable(left: UnreadableRegistry, right: UnreadableRegistry): number {
  return left.path < right.path ? -1 : left.path > right.path ? 1 : 0
}

/**
 * How deep below a namespace root the lease window looks for a store the census never saw (#33010, #43140).
 * #43140 (@cto cdf0aac0): unlimited. Measured on the live estate 2026-12-10 on the delta roots (/hh/dev, /hh/var/wt,
 * retained-modules): depth 4 = 489,232 directories walked in 3-11 s with 1,253,470 pruned; unlimited = 3,384,521
 * walked with 7,264 pruned in 14-15 s warm, inside the 180 s scan budget and a 60 s lease. Depth 4 (161,218
 * directories in 4.1 s on 2026-11-25) hid a store FIRST created deeper than it. Pruning is by NAME only now
 * (`DELTA_DISCOVERY_PRUNED`): a store born under one of those names stays invisible at any depth, and that class is
 * covered once per apply by the opening estate scan. Every directory this walk does not visit is COUNTED in
 * `prunedDirs`, never skipped silently.
 */
export const DELTA_DISCOVERY_DEPTH = Number.POSITIVE_INFINITY

/**
 * Directories a window never descends into while it looks for a store it never census'd (#33010). A clone that
 * borrows a selected entry is a repository someone created; a build output or a package tree is not where one is
 * born, and descending into every one of them is what made the old location-scoped delta cost 560 s on 10,132,305
 * directories. Every pruned directory is COUNTED in the window (`prunedDirs`), never silently dropped.
 */
const DELTA_DISCOVERY_PRUNED = new Set([
  "node_modules",
  ".cache",
  ".turbo",
  ".vite",
  ".venv",
  "__pycache__",
  "coverage",
  "dist",
  "build",
  "target",
])

/** What the lease window is checked against; see {@link estateDelta}. */
export interface EstateDeltaWindow {
  /** Every entry this batch still holds a lease to delete: a changed or new alternates file naming one ends it. */
  readonly selected: readonly string[]
  /** Test seam: how deep below a namespace root discovery walks; production uses {@link DELTA_DISCOVERY_DEPTH}. */
  readonly discoveryDepth?: number
}

export type EstateDelta =
  | Readonly<{
      status: "unchanged"
      /** Directories outside the census that the window met (a store, a link or a registry): counted, not stopped. */
      changedDirs: number
      /** Alternates files the window stat'd. */
      filesStatted: number
      /** Alternates files the window read, because their stamp moved or the scan never saw them. */
      filesRead: number
      /** Stores the scan never saw that the window found and classified as churn. */
      discoveredStores: number
      /** Directories past the discovery depth or inside a pruned build output: not visited, and said so. */
      prunedDirs: number
      /**
       * #43140 (@cto cdf0aac0): the pruned build-output names the walk met, sorted. What it did not inspect is named,
       * and the opening estate scan covers that class once per apply.
       */
      prunedNames: readonly string[]
      /** Directories the discovery walk read. */
      walkedDirs: number
      /**
       * Recorded stores outside every selected entry that vanished since the scan (#33010, @cto c9e2666a): counted,
       * not stopped. A gone store lends and borrows nothing; one that moved is classified at its new path by discovery.
       */
      vanishedStores: number
    }>
  | Readonly<{ status: "changed"; detail: string }>

/**
 * The lease-held check a retirement batch runs before it deletes anything (#33010): has any alternates declaration
 * moved since `scan` (recorded into `record`) so that it now borrows from an entry this window will delete?
 *
 * Scoped BY REFERENCE, not by location (@cto 2026-11-25): today's borrower list is not enough, because the delta
 * exists to catch a NEW borrower, which can appear anywhere. So every alternates file the scan recorded is stat'd
 * (cheap, and concurrently: 241,824 serial `lstat`s measured 99,815 ms on this estate on 2026-11-25), only a file
 * whose stamp moved — or a path that was absent at the scan — is read, and the batch stops only when a changed or
 * new file names a selected entry. A new object directory whose alternates name nothing selected is churn and is
 * ignored: that is the queue-worktree and ghostty build clone that used to stop the batch for a 560 s walk of
 * 10,132,305 directories.
 *
 * Writers that never take the lease exist (a hand-run clone, `git worktree add`), so this comparison, not the lease,
 * is what catches them between the scan and the delete. A stat or read that fails stops by the file's name, never a
 * skip. New stores are found by walking each namespace root to {@link DELTA_DISCOVERY_DEPTH} and skipping the build
 * outputs in {@link DELTA_DISCOVERY_PRUNED}; every directory that walk does not visit is counted in `prunedDirs`.
 * Stops are chosen from the first reported detail in sorted order, so the same estate always yields the same message
 * whatever order the pool finished in.
 */
export async function estateDelta(
  record: EstateWalkRecord,
  scan: EstateScan,
  window: EstateDeltaWindow,
): Promise<EstateDelta> {
  const selected = window.selected.map((entry) => resolve(entry))
  const borrowerInsideSelection = (store: string): boolean => selected.some((entry) => within(entry, store))
  const namingSelected = (content: string, store: string): string | undefined =>
    alternateEntries(content, store, true).find((target) => selected.some((entry) => within(entry, target)))
  const stops: string[] = []
  const stop = (detail: string): void => {
    stops.push(detail)
  }
  const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error))
  const unreadable = (what: string, error: unknown): void => {
    stop(`${what} could not be read at the delta: ${reason(error)}`)
  }
  const workers = Math.max(4, Math.min(32, cpus().length))
  const inPool = async <Item>(items: readonly Item[], each: (item: Item) => Promise<void>): Promise<void> => {
    let next = 0
    const runners = Array.from({ length: Math.min(workers, items.length) }, async () => {
      for (;;) {
        const at = next
        next += 1
        const item = items[at]
        if (item === undefined || stops.length > 0) return
        await each(item)
      }
    })
    await Promise.all(runners)
  }
  const settled = (): EstateDelta | undefined =>
    stops.length === 0 ? undefined : { status: "changed", detail: [...stops].sort()[0] as string }
  try {
    let filesStatted = 0
    let filesRead = 0
    let changedDirs = 0
    let discoveredStores = 0
    let prunedDirs = 0
    const prunedNames = new Set<string>()
    let walkedDirs = 0
    let vanishedStores = 0
    const absentNow = new Set<string>()
    // 1. Every alternates file the scan recorded: one stat each, and a read only when its stamp moved or it
    //    appeared after the scan. A changed line that names nothing selected is churn (#33010 @cto).
    await inPool([...record.alternates], async ([file, stamp]) => {
      let now: string
      try {
        now = await fileStampAsync(file)
      } catch (error) {
        unreadable(`alternates file ${file}`, error)
        return
      }
      filesStatted += 1
      if (now === "absent") {
        absentNow.add(dirname(dirname(file)))
        return
      }
      if (now === stamp) return
      const store = dirname(dirname(file))
      // A borrower inside a selected entry is deleted with it: only an OUTSIDE borrower can be left broken.
      if (borrowerInsideSelection(store)) return
      filesRead += 1
      let content: string
      try {
        content = await readFileAsync(file, "utf8")
      } catch (error) {
        unreadable(`alternates file ${file}`, error)
        return
      }
      const named = namingSelected(content, store)
      if (named !== undefined) stop(`alternates file ${file} now names selected entry ${named}`)
    })
    if (settled() !== undefined) return settled() as EstateDelta
    // 2. A recorded store that is gone. Every store whose alternates file exists now was proved to exist by that
    //    stat; the rest get one lstat. #33010 (@cto c9e2666a): a gone store OUTSIDE every selected entry lends and
    //    borrows nothing now, so it is counted, not a stop (yrd-submit candidate worktrees and closed environments
    //    come and go all night); one that moved is classified at its new path by discovery (step 4), and one that
    //    reappears before a delete is caught by that entry's held re-verification. A gone store INSIDE a selected
    //    entry means the entry itself changed under the window, and that still ends the batch by name.
    await inPool([...absentNow], async (store) => {
      const now = await lstatAsync(store).catch((error: unknown) => {
        if (absent(error)) return undefined
        throw error
      })
      if (now?.isDirectory() === true) return
      if (!borrowerInsideSelection(store)) {
        vanishedStores += 1
        return
      }
      stop(`object directory ${store} inside a selected entry vanished or is no longer a directory since the scan`)
    })
    if (settled() !== undefined) return settled() as EstateDelta
    // 3. `objects` links and borrower registries: a few thousand at most, and a redirect or a new registration is a
    //    stop exactly as before.
    await inPool([...record.objectLinks], async ([link, target]) => {
      let now: string
      try {
        now = await realpathAsync(link)
      } catch (error) {
        if (!absent(error)) unreadable(`objects link ${link}`, error)
        now = "absent"
      }
      if (now !== target) stop(`objects link ${link} now resolves to ${now}, not ${target}`)
    })
    if (settled() !== undefined) return settled() as EstateDelta
    await inPool([...record.registries], async ([dir, digest]) => {
      let now: string
      try {
        now = await registryDigestAsync(dir)
      } catch (error) {
        unreadable(`borrower registry ${dir}`, error)
        return
      }
      if (now !== digest) stop(`borrower registry ${dir} changed since the scan`)
    })
    if (settled() !== undefined) return settled() as EstateDelta
    // 4. Stores the scan never saw. A fresh walk, depth-bounded and pruned, reads only alternates files the census
    //    does not carry, so a clone that appeared after the scan is classified by what it borrows, not by existing.
    const depthLimit = window.discoveryDepth ?? DELTA_DISCOVERY_DEPTH
    const classify = async (store: string, alternatesFile: string): Promise<void> => {
      discoveredStores += 1
      filesStatted += 1
      let now: string
      try {
        now = await fileStampAsync(alternatesFile)
      } catch (error) {
        unreadable(`alternates file ${alternatesFile}`, error)
        return
      }
      if (now === "absent") return
      filesRead += 1
      let content: string
      try {
        content = await readFileAsync(alternatesFile, "utf8")
      } catch (error) {
        unreadable(`alternates file ${alternatesFile}`, error)
        return
      }
      const named = namingSelected(content, store)
      if (named !== undefined) stop(`new alternates file ${alternatesFile} names selected entry ${named}`)
    }
    const classifyRegistry = async (registry: string): Promise<void> => {
      changedDirs += 1
      let names: string[]
      try {
        names = (await readdir(registry)).filter((name) => name.endsWith(".json")).sort()
      } catch (error) {
        unreadable(`borrower registry ${registry}`, error)
        return
      }
      for (const name of names) {
        let row: unknown
        try {
          row = JSON.parse(await readFileAsync(join(registry, name), "utf8"))
        } catch (error) {
          unreadable(`borrower registry record ${join(registry, name)}`, error)
          return
        }
        const retained = (row as { retained?: unknown } | null)?.retained
        if (typeof retained !== "string") continue
        const held = resolve(retained)
        if (selected.some((entry) => within(entry, held))) {
          stop(`new borrower registry record ${join(registry, name)} names selected entry ${held}`)
        }
      }
    }
    const pending: { path: string; depth: number }[] = scan.roots.map((root) => ({ path: root, depth: 0 }))
    const visit = async ({ path, depth }: { path: string; depth: number }): Promise<void> => {
      walkedDirs += 1
      let children
      try {
        children = await readdir(path, { withFileTypes: true })
      } catch (error) {
        // A directory that vanished mid-walk lends nothing now; a directory that cannot be read at all is a stop.
        const now = await lstatAsync(path).catch((statError: unknown) => {
          if (absent(statError)) return undefined
          throw statError
        })
        if (now === undefined) return
        stop(`estate delta could not read ${path}: ${reason(error)}`)
        return
      }
      const queue: { path: string; depth: number }[] = []
      for (const child of children) {
        if (stops.length > 0) return
        const childPath = join(path, child.name)
        if (child.name === "objects") {
          const alternatesFile = join(childPath, "info", "alternates")
          if (record.alternates.has(alternatesFile)) continue
          if (child.isSymbolicLink()) {
            let store: string
            try {
              store = await realpathAsync(childPath)
            } catch {
              stop(`new objects link ${childPath} has an unavailable or redirected target`)
              return
            }
            changedDirs += 1
            if (!(await isObjectDirAsync(store))) continue
            await classify(store, alternatesFile)
            continue
          }
          if (!(await isObjectDirAsync(childPath))) continue
          changedDirs += 1
          await classify(childPath, alternatesFile)
          continue
        }
        if (child.name === "git-super-retained-borrowers" && child.isDirectory()) {
          // A registry the scan already read is compared by digest above; only a NEW one is classified here.
          if (record.registries.has(childPath)) continue
          await classifyRegistry(childPath)
          continue
        }
        if (!child.isDirectory() || child.isSymbolicLink()) continue
        if (DELTA_DISCOVERY_PRUNED.has(child.name) || depth + 1 > depthLimit) {
          prunedDirs += 1
          if (DELTA_DISCOVERY_PRUNED.has(child.name)) prunedNames.add(child.name)
          continue
        }
        queue.push({ path: childPath, depth: depth + 1 })
      }
      pending.push(...queue)
    }
    while (pending.length > 0 && stops.length === 0) {
      const batch = pending.splice(0, workers)
      await Promise.all(batch.map(visit))
    }
    const verdict = settled()
    if (verdict !== undefined) return verdict
    return {
      status: "unchanged",
      changedDirs,
      filesStatted,
      filesRead,
      discoveredStores,
      prunedDirs,
      prunedNames: [...prunedNames].sort(),
      walkedDirs,
      vanishedStores,
    }
  } catch (error) {
    return { status: "changed", detail: `estate delta could not be read: ${reason(error)}` }
  }
}
