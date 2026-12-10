/**
 * @failure Chunked retained retirement (#34127, @cto 2026-11-24 chunk ruling) loses the run's real work or stops being
 *   fail-closed: a deadline that arrives mid-sweep discards the entries already proved (the 2026-11-24 nightly firing
 *   discarded 7 of 7), a later run always restarts at the same kept head so the tail is never examined, a proof that
 *   moved before its lease is deleted anyway, or a partial run reads as a failure.
 * @level l2 (real git-super retained entries written by `worktree remove --retain`)
 * @consumer the nightly host-store-cleanup retained arm through yrd's `env retained`
 * @testonly a fake monotonic clock and the afterChunk seam, so "the deadline arrives between two chunks" is a fact of
 *   the test rather than a race; no production path reads either.
 * @reach fs-walk <fixture-only: estate scans visit mkdtempSync(tmpdir()) Git repositories>
 */
import { execFileSync } from "node:child_process"
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { tryAcquireFlock } from "@bearly/flock"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/cli.ts"
import { retireRetainedBatchInChunks, type RetentionChunkOptions } from "../src/retention-chunks.ts"
import { retireRetainedBatch } from "../src/retention-batch.ts"
import { scanEstate } from "../src/retention-estate.ts"
import { retainRoot } from "./fixture.ts"

vi.mock("../src/retention-batch.ts", async (importOriginal) => {
  const batch = await importOriginal<typeof import("../src/retention-batch.ts")>()
  return { ...batch, retireRetainedBatch: vi.fn(batch.retireRetainedBatch) }
})

vi.mock("../src/retention-estate.ts", async (importOriginal) => {
  const estate = await importOriginal<typeof import("../src/retention-estate.ts")>()
  return { ...estate, scanEstate: vi.fn(estate.scanEstate) }
})

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  GIT_CONFIG_NOSYSTEM: "1",
}

function git(repo: string, args: readonly string[]): string {
  return execFileSync("git", ["-C", repo, ...args], { env: environment, encoding: "utf8" }).trim()
}

const sink = (): { write(value: string): void } => ({ write: () => undefined })

let fixtureRoot: string
let root: string
let pristine: string
let common: string
let eligible: Date

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-retention-chunks-"))
  const dependency = join(fixtureRoot, "dependency")
  const product = join(fixtureRoot, "product")
  mkdirSync(dependency, { recursive: true })
  git(dependency, ["init", "-q", "-b", "main"])
  writeFileSync(join(dependency, "dep.ts"), "export const dep = 1\n")
  git(dependency, ["add", "dep.ts"])
  git(dependency, ["commit", "-q", "-m", "dep"])
  mkdirSync(product, { recursive: true })
  git(product, ["init", "-q", "-b", "main"])
  git(product, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep"])
  git(product, ["commit", "-q", "-m", "add vendor/dep"])
  common = join(product, ".git")
  root = retainRoot(fixtureRoot)
  for (const name of ["one", "two", "three"]) {
    const worktree = join(fixtureRoot, name)
    expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], sink(), sink())).toBe(0)
    expect(
      await runCli(["--repo", product, "--json", "worktree", "remove", worktree, "--retain", root], sink(), sink()),
    ).toBe(0)
  }
  expect(readdirSync(root)).toHaveLength(3)
  let latest = 0
  for (const name of readdirSync(root)) {
    const manifest = JSON.parse(readFileSync(join(root, name, "manifest.json"), "utf8")) as { retainUntil: string }
    latest = Math.max(latest, Date.parse(manifest.retainUntil))
  }
  eligible = new Date(latest + 1000)
  for (const objects of (await scanEstate([fixtureRoot], [])).objectDirs) {
    if (objects.startsWith(`${root}/`)) continue
    const lock = join(dirname(objects), "yrd-worktree-mutations", "writer.lock")
    if (existsSync(lock)) continue
    using lease = tryAcquireFlock(lock)
    expect(lease?.held).toBe(true)
  }
  pristine = join(fixtureRoot, "pristine")
  cpSync(root, pristine, { recursive: true })
}, 180_000)

afterAll(() => {
  rmSync(fixtureRoot, { recursive: true, force: true })
})

beforeEach(() => {
  rmSync(root, { recursive: true, force: true })
  cpSync(pristine, root, { recursive: true })
  rmSync(join(fixtureRoot, "artifacts"), { recursive: true, force: true })
  // raw-delete-allow: the .retired fixtures this file creates under its own mkdtemp fixture root.
  rmSync(join(fixtureRoot, ".retired"), { recursive: true, force: true })
})

function options(extra: Partial<RetentionChunkOptions> = {}): RetentionChunkOptions {
  return {
    entries: readdirSync(root)
      .sort()
      .map((name) => join(root, name)),
    root,
    common,
    namespaceRoots: [fixtureRoot],
    artifactDir: join(fixtureRoot, "artifacts"),
    allowTemporaryArtifactDir: true,
    clock: eligible,
    remoteRedundancy: false,
    apply: true,
    chunkSize: 1,
    ...extra,
  }
}

describe("chunked retained retirement (#34127)", () => {
  it("retires chunk by chunk and finishes on the whole estate, with no remainder", async () => {
    const result = await retireRetainedBatchInChunks(options())
    expect(result.outcome).toBe("complete")
    expect(result.retired).toBe(3)
    expect(result.examined).toBe(3)
    expect(result.total).toBe(3)
    expect(result.nextCursor).toBeNull()
    expect(result.chunks).toHaveLength(3)
    expect(readdirSync(root)).toHaveLength(0)
  }, 120_000)

  // #34127 (@cto b682a7ed): one run ages `.retired` once. Every chunk is a separate batch, so only the first is given the
  // age limit; the run reports that chunk's verdicts, one row per directory.
  it("ages .retired in the first chunk only and reports its rows once", async () => {
    const old = eligible.getTime() - 8 * 24 * 60 * 60 * 1000
    const aged = join(fixtureRoot, ".retired", new Date(old).toISOString().slice(0, 10))
    mkdirSync(join(aged, "logs"), { recursive: true })
    utimesSync(aged, new Date(old), new Date(old))
    const result = await retireRetainedBatchInChunks(options({ retiredMaxAgeMs: 7 * 24 * 60 * 60 * 1000 }))
    expect(result.chunks).toHaveLength(3)
    expect(result.retiredAged).toEqual([expect.objectContaining({ path: aged, outcome: "retired" })])
    expect(result.chunks.slice(1).map((chunk) => chunk.retiredAged)).toEqual([undefined, undefined])
    expect(existsSync(aged)).toBe(false)
  }, 120_000)

  it("a deadline between two chunks keeps what it already retired and names the rest", async () => {
    const clock = { now: 0 }
    const cursorFile = join(fixtureRoot, "cursor.json")
    const result = await retireRetainedBatchInChunks(
      options({
        monotonic: () => clock.now,
        // The run may spend 40 s in total; the first chunk uses little, and the clock jumps between chunks.
        deadlineMs: 40_000,
        cursorFile,
        afterChunk: () => {
          clock.now += 10_000_000
        },
      }),
    )
    expect(result.outcome).toBe("partial")
    // The deadline arrives after the first chunk, and that retirement stands: this is the whole point of the ruling.
    expect(result.retired).toBe(1)
    expect(result.chunks).toHaveLength(1)
    expect(result.rows.filter((row) => row.outcome === "retired")).toHaveLength(1)
    expect(result.stopped).toMatch(/^deadline: 2 of 3 entries not examined/u)
    expect(result.nextCursor).not.toBeNull()
    expect(readdirSync(root)).toHaveLength(2)
    const cursor = JSON.parse(readFileSync(cursorFile, "utf8")) as { lastExamined: string }
    expect(result.nextCursor).toBe(cursor.lastExamined)
  }, 120_000)

  it("charges slow discovery once so later report chunks still have a proof slice", async () => {
    const clock = { now: 0 }
    const estate = await vi.importActual<typeof import("../src/retention-estate.ts")>("../src/retention-estate.ts")
    vi.mocked(scanEstate).mockImplementation(async (...args) => {
      const snapshot = await estate.scanEstate(...args)
      clock.now += 40_000
      return snapshot
    })
    try {
      const result = await retireRetainedBatchInChunks(
        options({ apply: false, deadlineMs: 55_000, monotonic: () => clock.now }),
      )
      expect(result.rows.map((row) => row.outcome)).toEqual(["would-retire", "would-retire", "would-retire"])
      expect(result.chunks[0]?.preliminaryEntryTimings?.[result.rows[0]?.entry ?? ""]?.sliceMs).toBe(15_000)
      // #41781 (@cto 27f7d9a5): a scan past half the budget is named, with its files, before it starves the proofs.
      expect(result.estateScan).toMatchObject({ ms: 40_000, budgetMs: 55_000 })
      expect(result.estateScan?.warning).toMatch(
        /^estate scan used 40 of 55 s \(\d+ alternates files\), more than half the batch budget$/,
      )
    } finally {
      vi.mocked(scanEstate).mockImplementation(estate.scanEstate)
    }
  })

  it("a scan inside half the budget reports its share and warns of nothing (#41781)", async () => {
    const clock = { now: 0 }
    const estate = await vi.importActual<typeof import("../src/retention-estate.ts")>("../src/retention-estate.ts")
    vi.mocked(scanEstate).mockImplementation(async (...args) => {
      const snapshot = await estate.scanEstate(...args)
      clock.now += 20_000
      return snapshot
    })
    try {
      const result = await retireRetainedBatchInChunks(
        options({ apply: false, deadlineMs: 55_000, monotonic: () => clock.now }),
      )
      expect(result.estateScan).toMatchObject({ ms: 20_000, budgetMs: 55_000 })
      expect(result.estateScan?.warning).toBeUndefined()
    } finally {
      vi.mocked(scanEstate).mockImplementation(estate.scanEstate)
    }
  })

  /**
   * @failure #43136: on 2026-12-09 an apply run spent 1,419 s of its 1,433 s batch on a report pass's estate scan, then
   *   gave the fresh apply scan the 95 s left; it stopped, and 0 of 13,113 eligible stores retired. The report scan
   *   authorizes nothing under --apply (only the fresh scan does), so it is dropped there; @cto d95b3916.
   */
  /**
   * @failure #43140 (@cto cdf0aac0): an apply run rescanned the whole estate for EVERY chunk (the lease-held delta found
   *   a new borrower only to depth 4, so a scan could not be carried between chunks). One unpruned opening scan now
   *   covers the run, and the unlimited-depth delta is the fresh authority between chunks.
   */
  it("an apply run makes no report pass, scans once for the whole run, and reports scan and proof time (#43136)", async () => {
    const config = options()
    vi.mocked(retireRetainedBatch).mockClear()
    vi.mocked(scanEstate).mockClear()
    const result = await retireRetainedBatchInChunks(config)
    expect(result.retired).toBe(3)
    expect(vi.mocked(retireRetainedBatch).mock.calls.map(([batch]) => batch.apply)).toEqual([true, true, true])
    // One opening scan over every entry this run may retire; each chunk is proved against its projection.
    expect(vi.mocked(scanEstate).mock.calls.map(([, entries]) => entries)).toEqual([config.entries])
    const scanMs = result.chunks.reduce((sum, chunk) => sum + chunk.scan.ms, 0)
    expect(result.stages).toEqual({ chunks: 3, scanMs, proofMs: expect.any(Number) })
    expect(result.stages?.proofMs).toBeGreaterThan(0)
  }, 120_000)

  it("keeps a lender whose borrower appeared between chunks, on the delta's word with no second scan", async () => {
    const config = options()
    const [first, lateLender] = config.entries as [string, string, string]
    const outside = join(fixtureRoot, "between-chunk-borrowers")
    const late = join(outside, "one", "two", "three", "four", "five", "objects")
    vi.mocked(scanEstate).mockClear()
    try {
      const result = await retireRetainedBatchInChunks({
        ...config,
        afterChunk: (chunk) => {
          if (!chunk.rows.some((row) => row.entry === first && row.outcome === "retired")) return
          mkdirSync(join(late, "info"), { recursive: true })
          writeFileSync(
            join(late, "info", "alternates"),
            join(lateLender, "modules", "vendor", "dep", "objects") + "\n",
          )
        },
      })
      // #43140: the delta reaches the borrower at depth 5 under its own unlimited walk. It names `lateLender`, which is
      // kept, and the shift ends that chunk; no chunk rescans the estate for it.
      const lateRow = result.rows.find((row) => row.entry === lateLender)
      expect(lateRow?.outcome).toBe("kept")
      expect(lateRow?.reason).toContain(late)
      expect(existsSync(join(lateLender, "manifest.json"))).toBe(true)
      expect(result.rows.find((row) => row.entry === first)?.outcome).toBe("retired")
      expect(result.outcome).toBe("partial")
      expect(vi.mocked(scanEstate).mock.calls.map(([, entries]) => entries)).toEqual([config.entries])
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  }, 120_000)

  // #42533 (@cto c9569057 condition 1): an entry retired in a later chunk must never vouch for one an earlier chunk
  // deletes, so every chunk, the report and the apply alike, excludes the whole run's entries from its witnesses.
  it("hands every chunk the whole run's entries as stores that may not witness", async () => {
    const config = options({ apply: false, chunkSize: 1 })
    vi.mocked(retireRetainedBatch).mockClear()
    const result = await retireRetainedBatchInChunks(config)
    expect(result.examined).toBe(3)
    const calls = vi.mocked(retireRetainedBatch).mock.calls
    expect(calls.map(([batch]) => batch.entries)).toEqual(config.entries.map((entry) => [entry]))
    for (const [batch] of calls) expect(batch.witnessExclusion).toEqual(config.entries)
  }, 120_000)

  /**
   * @failure #43140 (@cto cdf0aac0) acceptance, second case: the delta prunes node_modules at every depth, so a borrower
   *   there is invisible to it. One made BEFORE the run must still be caught — by the run's one unpruned opening scan.
   */
  it("keeps a lender borrowed from under node_modules before the apply, on the opening scan", async () => {
    const config = options()
    const borrowed = config.entries[0] as string
    const outside = join(fixtureRoot, "node-modules-borrower")
    const store = join(outside, "node_modules", "static-vendor", "objects")
    mkdirSync(join(store, "info"), { recursive: true })
    writeFileSync(join(store, "info", "alternates"), join(borrowed, "modules", "vendor", "dep", "objects") + "\n")
    vi.mocked(scanEstate).mockClear()
    try {
      const result = await retireRetainedBatchInChunks(config)
      const row = result.rows.find((candidate) => candidate.entry === borrowed)
      expect(
        row?.outcome,
        JSON.stringify(result.rows.map((candidate) => [basename(candidate.entry), candidate.outcome])),
      ).toBe("kept")
      expect(row?.reason).toContain("static-vendor")
      expect(existsSync(join(borrowed, "manifest.json"))).toBe(true)
      expect(result.retired).toBe(2)
      // The opening scan is the only scan; the window proof names the class its delta did not inspect and the scan that covers it.
      expect(vi.mocked(scanEstate).mock.calls.map(([, entries]) => entries)).toEqual([config.entries])
      const window = result.chunks
        .flatMap((chunk) => chunk.windows)
        .find((candidate) => candidate.prunedNames.includes("node_modules"))
      expect(window?.openingScanAt).toMatch(/^\d{4}-\d{2}-\d{2}T/u)
    } finally {
      rmSync(outside, { recursive: true, force: true })
    }
  }, 120_000)

  it("the next run begins after the cursor and wraps, so a kept head cannot starve the tail", async () => {
    const cursorFile = join(fixtureRoot, "cursor.json")
    const head = readdirSync(root)
      .sort()
      .map((name) => join(root, name))
    // The cursor left by a run that stopped at the first entry: the next run must begin at the second and wrap.
    writeFileSync(cursorFile, JSON.stringify({ lastExamined: head[0] }) + "\n")
    const next = await retireRetainedBatchInChunks(options({ apply: false, chunkSize: 1, cursorFile }))
    expect(next.rows.map((row) => row.entry)).toEqual([head[1], head[2], head[0]])
    expect(next.outcome).toBe("complete")
    expect(next.nextCursor).toBeNull()
    expect(readdirSync(root), "a dry run deletes nothing").toHaveLength(3)
  }, 120_000)

  /**
   * @failure #33010 (@cto c9e2666a): one census shift ended every remaining chunk, so on a host where yrd-submit
   *          worktrees come and go all night a run retired 0.
   * @failure #43140 (@cto cdf0aac0): with one opening scan there is no fresh re-proof. A shift keeps its chunk, names
   *          it, and the run moves on to the next chunk, so one mid-run borrower cannot end the whole run.
   */
  it("a census shift keeps its chunk and the run moves on without a rescan", async () => {
    const [first] = readdirSync(root).sort() as [string]
    const result = await retireRetainedBatchInChunks(
      options({
        chunkSize: 2,
        // A writer with no lease opens a borrower of a SELECTED entry between the scan and the held window, which
        // the reference-scoped delta must catch (#33010 @cto 2026-11-25: a new store borrowing nothing selected is
        // churn, and this one borrows an entry this chunk deletes).
        afterScan: () => {
          const alternates = join(fixtureRoot, "revived-owner", "objects", "info", "alternates")
          if (existsSync(alternates)) return
          mkdirSync(dirname(alternates), { recursive: true })
          writeFileSync(alternates, `${join(root, first, "modules", "vendor", "dep", "objects")}\n`)
        },
      }),
    )
    expect(result.chunks[0]?.stoppedKind, JSON.stringify(result.chunks.map((chunk) => chunk.stopped))).toBe("shifted")
    // The shift keeps the borrowed entry and its chunk-mate; the next chunk retires the third on its own delta.
    expect(result.rows.find((row) => row.entry === join(root, first))?.outcome, JSON.stringify(result.rows)).toBe(
      "kept",
    )
    expect(
      readdirSync(root),
      JSON.stringify(result.rows.map((row) => [basename(row.entry), row.outcome, row.reason.slice(0, 200)])),
    ).toHaveLength(2)
    expect(result.retired).toBe(1)
    expect(result.examined).toBe(3)
    expect(result.outcome).toBe("partial")
    // Each entry is counted once: a shift never leaves two rows for one entry.
    expect(new Set(result.rows.map((row) => row.entry)).size).toBe(result.rows.length)
  }, 120_000)

  // A shift lets the run move on; any other condition (here the common owner's writer lease file is gone, so the window
  // cannot exclude writers) still ends the run before anything is deleted.
  it("a condition stop other than a shift still ends the run", async () => {
    const lock = join(common, "yrd-worktree-mutations", "writer.lock")
    const aside = `${lock}.aside`
    renameSync(lock, aside)
    let result
    try {
      result = await retireRetainedBatchInChunks(options())
    } finally {
      renameSync(aside, lock)
    }
    expect(
      result.chunks.map((chunk) => chunk.stoppedKind),
      JSON.stringify(result.chunks.map((chunk) => chunk.stopped)),
    ).toEqual(["stop"])
    expect(result.stopped).toContain("lease-missing")
    expect(result.retired).toBe(0)
    expect(readdirSync(root)).toHaveLength(3)
  }, 120_000)
})

describe("an outside borrower keeps its lender on the cheap gate (#33010, @cto 5d68de61)", () => {
  /**
   * @failure #33010: the #38246 cheap gate returned before gate 3, so an entry whose heads were all published retired
   *          while an outside store's alternates still named a store inside it, leaving that borrower dangling. Found on
   *          base d8bb979 with a bare objects tree; @cto asked for a real Git directory borrower as well.
   */
  it.each(["a bare objects tree", "a real Git directory"])(
    "a borrower that is %s, present at scan time, keeps the entry it borrows from; the rest retire",
    async (shape) => {
      const [first] = readdirSync(root).sort() as [string]
      const lent = join(root, first, "modules", "vendor", "dep", "objects")
      const owner = join(fixtureRoot, "outside-borrower")
      if (shape === "a real Git directory") {
        git(fixtureRoot, ["init", "-q", owner])
      } else {
        mkdirSync(join(owner, "objects", "pack"), { recursive: true })
      }
      const store = shape === "a real Git directory" ? join(owner, ".git", "objects") : join(owner, "objects")
      mkdirSync(join(store, "info"), { recursive: true })
      writeFileSync(join(store, "info", "alternates"), `${lent}\n`)
      try {
        const result = await retireRetainedBatchInChunks(options({ chunkSize: 3 }))
        const row = result.rows.find((candidate) => candidate.entry === join(root, first))
        expect(row?.outcome, JSON.stringify(result.rows.map((r) => [basename(r.entry), r.outcome, r.reason]))).toBe(
          "kept",
        )
        expect(row?.reason).toContain(store)
        expect(existsSync(lent)).toBe(true)
        expect(readdirSync(root)).toEqual([first])
        expect(result.retired).toBe(2)
      } finally {
        rmSync(owner, { recursive: true, force: true })
      }
    },
    120_000,
  )
})

it("refuses a batch deadline outside chunked mode by name instead of dropping it (#41781)", async () => {
  const entry = join(root, readdirSync(root)[0] ?? "")
  const scope = [
    "--root",
    root,
    "--common",
    common,
    "--artifact-dir",
    join(fixtureRoot, "refused"),
    "--namespace",
    fixtureRoot,
  ]
  for (const extra of [[], ["--rank-only"]]) {
    const err: string[] = []
    const args = ["worktree", "retention", "retire-batch", ...extra, ...scope, "--batch-deadline-seconds", "60", entry]
    expect(await runCli(args, sink(), { write: (value: string) => void err.push(value) })).not.toBe(0)
    expect(err.join("")).toContain(
      extra.length === 0
        ? "--batch-deadline-seconds needs chunked mode"
        : "--batch-deadline-seconds does not apply with --rank-only",
    )
  }
  expect(existsSync(join(fixtureRoot, "refused"))).toBe(false)
})
