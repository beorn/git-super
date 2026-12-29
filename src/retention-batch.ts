/**
 * A retirement BATCH (#33010, @cto dc77f630): one shared gate-3 estate scan reused across many retained entries,
 * because a fresh scan per entry costs 469-496 s on the live estate (149,443 alternates files) and cannot fit any
 * per-entry bound. Every other gate still runs per entry, twice: a preliminary pass with no lease, then a held
 * re-verify under the lease whose facts must equal the preliminary ones before that entry is deleted.
 *
 * The lease is NOT held across the scan, nor across {@link estateDelta} (#45701, @cto f2049fe0): the estate's SET of
 * object directories, alternates files, `objects` links and borrower registries must still be what the scan saw, and
 * that walk runs just BEFORE the lease, since under it a walk held every submit's lock for over 5 minutes. Writers
 * that never take the lease exist (a hand-run clone or `git worktree add` writes an alternates file with no lease); the
 * delta catches their changes up to its own walk. A new borrower added without a lease after that walk and during the
 * held window is not detected (accepted limitation, @cto d35ae483; #45701 widens its window by the walk's length, the
 * same class of risk, accepted by @cto f2049fe0). Writers that take the lease are caught by count instead: every taker
 * counts its take beside the lease ({@link bumpWriterGeneration}), retention reads the counts before the walk, and under
 * the lease a count that moved means another writer ran in between, so the window ends with nothing deleted, a time
 * stop the next pass retries. A changed delta also ends the batch with nothing deleted. The lease is then held with no
 * gap through that window's deletes, and the whole hold stops at the budget (about 60 s, #42533). A subsequent
 * invocation scans afresh.
 *
 * Dry run by default: `apply: false` reports the entries that would be retired and why every other one is kept.
 *
 * THE INVARIANT, and the one place it is stated (#34127, @cto 2026-11-24): **no entry is deleted on a stale or unknown
 * proof.** Each entry's proof must be fresh, re-verified inside its lease, at the moment its delete runs. The time
 * budget governs NEW work — which entry is proved next and where the run stops — and it never voids a proof that was
 * already re-verified under its lease, and never lets an unverified entry through. So a `deadline`/`budget` stop is a
 * time stop (`stoppedKind`), a success with a named remainder, and only a condition stop (a shifted census, a held
 * lease, a partial retirement) or a failed row fails the run. The chunked driver that turns this into progress across
 * nights is `retention-chunks.ts`; it changes when the run stops, never what a delete is allowed to rest on.
 */
import { measureRetainedBytes } from "./retention-bytes.ts"
import { CustodyIndexScope } from "./retention-custody.ts"
import { hash } from "node:crypto"
import {
  type Stats,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { lstat as lstatAsync, realpath as realpathAsync } from "node:fs/promises"
import { setTimeout as sleep } from "node:timers/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { acquireFlockWithTimeout, type FlockHandle } from "@bearly/flock"
import { reapStaleWriterLease } from "./exclusive.ts"
import { bumpWriterGeneration, DEFAULT_MUTATION_LOCK_WAIT_MS, readWriterGeneration } from "./exclusive.ts"
import {
  BATCH_ESTATE_BOUNDS,
  estateDelta,
  forgetRetiredEstatePaths,
  newEstateWalkRecord,
  projectEstateRemoval,
  scanEstate,
  type EstateBorrower,
  type EstateScan,
  type EstateScanBounds,
  type EstateWalkRecord,
} from "./retention-estate.ts"
import { pointers, proofFacts } from "./retention-remove.ts"
import { CustodyRunScope } from "./retention-custody.ts"
import { defaultGitStream, type GitRun, type GitStreamFactory } from "./retention-contents.ts"
import { assertStreamComplete } from "./retention-stream.ts"
import {
  inspectRetainedEntryInBatch,
  type RetainedObjectWorkload,
  type RetentionVerifyOptions,
  type RetentionVerifyResult,
} from "./retention-verify.ts"
import { acquireRemovalWriterLeases, removeRetainedPointer } from "./worktree-removal.ts"
import { describeKeptCommit, keepCopyCommits, type CopyCommits, type CopyGit } from "./keep-commits.ts"

const COPY_GIT_TIMEOUT_MS = 120_000

export type RetentionBatchOptions = Readonly<{
  entries: readonly string[]
  root: string
  common: string
  namespaceRoots: readonly string[]
  /** Additional borrower-proof roots. Ageing remains confined to namespaceRoots. */
  borrowerNamespaceRoots?: readonly string[]
  /** One durable directory; each entry's proofs go under `<artifactDir>/<entry name>/{pre,held}`. */
  artifactDir: string
  /** False (the default) is a dry run: nothing is leased or deleted. */
  apply?: boolean
  /** A lease window closes before its hold would pass this; default 60 s (@cto dc77f630 condition 2). */
  holdBudgetMs?: number
  /**
   * #41781: how long the window's first lease set may wait for an outside owner's writer lease that another writer
   * holds (Yrd's queue takes its repo's lease for each worktree removal); default {@link DEFAULT_MUTATION_LOCK_WAIT_MS},
   * the wait the common lease already gets.
   */
  leaseWaitMs?: number
  /**
   * #35047: the whole batch's proof budget, from the call. An entry not started by then, or a custody walk still
   * running at it, is kept with the cause named, and the batch reports `stopped` instead of running past its caller's
   * timeout with no report. Absent means unbounded; the CLI sets 1080 s, under Yrd's 1200 s batch timeout.
   */
  proofDeadlineMs?: number
  clock?: Date
  monotonic?: () => number
  allowTemporaryArtifactDir?: boolean
  /**
   * 37792 (@cto 78e96f64): the published branch gate 5 proves component heads against. Set, a component whose heads
   * are all ancestors of the tip its witness store's remote answered for in this run is proven without fsck. Absent,
   * every entry keeps the witness and patch proofs exactly as before.
   */
  targetBranch?: string
  /** Test seam: the batch scan bounds; production uses {@link BATCH_ESTATE_BOUNDS}. */
  scanBounds?: EstateScanBounds
  /**
   * #43140 (@cto cdf0aac0): the run's walk record. The chunk driver keeps one for the whole run, so every chunk's
   * unlimited-depth delta compares against the same known estate instead of rediscovering it; absent, the batch makes
   * its own from its scan.
   */
  estateRecord?: EstateWalkRecord
  /**
   * #43140 (@cto cdf0aac0): names when the run's one unpruned opening estate scan finished, so each window's delta
   * proof can name the pruned class it did not inspect and say the opening scan covers it. A function because a chunk's
   * window is built after that chunk's own injected scan ran. Absent, the batch scanned its own estate.
   */
  openingEstateScanAt?: () => string | undefined
  /** Test seam: runs between the scan and the first lease window, as a writer with no lease would. */
  afterScan?: () => void
  /** Test seam (#45701): runs between the walk before the lease and the lease, as a writer taking the lease would. */
  afterWalk?: () => void | Promise<void>
  /**
   * Test seam (#42533, @cto 95111154): more paths in an entry's census, as a scanned alternate or custody witness would
   * add them. A sealed copy cannot be made to borrow from an outside owner, so a case that needs an entry tied to an
   * owner that then vanishes names the tie here. Absent, the census is the scan's and the proof's alone.
   */
  censusExtra?: (entry: string) => readonly string[]
  /** Test seam (#42533): runs each time the window backs off from a held owner writer lease, before it sleeps. */
  onLeaseWait?: () => void
  /**
   * 37792 (@cto 2026-11-22 9f716dad): the two readers a measurement harness wraps - the same hooks a custody scan
   * takes - so an owned harness can record each child's argv, start, result and duration without a production flag.
   * Absent, the batch uses the shipped readers exactly as before.
   */
  gitRun?: GitRun
  gitStream?: GitStreamFactory
  /** Diagnostic lines for an in-process caller; absent, preserve the native console warning stream. */
  report?: (message: string) => void
  /**
   * 37792 (@cto 1a773179): set false to force every entry's witness walk, for a caller or case that proves the walk
   * itself. Default: gate 5 answers from one timestamped live remote snapshot per component when the copy is redundant.
   */
  remoteRedundancy?: boolean
  /**
   * #44485 (@cto 9463d1c2): the quick-first pass. An entry the redundancy fast path does not prove is kept by name with
   * its `quickCheck` class and never walked.
   */
  quickOnly?: boolean
  /**
   * #44485 (@cto 6fc31882): the run's byte cap on what it deletes, checked before each delete against what the run had
   * already deleted before this batch (`deletedBytes`, `deletedStores`). A delete that would cross it is refused and
   * the batch stops by name; every later entry is kept. Absent, nothing is capped here (the caller's own cap rules).
   */
  byteCap?: Readonly<{ limit: number; deletedBytes: number; deletedStores: number }>
  /**
   * #42533 (@cto c9569057 condition 1): every entry this run may retire, in this chunk or any other. None of them is
   * ever a custody witness: two retained copies could otherwise vouch for each other in different chunks, and only the
   * order of the chunks would stop both going. They are dropped from the candidates before the walk.
   */
  witnessExclusion?: readonly string[]
  /**
   * #34127 (@chief ce94a977, @cto b682a7ed): set, the batch ages `<namespace root>/.retired/<YYYY-MM-DD>` — the retained
   * arm's own already-retired output. A dated directory whose name date AND mtime are both older than this, with no
   * borrower outside the aged set, is deleted; every other one is kept or skipped by name. Absent, nothing is aged. The
   * chunk driver sets it on its first chunk only, so one run ages once.
   */
  retiredMaxAgeMs?: number
}>

/** One `.retired/<date>` directory's ageing verdict (#34127). */
export type RetiredAgedRow = Readonly<{
  path: string
  outcome: "would-retire" | "retired" | "kept" | "skipped" | "failed"
  reason: string
  /** Allocated bytes, measured before the delete, on would-retire and retired rows (each hard-linked file counted once). */
  bytes?: number
}>

/** The retained arm's already-retired output under each namespace root (#34127). */
export const RETIRED_DIR = ".retired"
/** How old a `.retired/<date>` directory must be, by name and by mtime, before the CLI's batch ages it (@chief ce94a977). */
export const RETIRED_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000
const RETIRED_DATE_NAME = /^\d{4}-\d{2}-\d{2}$/u

export type BatchRow = Readonly<{
  entry: string
  outcome: "would-retire" | "retired" | "kept" | "failed" | "not-reached"
  reason: string
  /** #44485: on a row a quick-only pass kept because its fast path did not prove it; see RetentionVerifyResult. */
  quickCheck?: "unproven" | "undecided"
  /** #44485: allocated bytes measured just before this entry's delete; on retired rows of a byte-capped run. */
  bytes?: number
  evidence?: string
  /**
   * 34127 (@cto 2026-11-26): milliseconds per gate for the pass that decided this row, under the names the certificate
   * uses, plus the custody walk's own nested phases (witnessFsck, refGraph, ...) under their own names. A gate the pass
   * never reached is ABSENT, never zero, so "not evaluated" and "took no time" stay different answers.
   */
  gates?: Readonly<Record<string, number>>
  /** Operations from held verification when reached, otherwise from the preliminary attempts. */
  operations?: Readonly<Record<string, number>>
  /** Operations paid before held verification, including any fresh preliminary attempts. */
  preliminaryOperations?: Readonly<Record<string, number>>
  /** Milliseconds spent removing the entry and cleaning up its pointers; absent when nothing was deleted. */
  deleteMs?: number
  /** Own loose and packed object records and packed data bytes, or the reason they were unreadable. */
  workload?: RetainedObjectWorkload
}>

export type BatchWindow = Readonly<{
  entries: readonly string[]
  delta: "unchanged" | "changed"
  deltaMs: number
  holdMs: number
  /** #33010 (@cto): what the delta cost, so its "< 10 s" target is visible on a real apply, not inferred. */
  filesStatted: number
  filesRead: number
  /** Stores the scan never saw that the delta classified as churn: counted, never a stop. */
  discoveredStores: number
  /** #43140 (@cto cdf0aac0): the pruned build-output names this window's delta did not inspect, sorted. */
  prunedNames: readonly string[]
  /** Directories past the discovery depth or inside a pruned build output: not visited, and counted. */
  prunedDirs: number
  /** Directories the discovery walk read. */
  walkedDirs: number
  /**
   * #43140 (@cto cdf0aac0): when the run's one unpruned opening estate scan finished. It covers what the delta pruned;
   * a standalone batch's own scan is its opening scan.
   */
  openingScanAt: string
  /** #33010 (@cto a6752202): recorded stores outside the selection that vanished since the scan: counted, not a stop. */
  vanishedStores: number
  /**
   * #33010 (@cto a6752202): outside owners whose Git directory was gone when the window took its leases, by path. A
   * gone owner can move no lender, so it is named here and left out of the lease set instead of ending the batch.
   */
  vanishedOwners: readonly string[]
  /**
   * #42533 (@cto f7f9ee21): outside owners that vanished AFTER that check, while the window took its leases, with the
   * path that was gone and the entries kept because a scanned alternate tied them to it. Never a stop; the run that
   * carries one is partial.
   */
  vanishedMidRun: readonly VanishedOwnerSkip[]
}>

export type VanishedOwnerSkip = Readonly<{ owner: string; path: string; entries: readonly string[] }>

export type RetentionBatchResult = Readonly<{
  apply: boolean
  /** Allocation warnings are informational and never change a row outcome. */
  warnings: readonly Readonly<{ entry: string; phase: "pre" | "held"; message: string }>[]
  scan: Readonly<{
    status: EstateScan["status"]
    detail: string
    ms: number
    alternatesFiles: number
    excluded: number
  }>
  /**
   * 37792 (@cto c1f3a921): the custody scan's phase totals for this run, summed per phase name, so the receipt separates
   * a cold store's connectivity check from its ordered ref walk. Absent when no proof reached a witness store.
   */
  proofPhases?: Readonly<Record<string, number>>
  /**
   * 34127 (@cto e8f6c3b5, turn58 (b)): each entry's own time in the PRELIMINARY pass, so a starved batch says where its
   * budget went instead of naming one proof total. The held re-verification is not reported here: a no-apply batch
   * returns before it, and a held pass runs under the existing shared deadline with no per-entry slice to report.
   * `startMs`/`endMs` are monotonic offsets from the batch start; `sliceMs` is the share the schedule gave the entry
   * and `sliceDeadlineMs` its offset from the batch proof start.
   *
   * `phases` holds only the entry's own top-level boundaries (setup, child, drain, receipt) and they never overlap;
   * the custody walk's named phases are reported beside them under `subphases`, inclusive inside `child`, because
   * their windows can span several stores and must never be subtracted from it. `lastPhase` is the deepest phase that
   * was LIVE when the entry entered it, so a deadline cut keeps naming the operation that died, not the cleanup that
   * ran after it; `deadlineCutMs` is where that cut was first observed, in the same batch-relative coordinates as
   * `startMs`/`endMs`, so it always satisfies `startMs <= deadlineCutMs <= endMs`. `receiptMs` is the measured
   * certificate write at its call site, absent when the entry never reached it. `unattributedMs` is the residual as
   * measured, reported even when negative so overlapping windows stay visible rather than being clamped away.
   */
  preliminaryEntryTimings?: Readonly<
    Record<
      string,
      Readonly<{
        startMs: number
        endMs: number
        sliceMs: number
        sliceDeadlineMs?: number
        lastPhase: string
        deadlineCutMs?: number
        phases: Readonly<Record<string, number>>
        subphases?: Readonly<Record<string, number>>
        receiptMs?: number
        unattributedMs: number
        /**
         * 37854 (@cto 7debe1c0): the ref walks this entry itself paid for and the ones it reused from earlier entries
         * in the same preliminary pass. Always present; `0`/`0` means this entry observed no eligible walk (it never
         * reached one, or was not started), never "not measured". Diagnostic only: it changes no deadline or decision.
         */
        fragments: Readonly<{ walked: number; reused: number }>
      }>
    >
  >
  /**
   * 37854 (@cto 7debe1c0): the preliminary pass's own totals for the same counters, so the per-entry deltas can be
   * checked against them. Absent only when no entry in the pass ever reached the custody walk.
   */
  preliminaryFragments?: Readonly<{ walked: number; reused: number }>
  /** The outside Git owners whose existing writer leases a window holds, and how many cannot be leased. */
  owners?: Readonly<{
    total: number
    leaseMissing: number
    cold: number
    liveUnleased: number
    /** Owners kept live because their cold evidence could not be read, including shared-source cache hits. */
    coldProofFailed: number
    coldProofFailedOwners: readonly string[]
    unproved: number
    leaseMissingExample?: string
    unprovedExample?: string
    /** Every owner object directory with no proved Git owner, one path per line, sorted (#34960). */
    unprovedList: string
    /** Every live owner with no existing writer lease, one path per line, sorted (#34960). */
    leaseMissingList: string
    /**
     * #34127 (@chief ce94a977): object directories under `<namespace>/.retired/`, left out of leasing and of
     * {@link unproved} because they are already-retired data; still scanned, so a borrower edge out of them counts.
     */
    retiredExcluded: number
    /** Those directories, one path per line, sorted. */
    retiredExcludedList: string
    /**
     * #34127 (@chief 2026-11-21 14:20): an object directory with no proved Git owner is a reported skip, never a batch
     * stop. This is how many selected entries were kept because they borrow objects from one; none of them is deleted.
     */
    identityUnknownEntries: number
    /** Those kept entries, `entry<TAB>object directory` per line, sorted; written beside the other owner lists. */
    identityUnknownList: string
    /** Allocated bytes the unproved directories hold, each measured on its own (a file linked into two counts twice). */
    identityUnknownBytes?: number
    /** Paths the byte total could not read; non-zero means `identityUnknownBytes` understates what is held. */
    identityUnknownUnreadable?: number
    /** Unproved directories the proof deadline cut off before their measurement, so no bytes were read for them. */
    identityUnknownUnmeasured?: number
  }>
  windows: readonly BatchWindow[]
  rows: readonly BatchRow[]
  /** Allocated bytes the batch would free, measured from the retained stores themselves (never an estimate). */
  bytesPlanned?: number
  /** Allocated bytes in files the batch would NOT free, because those files are also linked outside the set. */
  bytesSharedLinked?: number
  /** Paths the byte total could not read; non-zero means the figure understates what would be freed. */
  bytesUnreadable?: number
  /**
   * Allocated bytes of the evidence this batch's selected entries hold under the artifact directory (per-entry proofs
   * and the shared common folder), each hard-linked file counted once, measured when the rows are final, so a reclaim figure is read beside what its
   * receipts cost (#34920, @cto 34920-ranking-and-bare-r2). A report, never a gate.
   */
  bytesEvidence?: number
  /** #44485: bytes this batch deleted, measured before each delete; present only on a byte-capped run. */
  bytesDeleted?: number
  /** Set when the batch stopped early; every entry not yet deleted is kept. */
  stopped?: string
  /**
   * 34127 (@cto 2026-11-24, chunk ruling): why the batch stopped, and whether a reader must treat it as a failure.
   * `deadline` and `budget` are TIME stops: the work that finished is real, the remainder is named, and the run is a
   * success with a remainder. `stop` is a condition that must be acted on — a shifted census, a held lease, a partial
   * retirement, an unreadable estate — and a batch that ends that way fails. Read beside `stopped`, never instead of it.
   * `shifted` (#33010, @cto c9e2666a) is the census-shifted condition on its own: the batch still fails, but the chunk
   * driver re-proves the entries it kept once, on a fresh scan, rather than ending every remaining chunk.
   */
  /** #45701: "taken" is a time stop too: another writer took a lease between the walk and the window. */
  stoppedKind?: "deadline" | "budget" | "taken" | "shifted" | "stop"
  /**
   * 34127 (@cto 2026-11-24): the entries this batch's preliminary pass proved ready to retire, in borrower order. The
   * chunk driver subtracts what it retired to report "proved but unreached", so a deadline cut names the work it cost.
   */
  candidates?: readonly string[]
  /** #34127: each `.retired/<date>` directory's verdict; absent when the caller set no {@link RetentionBatchOptions.retiredMaxAgeMs}. */
  retiredAged?: readonly RetiredAgedRow[]
}>

/**
 * 37854 (@cto 7debe1c0): the per-entry ref-walk counters as the CLI prints them. `0`/`0` says no eligible walk was
 * observed - it never reached one, or was not started - which is not the same as "not measured". Diagnostic only.
 */
export function fragmentUseText(fragments: Readonly<{ walked: number; reused: number }>): string {
  const total = fragments.walked + fragments.reused
  if (total === 0) return "fragments 0 walked / 0 reused (no eligible walk observed)"
  return `fragments ${String(fragments.walked)} walked / ${String(fragments.reused)} reused (${String(
    Math.round((fragments.reused / total) * 100),
  )}% reuse)`
}

/** A directory below an already resolved root: refused by name when it, or a folder above it, is a link or was swapped. */
function plainDirectory(path: string, expected?: Stats): string {
  const stat = lstatSync(path)
  if (!stat.isDirectory() || realpathSync(path) !== path) {
    throw new Error(`cleanup requires a plain directory without links: ${path}`)
  }
  if (expected !== undefined && (expected.dev !== stat.dev || expected.ino !== stat.ino)) {
    throw new Error(`cleanup directory changed: ${path}`)
  }
  return path
}

/** A `.retired` that can't be listed is a row of its own: a throw here would lose the rows of what is already deleted. */
function unreadRetired(path: string, error: unknown): RetiredAgedRow {
  return { path, outcome: "failed", reason: `not listed: ${error instanceof Error ? error.message : String(error)}` }
}

/**
 * #34127 (@cto b682a7ed): age `.retired/<date>` directories. Both the name date and the mtime must be older than the
 * limit; a name that is not a date is skipped by name, never deleted. Deletable is a fixed point: an aged directory goes
 * only when every store borrowing from it sits inside another deletable one, so two aged directories that borrow from
 * each other both go, and a kept borrower keeps its lender. Per entry: one failure never stops the next.
 */
async function ageRetiredNamespace(input: {
  retiredRoots: readonly string[]
  borrowers: readonly EstateBorrower[]
  clockMs: number
  maxAgeMs: number
  apply: boolean
}): Promise<RetiredAgedRow[]> {
  const days = `${String(Math.round(input.maxAgeMs / 86_400_000))} d`
  const rows = new Map<string, RetiredAgedRow>()
  const aged = new Map<string, Stats>()
  for (const retiredRoot of input.retiredRoots) {
    try {
      for (const name of readdirSync(plainDirectory(retiredRoot)).sort()) {
        const path = join(retiredRoot, name)
        const stat = lstatSync(path)
        if (!stat.isDirectory()) {
          rows.set(path, { path, outcome: "skipped", reason: "not a directory; only dated directories are aged" })
          continue
        }
        const nameMs = RETIRED_DATE_NAME.test(name) ? Date.parse(`${name}T00:00:00Z`) : Number.NaN
        if (Number.isNaN(nameMs)) {
          rows.set(path, {
            path,
            outcome: "skipped",
            reason: `no date in its name (${name}); an undated entry is never aged`,
          })
        } else if (input.clockMs - nameMs <= input.maxAgeMs) {
          rows.set(path, { path, outcome: "kept", reason: `name date ${name} is within ${days}` })
        } else if (input.clockMs - stat.mtimeMs <= input.maxAgeMs) {
          rows.set(path, {
            path,
            outcome: "kept",
            reason: `mtime ${new Date(stat.mtimeMs).toISOString()} is within ${days}`,
          })
        } else aged.set(path, stat)
      }
    } catch (error) {
      // delete-fallback-allow: an entry that was not read never enters `aged`, so a failed read can only shrink what is deleted.
      rows.set(retiredRoot, unreadRetired(retiredRoot, error))
    }
  }
  const deletable = new Set(aged.keys())
  const outsideBorrower = (path: string) =>
    input.borrowers.find(
      (edge) =>
        within(path, edge.target) &&
        !within(path, edge.borrower) &&
        ![...deletable].some((other) => other !== path && within(other, edge.borrower)),
    )
  for (let changed = true; changed;) {
    changed = false
    for (const path of deletable) {
      if (outsideBorrower(path) === undefined) continue
      deletable.delete(path)
      changed = true
    }
  }
  for (const [path, stat] of aged) {
    const edge = outsideBorrower(path)
    if (edge !== undefined) {
      rows.set(path, {
        path,
        outcome: "kept",
        reason: `aged past ${days}, but ${edge.borrower} still borrows from ${edge.target}`,
      })
    } else {
      try {
        const measured = await measureRetainedBytes([plainDirectory(path, stat)])
        const bytes = measured.bytes + (measured.sharedBytes ?? 0)
        const reason = `name date and mtime older than ${days}; no live borrower${measured.unreadable === 0 ? "" : `; ${String(measured.unreadable)} path(s) unreadable, so bytes understate it`}`
        if (!input.apply) {
          rows.set(path, { path, outcome: "would-retire", reason, bytes })
          continue
        }
        plainDirectory(path, stat)
        // raw-delete-allow: a dated .retired directory this pass just proved past the age limit by name and mtime with
        // no live borrower (@cto b682a7ed); git-super carries no removely dependency, as with the retained-entry delete.
        rmSync(path, { recursive: true, force: false })
        rows.set(path, { path, outcome: "retired", reason, bytes })
      } catch (error) {
        rows.set(path, { path, outcome: "failed", reason: error instanceof Error ? error.message : String(error) })
      }
    }
  }
  return [...rows.values()].sort((left, right) => (left.path < right.path ? -1 : 1))
}

function within(root: string, path: string): boolean {
  const part = relative(root, path)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

/**
 * Proven absent: lstat reports no entry (ENOENT), or a path component is not a directory (ENOTDIR), so the path cannot
 * exist. Retired namespaces such as hh-dev%23main leave a receipt FILE where the directory was (#34920). Any other
 * failure throws, keeping the owner live.
 */
function provenAbsent(path: string): boolean {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) === undefined
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return true
    throw error
  }
}

type ColdOwnerSource = Readonly<{ path: string; retained: boolean }>
type ColdOwnerProof = Readonly<{ source: string; digest: string; absent: string }>
type ColdOwnerClassification = "cold" | "live" | Readonly<{ failure: string }>

function coldOwnerSource(owner: string, root: string, common: string): ColdOwnerSource | undefined {
  if (within(root, owner)) {
    const name = relative(root, owner).split(sep)[0]
    if (name !== undefined && within(join(root, name, "modules"), owner)) {
      return { path: join(root, name, "manifest.json"), retained: true }
    }
  } else if (within(join(common, "worktrees"), owner)) {
    const name = relative(join(common, "worktrees"), owner).split(sep)[0]
    if (name !== undefined) return { path: join(common, "worktrees", name, "gitdir"), retained: false }
  }
  return undefined
}

/** Cold is an observed absent worktree, never a directory-class assumption (@cto 76cc52e6). */
function readColdOwner(source: ColdOwnerSource): { bytes: Buffer; absent: string } | undefined {
  if (lstatSync(source.path, { throwIfNoEntry: false })?.isFile() !== true) return undefined
  const bytes = readFileSync(source.path)
  let absent: unknown
  if (source.retained) {
    const manifest: unknown = JSON.parse(bytes.toString("utf8"))
    if (typeof manifest === "object" && manifest !== null && "path" in manifest) absent = manifest.path
  } else {
    const gitdir = bytes.toString("utf8").trim()
    if (isAbsolute(gitdir) && basename(gitdir) === ".git") absent = dirname(gitdir)
  }
  return typeof absent === "string" && isAbsolute(absent) && provenAbsent(absent) ? { bytes, absent } : undefined
}

function hasGitStorage(owner: string): boolean {
  return ["objects", "commondir", "gitdir"].some(
    (name) => lstatSync(join(owner, name), { throwIfNoEntry: false }) !== undefined,
  )
}

function coldOwnerChanged(proofs: Iterable<ColdOwnerProof>): string | undefined {
  for (const proof of proofs) {
    try {
      if (hash("sha256", readFileSync(proof.source), "hex") !== proof.digest || !provenAbsent(proof.absent)) {
        return `cold owner evidence changed: ${proof.source} or absent worktree ${proof.absent}`
      }
    } catch (error) {
      return `cannot recheck cold owner evidence ${proof.source}: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  return undefined
}

/** One entry's external lenders, borrowers and witness chains in the complete scan. */
function connectedOwnerPaths(
  entry: string,
  scan: EstateScan,
  lendersByBorrower: ReadonlyMap<string, readonly string[]>,
  proof: RetentionVerifyResult,
): Iterable<string> {
  const pending = new Set((proof.witnesses ?? []).flatMap((witness) => [witness.store, join(witness.store, "objects")]))
  for (const edge of scan.borrowers) {
    if (within(entry, edge.borrower)) pending.add(edge.target)
    if (within(entry, edge.target)) pending.add(edge.borrower)
  }
  const owners = new Set<string>()
  for (const path of pending) {
    owners.add(basename(path) === "objects" ? dirname(path) : path)
    for (const lender of lendersByBorrower.get(path) ?? []) pending.add(lender)
  }
  return owners
}

/** This entry's view of the shared scan: only survivors that borrow into THIS entry block it. */
function entryView(scan: EstateScan, entry: string): EstateScan {
  const mine = scan.survivorIntoRemoval.filter((edge) => within(entry, edge.target))
  const first = mine[0]
  return {
    ...scan,
    status: scan.status === "unknown" ? "unknown" : mine.length === 0 ? "pass" : "blocked",
    survivorIntoRemoval: mine,
    detail:
      first === undefined
        ? scan.detail
        : `${mine.length} survivor borrower(s) into ${entry}, e.g. ${first.borrower} -> ${first.target}`,
  }
}

/**
 * Entries a kept batch member still borrows from must be kept too: deleting them would break the kept one. The
 * scan's survivor list only sees borrowers OUTSIDE the batch, so edges between members are closed here.
 */
function closeOverKeptBorrowers(
  entries: readonly string[],
  borrowers: readonly EstateBorrower[],
  kept: Map<string, string>,
): void {
  const member = (path: string): string | undefined => entries.find((entry) => within(entry, path))
  const edges = borrowers
    .map((edge) => ({ from: member(edge.borrower), to: member(edge.target), edge }))
    .filter((edge) => edge.from !== undefined && edge.to !== undefined && edge.from !== edge.to)
  let grew = true
  while (grew) {
    grew = false
    for (const { from, to, edge } of edges) {
      if (kept.has(from as string) && !kept.has(to as string)) {
        kept.set(
          to as string,
          `borrower: kept batch member ${from} still borrows from it (${edge.borrower} -> ${edge.target})`,
        )
        grew = true
      }
    }
  }
}

/** Delete borrowers before their lenders, so any refused entry or early stop leaves its loans intact. */
function borrowerOrder(
  entries: readonly string[],
  borrowers: readonly EstateBorrower[],
  kept: Map<string, string>,
): string[] {
  const candidates = entries.filter((entry) => !kept.has(entry))
  const lenders = new Map(candidates.map((entry) => [entry, new Set<string>()]))
  const incoming = new Map(candidates.map((entry) => [entry, 0]))
  for (const edge of borrowers) {
    const from = candidates.find((entry) => within(entry, edge.borrower))
    const to = candidates.find((entry) => within(entry, edge.target))
    if (from === undefined || to === undefined || from === to) continue
    const targets = lenders.get(from) as Set<string>
    if (targets.has(to)) continue
    targets.add(to)
    incoming.set(to, (incoming.get(to) as number) + 1)
  }
  const ordered = candidates.filter((entry) => incoming.get(entry) === 0)
  for (let i = 0; i < ordered.length; i++) {
    for (const lender of lenders.get(ordered[i] as string) as Set<string>) {
      const remaining = (incoming.get(lender) as number) - 1
      incoming.set(lender, remaining)
      if (remaining === 0) ordered.push(lender)
    }
  }
  for (const entry of candidates) {
    if (!ordered.includes(entry)) {
      kept.set(entry, "borrower: unresolved cyclic batch dependency; its borrowers must remain in custody")
    }
  }
  return ordered
}

export async function retireRetainedBatch(
  options: RetentionBatchOptions,
  proofBudgetAfterScan?: (scanFinishedAt: number) => number,
  reportEstate?: typeof scanEstate,
): Promise<RetentionBatchResult> {
  const report = options.report ?? console.warn
  const apply = options.apply === true
  const borrowerScanRoots = [...new Set([...options.namespaceRoots, ...(options.borrowerNamespaceRoots ?? [])])]
  const monotonic = options.monotonic ?? (() => performance.now())
  // 34127 (@cto e8f6c3b5): entry boundaries are monotonic offsets from here.
  // 34127 (@cto turn58): the proof deadline is expressed in that same monotonic clock and handed to the verifier, so an
  // entry's own start/end and its phase buckets are one domain. Mixing wall-clock spans with performance.now offsets left
  // a residual that was negative by fractions of a millisecond and would have hidden a real overlap.
  const batchStarted = monotonic()
  const proofStartWall = batchStarted
  const budget = options.holdBudgetMs ?? 60_000
  // The direct batch uses its own proof budget. A chunked run assigns a slice from its remaining time after discovery.
  let proofBudgetMs = options.proofDeadlineMs
  let proofDeadline = proofBudgetMs === undefined ? undefined : monotonic() + proofBudgetMs
  const proofDeadlinePassed = (): boolean => proofDeadline !== undefined && monotonic() >= proofDeadline
  const root = realpathSync(options.root)
  const common = realpathSync(options.common)
  const targetBranch = options.targetBranch ?? "main"
  /** Any warning counts as a failure: Git says there that it left out a store it could not read. */
  const copyGit: CopyGit = async (args, stdin) => {
    const child = (options.gitStream ?? defaultGitStream)(["-C", common, ...args], {
      timeoutMs: COPY_GIT_TIMEOUT_MS,
      ...(stdin === undefined ? {} : { stdin }),
    })
    const lines: string[] = []
    for await (const line of child.lines) lines.push(line)
    const outcome = await child.outcome
    const asked = `git ${args.join(" ")}`
    assertStreamComplete(outcome, {
      timedOut: `${asked} timed out after ${String(COPY_GIT_TIMEOUT_MS)}ms`,
      capped: `${asked} said more than can be read`,
      failed: `${asked} failed (exit ${String(outcome.code)}): ${outcome.stderr.trim()}`,
      warned: `${asked} warned: ${outcome.stderr.trim()}`,
    })
    return lines
  }
  const entries = options.entries.map((entry) => {
    const path = resolve(entry)
    return plainDirectory(join(realpathSync(dirname(path)), basename(path)))
  })
  for (const entry of entries) {
    if (dirname(entry) !== root) throw new Error(`batch entry ${entry} is not a direct child of ${root}`)
  }
  if (new Set(entries).size !== entries.length) throw new Error("batch names an entry twice")
  const rows = new Map<string, BatchRow>()
  const preliminary = new Map<string, RetentionVerifyResult>()
  // #44485 (@cto 6fc31882): what this batch itself deleted under a byte cap, added to what the run deleted before it.
  const deletedHere = { bytes: 0, stores: 0 }
  const preliminarySpends = new Map<string, Record<string, number>>()
  const recordPreliminary = (entry: string, proof: RetentionVerifyResult): void => {
    preliminary.set(entry, proof)
    if (proof.operations === undefined) return
    const spends = preliminarySpends.get(entry) ?? {}
    for (const [name, ms] of Object.entries(proof.operations)) spends[name] = (spends[name] ?? 0) + ms
    preliminarySpends.set(entry, spends)
  }
  const warnings: { entry: string; phase: "pre" | "held"; message: string }[] = []
  // 34127 (@cto 2026-11-24): set once the preliminary pass has ordered its proved entries; absent until then.
  let candidatesForResult: readonly string[] | undefined = undefined
  const recordWarnings = (proof: RetentionVerifyResult, phase: "pre" | "held"): void => {
    for (const message of proof.certificate?.warnings ?? []) warnings.push({ entry: proof.entry, phase, message })
  }
  // 37792 (@cto 93f4ba37): one scope per pass, so five entries fsck /hh/dev/.git once rather than five times.
  // 37854: the pass's ref-walk fragments are kept too, so entry 2 reuses the walks entry 1 paid for. The scope is per
  // phase on purpose: the held pass exists because a store may change after the preliminary one, so it must re-walk.
  const scopes = new Map<"pre" | "held", CustodyRunScope>()
  const runScopeFor = (phase: "pre" | "held"): CustodyRunScope => {
    const existing = scopes.get(phase)
    if (existing !== undefined) return existing
    const scope = new CustodyRunScope(join(options.artifactDir, "common", "custody-fragments", phase))
    scopes.set(phase, scope)
    return scope
  }
  // 37792 (@cto c1f3a921): one entry may not spend the whole pass. Each not-yet-started entry is given an equal share
  // of what is left, and a share it does not use stays in the pool for the entries after it. The batch deadline is
  // still the hard cap, so this changes when one proof stops, never how long the run may take.
  const entryShare = (entriesLeft: number): Readonly<{ deadline?: number; ms: number }> => {
    if (proofDeadline === undefined) return { ms: 0 }
    const left = proofDeadline - monotonic()
    if (left <= 0) return { deadline: proofDeadline, ms: 0 }
    const ms = Math.floor(left / Math.max(1, entriesLeft))
    return { deadline: Math.min(proofDeadline, monotonic() + ms), ms }
  }
  // 37792 (@cto c1f3a921): the custody scan's phase timings, summed per name, so a receipt separates a cold store's
  // connectivity check from its ordered ref walk instead of reporting one proof total.
  const phases: Record<string, number> = {}
  const recordPhases = (name: string, ms: number): void => {
    phases[name] = (phases[name] ?? 0) + ms
  }
  // 34127 (@cto turn58): the entry's own boundaries are the only non-overlapping buckets. Everything the custody walk
  // names nests inside `child`, so it is accumulated separately and never subtracted from the parent's span.
  const TOP_LEVEL_PHASES: ReadonlySet<string> = new Set(["setup", "child", "drain", "receipt"])
  type EntryTimingState = {
    readonly startMs: number
    endMs?: number
    sliceMs: number
    sliceDeadlineMs?: number
    lastPhase: string
    deadlineCutMs?: number
    readonly phases: Map<string, number>
    readonly subphases: Map<string, number>
    readonly enteredAt: Map<string, number>
    /**
     * 37854 (@cto 7debe1c0): this entry's own ref-walk deltas, from the shared preliminary scope. Created at `0`/`0`
     * and replaced by the measured delta, so it is never absent: `0`/`0` means no eligible walk was observed, not
     * "not measured".
     */
    fragments: Readonly<{ walked: number; reused: number }>
  }
  const timings = new Map<string, EntryTimingState>()
  const heldTimings = new Map<string, Map<string, number>>()
  const heldRows = new Map<string, Pick<BatchRow, "gates" | "operations" | "workload">>()
  const timingFor = (entry: string): EntryTimingState => {
    const existing = timings.get(entry)
    if (existing !== undefined) return existing
    const created: EntryTimingState = {
      startMs: monotonic() - batchStarted,
      sliceMs: 0,
      lastPhase: "not-started",
      phases: new Map<string, number>(),
      subphases: new Map<string, number>(),
      enteredAt: new Map<string, number>(),
      fragments: { walked: 0, reused: 0 },
    }
    timings.set(entry, created)
    return created
  }
  // A phase entered but never ended is the phase the entry died in: its elapsed so far is kept, not dropped. A phase
  // reached only after the cut was observed does not claim lastPhase; it is cleanup spend, recorded as such.
  // 34127 (@cto turn60): every instant published here is converted to batch coordinates on arrival, because the verify
  // clock starts at the entry and the receipt is read next to the batch's own boundaries. The custody walk's nested
  // phases arrive as `spend` events carrying the measured duration of the operation that ran, so the `witnessFsck`
  // window staying open under `refGraph` can never charge the graph's time to fsck.
  const recordEntryTiming =
    (entry: string) =>
    (event: Readonly<{ kind: "enter" | "end" | "spend"; phase: string; ms: number; claimsPhase?: boolean }>): void => {
      const state = timingFor(entry)
      if (event.kind === "spend") {
        state.subphases.set(event.phase, (state.subphases.get(event.phase) ?? 0) + Math.max(0, event.ms))
        return
      }
      const atBatchMs = state.startMs + event.ms
      if (event.kind === "enter") {
        if (event.claimsPhase === false) {
          if (state.deadlineCutMs === undefined) state.deadlineCutMs = atBatchMs
        } else {
          state.lastPhase = event.phase
        }
        state.enteredAt.set(event.phase, event.ms)
        return
      }
      const started = state.enteredAt.get(event.phase)
      state.enteredAt.delete(event.phase)
      // Only the entry's own top-level intervals are read from their window: they never overlap. A nested custody phase
      // that ever reported an `end` instead would still take its number from `spend`, never from window arithmetic.
      if (TOP_LEVEL_PHASES.has(event.phase)) {
        const spend = Math.max(0, event.ms - (started ?? 0))
        state.phases.set(event.phase, (state.phases.get(event.phase) ?? 0) + spend)
      }
    }
  const recordHeldTiming =
    (entry: string): NonNullable<RetentionVerifyOptions["entryTimings"]> =>
    (event) => {
      if (event.kind !== "spend") return
      const phases = heldTimings.get(entry) ?? new Map<string, number>()
      phases.set(event.phase, (phases.get(event.phase) ?? 0) + Math.max(0, event.ms))
      heldTimings.set(entry, phases)
    }
  const verifyOptions = (
    entry: string,
    phase: "pre" | "held",
    sharedDeadline?: number,
    /**
     * 34127 (@cto 536e2c15): a vanish rescan must not join the pass scopes. Both memoize what they read — the index
     * keeps a failed build for the rest of the phase, the run scope keeps per-store verdicts — so a store that came
     * back would be replayed as still gone. Each round gets its own pair. Its operations count toward preliminary
     * spend, while the initial proof's entry intervals and deadline accounting remain its own.
     */
    rescan?: CustodyRunScope,
  ): RetentionVerifyOptions => {
    // exactOptionalPropertyTypes: a shared spread of `number | undefined` is not assignable to `deadline?: number`, so
    // the absence is decided here where the type can narrow (red on the pin before this, TS2375).
    const deadline = sharedDeadline ?? proofDeadline
    return {
      custodyPhases: recordPhases,
      // 34127 (@cto turn58 (b)): the timings describe the PRELIMINARY proof only. A no-apply batch returns before the
      // held re-verification, and a held pass runs under the existing shared deadline with no per-entry slice to report,
      // so it keeps the existing held/window reporting rather than folding into these boundaries.
      entryTimings:
        rescan !== undefined ? () => undefined : phase === "pre" ? recordEntryTiming(entry) : recordHeldTiming(entry),
      // 34127 (@cto turn58): one clock for the entry's boundaries and the proof deadline it is measured against.
      monotonic,
      entry,
      root,
      namespaceRoots: borrowerScanRoots,
      artifactDir: join(options.artifactDir, basename(entry), phase),
      commonArtifactDir: join(options.artifactDir, "common"),
      ...(options.gitRun === undefined ? {} : { gitRun: options.gitRun }),
      ...(options.gitStream === undefined ? {} : { gitStream: options.gitStream }),
      ...(options.targetBranch === undefined ? {} : { custodyTargetBranch: options.targetBranch }),
      ...(options.remoteRedundancy === undefined ? {} : { remoteRedundancy: options.remoteRedundancy }),
      ...(options.quickOnly === undefined ? {} : { quickOnly: options.quickOnly }),
      ...(options.witnessExclusion === undefined ? {} : { witnessExclusion: options.witnessExclusion }),
      custodyRunScope: rescan ?? runScopeFor(phase),
      ...(options.clock === undefined ? {} : { clock: options.clock }),
      ...(deadline === undefined ? {} : { deadline }),
      ...(options.allowTemporaryArtifactDir === undefined
        ? {}
        : { allowTemporaryArtifactDir: options.allowTemporaryArtifactDir }),
    }
  }

  // ---- One shared scan, recorded for the delta ------------------------------------------------
  const record = options.estateRecord ?? newEstateWalkRecord()
  const scanStarted = monotonic()
  // #43140 (@cto cdf0aac0): an injected opening scan is used under --apply too. It is the run's ONE proof for the
  // pruned-name class (which the delta never revisits); the unlimited-depth estateDelta inside every lease window stays
  // the fresh authority for everything else, and the held re-verification re-reads each entry before its delete.
  const readEstate = reportEstate ?? scanEstate
  const scan = await readEstate(borrowerScanRoots, entries, options.scanBounds ?? BATCH_ESTATE_BOUNDS, Date.now, record)
  // #43140 (@cto cdf0aac0): the run's opening scan. A chunk driver names when its one injected scan ran; a standalone
  // batch's scan is its own opening scan, so every window's delta proof can say what covers the class it pruned.
  const openingScanAt = options.openingEstateScanAt?.() ?? new Date(Date.now()).toISOString()
  const scanFinished = monotonic()
  if (proofBudgetAfterScan !== undefined) {
    proofBudgetMs = proofBudgetAfterScan(scanFinished)
    proofDeadline = scanFinished + proofBudgetMs
  }
  const scanSummary = {
    status: scan.status,
    detail: scan.detail,
    ms: Math.round(scanFinished - scanStarted),
    alternatesFiles: scan.alternatesFiles,
    excluded: scan.danglingAlternates.length,
  }
  const ownerSummary: { current?: RetentionBatchResult["owners"] } = {}
  // #34127: `.retired` stays inside the scan; these roots only steer leasing and ageing.
  const retiredRoots = [
    ...new Set(
      options.namespaceRoots
        .filter((namespace) => !provenAbsent(namespace))
        .map((namespace) => join(realpathSync(namespace), RETIRED_DIR))
        .filter((retiredRoot) => !provenAbsent(retiredRoot))
        .map((retiredRoot) => plainDirectory(retiredRoot)),
    ),
  ].sort()
  const retiredSummary: { current?: readonly RetiredAgedRow[] } = {}
  const ageRetired = async (): Promise<void> => {
    if (options.retiredMaxAgeMs === undefined) return
    retiredSummary.current = await ageRetiredNamespace({
      retiredRoots,
      borrowers: scan.borrowers,
      clockMs: (options.clock ?? new Date()).getTime(),
      maxAgeMs: options.retiredMaxAgeMs,
      apply,
    })
  }
  const byteSummary: { current?: Awaited<ReturnType<typeof measureRetainedBytes>> } = {}
  const evidenceSummary: { current?: Awaited<ReturnType<typeof measureRetainedBytes>> } = {}
  // The byte total is a measurement of the trees being removed, taken once the rows are final: it is the number an
  // operator approves a deletion against, so it is never an estimate from the manifests (which carry path -> sha256 and
  // no sizes) and it names any subtree it could not read. A dry run is where that number is read, so it measures there
  // too, not only on the apply path.
  const measurePlannedBytes = async (): Promise<void> => {
    evidenceSummary.current = await measureRetainedBytes([
      ...entries.map((entry) => join(options.artifactDir, basename(entry))),
      join(options.artifactDir, "common"),
    ])
    byteSummary.current = await measureRetainedBytes(
      entries.filter((entry) => {
        const outcome = rows.get(entry)?.outcome
        return outcome === "would-retire" || outcome === "retired"
      }),
    )
  }
  // 34127 (@cto 2026-11-24): one place decides whether a stop is a time stop or a condition, so every return site gets
  // the same reading and a new stop cannot be added without landing in one of the three kinds.
  const stopKind = (message: string | undefined): RetentionBatchResult["stoppedKind"] => {
    if (message === undefined) return undefined
    if (message.startsWith("proof-deadline")) return "deadline"
    if (message.startsWith("lease budget")) return "budget"
    if (message.startsWith("writer-taken")) return "taken"
    if (message.startsWith("census-shifted")) return "shifted"
    return "stop"
  }
  // 34127 (@cto 2026-11-26): one gate's milliseconds, from the pass that decided the row plus that entry's custody
  // sub-phases. Undefined when the pass recorded neither, so a row never claims a timing it did not measure.
  const gateTimings = (
    proof: RetentionVerifyResult | undefined,
    subphases: ReadonlyMap<string, number> | undefined,
  ): Readonly<Record<string, number>> | undefined => {
    const measured: Record<string, number> = {}
    for (const gate of proof?.gates ?? []) if (gate.ms !== undefined) measured[gate.gate] = gate.ms
    for (const [phase, ms] of subphases ?? []) measured[phase] = Math.round(ms)
    return Object.keys(measured).length === 0 ? undefined : measured
  }
  const batchResult = (windows: BatchWindow[], stopped?: string): RetentionBatchResult => ({
    apply,
    ...(options.byteCap === undefined ? {} : { bytesDeleted: deletedHere.bytes }),
    warnings,
    ...(Object.keys(phases).length === 0 ? {} : { proofPhases: { ...phases } }),
    ...(timings.size === 0
      ? {}
      : {
          preliminaryEntryTimings: Object.fromEntries(
            [...timings].map(([entry, state]) => {
              const endMs = state.endMs ?? monotonic() - batchStarted
              // 34127 (@cto turn58): only the entry's own top-level buckets count against its slice; the custody walk's
              // nested phases sit beside them. The residual is reported as measured and never clamped to zero, so an
              // overlap or a post-deadline stretch stays visible instead of being absorbed into silence.
              const accounted = [...state.phases.values()].reduce((sum, ms) => sum + ms, 0)
              const receiptMs = state.phases.get("receipt")
              return [
                entry,
                {
                  startMs: state.startMs,
                  endMs,
                  sliceMs: state.sliceMs,
                  ...(state.sliceDeadlineMs === undefined ? {} : { sliceDeadlineMs: state.sliceDeadlineMs }),
                  lastPhase: state.lastPhase,
                  ...(state.deadlineCutMs === undefined ? {} : { deadlineCutMs: state.deadlineCutMs }),
                  phases: Object.fromEntries(state.phases),
                  ...(state.subphases.size === 0 ? {} : { subphases: Object.fromEntries(state.subphases) }),
                  ...(receiptMs === undefined ? {} : { receiptMs }),
                  unattributedMs: endMs - state.startMs - accounted,
                  fragments: state.fragments,
                },
              ]
            }),
          ),
        }),
    // 37854 (@cto 7debe1c0): the pass's own counters, so a reader can check that the per-entry deltas add up and see
    // the ratio the next design must move. Absent when no entry in the pass ever reached the walk.
    ...(scopes.get("pre") === undefined
      ? {}
      : {
          preliminaryFragments: {
            walked: scopes.get("pre")?.fragmentUse.walked ?? 0,
            reused: scopes.get("pre")?.fragmentUse.reused ?? 0,
          },
        }),
    scan: scanSummary,
    ...(ownerSummary.current === undefined ? {} : { owners: ownerSummary.current }),
    ...(options.retiredMaxAgeMs === undefined
      ? {}
      : {
          // A batch that stopped first never aged: each directory says so by name, rather than the list going missing.
          retiredAged:
            retiredSummary.current ??
            retiredRoots.flatMap((retiredRoot): RetiredAgedRow[] => {
              try {
                return readdirSync(retiredRoot)
                  .sort()
                  .map((name) => ({
                    path: join(retiredRoot, name),
                    outcome: "skipped",
                    reason: `not aged: the batch stopped first (${stopped ?? "before its scan"})`,
                  }))
              } catch (error) {
                return [unreadRetired(retiredRoot, error)]
              }
            }),
        }),
    ...(byteSummary.current === undefined
      ? {}
      : {
          bytesPlanned: byteSummary.current.bytes,
          bytesUnreadable: byteSummary.current.unreadable,
          ...(byteSummary.current.sharedBytes === undefined
            ? {}
            : { bytesSharedLinked: byteSummary.current.sharedBytes }),
        }),
    ...(evidenceSummary.current === undefined
      ? {}
      : { bytesEvidence: evidenceSummary.current.bytes + (evidenceSummary.current.sharedBytes ?? 0) }),
    windows,
    rows: entries.map(
      (entry) => rows.get(entry) ?? { entry, outcome: "not-reached", reason: stopped ?? "not evaluated" },
    ),
    ...(candidatesForResult === undefined ? {} : { candidates: candidatesForResult }),
    ...(stopped === undefined || stopKind(stopped) === undefined
      ? {}
      : { stopped, stoppedKind: stopKind(stopped) as NonNullable<RetentionBatchResult["stoppedKind"]> }),
  })
  // 34127 (@cto 2026-11-26): every row names what each gate cost, from the preliminary pass when nothing else decided
  // it, so the slow gate is named by every run's own JSON rather than by a hand profile after the fact.
  const result = (windows: BatchWindow[], stopped?: string): RetentionBatchResult => {
    for (const [entry, row] of rows) {
      const held = heldRows.get(entry)
      const proof = preliminary.get(entry)
      const gates = held === undefined ? gateTimings(proof, timings.get(entry)?.subphases) : held.gates
      const preliminaryOperations = preliminarySpends.get(entry)
      const operations = held === undefined ? preliminaryOperations : held.operations
      const workload = held?.workload ?? proof?.workload
      const quickCheck = row.outcome === "kept" ? proof?.quickCheck : undefined
      if (
        quickCheck !== undefined ||
        gates !== undefined ||
        operations !== undefined ||
        preliminaryOperations !== undefined ||
        workload !== undefined
      ) {
        rows.set(entry, {
          ...row,
          ...(gates === undefined ? {} : { gates }),
          ...(operations === undefined ? {} : { operations }),
          ...(held === undefined || preliminaryOperations === undefined ? {} : { preliminaryOperations }),
          ...(workload === undefined ? {} : { workload }),
          ...(quickCheck === undefined ? {} : { quickCheck }),
        })
      }
    }
    return batchResult(windows, stopped)
  }
  if (scan.status === "unknown") {
    const reason = `incomplete: the batch estate scan is unknown: ${scan.detail}`
    for (const entry of entries) rows.set(entry, { entry, outcome: "kept", reason })
    return result([], reason)
  }

  // ---- Preliminary gates per entry, no lease ----------------------------------------------------
  const copyCommits = new Map<string, CopyCommits>()
  const copyWork = (entry: string): string[] => {
    const { unnamed = [], read = [] } = copyCommits.get(entry) ?? {}
    const said = (commits: CopyCommits["read"]) =>
      commits.map(({ repository, commit }) => `${commit.slice(0, 12)} in ${repository}`).join(", ")
    if (!apply)
      return unnamed.length === 0 ? [] : [`${String(unnamed.length)} commit(s) need a name first: ${said(unnamed)}`]
    return [
      ...(unnamed.length === 0 ? [] : [`${String(unnamed.length)} commit(s) got a name first: ${said(unnamed)}`]),
      ...(read.length === 0 ? [] : [`everything not on ${targetBranch} read back up to ${said(read)}`]),
    ]
  }
  /** Name what only this copy knows, before anything proves that it can go; the reason to keep it when that fails. */
  const keepWorkOf = async (entry: string): Promise<string | undefined> => {
    try {
      const { retainUntil } = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil?: string }
      if ((options.clock ?? new Date()).getTime() <= Date.parse(retainUntil ?? "")) return undefined
      const scratch = join(options.artifactDir, basename(entry))
      mkdirSync(scratch, { recursive: true })
      const modules = join(entry, "modules")
      if (!provenAbsent(modules)) plainDirectory(modules)
      const commits = await keepCopyCommits(copyGit, modules, common, { targetBranch, scratch, apply })
      copyCommits.set(entry, commits)
      if (!apply) return undefined
      for (const kept of commits.unnamed) report(describeKeptCommit(entry, kept).trimEnd())
      return undefined
    } catch (error) {
      return `its work could not be given a name or read back: ${error instanceof Error ? error.message : String(error)}`
    }
  }
  // #35062: one witness index for the whole preliminary pass, built by the first member with at-risk objects.
  const preliminaryIndex = new CustodyIndexScope(join(options.artifactDir, "common", "custody-index", "pre"))
  const kept = new Map<string, string>()
  let notStarted = 0
  let entriesLeft = entries.length
  for (const entry of entries) {
    const share = entryShare(entriesLeft)
    entriesLeft -= 1
    const entryTiming = timingFor(entry)
    entryTiming.sliceMs = share.ms
    if (share.deadline !== undefined) entryTiming.sliceDeadlineMs = share.deadline - proofStartWall
    if (proofDeadlinePassed()) {
      notStarted++
      // 34127 (@cto turn58): an entry that never started ends where it was skipped; later batch work is not its spend.
      entryTiming.endMs = monotonic() - batchStarted
      kept.set(
        entry,
        `unproved: the batch proof deadline (${String(proofBudgetMs)} ms) passed before this entry's proof began; select it again in a later batch`,
      )
      continue
    }
    // 37854 (@cto 7debe1c0): the counters live on the pass scope, so each entry's own share of them is the delta across
    // its proof. Read before and after the call, and set even when the entry is cut inside the walk.
    const preScope = runScopeFor("pre")
    const fragmentsBefore = { walked: preScope.fragmentUse.walked, reused: preScope.fragmentUse.reused }
    const refused = await keepWorkOf(entry)
    if (refused !== undefined) {
      entryTiming.endMs = monotonic() - batchStarted
      kept.set(entry, refused)
      continue
    }
    const proof = await inspectRetainedEntryInBatch(
      verifyOptions(entry, "pre", share.deadline),
      entryView(scan, entry),
      entries,
      preliminaryIndex,
    )
    entryTiming.fragments = {
      walked: preScope.fragmentUse.walked - fragmentsBefore.walked,
      reused: preScope.fragmentUse.reused - fragmentsBefore.reused,
    }
    recordWarnings(proof, "pre")
    recordPreliminary(entry, proof)
    if (proof.verdict !== "candidate") {
      // An entry whose own share ran out is unknown because of the schedule, never because its store looked corrupt and
      // never as a reusable negative custody verdict; the reason names the slice so a later run can tell them apart.
      const sliced =
        share.deadline !== undefined &&
        proofDeadline !== undefined &&
        share.deadline < proofDeadline &&
        monotonic() >= share.deadline &&
        proof.verdict === "unknown"
      const slice = sliced
        ? ` (entry proof slice of ${String(share.ms)} ms of the ${String(proofBudgetMs)} ms batch budget)`
        : ""
      kept.set(entry, `${proof.verdict}: ${proof.reasons.join("; ")}${slice}`)
    }
    entryTiming.endMs = monotonic() - batchStarted
  }
  // 34127 (@cto 536e2c15): a store the inventory recorded but that was gone when custody read it is a moving estate,
  // not a verdict. Re-inventory and re-evaluate only the entries that hit that race, at most 3 rounds. Custody is
  // recomputed from the new set and never patched, and a path still vanishing after the third round keeps the entry
  // unknown with every round's paths named.
  // #42533 (@cto 1fed80e2): the re-inventory reads the vanished stores, never the whole estate again. A full scanEstate
  // is about 10 minutes on hab1, and three rounds per chunk made one 17-entry apply run for hours. A vanished store can
  // only REMOVE custody, never add a borrower, so dropping the stores still gone from the recorded scan is a superset of
  // what a fresh walk would prove about them; a store that came back stays recorded and is read again. Anything that
  // APPEARED or changed during the run, a new borrower anywhere included, is not this round's to find: the held-phase
  // estateDelta under the lease stays the final authority for it before any deletion.
  const vanishRounds: string[][] = []
  let passScan = scan
  // A shared report keeps a vanished input unknown (#39402: avoids full-estate rescans on a shared report; intentionally
  // not widened in #44485 / @cto e22aae8c, where ENOENT witness stores are dropped by name in readWitnessStore). The
  // fresh apply pass can re-inventory, as can a standalone batch.
  for (let round = 1; (apply || reportEstate === undefined) && round <= 3; round += 1) {
    const hit = entries.filter((entry) => {
      const proof = preliminary.get(entry)
      return proof !== undefined && proof.verdict === "unknown" && (proof.vanishedAtRead?.length ?? 0) > 0
    })
    if (hit.length === 0) break
    // One fresh index and run scope per round, for the same reason the held window builds its own: both memoize what
    // they read, so replaying a round through the preliminary pair would report the very store that came back as gone.
    const roundIndex = new CustodyIndexScope(join(options.artifactDir, "common", "custody-index", `vanish-${round}`))
    const roundScope = new CustodyRunScope(join(options.artifactDir, "common", "custody-fragments", `vanish-${round}`))
    vanishRounds.push([...new Set(hit.flatMap((entry) => preliminary.get(entry)?.vanishedAtRead ?? []))].sort())
    const gone = (vanishRounds.at(-1) ?? []).filter(
      (store) => lstatSync(store, { throwIfNoEntry: false }) === undefined,
    )
    passScan = projectEstateRemoval(forgetRetiredEstatePaths(passScan, gone), entries)
    let hitLeft = hit.length
    for (const entry of hit) {
      const share = entryShare(hitLeft)
      hitLeft -= 1
      // A spent budget cannot buy a re-proof. The preliminary verdict stands, so the row still names the paths it lost
      // instead of replacing that evidence with a deadline cut.
      if (share.deadline !== undefined && share.ms === 0) continue
      const proof = await inspectRetainedEntryInBatch(
        verifyOptions(entry, "pre", share.deadline, roundScope),
        entryView(passScan, entry),
        entries,
        roundIndex,
      )
      recordWarnings(proof, "pre")
      recordPreliminary(entry, proof)
      if (proof.verdict === "candidate") {
        kept.delete(entry)
      } else {
        kept.set(entry, `${proof.verdict}: ${proof.reasons.join("; ")}`)
      }
    }
  }
  // A path that survived all three rounds marks the entry's reason, so a reader can tell "the estate kept moving" from
  // "the store is genuinely unprovable" without re-reading the evidence directory.
  if (vanishRounds.length > 0) {
    const named = vanishRounds.map((paths, index) => `round ${String(index + 1)}: ${paths.join(", ")}`).join("; ")
    for (const entry of entries) {
      const proof = preliminary.get(entry)
      const still = proof?.verdict === "unknown" && (proof.vanishedAtRead?.length ?? 0) > 0
      if (!still) continue
      kept.set(entry, `${kept.get(entry) ?? "unknown"}; the estate vanished under it (${named})`)
    }
  }
  closeOverKeptBorrowers(entries, passScan.borrowers, kept)
  for (const [entry, reason] of kept) rows.set(entry, { entry, outcome: "kept", reason })
  // A proof the deadline cut short already reads `unknown` in its own row; this names the cut for the whole batch.
  const deadlineStop = proofDeadlinePassed()
    ? `proof-deadline: the batch proof deadline (${String(proofBudgetMs)} ms) passed during the preliminary proofs; ${String(notStarted)} entr(ies) were not started and any proof still running was kept unknown`
    : undefined

  // Every Git owner of a reached object directory outside the batch, plus registry holders: their EXISTING writer
  // leases are held for the whole window, as the single-entry retire holds them, so no lender moves mid-delete. A
  // missing lease file keeps the entry (retire never creates one), so the dry run names them up front.
  const owners = new Set<string>([common])
  const unproved: string[] = []
  const retiredExcluded: string[] = []
  const objectPaths = [
    ...passScan.objectDirs,
    ...passScan.borrowers.filter((edge) => basename(edge.borrower) === "objects").map((edge) => edge.borrower),
  ]
  type OwnerProbe = Readonly<{ kind: "owned" | "unproved" | "retired"; path: string }>
  const ownerProbes = new Array<OwnerProbe | undefined>(objectPaths.length)
  let nextOwnerIndex = 0
  let ownerProbeFailed = false
  // #39402: bounded readers overlap cold path probes. Collect by scan order so a lease or refusal's evidence stays stable.
  const ownerReaders = await Promise.allSettled(
    Array.from({ length: Math.min(8, objectPaths.length) }, async () => {
      try {
        while (!ownerProbeFailed) {
          const index = nextOwnerIndex++
          const objects = objectPaths[index]
          if (objects === undefined) return
          if (entries.some((entry) => within(entry, objects))) continue
          if (retiredRoots.some((retiredRoot) => within(retiredRoot, objects))) {
            ownerProbes[index] = { kind: "retired", path: objects }
            continue
          }
          const owner = dirname(objects)
          const ownedObjects = join(owner, "objects")
          try {
            await lstatAsync(ownedObjects)
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
            ownerProbes[index] = { kind: "unproved", path: objects }
            continue
          }
          ownerProbes[index] =
            (await realpathAsync(ownedObjects)) === (await realpathAsync(objects))
              ? { kind: "owned", path: owner }
              : { kind: "unproved", path: objects }
        }
      } catch (error) {
        ownerProbeFailed = true
        throw error
      }
    }),
  )
  const failedOwnerReader = ownerReaders.find((reader) => reader.status === "rejected")
  if (failedOwnerReader !== undefined) throw failedOwnerReader.reason
  for (const probe of ownerProbes) {
    if (probe?.kind === "owned") owners.add(probe.path)
    if (probe?.kind === "unproved") unproved.push(probe.path)
    if (probe?.kind === "retired" && !retiredExcluded.includes(probe.path)) retiredExcluded.push(probe.path)
  }
  const ownedRegistryDigests = new Set<string>()
  for (const registry of scan.registries) {
    if (!owners.has(dirname(registry))) continue
    const digest = record.registries.get(registry)
    if (digest !== undefined) ownedRegistryDigests.add(digest)
  }
  const copiedRegistryOwners: string[] = []
  for (const registry of scan.registries) {
    const owner = dirname(registry)
    const digest = record.registries.get(registry)
    // A byte-identical registry in an object-less metadata copy has no writer to lease. The real holder
    // still follows its normal custody checks, and the copy stays in the estate and its digest recheck.
    if (
      apply &&
      !owners.has(owner) &&
      !entries.some((entry) => within(entry, owner)) &&
      digest !== undefined &&
      ownedRegistryDigests.has(digest) &&
      lstatSync(join(owner, "HEAD"), { throwIfNoEntry: false })?.isFile() &&
      lstatSync(join(owner, "config"), { throwIfNoEntry: false })?.isFile() &&
      !hasGitStorage(owner)
    ) {
      copiedRegistryOwners.push(owner)
      continue
    }
    owners.add(owner)
  }
  const ownerList = [...owners].sort()
  const coldClassifications = new Map<string, ColdOwnerClassification>()
  const coldProofFailedOwners: string[] = []
  const coldProofFailures: string[] = []
  const liveOwners: string[] = []
  let coldOwners = 0
  for (const owner of ownerList) {
    const source = coldOwnerSource(owner, root, common)
    let classification: ColdOwnerClassification = "live"
    if (source !== undefined) {
      const cached = coldClassifications.get(source.path)
      if (cached !== undefined) {
        classification = cached
      } else {
        try {
          classification = readColdOwner(source) === undefined ? "live" : "cold"
        } catch (error) {
          classification = { failure: `${source.path}: ${error instanceof Error ? error.message : String(error)}` }
        }
        coldClassifications.set(source.path, classification)
      }
    }
    if (classification === "cold") {
      coldOwners += 1
      continue
    }
    liveOwners.push(owner)
    if (typeof classification === "object") {
      coldProofFailedOwners.push(owner)
      coldProofFailures.push(`${owner}: ${classification.failure}`)
      report(
        `retention: cannot prove cold owner ${owner}: ${classification.failure}; owner evidence is incomplete, so the batch stops before any deletion`,
      )
    }
  }
  const leaseMissing = liveOwners.filter(
    (owner) => lstatSync(join(owner, "yrd-worktree-mutations", "writer.lock"), { throwIfNoEntry: false }) === undefined,
  )
  // #34960: the owners behind a stop are written out in full, not one example: an operator resolves them owner by
  // owner from these lists (@cto: owners first, no new full scan).
  const ownerListDir = join(options.artifactDir, "owners")
  mkdirSync(ownerListDir, { recursive: true })
  const unprovedList = join(ownerListDir, "unproved.txt")
  const leaseMissingList = join(ownerListDir, "lease-missing.txt")
  const retiredExcludedList = join(ownerListDir, "retired-excluded.txt")
  const identityUnknownList = join(ownerListDir, "identity-unknown-entries.txt")
  const lines = (paths: readonly string[]): string => (paths.length === 0 ? "" : `${[...paths].sort().join("\n")}\n`)
  writeFileSync(unprovedList, lines(unproved))
  writeFileSync(leaseMissingList, lines(leaseMissing))
  writeFileSync(retiredExcludedList, lines(retiredExcluded))
  // #34127 (@chief 2026-11-21 14:20): an object directory with no proved Git owner is a REPORTED SKIP, never a batch
  // stop and never deleted. Only the entries that borrow objects from it lose their proof: its owner cannot be leased,
  // so it could move inside the held window. No other entry is affected — deleting a retained store under this root
  // cannot create, move or empty an outside object directory, and an outside borrower INTO a removal already blocks
  // that entry on its own (survivorIntoRemoval) — so the batch continues with the proved ones.
  const identityUnknown = new Map<string, string[]>()
  // Restrict the edges to this borrower once, then test the smaller set against unproved lenders.
  for (const entry of entries) {
    if (unproved.length === 0) break
    const borrowed = scan.borrowers.filter((edge) => within(entry, edge.borrower))
    const lenders = unproved.filter((objects) => borrowed.some((edge) => within(objects, edge.target)))
    if (lenders.length === 0) continue
    identityUnknown.set(entry, lenders)
    kept.set(
      entry,
      `identity-unknown: borrows objects from ${String(lenders.length)} object director(ies) with no proved Git owner, e.g. ${lenders[0]}; kept, never deleted (every path in ${unprovedList})`,
    )
  }
  writeFileSync(
    identityUnknownList,
    lines([...identityUnknown].flatMap(([entry, lenders]) => lenders.map((objects) => `${entry}\t${objects}`))),
  )
  if (unproved.length > 0) {
    report(
      `retention: ${String(unproved.length)} object director(ies) have no proved Git owner and cannot be leased; nothing under them is deleted, and ${String(identityUnknown.size)} selected entr(ies) that borrow from them are kept (paths in ${unprovedList}, per-entry skips in ${identityUnknownList})`,
    )
  }
  // @chief asked for the paths AND their bytes: this figure is what an operator resolves owner by owner. Each
  // directory is measured on its own, so a file hard-linked into two of them is counted in both, and a directory the
  // proof deadline cut off is counted as unmeasured rather than as zero.
  const unprovedBytes = { bytes: 0, unreadable: 0, unmeasured: 0 }
  for (const objects of unproved) {
    if (proofDeadlinePassed()) {
      unprovedBytes.unmeasured += 1
      continue
    }
    const measured = await measureRetainedBytes([objects])
    unprovedBytes.bytes += measured.bytes + (measured.sharedBytes ?? 0)
    unprovedBytes.unreadable += measured.unreadable
  }
  ownerSummary.current = {
    total: ownerList.length,
    leaseMissing: leaseMissing.length,
    cold: coldOwners,
    liveUnleased: leaseMissing.length,
    coldProofFailed: coldProofFailedOwners.length,
    coldProofFailedOwners,
    unproved: unproved.length,
    ...(leaseMissing[0] === undefined ? {} : { leaseMissingExample: leaseMissing[0] }),
    ...(unproved[0] === undefined ? {} : { unprovedExample: unproved[0] }),
    unprovedList,
    leaseMissingList,
    retiredExcluded: retiredExcluded.length,
    retiredExcludedList,
    identityUnknownEntries: identityUnknown.size,
    identityUnknownList,
    ...(unproved.length === 0 ? {} : { identityUnknownBytes: unprovedBytes.bytes }),
    ...(unprovedBytes.unreadable === 0 ? {} : { identityUnknownUnreadable: unprovedBytes.unreadable }),
    ...(unprovedBytes.unmeasured === 0 ? {} : { identityUnknownUnmeasured: unprovedBytes.unmeasured }),
  }
  // A failed cold-proof read is incomplete owner evidence: the batch reports and stops before any deletion window,
  // dry run included (exit 2 through the CLI and Yrd), rather than keeping the owner live inside a green run (#34920,
  // @cto 34920-retention-calls-r1). An unproved owner no longer stops it (#34127, above); it keeps only its borrowers.
  const ownerStop =
    coldProofFailures[0] !== undefined
      ? `@gate/retention-cold-proof: cold-proof-incomplete: ${coldProofFailures.length} owner(s) have unreadable cold evidence (each named on stderr), e.g. ${coldProofFailures[0]}`
      : leaseMissing.includes(common)
        ? `lease-missing: common owner ${common} has no existing writer lease`
        : undefined
  closeOverKeptBorrowers(entries, scan.borrowers, kept)
  if (!apply) for (const [entry, reason] of kept) kept.set(entry, [...copyWork(entry), reason].join("; "))
  const candidates = borrowerOrder(entries, scan.borrowers, kept)
  candidatesForResult = candidates
  for (const [entry, reason] of kept) rows.set(entry, { entry, outcome: "kept", reason })

  if (!apply) {
    for (const entry of candidates) {
      const proof = preliminary.get(entry)
      const evidence = proof?.certificate?.path
      rows.set(entry, {
        entry,
        outcome: "would-retire",
        reason: [
          ...copyWork(entry),
          ownerStop === undefined
            ? "every gate passed against the shared scan; a held re-verify runs at delete time"
            : `every gate passed, but apply would stop first: ${ownerStop}`,
        ].join("; "),
        ...(evidence === undefined ? {} : { evidence }),
      })
    }
    await measurePlannedBytes()
    const stops = [ownerStop, deadlineStop].filter((stop): stop is string => stop !== undefined)
    if (stops.length === 0) await ageRetired()
    return result([], stops.length === 0 ? undefined : stops.join("; "))
  }
  if (ownerStop !== undefined) {
    for (const entry of candidates) rows.set(entry, { entry, outcome: "kept", reason: ownerStop })
    return result([], ownerStop)
  }
  // The held re-verify shares the same deadline: past it every held proof would be unknown, so no lease is taken.
  if (deadlineStop !== undefined) {
    for (const entry of candidates) rows.set(entry, { entry, outcome: "kept", reason: deadlineStop })
    return result([], deadlineStop)
  }
  options.afterScan?.()

  // ---- One lease window: delta first, then held re-verify and delete per entry ------------------
  const windows: BatchWindow[] = []
  const verifiedRemoved: string[] = []
  // Only current pointer reads omit our own verified removals. The verifier and certificate retain the full
  // frozen estate, so this bookkeeping cannot hide drift in the preliminary/held proof facts.
  const currentPointers = (proof: RetentionVerifyResult): ReturnType<typeof pointers> => {
    if (proof.estate === undefined) return pointers(proof)
    return pointers({
      ...proof,
      estate: {
        ...proof.estate,
        registries: proof.estate.registries.filter(
          (registry) => !verifiedRemoved.some((entry) => within(entry, registry)),
        ),
      },
    })
  }
  let next = 0
  const census = (entry: string, proof: RetentionVerifyResult, lenders: ReadonlyMap<string, readonly string[]>) => [
    ...connectedOwnerPaths(entry, passScan, lenders, proof),
    ...(options.censusExtra?.(entry) ?? []),
  ]
  if (candidates.length > 0) {
    const missingLeases = new Set(leaseMissing)
    const leasedOwners = liveOwners.filter((owner) => !missingLeases.has(owner))
    const lendersByBorrower = new Map<string, string[]>()
    for (const { borrower, target } of passScan.borrowers) {
      const lenders = lendersByBorrower.get(borrower)
      if (lenders === undefined) lendersByBorrower.set(borrower, [target])
      else lenders.push(target)
    }
    const commonPath = join(common, "yrd-worktree-mutations", "writer.lock")
    const reportReapedLease = (path: string, detail: string): void => {
      report(`retention: ${detail} (${path})`)
    }
    // #45701 (@cto f2049fe0, c7db9a14): the take count beside each lease this window takes, read before the walk. Each
    // take this window makes must find exactly the count it expects; a count that moved means another writer took that
    // lease after the walk began, so the window deletes nothing. Retention's own takes (a retake after waiting on an
    // owner) move the expectation with them. An entry's own leases, taken later, are covered by its held re-verify.
    const lockDirOf = (owner: string): string => join(owner, "yrd-worktree-mutations")
    const generations = new Map<string, number>()
    for (const owner of new Set([common, ...leasedOwners])) {
      if (owner !== common && lstatSync(owner, { throwIfNoEntry: false }) === undefined) continue
      generations.set(lockDirOf(owner), readWriterGeneration(lockDirOf(owner)))
    }
    let takenBetween: string | undefined
    const sawGeneration = (lockPath: string, found: number): void => {
      const dir = dirname(lockPath)
      const expected = generations.get(dir)
      if (expected === undefined) return
      if (found !== expected) {
        takenBetween ??= `${lockPath} was taken ${String(found - expected)} time(s) by another writer since the walk began`
      }
      generations.set(dir, found + 1)
    }
    // #45701 (@cto f2049fe0): the walk, before the lease. Scoped by reference (#33010): only a changed or new alternates
    // file that names an entry this window still deletes ends the batch; unrelated churn is counted and ignored.
    const walkStarted = monotonic()
    const preDelta = await estateDelta(record, scan, { selected: candidates.slice(next) })
    const walkMs = Math.round(monotonic() - walkStarted)
    await options.afterWalk?.()
    const takeCommonLease = (create: boolean): FlockHandle | null => {
      const lease = acquireFlockWithTimeout(commonPath, DEFAULT_MUTATION_LOCK_WAIT_MS, {
        ...(create ? {} : { create: false }),
        createParent: false,
        noFollow: true,
      })
      if (lease === null) return null
      try {
        sawGeneration(commonPath, bumpWriterGeneration(dirname(commonPath)))
      } catch (error) {
        lease.release()
        throw error
      }
      return lease
    }
    let commonLease = takeCommonLease(false)
    if (commonLease === null) {
      // #33010 (@cto 2026-11-25): a lease whose recorded pid is dead and which no process holds a flock on is reaped
      // by name before the batch gives up, never left to hold every later drain for an hour.
      const reap = reapStaleWriterLease(commonPath)
      if (reap.reaped) {
        reportReapedLease(commonPath, reap.detail)
        commonLease = takeCommonLease(true)
      }
    }
    if (commonLease === null) {
      return result(windows, `lease-held: common lease ${commonPath} is held; nothing more deleted`)
    }
    let heldFrom = monotonic()
    // #35062: the held window builds its own witness index from fresh reads, never the preliminary one, so a ref
    // that moved or an object that went bad after the preliminary pass keeps its entry.
    const heldIndex = new CustodyIndexScope(join(options.artifactDir, "common", "custody-index", "held"))
    const ownerLeases: ReturnType<typeof acquireRemovalWriterLeases>[] = []
    const windowEntries: string[] = []
    let deltaStatus: BatchWindow["delta"] = "unchanged"
    let deltaMs = 0
    let deltaCounts = {
      filesStatted: 0,
      filesRead: 0,
      discoveredStores: 0,
      prunedNames: [] as readonly string[],
      prunedDirs: 0,
      walkedDirs: 0,
      vanishedStores: 0,
    }
    // #33010 (@cto c9e2666a, a6752202): an outside owner whose Git directory is gone now (a yrd-submit candidate
    // worktree, a closed environment) can move no lender, so it is named and left out of the lease set instead of
    // ending the batch on realpath's ENOENT. The common owner stays required. An owner that reappears with a loan into
    // an entry before its delete is caught by that entry's held re-verification, as any new borrower is.
    const vanishedOwners = leasedOwners.filter(
      (owner) => owner !== common && lstatSync(owner, { throwIfNoEntry: false }) === undefined,
    )
    let presentOwners = leasedOwners.filter((owner) => !vanishedOwners.includes(owner))
    const vanishedMidRun: VanishedOwnerSkip[] = []
    // #42533 (@cto f7f9ee21 (a)): an outside owner can vanish AFTER the check above, while the window waits out its
    // held writer lease: the queue holds a repo's lease to remove one of its worktrees, so the lease it releases may
    // be the last thing that Git directory ever does. The retry then met ENOENT on the owner's own path and stopped the
    // whole batch (hab1 2026-12-09: /hh/dev/.git/worktrees/41773/modules/ag, 0 of 16 retired after 27 min). Only an
    // ENOENT on that owner's own path, re-checked once, counts as vanished; the entries tied to it by a scanned alternate
    // are kept and named, and the rest go on. Any other failure still stops the batch.
    const dropVanishedOwner = (error: unknown): boolean => {
      const path = (error as NodeJS.ErrnoException).path
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || typeof path !== "string") return false
      // Owners nest (a worktree's module sits under the common directory): the vanished one is the deepest that holds it.
      const owner = presentOwners
        .filter((candidate) => within(candidate, path))
        .sort((left, right) => right.length - left.length)[0]
      if (owner === undefined || owner === common || !provenAbsent(owner)) return false
      // Tied means what the held proof would lease for the entry: a lender, borrower or custody witness in its census.
      const skipped = candidates.filter((entry) => {
        const proof = preliminary.get(entry)
        if (kept.has(entry) || proof === undefined) return false
        return census(entry, proof, lendersByBorrower).some((tied) => within(owner, tied))
      })
      const reason = `skipped: outside owner ${owner} vanished during the run (${path}); this entry's census ties it to that owner, so it is kept for a fresh scan`
      for (const entry of skipped) kept.set(entry, reason)
      presentOwners = presentOwners.filter((candidate) => candidate !== owner)
      vanishedMidRun.push({ owner, path, entries: skipped })
      report(
        `retention: outside owner ${owner} vanished during the run (${path}); kept ${String(skipped.length)} entr${skipped.length === 1 ? "y" : "ies"} tied to it${skipped.length === 0 ? "" : `: ${skipped.join(", ")}`}; the rest go on`,
      )
      return true
    }
    let stopped: string | undefined
    try {
      // Take the outside owners' leases too: each take's count must match what was read before the walk, so a leased
      // writer that changed an alternate after the walk began ends the window (#45701). Hold the first entry's leases
      // through its deletion too.
      const first = candidates[next] as string
      // #41781: Yrd's queue holds an outside owner's writer lease (its repo, for each worktree removal) for seconds at a
      // time, and one try here stopped every scheduled drain that met it. A held owner lease releases the common lease
      // too, so this side never waits while holding a lock the queue may need; both are retaken after a backoff, up to
      // the wait the common lease gets. Past that, the refusal names the held lease as before.
      const waitStarted = monotonic()
      const waitUntil = waitStarted + (options.leaseWaitMs ?? DEFAULT_MUTATION_LOCK_WAIT_MS)
      let waits = 0
      for (let delay = 250; ; delay = Math.min(delay * 2, 5_000)) {
        try {
          ownerLeases.push(
            acquireRemovalWriterLeases(first, undefined, {
              existingOnly: true,
              additionalGitDirs: presentOwners,
              skip: [commonPath],
              onReapedLease: reportReapedLease,
              onGeneration: sawGeneration,
            }),
          )
          break
        } catch (error) {
          if (dropVanishedOwner(error)) continue
          const message = error instanceof Error ? error.message : String(error)
          const held = /writer lease (\S+) is held;/u.exec(message)
          if (held === null || monotonic() + delay >= waitUntil) throw error
          // The wait can last minutes: say it is waiting, and on what, when it starts rather than only once it ends.
          if (waits === 0) {
            report(
              `retention: owner writer lease ${String(held[1])} is held; waiting up to ${String(Math.round(waitUntil - waitStarted))} ms for it before the window`,
            )
          }
          waits += 1
          options.onLeaseWait?.()
          commonLease?.release()
          commonLease = null
          await sleep(delay)
          commonLease = takeCommonLease(false)
          if (commonLease === null) {
            throw new Error(`common lease ${commonPath} is held after waiting for an owner lease`)
          }
        }
      }
      if (waits > 0) {
        report(
          `retention: waited ${String(Math.round(monotonic() - waitStarted))} ms (${String(waits)} retr${waits === 1 ? "y" : "ies"}) for a held owner writer lease before the window`,
        )
      }
      heldFrom = monotonic()
      const delta = preDelta
      if (delta.status === "unchanged") {
        deltaCounts = {
          filesStatted: delta.filesStatted,
          filesRead: delta.filesRead,
          discoveredStores: delta.discoveredStores,
          prunedNames: delta.prunedNames,
          prunedDirs: delta.prunedDirs,
          walkedDirs: delta.walkedDirs,
          vanishedStores: delta.vanishedStores,
        }
      }
      // #45701 (@cto f2049fe0): with the walk off the lease, the budget is the whole hold again (it was charged from the
      // delta's end while the delta ran under the lease, #42533 1fed80e2). deltaMs is the walk's cost, before the lease.
      const budgetFrom = heldFrom
      deltaMs = walkMs
      if (delta.status === "changed") {
        deltaStatus = "changed"
        stopped = `census-shifted: ${delta.detail}; the batch deleted nothing more`
      } else if (takenBetween !== undefined) {
        stopped = `writer-taken: ${takenBetween}; the window deleted nothing; the next pass walks again`
      } else {
        // Each entry costs about what the last one did; stop before the hold would pass the budget.
        let lastEntryMs = 0
        while (next < candidates.length && monotonic() - budgetFrom + lastEntryMs < budget) {
          const entry = candidates[next] as string
          next += 1
          if (kept.has(entry)) continue
          const entryStarted = monotonic()
          windowEntries.push(entry)
          // The window's first entry also carries every outside owner's lease, once: flock is per open file, so a
          // second acquisition of the same lease in this process would refuse itself.
          if (windowEntries.length > 1) {
            ownerLeases.push(
              acquireRemovalWriterLeases(entry, undefined, {
                existingOnly: true,
                skip: [commonPath],
                onReapedLease: reportReapedLease,
              }),
            )
          }
          const pre = preliminary.get(entry) as RetentionVerifyResult
          // The shared census keeps classifications. Only the current entry keeps a digest and absence proof.
          const entryColdProofs = new Map<string, ColdOwnerProof>()
          for (const owner of census(entry, pre, lendersByBorrower)) {
            const source = coldOwnerSource(owner, root, common)
            if (
              source === undefined ||
              coldClassifications.get(source.path) !== "cold" ||
              entryColdProofs.has(source.path)
            ) {
              continue
            }
            try {
              const reading = readColdOwner(source)
              if (reading === undefined) throw new Error("the recorded worktree is no longer proved absent")
              entryColdProofs.set(source.path, {
                source: source.path,
                digest: hash("sha256", reading.bytes, "hex"),
                absent: reading.absent,
              })
            } catch (error) {
              stopped = `census-shifted: cannot prove cold owner ${owner} from ${source.path}: ${error instanceof Error ? error.message : String(error)}; the batch deleted nothing more`
              break
            }
          }
          if (stopped !== undefined) {
            rows.set(entry, { entry, outcome: "kept", reason: stopped })
            break
          }
          const held = await inspectRetainedEntryInBatch(
            verifyOptions(entry, "held"),
            entryView(scan, entry),
            entries,
            heldIndex,
          )
          const heldGates = gateTimings(held, heldTimings.get(entry))
          heldRows.set(entry, {
            ...(heldGates === undefined ? {} : { gates: heldGates }),
            ...(held.operations === undefined ? {} : { operations: held.operations }),
            ...(held.workload === undefined ? {} : { workload: held.workload }),
          })
          recordWarnings(held, "held")
          const before = proofFacts(pre)
          const after = held.verdict === "candidate" ? proofFacts(held) : undefined
          const heldPointers = after === undefined ? undefined : currentPointers(held)
          const stat = lstatSync(entry)
          if (
            after === undefined ||
            heldPointers === undefined ||
            before.facts !== after.facts ||
            JSON.stringify(currentPointers(pre)) !== JSON.stringify(heldPointers) ||
            held.entryDevIno !== `${stat.dev}:${stat.ino}`
          ) {
            kept.set(
              entry,
              `census-shifted: preliminary and held proofs differ${after === undefined ? `: ${held.reasons.join("; ")}` : ""}`,
            )
            closeOverKeptBorrowers(entries, scan.borrowers, kept)
            for (const [member, reason] of kept) rows.set(member, { entry: member, outcome: "kept", reason })
          } else {
            const revivedCopy = copiedRegistryOwners.find(hasGitStorage)
            const changedOwner =
              revivedCopy === undefined
                ? coldOwnerChanged(entryColdProofs.values())
                : `copied borrower registry holder ${revivedCopy} acquired Git storage`
            if (changedOwner !== undefined) {
              stopped = `census-shifted: ${changedOwner}; the batch deleted nothing more`
              rows.set(entry, { entry, outcome: "kept", reason: stopped })
              break
            }
            let entryBytes: number | undefined
            if (options.byteCap !== undefined) {
              // #44485 (@cto 6fc31882): measured before the delete; the lstat above proved the entry is still here, so
              // an empty answer cannot stand in for a path that was never read.
              const measured = await measureRetainedBytes([entry])
              const cap = options.byteCap
              if (measured.unreadable > 0) {
                stopped = `byte cap ${String(cap.limit)} B: ${entry} could not be measured (${String(measured.unreadable)} unreadable path(s)); rest kept`
                rows.set(entry, { entry, outcome: "kept", reason: stopped })
                break
              }
              if (cap.deletedBytes + deletedHere.bytes + measured.bytes > cap.limit) {
                stopped = `byte cap ${String(cap.limit)} B reached after ${String(cap.deletedStores + deletedHere.stores)} stores (${String(cap.deletedBytes + deletedHere.bytes)} B deleted): deleting ${entry} (${String(measured.bytes)} B) would cross it; rest kept`
                rows.set(entry, { entry, outcome: "kept", reason: stopped })
                break
              }
              entryBytes = measured.bytes
            }
            let phase = "deletion"
            const deleteStarted = monotonic()
            try {
              plainDirectory(entry, stat)
              // Invalidate selection before bulk removal: a kill/partial removal leaves a named manifest-less
              // remainder for the next census, never another automatically selected expired store (@cto d35ae483).
              rmSync(join(entry, "manifest.json"), { force: false })
              rmSync(entry, { recursive: true, force: false })
              if (lstatSync(entry, { throwIfNoEntry: false }) !== undefined) {
                throw new Error(`entry ${entry} is still present after deletion`)
              }
              phase = "pointer cleanup"
              for (const pointer of heldPointers) {
                if (within(entry, pointer.path)) continue
                if (pointer.retained === join(entry, "modules") && pointer.manifest === join(entry, "manifest.json")) {
                  removeRetainedPointer(pointer)
                }
              }
              verifiedRemoved.push(entry)
              if (entryBytes !== undefined) {
                deletedHere.bytes += entryBytes
                deletedHere.stores += 1
              }
            } catch (error) {
              const state = lstatSync(entry, { throwIfNoEntry: false }) === undefined ? "gone" : "partly present"
              rows.set(entry, {
                entry,
                outcome: "failed",
                reason: `${error instanceof Error ? error.message : String(error)}; ${phase} failed; actual entry state: ${state}; no retry`,
                deleteMs: Math.round(monotonic() - deleteStarted),
              })
              stopped = `retirement-partial at ${entry}; the batch deleted nothing more`
              break
            }
            rows.set(entry, {
              entry,
              outcome: "retired",
              reason: ["absence verified", ...copyWork(entry)].join("; "),
              evidence: after.path,
              deleteMs: Math.round(monotonic() - deleteStarted),
              ...(entryBytes === undefined ? {} : { bytes: entryBytes }),
            })
          }
          lastEntryMs = monotonic() - entryStarted
        }
        if (stopped === undefined && next < candidates.length) {
          stopped = `lease budget ${budget}ms exhausted; remaining entries kept; rerun with a fresh estate scan`
        }
      }
    } catch (error) {
      stopped = `retirement stopped: ${error instanceof Error ? error.message : String(error)}; nothing more deleted`
    } finally {
      for (const lease of ownerLeases.reverse()) lease.release()
      commonLease?.release()
    }
    windows.push({
      entries: windowEntries,
      delta: deltaStatus,
      deltaMs,
      holdMs: Math.round(monotonic() - heldFrom),
      ...deltaCounts,
      openingScanAt,
      vanishedOwners,
      vanishedMidRun,
    })
    for (const { entries: skipped } of vanishedMidRun) {
      for (const entry of skipped) {
        if (!rows.has(entry)) rows.set(entry, { entry, outcome: "kept", reason: kept.get(entry) as string })
      }
    }
    if (stopped !== undefined) {
      for (const entry of candidates.slice(next)) {
        if (!rows.has(entry)) rows.set(entry, { entry, outcome: "kept", reason: stopped })
      }
      return result(windows, stopped)
    }
  }
  await measurePlannedBytes()
  await ageRetired()
  return result(windows)
}
