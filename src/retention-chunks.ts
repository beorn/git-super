/**
 * CHUNKED retirement (#34127, @cto 2026-11-24 chunk ruling).
 *
 * The invariant is stated once, in the header of `retention-batch.ts` (no entry is deleted on a stale or unknown
 * proof; the time budget governs new work only). This driver changes WHEN the run stops, never what a delete may rest
 * on: every delete here still goes through the batch's lease-held re-verification.
 *
 * Two consequences shape this driver, and both come from the live estate rather than from theory:
 *
 * 1. **Chunks, not one pass then one apply.** The single batch proves every selected entry, then opens one delete
 *    window. On 2026-11-24 the nightly census selected 1000 entries, spent its whole shared budget proving them (993
 *    kept, 7 proved), and then discarded the 7 because the deadline had passed before the window opened. Here a chunk is
 *    proved and then retired in the same call, so a deadline that ends the run ends it with real retirements behind it.
 * 2. **A rotating start.** The kept head of the census is what eats the budget (772 of last night's 1000 entries spent
 *    it in gate 4 and were kept). A run that always begins at the same head starves the tail forever. Each run records
 *    the entry it stopped at in the cursor file, and the next run begins after it and wraps, so every entry is examined
 *    within as many nights as the estate has chunks.
 *
 * Report proofs share their discovery scan, which authorizes no deletion. An apply run makes no report pass (#43136,
 * @cto d95b3916), and its ONE unpruned opening estate scan is shared by every chunk (#43140, @cto cdf0aac0): that scan
 * is the run's only witness for the pruned build-output class, which the lease-held delta never revisits. Between chunks
 * the unlimited-depth delta is the fresh authority for everything else, and the held re-verification re-reads each entry
 * before its delete.
 */
import { randomUUID } from "node:crypto"
import { readFileSync, renameSync, writeFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import {
  retireRetainedBatch,
  type BatchRow,
  type RetentionBatchOptions,
  type RetentionBatchResult,
} from "./retention-batch.ts"
import {
  BATCH_ESTATE_BOUNDS,
  forgetRetiredEstatePaths,
  forgetRetiredEstateRecord,
  newEstateWalkRecord,
  projectEstateRemoval,
  scanEstate,
  type EstateScan,
} from "./retention-estate.ts"

export type RetentionChunkOptions = RetentionBatchOptions &
  Readonly<{
    /** Entries proved-and-retired per call. Default 50: small enough that one chunk's proofs fit a share of the budget. */
    chunkSize?: number
    /** Total time across discovery and proof in every chunk. Absent means unbounded. */
    deadlineMs?: number
    /**
     * The rotating start. One JSON object, `{ "lastExamined": "<entry path>" }`, rewritten atomically after each chunk.
     * Default `<artifactDir>/cursor.json`. Absent file means the estate has not been swept by chunks yet and the run
     * starts at the first entry.
     */
    cursorFile?: string
    /** Test seam: the clock the deadline is measured on. Production uses the process monotonic clock. */
    monotonic?: () => number
    /** Test seam: runs after each chunk's cursor is written, as time passing or a writer acting between chunks would. */
    afterChunk?: (chunk: RetentionBatchResult) => void
  }>

export type RetentionChunkResult = Readonly<{
  /** `complete` examined every entry; `partial` stopped at the deadline with a named remainder. */
  outcome: "complete" | "partial"
  retired: number
  /** Proved ready to retire by a preliminary pass but not retired before the run stopped. */
  provedButUnreached: number
  examined: number
  total: number
  /** The entry the next run begins after, or null when the run examined the whole estate. */
  nextCursor: string | null
  chunks: readonly RetentionBatchResult[]
  rows: readonly BatchRow[]
  /** Set on a time stop, naming what the next run will do; never a failure on its own. */
  stopped?: string
  /**
   * #33010 (@cto a6752202): recorded stores outside the selection that vanished, and outside owners whose Git directory
   * was gone at the lease, summed over every window of every chunk: counted churn, never a stop.
   */
  vanishedStores: number
  vanishedOwners: number
  /**
   * #42533 (@cto f7f9ee21): entries kept because an outside owner tied to them vanished during a window, summed over
   * every chunk. Any skip makes the run partial, never complete.
   */
  skippedVanished: number
  /** #44485: bytes deleted, measured before each delete, summed over chunks; present only on a byte-capped run. */
  bytesDeleted?: number
  /** Every chunk's own byte figures summed, so a caller reads one total for the run. */
  bytesPlanned: number
  bytesEvidence: number
  bytesSharedLinked?: number
  bytesUnreadable?: number
  /** #34127: the `.retired/<date>` verdicts, from the first chunk, which alone ages; absent when no age limit was set. */
  retiredAged?: RetentionBatchResult["retiredAged"]
  /**
   * #41781 (@cto 27f7d9a5): the shared estate scan against the run's budget. `warning` names a scan that used more than
   * half of it, so the estate's growth shows before it starves every proof again. Absent when no chunk ran.
   */
  estateScan?: EstateScanBudget
  /**
   * #43136 (@cto e9b97e3e): where the run's time went, summed over its chunks. `scanMs` is the estate scans, `proofMs`
   * the rest of each chunk (gates, leases, held re-verify, deletes). The caller adds its own stages (yrd: the rank walk).
   */
  stages?: Readonly<{ chunks: number; scanMs: number; proofMs: number }>
}>

export type EstateScanBudget = Readonly<{ ms: number; alternatesFiles: number; budgetMs?: number; warning?: string }>

/** The first chunk's scan is the run's shared scan; later chunks project it. */
export function estateScanBudget(scan: RetentionBatchResult["scan"], budgetMs: number | undefined): EstateScanBudget {
  const used = { ms: scan.ms, alternatesFiles: scan.alternatesFiles }
  if (budgetMs === undefined) return used
  const over = scan.ms * 2 > budgetMs
  return {
    ...used,
    budgetMs,
    ...(over
      ? {
          warning: `estate scan used ${String(Math.round(scan.ms / 1000))} of ${String(Math.round(budgetMs / 1000))} s (${String(scan.alternatesFiles)} alternates files), more than half the batch budget`,
        }
      : {}),
  }
}

const DEFAULT_CHUNK_SIZE = 50
/** One chunk is never given less than this: below it no proof can finish and the run would spin without progress. */
const MIN_CHUNK_MS = 30_000

type Cursor = Readonly<{ lastExamined: string }>

function readCursor(file: string): Cursor | undefined {
  let text: string
  try {
    text = readFileSync(file, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
  const parsed: unknown = JSON.parse(text)
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    typeof (parsed as { lastExamined?: unknown }).lastExamined !== "string"
  ) {
    throw new Error(`retention cursor ${file} is unreadable: it must hold { "lastExamined": "<entry>" }`)
  }
  return { lastExamined: (parsed as Cursor).lastExamined }
}

function writeCursor(file: string, cursor: Cursor): void {
  mkdirSync(dirname(file), { recursive: true })
  const staged = join(dirname(file), `.cursor-${randomUUID()}.json`)
  const body = `${JSON.stringify(cursor)}\n`
  writeFileSync(staged, body, { encoding: "utf8", mode: 0o600 })
  const readback = readFileSync(staged, "utf8")
  if (readback !== body) throw new Error(`retention cursor ${staged} differs on readback`)
  renameSync(staged, file)
  if (readFileSync(file, "utf8") !== body) throw new Error(`retention cursor ${file} differs on readback after rename`)
}

/** The run's own order, rotated so it begins after the cursor's entry and wraps at the end. */
function rotate(entries: readonly string[], cursor: Cursor | undefined): readonly string[] {
  if (cursor === undefined || entries.length === 0) return entries
  const at = entries.indexOf(cursor.lastExamined)
  // A cursor naming an entry that is gone (retired or reclassified) is not a failure: the run begins at the head.
  if (at < 0) return entries
  return [...entries.slice(at + 1), ...entries.slice(0, at + 1)]
}

export async function retireRetainedBatchInChunks(options: RetentionChunkOptions): Promise<RetentionChunkResult> {
  const monotonic = options.monotonic ?? (() => performance.now())
  const started = monotonic()
  const deadline = options.deadlineMs === undefined ? undefined : started + options.deadlineMs
  const remaining = (): number =>
    deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadline - monotonic())
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? DEFAULT_CHUNK_SIZE))
  const cursorFile = options.cursorFile ?? join(options.artifactDir, "cursor.json")
  // #44485 (@cto 9463d1c2): a quick-only run keeps the caller's seeded order; rotating it by the walk's cursor would
  // put the same stores at the head every night.
  const ordered = options.quickOnly === true ? options.entries : rotate(options.entries, readCursor(cursorFile))
  // #43140: one walk record for the whole run, so each chunk's unlimited-depth delta compares against the same known
  // estate instead of rediscovering every store.
  const estateRecord = newEstateWalkRecord()
  let reportScan: EstateScan | undefined
  let reportScanAt: string | undefined
  const readReportEstate: typeof scanEstate = async (roots, entries, bounds, clock, record) => {
    if (reportScan === undefined) {
      reportScanAt = new Date((clock ?? Date.now)()).toISOString()
      reportScan = await scanEstate(roots, ordered, bounds, clock, record)
    }
    const view = projectEstateRemoval(reportScan, entries)
    const census = view.detail === reportScan.detail ? "" : `; run census: ${reportScan.detail}`
    return { ...view, detail: `shared report scan at ${String(reportScanAt)}: ${view.detail}${census}` }
  }
  // #43140 (@cto cdf0aac0): under --apply the ONE unpruned opening scan covers the pruned-name class for the whole run.
  // Every chunk reuses it, projected to that chunk's removal set; a store born under node_modules after it is the
  // Assumed blind spot the ruling accepted, and the node_modules case in the chunks test proves the pre-apply one.
  let openingScan: EstateScan | undefined
  let openingScanAt: string | undefined
  const readOpeningEstate: typeof scanEstate = async (roots, entries, bounds, clock, record) => {
    if (openingScan === undefined) {
      openingScanAt = new Date((clock ?? Date.now)()).toISOString()
      openingScan = await scanEstate(roots, ordered, bounds, clock, record)
    }
    const view = projectEstateRemoval(openingScan, entries)
    const census = view.detail === openingScan.detail ? "" : `; run census: ${openingScan.detail}`
    return { ...view, detail: `opening estate scan at ${String(openingScanAt)}: ${view.detail}${census}` }
  }

  const chunks: RetentionBatchResult[] = []
  const rows: BatchRow[] = []
  let retired = 0
  let proved = 0
  let examined = 0
  let nextCursor: string | null = null
  let stopped: string | undefined
  let bytesPlanned = 0
  let bytesEvidence = 0
  let bytesSharedLinked = 0
  let bytesUnreadable = 0
  let bytesDeleted = 0
  let at = 0
  let scanMs = 0
  let proofMs = 0
  let shiftedUnresolved: string | undefined
  while (at < ordered.length) {
    const left = remaining()
    if (left <= 0) {
      stopped = `deadline: ${String(ordered.length - at)} of ${String(ordered.length)} entries not examined; the next run starts after ${String(ordered[Math.min(at, ordered.length - 1)] as string)}`
      break
    }
    const slice = ordered.slice(at, at + chunkSize)
    const chunksLeft = Math.max(1, Math.ceil((ordered.length - at) / chunkSize))
    // #34127: only the first chunk ages `.retired`, so one run ages once and reports one row per directory.
    const { retiredMaxAgeMs, ...perChunk } = options
    const scanBounds = options.scanBounds ?? BATCH_ESTATE_BOUNDS
    const batch = {
      ...perChunk,
      ...(chunks.length === 0 && retiredMaxAgeMs !== undefined ? { retiredMaxAgeMs } : {}),
      entries: slice,
      // #42533 (@cto c9569057 condition 1): no entry of this run witnesses another, whichever chunk it falls in.
      witnessExclusion: ordered,
      estateRecord,
      // #44485 (@cto 6fc31882): the cap spans the run; each chunk learns what earlier chunks deleted.
      ...(options.byteCap === undefined
        ? {}
        : {
            byteCap: {
              limit: options.byteCap.limit,
              deletedBytes: options.byteCap.deletedBytes + bytesDeleted,
              deletedStores: options.byteCap.deletedStores + retired,
            },
          }),
    }
    const remainingScanBounds = () => ({ ...scanBounds, scanMs: Math.min(remaining(), scanBounds.scanMs) })
    const proofBudgetAfterScan = (scanFinishedAt: number): number => {
      const proofTimeLeft = deadline === undefined ? Number.POSITIVE_INFINITY : Math.max(0, deadline - scanFinishedAt)
      // #44485: a quick-only chunk takes what is left. Its entries cost seconds each and are already in random order, so
      // an even share per chunk would only stop each chunk after its first few stores.
      if (options.quickOnly === true) return proofTimeLeft
      return Math.min(proofTimeLeft, Math.max(MIN_CHUNK_MS, Math.floor(proofTimeLeft / chunksLeft)))
    }
    const apply = () =>
      retireRetainedBatch(
        { ...batch, scanBounds: remainingScanBounds(), openingEstateScanAt: () => openingScanAt },
        proofBudgetAfterScan,
        readOpeningEstate,
      )
    let chunk: RetentionBatchResult
    const chunkStarted = monotonic()
    // #43136 (@cto d95b3916): under --apply a report pass first was a second full estate scan that proved nothing
    // (12-09: 1,419 s of a 1,433 s batch). #43140 (@cto cdf0aac0): the one unpruned opening scan is the run's proof for
    // the pruned class, and the unlimited-depth delta re-checks the rest under every chunk's lease, so no chunk rescans.
    if (options.apply === true) {
      chunk = await apply()
    } else {
      const report = await retireRetainedBatch(
        {
          ...batch,
          apply: false,
          artifactDir: options.artifactDir,
          scanBounds: remainingScanBounds(),
          openingEstateScanAt: () => reportScanAt,
        },
        proofBudgetAfterScan,
        readReportEstate,
      )
      chunk = report
    }
    const retiredPaths = chunk.rows.filter((row) => row.outcome === "retired").map((row) => row.entry)
    for (const aged of chunk.retiredAged ?? []) {
      if (aged.outcome === "retired") retiredPaths.push(aged.path)
    }
    if (reportScan !== undefined && retiredPaths.length > 0) {
      reportScan = forgetRetiredEstatePaths(reportScan, retiredPaths)
    }
    if (openingScan !== undefined && retiredPaths.length > 0) {
      openingScan = forgetRetiredEstatePaths(openingScan, retiredPaths)
    }
    if (retiredPaths.length > 0) forgetRetiredEstateRecord(estateRecord, retiredPaths)
    chunks.push(chunk)
    scanMs += chunk.scan.ms
    proofMs += Math.max(0, Math.round(monotonic() - chunkStarted) - chunk.scan.ms)
    rows.push(...chunk.rows)
    examined += chunk.rows.length
    retired += chunk.rows.filter((row) => row.outcome === "retired").length
    proved += chunk.candidates?.length ?? 0
    bytesPlanned += chunk.bytesPlanned ?? 0
    bytesEvidence += chunk.bytesEvidence ?? 0
    bytesSharedLinked += chunk.bytesSharedLinked ?? 0
    bytesUnreadable += chunk.bytesUnreadable ?? 0
    bytesDeleted += chunk.bytesDeleted ?? 0
    at += slice.length
    const last = slice[slice.length - 1] as string
    nextCursor = at < ordered.length ? last : null
    // #44485: the cursor is the walk pass's rotation; a quick-only run neither reads nor moves it.
    if (options.quickOnly !== true) writeCursor(cursorFile, { lastExamined: last })
    options.afterChunk?.(chunk)
    if (chunk.stoppedKind === "shifted") {
      // #43140 (@cto cdf0aac0): the delta already kept every entry this chunk would have deleted, and there is no
      // re-proof — the run's one opening scan cannot see a borrower that appeared after it. The shift stays named, the
      // run moves on to the next chunk, and the run is partial.
      shiftedUnresolved = chunk.stopped
      continue
    }
    // A condition stop ends the run: a held lease or a partial retirement is not something to keep sweeping past.
    if (chunk.stoppedKind === "stop") {
      stopped = chunk.stopped
      break
    }
    if (chunk.stoppedKind === "deadline" || chunk.stoppedKind === "budget" || chunk.stoppedKind === "taken") {
      stopped = chunk.stopped
      // The chunk ended at its own share of the budget; the next one starts fresh only if time is left, which the loop
      // head decides. This record names the stop for the report either way.
      continue
    }
  }
  if (stopped === undefined && at >= ordered.length) nextCursor = null
  // A shift a re-proof could not clear leaves its entries kept and named: the run is partial, never complete, but it is
  // not a hard stop, because every other chunk still ran on its own fresh proof.
  if (stopped === undefined && shiftedUnresolved !== undefined) stopped = shiftedUnresolved
  const windows = chunks.flatMap((chunk) => chunk.windows)
  const skippedVanished = windows.reduce(
    (sum, window) => sum + window.vanishedMidRun.reduce((count, skip) => count + skip.entries.length, 0),
    0,
  )
  return {
    outcome: at >= ordered.length && stopped === undefined && skippedVanished === 0 ? "complete" : "partial",
    retired,
    provedButUnreached: Math.max(0, proved - retired),
    examined,
    total: ordered.length,
    nextCursor,
    chunks,
    rows,
    vanishedStores: windows.reduce((sum, window) => sum + window.vanishedStores, 0),
    vanishedOwners: windows.reduce((sum, window) => sum + window.vanishedOwners.length, 0),
    skippedVanished,
    bytesPlanned,
    bytesEvidence,
    ...(options.byteCap === undefined ? {} : { bytesDeleted }),
    ...(bytesSharedLinked === 0 ? {} : { bytesSharedLinked }),
    ...(bytesUnreadable === 0 ? {} : { bytesUnreadable }),
    ...(stopped === undefined ? {} : { stopped }),
    ...(chunks[0]?.retiredAged === undefined ? {} : { retiredAged: chunks[0].retiredAged }),
    ...(chunks[0] === undefined ? {} : { estateScan: estateScanBudget(chunks[0].scan, options.deadlineMs) }),
    stages: { chunks: chunks.length, scanMs, proofMs },
  }
}
