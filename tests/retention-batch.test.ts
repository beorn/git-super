/**
 * @failure A retirement batch (#33010, @cto dc77f630) deletes on a stale shared scan: a writer with no lease adds an
 *   alternates file between scan and delete, a kept member still borrows from a deleted one, an owner with no lease
 *   file is skipped instead of keeping the batch, or the dry run deletes.
 * @level l2 (real git-super retained entries written by `worktree remove --retain`)
 * @consumer yrd's one-shot retained-modules drain; git super worktree retention retire-batch
 * @testonly none
 * @reach fs-walk <fixture-only: estate scans visit mkdtempSync(tmpdir()) Git repositories>
 */
import { execFileSync, spawn } from "node:child_process"
import { createHash } from "node:crypto"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  linkSync,
  mkdtempSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import { tryAcquireFlock } from "@bearly/flock"
import { acquireExclusive, bumpWriterGeneration } from "../src/exclusive.ts"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { runCli } from "git-super/cli"
import { selectedCustodyAdapters } from "git-super/worktree"
import { createLocalGitProcess } from "../src/process.ts"
import type { RetentionChunkResult } from "../src/retention-chunks.ts"
import {
  fragmentUseText,
  retireRetainedBatch,
  type RetentionBatchOptions,
  type RetentionBatchResult,
} from "../src/retention-batch.ts"
import { defaultGitRun, defaultGitStream, type GitRun, type GitStreamFactory } from "../src/retention-contents.ts"
import { scanEstate } from "../src/retention-estate.ts"
import { inspectRetainedEntryInBatch } from "../src/retention-verify.ts"
import { retainRoot } from "./fixture.ts"

// A pass-through spy: every test still runs the real verifier; the #35047 deadline row reads its call options.
vi.mock("../src/retention-verify.ts", async (importOriginal) => {
  const verify = await importOriginal<typeof import("../src/retention-verify.ts")>()
  return { ...verify, inspectRetainedEntryInBatch: vi.fn(verify.inspectRetainedEntryInBatch) }
})

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return { ...fs, rmSync: vi.fn(fs.rmSync), linkSync: vi.fn(fs.linkSync) }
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

/** `du`-style allocated bytes for one tree, computed independently of the measurement under test. */
function allocatedBytes(path: string): number {
  const stat = lstatSync(path)
  if (!stat.isDirectory()) return stat.blocks * 512
  return readdirSync(path).reduce((total, name) => total + allocatedBytes(join(path, name)), stat.blocks * 512)
}

const sink = (): { write(value: string): void } => ({ write: () => undefined })

let fixtureRoot: string
let root: string
let pristine: string
let common: string
let eligible: Date

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-retention-batch-"))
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
  // Retirement only opens EXISTING owner leases, so the fixture creates one for every owner outside the root.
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
  rmSync(join(fixtureRoot, "hand-clone"), { recursive: true, force: true })
  rmSync(join(fixtureRoot, "unrelated"), { recursive: true, force: true })
  rmSync(join(common, "worktrees", "cold-owner"), { recursive: true, force: true })
  rmSync(join(fixtureRoot, "revived-owner"), { recursive: true, force: true })
  rmSync(join(common, "modules", "retained-batch"), { recursive: true, force: true })
  rmSync(join(fixtureRoot, "graph-witness"), { recursive: true, force: true })
  // raw-delete-allow: the .retired fixtures this file creates under its own mkdtemp fixture root.
  rmSync(join(fixtureRoot, ".retired"), { recursive: true, force: true })
  for (const name of [
    "owner-list-a",
    "owner-list-b",
    "store-a",
    "store-b",
    "store-x",
    "unreadable-registries",
    // #42533: the cross-chunk exclusion case's lender and worktree.
    "exclusion-lender.git",
    "exclusion-witness-a",
  ]) {
    rmSync(join(fixtureRoot, name), { recursive: true, force: true })
  }
})

/** Advances 1 s on every read, so a 1 ms proof deadline is spent before any entry starts. A real clock let a fast run
 * start an entry inside the millisecond, which made the spent-deadline cases depend on host speed. */
function spentClock(): () => number {
  let reads = 0
  return () => reads++ * 1_000
}

function options(extra: Partial<RetentionBatchOptions> = {}): RetentionBatchOptions {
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
    // 37792 (@cto 1a773179): every case in this file proves the WITNESS WALK's own machinery, so each entry is forced
    // through it; the redundancy fast path has its own cases.
    remoteRedundancy: false,
    ...extra,
  }
}

/** Seal the cross-entry loan through the real retention writer, rather than editing a certified copy. */
async function linkedBatch(): Promise<RetentionBatchOptions> {
  const batchRoot = retainRoot(join(common, "modules"), "retained-batch")
  const lenderCheckout = join(fixtureRoot, "linked-lender")
  const checkout = join(fixtureRoot, "linked-borrower")
  const product = dirname(common)
  expect(await runCli(["--repo", product, "worktree", "add", lenderCheckout, "HEAD"], sink(), sink())).toBe(0)
  expect(
    await runCli(["--repo", product, "worktree", "remove", lenderCheckout, "--retain", batchRoot], sink(), sink()),
  ).toBe(0)
  const before = new Set(readdirSync(batchRoot))
  const lender = join(batchRoot, [...before][0] as string)
  expect(await runCli(["--repo", product, "worktree", "add", checkout, "HEAD"], sink(), sink())).toBe(0)
  const module = git(join(checkout, "vendor", "dep"), ["rev-parse", "--absolute-git-dir"])
  writeFileSync(
    join(module, "objects", "info", "alternates"),
    `${join(lender, "modules", "vendor", "dep", "objects")}\n`,
  )
  let errors = ""
  expect(
    await runCli(["--repo", product, "worktree", "remove", checkout, "--retain", batchRoot], sink(), {
      write: (value) => {
        errors += value
      },
    }),
    errors,
  ).toBe(0)
  const name = readdirSync(batchRoot).find((name) => !before.has(name)) as string
  const borrower = join(batchRoot, name)
  const manifest = JSON.parse(readFileSync(join(borrower, "manifest.json"), "utf8")) as { retainUntil: string }
  return {
    ...options(),
    root: batchRoot,
    entries: [lender, borrower],
    clock: new Date(Date.parse(manifest.retainUntil) + 1000),
  }
}

describe("retention retirement batch (#33010)", async () => {
  // AC33010: two entries and both proof phases share exact immutable common bytes, without changing deletion.
  it("shared batch certificates use one explicit common folder across entries and phases", async () => {
    const entries = readdirSync(root)
      .sort()
      .slice(0, 2)
      .map((name) => join(root, name))
    const result = await retireRetainedBatch(options({ entries, apply: true }))
    expect(result.rows.map((row) => row.outcome)).toEqual(["retired", "retired"])
    const refs = entries.flatMap((entry) =>
      ["pre", "held"].map((phase) => {
        const value = JSON.parse(
          readFileSync(
            join(options().artifactDir, entry.split("/").pop()!, phase, "retirement-certificate.json"),
            "utf8",
          ),
        ) as { commonFactsRef: { path: string } }
        return value.commonFactsRef.path
      }),
    )
    expect(new Set(refs).size).toBe(1)
    expect(new Set(refs.map((ref) => dirname(ref)))).toEqual(new Set([join(options().artifactDir, "common")]))
    expect(result.warnings).toEqual([])
  })

  // #39425: the estate scan finishes past an unreadable borrower registry and names every one, but the scan stays
  // unknown, so an apply batch keeps every entry and deletes nothing.
  it("keeps every entry when the estate names unreadable borrower registries", async () => {
    const stray = join(fixtureRoot, "unreadable-registries")
    for (const [holder, bytes] of [
      ["a", "{ not json"],
      ["b", JSON.stringify({ retained: "" })],
    ] as const) {
      mkdirSync(join(stray, holder, "git-super-retained-borrowers"), { recursive: true })
      writeFileSync(join(stray, holder, "git-super-retained-borrowers", "record.json"), bytes)
    }
    const entries = readdirSync(root)
      .sort()
      .slice(0, 2)
      .map((name) => join(root, name))
    const result = await retireRetainedBatch(options({ entries, apply: true }))
    expect(result.rows.map((row) => row.outcome)).toEqual(["kept", "kept"])
    for (const row of result.rows) {
      expect(row.reason).toMatch(/^incomplete: the batch estate scan is unknown: 2 borrower registry /u)
    }
    for (const entry of entries) expect(existsSync(entry)).toBe(true)
  })

  // 34127 (@cto 2026-11-26): every row names what each gate cost, so the slow gate is named by the run's own JSON
  // rather than by a hand profile afterwards. A gate the pass never reached is absent, never reported as zero.
  it("carries measured milliseconds per gate, and the delete, on every retired row", async () => {
    const entries = readdirSync(root)
      .sort()
      .slice(0, 2)
      .map((name) => join(root, name))
    const result = await retireRetainedBatch(options({ entries, apply: true }))
    const retired = result.rows.filter((row) => row.outcome === "retired")
    expect(retired).toHaveLength(2)
    for (const row of retired) {
      const gates = row.gates ?? {}
      expect(Object.keys(gates).length).toBeGreaterThan(0)
      for (const ms of Object.values(gates)) expect(typeof ms).toBe("number")
      expect(Object.values(gates).every((ms) => Number.isFinite(ms) && ms >= 0)).toBe(true)
      // The gate that decides a retirement is the one an operator reads first, and it is always measured.
      expect(typeof gates["positive-custody"]).toBe("number")
      expect(typeof row.deleteMs).toBe("number")
    }
  })

  // AC33010: linking is an allocation optimization; a copy fallback keeps the same outcome and names its cost.
  it("shared batch link fallback preserves outcomes and emits one typed warning", async () => {
    const originalLink = vi.mocked(linkSync).getMockImplementation()!
    let failed = false
    vi.mocked(linkSync).mockImplementation((source, target) => {
      if (!failed && String(target).includes("certificate-alias")) {
        failed = true
        throw new Error("forced link failure")
      }
      // The production primitive is synchronous; keep all unrelated native links unchanged.
      return originalLink(source, target)
    })
    try {
      const result = await retireRetainedBatch(options())
      expect(result.rows.every((row) => row.outcome === "would-retire")).toBe(true)
      expect(result.warnings).toEqual([
        { entry: expect.any(String), phase: "pre", message: expect.stringContaining("forced link failure") },
      ])
    } finally {
      vi.mocked(linkSync).mockImplementation(originalLink)
    }
  })

  // The byte total is what an operator approves a deletion against (#34272), so it is measured from the entries the
  // batch would retire, in allocated blocks, and it says so when it could not read part of them.
  it("a dry run reports the allocated bytes of exactly the entries it would retire", async () => {
    const plan = options()
    const result = await retireRetainedBatch(plan)
    expect(result.rows.every((row) => row.outcome === "would-retire")).toBe(true)
    const planned = result.rows.reduce((total, row) => total + allocatedBytes(row.entry), 0)
    expect(result.bytesUnreadable).toBe(0)
    expect(result.bytesPlanned).toBe(planned)
    // Allocated blocks, not apparent size: the fixture holds directories whose size field is well under their blocks.
    expect(result.bytesPlanned).toBeGreaterThan(planned === 0 ? -1 : 0)
    // #34920: the receipts this batch wrote are reported beside the reclaim figure, measured, not estimated.
    // Each inode once: the batch hard-links shared certificate files between the common folder and entries.
    const inodes = new Map<string, number>()
    const walk = (path: string): void => {
      const stat = lstatSync(path)
      inodes.set(`${stat.dev}:${stat.ino}`, stat.blocks * 512)
      if (stat.isDirectory()) for (const name of readdirSync(path)) walk(join(path, name))
    }
    const evidencePaths = [
      ...result.rows.map((row) => join(plan.artifactDir, basename(row.entry))),
      join(plan.artifactDir, "common"),
    ]
    for (const path of evidencePaths) if (existsSync(path)) walk(path)
    const evidence = [...inodes.values()].reduce((total, bytes) => total + bytes, 0)
    expect(result.bytesEvidence).toBe(evidence)
    expect(result.bytesEvidence).toBeGreaterThan(0)
  })

  // CTO cbd8921c: after successful deletion, an external pointer cleanup failure must say both that the entry
  // is gone and which phase failed. Existing partial-removal coverage fails before bulk deletion finishes.
  it("names a pointer cleanup failure after the entry is gone and keeps later entries", async () => {
    const checkout = join(fixtureRoot, "pointer-cleanup")
    const previous = readdirSync(root).map((name) => join(root, name))
    expect(await runCli(["--repo", dirname(common), "worktree", "add", checkout, "HEAD"], sink(), sink())).toBe(0)
    expect(
      await runCli(["--repo", dirname(common), "worktree", "remove", checkout, "--retain", root], sink(), sink()),
    ).toBe(0)
    const first = readdirSync(root)
      .map((name) => join(root, name))
      .find((entry) => !previous.includes(entry)) as string
    const manifest = JSON.parse(readFileSync(join(first, "manifest.json"), "utf8")) as { retainUntil: string }
    const registry = join(common, "git-super-retained-borrowers")
    // Historical registry input, not current-writer output: keep the native entry and manifest unchanged.
    mkdirSync(registry, { recursive: true })
    const manifestPath = join(first, "manifest.json")
    const pointer = join(registry, `${createHash("sha256").update(manifestPath).digest("hex")}.json`)
    writeFileSync(pointer, `${JSON.stringify({ retained: join(first, "modules"), manifest: manifestPath })}\n`)
    const mode = statSync(registry).mode & 0o777
    const second = previous[0] as string
    try {
      const result = await retireRetainedBatch(
        options({
          entries: [first, second],
          apply: true,
          clock: new Date(Date.parse(manifest.retainUntil) + 1000),
          afterScan: () => chmodSync(registry, 0o555),
        }),
      )
      expect(
        result.rows.map((row) => row.outcome),
        JSON.stringify(result.rows),
      ).toEqual(["failed", "kept"])
      expect(existsSync(first)).toBe(false)
      expect(existsSync(pointer)).toBe(true)
      expect(existsSync(second)).toBe(true)
      expect(result.rows[0]?.reason).toContain("actual entry state: gone")
      expect(result.rows[0]?.reason).toContain("pointer cleanup failed")
    } finally {
      chmodSync(registry, mode)
      rmSync(pointer, { force: true })
    }
  })
  it.each([
    ["byte-identical copy", "retired", undefined],
    ["unmatched copy", "kept", "external writer lease owner is not a Git directory"],
    ["copy whose registry changes after the scan", "kept", "changed since the scan"],
    ["copy that gains Git storage after the scan", "kept", "acquired Git storage"],
  ] as const)(
    "preserves the live registry proof beside a %s",
    async (shape, outcome, stop) => {
      const [entry, borrower] = options().entries as [string, string]
      const liveRegistry = join(common, "git-super-retained-borrowers")
      const copy = join(fixtureRoot, "earlier-proof", "entry", "pre", "metadata", "product")
      const copyRegistry = join(copy, basename(liveRegistry))
      mkdirSync(liveRegistry, { recursive: true })
      mkdirSync(join(copy, "yrd-worktree-mutations"), { recursive: true })
      writeFileSync(
        join(liveRegistry, "borrower.json"),
        JSON.stringify({ retained: borrower, manifest: join(borrower, "manifest.json") }),
      )
      for (const file of ["HEAD", "config", "yrd-worktree-mutations/writer.lock"]) {
        cpSync(join(common, file), join(copy, file))
      }
      cpSync(liveRegistry, copyRegistry, { recursive: true })
      if (shape === "unmatched copy") {
        const record = join(copyRegistry, "borrower.json")
        writeFileSync(record, readFileSync(record, "utf8") + "\n")
      }
      try {
        const live = await scanEstate([fixtureRoot], [common])
        expect(live.survivorIntoRemoval).toContainEqual({ borrower, target: common })
        expect(live.objectDirs.some((path) => path.startsWith(copy + "/"))).toBe(false)
        const input = options({ entries: [entry] })
        const preview = await retireRetainedBatch(input)
        expect(preview.rows[0]?.outcome).toBe("would-retire")
        const actual = await retireRetainedBatch({
          ...input,
          apply: true,
          afterScan: () => {
            if (shape === "copy that gains Git storage after the scan") mkdirSync(join(copy, "objects"))
            if (shape === "copy whose registry changes after the scan") {
              const record = join(copyRegistry, "borrower.json")
              writeFileSync(record, readFileSync(record, "utf8") + "\n")
            }
          },
        })
        expect(actual.rows[0]?.outcome, JSON.stringify(actual.rows)).toBe(outcome)
        expect(existsSync(entry)).toBe(outcome === "kept")
        if (stop !== undefined) expect(actual.stopped).toContain(stop)
        expect(existsSync(borrower)).toBe(true)
        expect(existsSync(join(copyRegistry, "borrower.json"))).toBe(true)
        expect((await scanEstate([fixtureRoot], [common])).survivorIntoRemoval).toContainEqual({
          borrower,
          target: common,
        })
      } finally {
        rmSync(liveRegistry, { recursive: true, force: true })
        rmSync(join(fixtureRoot, "earlier-proof"), { recursive: true, force: true })
      }
    },
    120_000,
  )

  // CTO 2cdcedf4: deleting a selected registry holder must not make the batch re-read its missing registry or
  // owning manifest. Existing fixtures have registries only outside the removal set.
  it("retires a sealed registry holder and continues through every later batch entry", async () => {
    const checkout = join(fixtureRoot, "registry-holder")
    const previous = readdirSync(root).map((name) => join(root, name))
    expect(await runCli(["--repo", dirname(common), "worktree", "add", checkout, "HEAD"], sink(), sink())).toBe(0)
    const module = git(join(checkout, "vendor", "dep"), ["rev-parse", "--absolute-git-dir"])
    mkdirSync(join(module, "git-super-retained-borrowers"))
    expect(
      await runCli(["--repo", dirname(common), "worktree", "remove", checkout, "--retain", root], sink(), sink()),
    ).toBe(0)
    const first = readdirSync(root)
      .map((name) => join(root, name))
      .find((entry) => !previous.includes(entry)) as string
    const manifest = JSON.parse(readFileSync(join(first, "manifest.json"), "utf8")) as { retainUntil: string }
    const input = options({ entries: [first, ...previous], clock: new Date(Date.parse(manifest.retainUntil) + 1000) })
    expect((await scanEstate([fixtureRoot], input.entries)).registries).toContain(
      join(first, "modules", "vendor", "dep", "git-super-retained-borrowers"),
    )
    const dry = await retireRetainedBatch(input)
    expect(
      dry.rows.map((row) => row.outcome),
      JSON.stringify(dry.rows),
    ).toEqual(Array(4).fill("would-retire"))
    const result = await retireRetainedBatch({ ...input, apply: true })
    expect(result.stopped, JSON.stringify(result.rows)).toBeUndefined()
    expect(
      result.rows.map((row) => row.outcome),
      JSON.stringify(result.rows),
    ).toEqual(Array(4).fill("retired"))
    expect(readdirSync(root)).toEqual([])
  })
  // Accepted requirement: no surviving borrower loses its lender, including when a held gate keeps a batch
  // member. The existing already-kept-member test never exercises members that pass preliminary gates.
  it("retires a sealed cross-entry borrower before its lender regardless of requested order", async () => {
    const input = await linkedBatch()
    const dry = await retireRetainedBatch(input)
    expect(
      dry.rows.map((row) => row.outcome),
      JSON.stringify(dry.rows),
    ).toEqual(["would-retire", "would-retire"])
    const result = await retireRetainedBatch({ ...input, apply: true })
    expect(
      result.rows.map((row) => row.outcome),
      JSON.stringify(result.rows),
    ).toEqual(["retired", "retired"])
    expect(result.windows[0]?.entries).toEqual([...input.entries].reverse())
    expect(result.rows[0]).toMatchObject({
      preliminaryOperations: { revParse: expect.any(Number) },
      operations: { revParse: expect.any(Number) },
    })
  })

  it("a borrower kept by held re-verification also keeps its candidate lender", async () => {
    const input = await linkedBatch()
    const borrower = input.entries[1] as string
    const result = await retireRetainedBatch({
      ...input,
      apply: true,
      afterScan: () => {
        const path = join(borrower, "manifest.json")
        const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
        manifest.retainUntil = "2999-01-01T00:00:00Z"
        writeFileSync(path, JSON.stringify(manifest))
      },
    })
    expect(
      result.rows.map((row) => row.outcome),
      JSON.stringify(result.rows),
    ).toEqual(["kept", "kept"])
    expect(existsSync(input.entries[0] as string)).toBe(true)
    expect(existsSync(borrower)).toBe(true)
  })
  // Accepted requirement: the production CLI defaults to dry run and requires a complete estate declaration.
  // Direct batch tests cannot prove Commander reaches the batch or that its flags are preserved.
  it("CLI defaults to dry run and names every selected entry without deleting it", async () => {
    let output = ""
    let errors = ""
    const entries = readdirSync(root)
      .sort()
      .map((name) => join(root, name))
    const code = await runCli(
      [
        "--repo",
        dirname(common),
        "--json",
        "worktree",
        "retention",
        "retire-batch",
        "--root",
        root,
        "--common",
        common,
        "--namespace",
        fixtureRoot,
        "--artifact-dir",
        join(fixtureRoot, "artifacts"),
        ...entries,
      ],
      {
        write: (value) => {
          output += value
        },
      },
      {
        write: (value) => {
          errors += value
        },
      },
    )
    expect(code, errors).toBe(0)
    const report = JSON.parse(output) as { apply: boolean; rows: { entry: string; outcome: string }[] }
    expect(report.apply).toBe(false)
    expect(report.rows.map((row) => row.entry)).toEqual(entries)
    expect(report.rows.every((row) => row.outcome !== "retired")).toBe(true)
    expect(readdirSync(root)).toHaveLength(3)
  })

  it("CLI names the missing estate namespace and exits nonzero", async () => {
    let errors = ""
    const entry = join(root, readdirSync(root)[0] as string)
    const code = await runCli(
      [
        "--repo",
        dirname(common),
        "worktree",
        "retention",
        "retire-batch",
        "--root",
        root,
        "--common",
        common,
        "--artifact-dir",
        join(fixtureRoot, "artifacts"),
        entry,
      ],
      sink(),
      {
        write: (value) => {
          errors += value
        },
      },
    )
    expect(code).not.toBe(0)
    expect(errors).toContain("namespace")
    expect(readdirSync(root)).toHaveLength(3)
  })

  // Accepted requirement: Yrd can reuse the retained CLI with its selected Git drivers without changing
  // plain/JSON receipts. Direct driver tests miss CLI dispatch; a dropped port would silently use ambient Git.
  it.each([false, true])("CLI preserves retained output with selected Git ports (json=%s)", async (json) => {
    const entries = options().entries
    for (const entry of entries) {
      const path = join(entry, "manifest.json")
      const proof = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
      proof.retainUntil = "2000-01-01T00:00:00Z"
      writeFileSync(path, JSON.stringify(proof))
    }
    const argv = [
      "--repo",
      dirname(common),
      ...(json ? ["--json"] : []),
      "worktree",
      "retention",
      "retire-batch",
      "--root",
      root,
      "--common",
      common,
      "--namespace",
      fixtureRoot,
      "--artifact-dir",
      join(fixtureRoot, "artifacts"),
      ...entries,
    ]
    const selected = selectedCustodyAdapters(
      createLocalGitProcess(environment),
      dirname(common),
      environment,
      undefined,
      Date.now() + 60_000,
    )
    const gitRun = vi.fn(selected.run)
    const gitStream = vi.fn(selected.stream)
    /** Elapsed times, and the certificate's own digest, which covers when it was made. */
    const steady = (output: string) =>
      output.replace(/\b\d+(?:\.\d+)?\s?ms\b/gu, "<ms>").replace(/(?<=certificate-)[0-9a-f]{16}/gu, "<digest>")
    const invoke = async (selected: boolean) => {
      let stdout = ""
      let stderr = ""
      const code = await runCli(
        argv,
        {
          write: (value) => {
            stdout += value
          },
        },
        {
          write: (value) => {
            stderr += value
          },
        },
        false,
        selected ? { gitRun, gitStream, env: environment } : undefined,
      )
      return { code, stdout, stderr }
    }
    // The artifacts lie in the fixture's own folder, which must not count as a temporary one.
    vi.stubEnv("TMPDIR", mkdtempSync(join(fixtureRoot, "tmp-")))
    const before = await invoke(false)
    rmSync(join(fixtureRoot, "artifacts"), { recursive: true, force: true })
    const after = await invoke(true)
    vi.unstubAllEnvs()
    expect(gitRun).toHaveBeenCalled()
    expect(after.code, after.stderr).toBe(before.code)
    expect(after.stderr).toBe(before.stderr)
    if (json) {
      // Only elapsed timing values vary between the two real runs. Preserve every verdict, count and path.
      const normalize = (output: string) =>
        JSON.parse(output, (key, value: unknown) => {
          if (key === "ms" || key.endsWith("Ms")) return 0
          if (typeof value === "string") return steady(value)
          if (
            ["phases", "subphases", "proofPhases", "gates", "operations"].includes(key) &&
            value !== null &&
            typeof value === "object"
          ) {
            return Object.fromEntries(Object.keys(value).map((name) => [name, 0]))
          }
          return value
        }) as unknown
      expect(normalize(after.stdout)).toEqual(normalize(before.stdout))
    } else {
      expect(steady(after.stdout)).toBe(steady(before.stdout))
    }
    expect(readdirSync(root)).toHaveLength(3)
  })

  // The selected-process contract must refuse other verbs before any default/native Git path runs.
  it.each([
    ["status", ["--repo", ".", "status"]],
    ["rev-parse", ["rev-parse", "--show-toplevel"]],
    ["observe", ["observe", "HEAD"]],
    ["compact", ["worktree", "retention", "compact", "--root", "."]],
    ["enroll", ["worktree", "retention", "enroll", "--root", ".", "--common", "."]],
  ])("CLI refuses selected Git ports for unsupported %s", async (verb, argv) => {
    let errors = ""
    const code = await runCli(
      argv,
      sink(),
      {
        write: (value) => {
          errors += value
        },
      },
      false,
      { gitRun: defaultGitRun, gitStream: defaultGitStream, env: environment },
    )
    expect(code).not.toBe(0)
    expect(errors).toContain(verb)
    expect(errors).toMatch(/unsupported|unknown command/u)
  })

  it("keeps the complete batch without a lease window when the estate scan exceeds its alternates cap", async () => {
    const entries = readdirSync(root).sort()
    const result = await retireRetainedBatch(
      options({ apply: true, scanBounds: { maxAlternatesFiles: 0, scanMs: 30_000 } }),
    )

    expect(result.stopped).toContain("alternates-file bound")
    expect(result.stoppedKind).toBe("stop")
    expect(result.windows).toEqual([])
    expect(result.rows).toHaveLength(entries.length)
    for (const row of result.rows) expect(row).toMatchObject({ outcome: "kept", reason: result.stopped })
    expect(readdirSync(root).sort()).toEqual(entries)
  })
  // #35047: a 20-entry preliminary pass ran past Yrd's 1200 s timeout with no report and its walk still running. Under
  // the batch proof deadline every unproved entry is kept with the cause and the run reports its stop. 34127 (@cto
  // 2026-11-24 chunk ruling): that stop is a TIME stop, so the run exits 0 with its remainder named; only a condition
  // stop or a failed row exits 2. An apply takes no lease and deletes nothing. The CLI dry run above is the same
  // fixture under the 960 s default.
  it("CLI keeps every entry its proof deadline cuts off, reports the time stop, and deletes nothing", async () => {
    let output = ""
    let errors = ""
    const entries = readdirSync(root)
      .sort()
      .map((name) => join(root, name))
    const code = await runCli(
      [
        "--repo",
        dirname(common),
        "--json",
        "worktree",
        "retention",
        "retire-batch",
        "--root",
        root,
        "--common",
        common,
        "--namespace",
        fixtureRoot,
        "--artifact-dir",
        join(fixtureRoot, "artifacts"),
        "--proof-deadline-seconds",
        // 1 ns: the CLI takes no clock, and 1 ms let a fast run start an entry before the cutoff.
        "0.000000001",
        "--apply",
        ...entries,
      ],
      {
        write: (value) => {
          output += value
        },
      },
      {
        write: (value) => {
          errors += value
        },
      },
    )
    expect(code, errors).toBe(0)
    const report = JSON.parse(output) as RetentionBatchResult
    expect(report.stopped).toMatch(/^proof-deadline: the batch proof deadline \([0-9.]+ ms\) passed/u)
    expect(report.stoppedKind).toBe("deadline")
    expect(report.rows.map((row) => [row.entry, row.outcome])).toEqual(entries.map((entry) => [entry, "kept"]))
    for (const row of report.rows) expect(row.reason).toContain("proof deadline")
    expect(report.windows).toEqual([])
    expect(readdirSync(root)).toHaveLength(3)
  })

  it("a dry run under an unspent proof deadline is unchanged; a spent one keeps and names every entry", async () => {
    const unspent = await retireRetainedBatch(options({ proofDeadlineMs: 600_000 }))
    expect(unspent.stopped).toBeUndefined()
    expect(unspent.rows.every((row) => row.outcome === "would-retire")).toBe(true)
    const spent = await retireRetainedBatch(options({ proofDeadlineMs: 1, monotonic: spentClock() }))
    expect(spent.stopped).toContain("3 entr(ies) were not started")
    expect(spent.rows.map((row) => row.outcome)).toEqual(["kept", "kept", "kept"])
    expect(spent.rows[0]?.reason).toContain("passed before this entry's proof began")
  })

  // 34127 (@cto e8f6c3b5): every entry carries its own boundaries, so a batch names where its budget went instead of
  // reporting one proof total. Turn58: the top-level buckets are the entry's own and cannot overlap, the custody walk's
  // phases sit beside `child` rather than inside its arithmetic, and the certificate write is measured where it runs.
  it("records non-overlapping per-entry boundaries and the measured receipt write", async () => {
    const result = await retireRetainedBatch(options({ proofDeadlineMs: 600_000 }))
    expect(result.stopped).toBeUndefined()
    const topLevel = new Set(["setup", "child", "drain", "receipt"])
    for (const row of result.rows) {
      const timing = result.preliminaryEntryTimings?.[row.entry]
      expect(timing, row.entry).toBeDefined()
      expect(timing?.lastPhase).toBe("receipt")
      expect(timing?.sliceMs).toBeGreaterThan(0)
      expect(timing?.endMs).toBeGreaterThanOrEqual(timing?.startMs ?? 0)
      expect(Object.keys(timing?.phases ?? {}).every((name) => topLevel.has(name))).toBe(true)
      expect(timing?.phases.setup).toBeGreaterThanOrEqual(0)
      expect(timing?.phases.child).toBeGreaterThanOrEqual(0)
      expect(timing?.phases.drain).toBeGreaterThanOrEqual(0)
      // The write ran on this path, so its span is measured rather than inferred from what no phase owns.
      expect(timing?.receiptMs).toBeDefined()
      expect(timing?.receiptMs).toBeGreaterThanOrEqual(0)
      expect(timing?.deadlineCutMs).toBeUndefined()
      // Every subphase is a nested custody operation, measured on its own; none of them may be a top-level bucket.
      expect(Object.keys(timing?.subphases ?? {}).every((name) => !topLevel.has(name))).toBe(true)
      for (const [name, spend] of Object.entries(timing?.subphases ?? {})) {
        expect(spend, name).toBeGreaterThanOrEqual(0)
        // A nested operation is inclusive inside `child`, so it can never exceed it.
        expect(spend, name).toBeLessThanOrEqual(timing?.phases.child ?? 0)
      }
      // Non-overlapping: the top-level buckets cannot exceed the entry's own span, and the residual is reported as
      // measured instead of being clamped to zero.
      expect(timing?.unattributedMs).toBeGreaterThanOrEqual(0)
      expect(timing?.unattributedMs).toBeLessThanOrEqual((timing?.endMs ?? 0) - (timing?.startMs ?? 0))
    }
  })

  // 37854 (@cto 7debe1c0): a retained entry holding an object no ref reaches is the shape where the witness ref walk
  // runs at all, so it is the only one whose `walked`/`reused` can be nonzero. The object goes into the shared submodule
  // store before the checkout is retained, exactly as the refGraph attribution test above builds its witness.
  async function witnessEntry(label: string): Promise<string> {
    const worktree = join(fixtureRoot, label)
    const before = new Set(readdirSync(root))
    expect(await runCli(["--repo", dirname(common), "worktree", "add", worktree, "HEAD"], sink(), sink())).toBe(0)
    execFileSync("git", ["-C", join(worktree, "vendor", "dep"), "hash-object", "-w", "--stdin"], {
      env: environment,
      input: `owned by no ref (${label})\n`,
    })
    expect(
      await runCli(["--repo", dirname(common), "worktree", "remove", worktree, "--retain", root], sink(), sink()),
    ).toBe(0)
    return join(root, readdirSync(root).find((candidate) => !before.has(candidate)) as string)
  }

  function retainedUntil(entries: readonly string[]): Date {
    let latest = 0
    for (const entry of entries) {
      const manifest = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }
      latest = Math.max(latest, Date.parse(manifest.retainUntil))
    }
    return new Date(latest + 1000)
  }

  // 37854 (@cto 7debe1c0): the diagnostic must be readable per entry, not only as a pass total, and the pass total must
  // be checkable against the rows. `walked` is a ref walk this entry paid for; `reused` is one it took from the pass's
  // fragment cache. Neither may change a deadline or a decision.
  it("publishes each entry's own ref-walk counters and a pass total equal to their sum", async () => {
    const result = await retireRetainedBatch(options({ proofDeadlineMs: 600_000 }))
    expect(result.stopped).toBeUndefined()
    const timings = result.preliminaryEntryTimings ?? {}
    let walked = 0
    let reused = 0
    for (const row of result.rows) {
      const fragments = timings[row.entry]?.fragments
      expect(fragments, row.entry).toBeDefined()
      expect(fragments?.walked, row.entry).toBeGreaterThanOrEqual(0)
      expect(fragments?.reused, row.entry).toBeGreaterThanOrEqual(0)
      walked += fragments?.walked ?? 0
      reused += fragments?.reused ?? 0
    }
    // These entries hold no at-risk object, so they reach no witness walk: the honest reading is `0`/`0`, published
    // rather than omitted, and the pass total says the same.
    expect({ walked, reused }).toEqual({ walked: 0, reused: 0 })
    expect(result.preliminaryFragments).toEqual({ walked, reused })
  })

  // 37792 (@cto 1a773179): the fast path is what makes a 12,000-entry sweep affordable, so the batch proves it too: an
  // entry whose every ref tip the live remote reaches lands would-retire with NO custody phase and no witness.
  it("decides a redundant entry in the batch without paying a custody phase", async () => {
    const first = options().entries[0] as string
    const result = await retireRetainedBatch(
      options({ entries: [first], clock: retainedUntil([first]), remoteRedundancy: true }),
    )
    expect(result.stopped).toBeUndefined()
    expect(result.rows.map((row) => row.outcome)).toEqual(["would-retire"])
    // No connectivity check, no ref graph walk, no witness fsck: the entry's child phase holds no custody subphase.
    expect(result.proofPhases).toBeUndefined()
    expect(result.preliminaryEntryTimings?.[first]?.subphases).toBeUndefined()
    const evidence = result.rows[0]?.evidence as string
    const certificate = JSON.parse(readFileSync(evidence, "utf8")) as {
      witnesses?: unknown[]
      redundancy?: readonly Readonly<{ component: string }>[]
    }
    expect(certificate.witnesses).toEqual([])
    expect(certificate.redundancy?.map((entry) => entry.component)).toEqual(["vendor/dep"])
  })

  // 37854 (@cto 7debe1c0): `0`/`0` is published, never omitted, so a reader cannot mistake "no eligible walk observed"
  // for "not measured" - and a pass that never reached the walk reports no pass total at all.
  it("gives every not-started entry a 0/0 counter instead of dropping the field", async () => {
    const spent = await retireRetainedBatch(options({ proofDeadlineMs: 1, monotonic: spentClock() }))
    expect(spent.rows.every((row) => row.outcome === "kept")).toBe(true)
    for (const row of spent.rows) {
      expect(spent.preliminaryEntryTimings?.[row.entry]?.fragments, row.entry).toEqual({ walked: 0, reused: 0 })
    }
    expect(spent.preliminaryFragments).toBeUndefined()
  })

  // A walk a later entry finds in the pass's fragment cache is counted under `reused` instead of `walked`; whether one
  // entry's walk is repeated by another is what the live five-entry dry run must answer. Here the pass total must still
  // be exactly the rows' own deltas, so the live figure can be checked against the rows that produced it.
  it("counts the witness walk an entry pays for and reports the pass total the rows add up to", async () => {
    const entry = await witnessEntry("fragment-witness-a")
    const result = await retireRetainedBatch(
      options({ entries: [entry], proofDeadlineMs: 600_000, clock: retainedUntil([entry]) }),
    )
    expect(result.stopped).toBeUndefined()
    const fragments = result.preliminaryEntryTimings?.[entry]?.fragments
    expect(fragments?.walked ?? 0).toBeGreaterThan(0)
    expect(result.preliminaryFragments).toEqual({
      walked: fragments?.walked ?? 0,
      reused: fragments?.reused ?? 0,
    })
  }, 60_000)

  // #42533 (@cto c9569057 condition 1): a chunked run retires its entries over several batches, and a copy retired in a
  // later chunk must never be the witness that lets an earlier chunk delete another: both could go, each vouched for by
  // the other. The run hands every batch all its entries, and a store inside any of them is dropped before the walk.
  it("never takes a witness from inside an entry the run retires in another chunk", async () => {
    // An unpublished commit in the copy's submodule, which a separate lender store holds on a branch: the lender is
    // its only durable witness.
    const worktree = join(fixtureRoot, "exclusion-witness-a")
    const before = new Set(readdirSync(root))
    expect(await runCli(["--repo", dirname(common), "worktree", "add", worktree, "HEAD"], sink(), sink())).toBe(0)
    const submodule = join(worktree, "vendor", "dep")
    const identity = ["-c", "user.name=t", "-c", "user.email=t@example.invalid"]
    execFileSync("git", ["-C", submodule, ...identity, "commit", "-q", "--allow-empty", "-m", "unpublished"], {
      env: environment,
    })
    const unpublished = execFileSync("git", ["-C", submodule, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()
    const lender = join(fixtureRoot, "exclusion-lender.git")
    rmSync(lender, { recursive: true, force: true })
    execFileSync("git", ["init", "-q", "--bare", lender], { env: environment })
    // It mirrors the component's own repository, so nothing but the exclusion can refuse it.
    execFileSync("git", ["-C", lender, "remote", "add", "origin", join(fixtureRoot, "dependency")], {
      env: environment,
    })
    execFileSync("git", ["-C", submodule, "push", "-q", lender, "HEAD:refs/heads/kept"], { env: environment })
    expect(
      await runCli(["--repo", dirname(common), "worktree", "remove", worktree, "--retain", root], sink(), sink()),
    ).toBe(0)
    const lasting = join(common, "modules", "vendor", "dep")
    execFileSync("git", ["--git-dir", lasting, "update-ref", "-d", `refs/archive/preserve-worktree/${unpublished}`], {
      env: environment,
    })
    execFileSync("git", ["--git-dir", lasting, "repack", "-a", "-d", "-q"], { env: environment })
    const entry = join(root, readdirSync(root).find((candidate) => !before.has(candidate)) as string)
    const run = async (witnessExclusion?: readonly string[]) => {
      const result = await retireRetainedBatch(
        options({
          entries: [entry],
          apply: false,
          proofDeadlineMs: 600_000,
          clock: retainedUntil([entry]),
          artifactDir: join(fixtureRoot, "artifacts", witnessExclusion === undefined ? "open" : "excluded"),
          ...(witnessExclusion === undefined ? {} : { witnessExclusion }),
        }),
      )
      const row = result.rows.find((candidate) => candidate.entry === entry)
      return { row, walked: result.preliminaryFragments?.walked ?? 0 }
    }
    const open = await run()
    expect(open.walked).toBeGreaterThan(0)
    // The lender is a path this run retires in another chunk: it may not vouch for this entry.
    const excluded = await run([entry, lender])
    expect(open.row?.outcome, JSON.stringify(open.row)).toBe("would-retire")
    expect(excluded.row?.outcome, JSON.stringify(excluded.row)).toBe("kept")
    expect(excluded.row?.reason).toContain("gate 5 positive-custody")
    expect(excluded.row?.reason).toContain("no durable witness")
  }, 120_000)

  // 38234 (@cto 418fe620 condition 3): the memo key must not carry the entry's own removal set, or the shared index is
  // rebuilt once per entry and the class's "one walk per batch" claim is only stated, never enforced. Three witness
  // entries over one submodule store are exactly the shape that rebuilt N times.
  it("builds one witness index for the whole preliminary pass, not one per entry", async () => {
    const entries = [
      await witnessEntry("index-once-a"),
      await witnessEntry("index-once-b"),
      await witnessEntry("index-once-c"),
    ]
    const indexWalks: string[] = []
    const result = await retireRetainedBatch(
      options({
        entries,
        proofDeadlineMs: 600_000,
        clock: retainedUntil(entries),
        gitRun: (args, runOptions = {}) => {
          // The witness index's own read: `observeRefs` also lists refs, but always names the `refs/` prefix.
          if (args.includes("for-each-ref") && !args.includes("refs/")) {
            indexWalks.push(args.filter((arg) => arg.startsWith("--git-dir=")).join(" "))
          }
          return defaultGitRun(args, runOptions)
        },
      }),
    )
    expect(result.stopped).toBeUndefined()
    // These entries hold a ref-less object and the fixture's stores declare no durable remote, so all three are kept by
    // name — the point here is the walk they share, not their verdict.
    for (const row of result.rows) {
      expect(row.outcome, row.entry).toBe("kept")
      expect(row.reason, row.entry).toContain("no durable witness")
    }
    // ONE build for the whole pass: a rebuild for a later entry would read the same store a second time.
    expect(indexWalks.length).toBeGreaterThan(1)
    expect(new Set(indexWalks).size).toBe(indexWalks.length)
  }, 120_000)

  // 37854 (@cto 7debe1c0): a walk cut by the proof deadline is still a walk this entry paid for. The counter is read
  // around the proof, so the delta survives a partial walk that is never cached and never becomes custody evidence.
  it("reports the walk an entry paid for even when the deadline cut it inside that walk", async () => {
    const entry = await witnessEntry("fragment-witness-cut")
    const slowWalk: GitStreamFactory = (args, streamOptions = {}) => {
      const inner = defaultGitStream(args, streamOptions)
      // 34127 (@cto 84ff4789): the store health read is the unique-object walk (`--stdin`), a different child from the
      // fragment walk this row cuts. Only the fragment walk stays slow.
      if (!(args.includes("rev-list") && args.includes("--objects")) || args.includes("--stdin")) return inner
      return {
        lines: (async function* () {
          await new Promise((resolve) => setTimeout(resolve, 4000))
          yield* inner.lines
        })(),
        outcome: inner.outcome,
      }
    }
    const cut = await retireRetainedBatch(
      options({ entries: [entry], proofDeadlineMs: 3000, gitStream: slowWalk, clock: retainedUntil([entry]) }),
    )
    expect(
      cut.rows.every((row) => row.outcome === "kept"),
      JSON.stringify(cut.rows),
    ).toBe(true)
    const timing = cut.preliminaryEntryTimings?.[entry]
    expect(timing?.deadlineCutMs).toBeDefined()
    expect(timing?.fragments.walked).toBeGreaterThan(0)
  }, 30_000)

  it("renders both counter readings, and the CLI's per-entry line carries the wording", async () => {
    // `0`/`0` is a reading, not a missing value; a real ratio is rendered from the same counts.
    expect(fragmentUseText({ walked: 0, reused: 0 })).toBe("fragments 0 walked / 0 reused (no eligible walk observed)")
    expect(fragmentUseText({ walked: 3, reused: 9 })).toBe("fragments 3 walked / 9 reused (75% reuse)")
    expect(fragmentUseText({ walked: 1, reused: 2 })).toBe("fragments 1 walked / 2 reused (67% reuse)")
    let output = ""
    let errors = ""
    const entries = readdirSync(root)
      .sort()
      .map((name) => join(root, name))
    const code = await runCli(
      [
        "--repo",
        dirname(common),
        "worktree",
        "retention",
        "retire-batch",
        "--root",
        root,
        "--common",
        common,
        "--namespace",
        fixtureRoot,
        "--artifact-dir",
        join(fixtureRoot, "artifacts"),
        "--proof-deadline-seconds",
        "0.001",
        ...entries,
      ],
      { write: (value) => void (output += value) },
      { write: (value) => void (errors += value) },
    )
    // 34127 (@cto 2026-11-24): a proof-deadline stop is a time stop, so the CLI reports it and exits 0.
    expect(code, errors).toBe(0)
    expect(output).toContain("fragments 0 walked / 0 reused (no eligible walk observed)")
  })

  // 34127 (@cto turn58): a walk cut INSIDE a named custody phase must keep that name and its spend after the caller
  // enters drain. The reproduced defect reported lastPhase=drain with witnessFsck=1489 ms and proofPhases.witnessFsck=0,
  // which loses exactly the operation the deadline landed in.
  // The budget is a whole second, not tens of milliseconds: the deadline runs from the BATCH start, so a budget the cold
  // scan can outlast under host load leaves every entry "not started" with no timings at all, which is the wrong test.
  // One entry holds the whole remainder and the injected call is longer than it, so the cut must land inside that call.
  it("keeps the custody phase a spent deadline cut, not the drain that ran after it", async () => {
    const slowCustody = async (args: readonly string[], runOptions?: Parameters<typeof defaultGitRun>[1]) => {
      if (args.includes("core.worktree")) await new Promise((resolve) => setTimeout(resolve, 4000))
      return defaultGitRun(args, runOptions)
    }
    const all = readdirSync(root)
      .sort()
      .map((name) => join(root, name))
    const cut = await retireRetainedBatch(
      options({ entries: all.slice(0, 1), proofDeadlineMs: 3000, gitRun: slowCustody }),
    )
    expect(cut.rows.every((row) => row.outcome === "kept")).toBe(true)
    const cutTimings = Object.values(cut.preliminaryEntryTimings ?? {}).filter(
      (timing) => timing.deadlineCutMs !== undefined,
    )
    expect(cutTimings.length).toBeGreaterThan(0)
    for (const timing of cutTimings) {
      // The entry died in a live phase; the drain that ran after the cut never takes its name.
      expect(["setup", "child"]).toContain(timing.lastPhase)
      // 34127 (@cto turn60): the cut time is published in the entry's own (batch-relative) coordinates, so it can be
      // checked against the boundaries beside it instead of against a different clock.
      expect(timing.deadlineCutMs).toBeGreaterThanOrEqual(timing.startMs)
      expect(timing.deadlineCutMs).toBeLessThanOrEqual(timing.endMs)
      // Drain was entered after the cut and is measured, but the certificate write was never reached.
      expect(timing.phases.drain).toBeDefined()
      expect(timing.phases.receipt).toBeUndefined()
      expect(timing.receiptMs).toBeUndefined()
      // Whatever phase died keeps a positive spend instead of being dropped with the frame.
      expect(Object.values(timing.phases).reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(0)
      // A custody subphase, when the run reaches one, carries its own measured spend beside `child` - never a negative
      // or window-derived one.
      for (const [name, spend] of Object.entries(timing.subphases ?? {})) {
        expect(spend, name).toBeGreaterThanOrEqual(0)
        expect(spend, name).toBeLessThanOrEqual(timing.phases.child ?? Number.POSITIVE_INFINITY)
      }
    }
  }, 30_000)

  // 34127 (@cto turn60 defect 1): a slow `rev-list --objects` was charged to `witnessFsck` (1501 ms for a 5.27 ms fsck)
  // and the graph walk that actually spent it reported 0. The operation that ran must own its time.
  it("attributes a slow witness graph walk to refGraph, never to the fsck window left open above it", async () => {
    // @dev/5 saw this test flake once at host load 45: the absolute `fsck < delay` bound is the load-sensitive half. The
    // delay is 800 ms so a real fsck on these tiny stores (~5-20 ms, ~30 ms under contention) cannot reach it.
    const graphDelayMs = 800
    const slowGraph: GitStreamFactory = (args, streamOptions = {}) => {
      const inner = defaultGitStream(args, streamOptions)
      if (!(args.includes("rev-list") && args.includes("--objects"))) return inner
      return {
        lines: (async function* () {
          await new Promise((resolve) => setTimeout(resolve, graphDelayMs))
          yield* inner.lines
        })(),
        outcome: inner.outcome,
      }
    }
    // The witness walk only runs for an entry holding at-risk objects, so one owned blob is written into the shared
    // submodule store before its checkout is retained: the copy carries an object no ref reaches, and the surviving
    // store is a witness that already holds it.
    const worktree = join(fixtureRoot, "graph-witness")
    const before = new Set(readdirSync(root))
    expect(await runCli(["--repo", dirname(common), "worktree", "add", worktree, "HEAD"], sink(), sink())).toBe(0)
    const submodule = join(worktree, "vendor", "dep")
    execFileSync("git", ["-C", submodule, "hash-object", "-w", "--stdin"], {
      env: environment,
      input: "owned by no ref\n",
    })
    expect(
      await runCli(["--repo", dirname(common), "worktree", "remove", worktree, "--retain", root], sink(), sink()),
    ).toBe(0)
    const name = readdirSync(root).find((candidate) => !before.has(candidate)) as string
    const entry = join(root, name)
    const manifest = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }
    const result = await retireRetainedBatch(
      options({
        entries: [entry],
        proofDeadlineMs: 600_000,
        gitStream: slowGraph,
        clock: new Date(Date.parse(manifest.retainUntil) + 1000),
      }),
    )
    expect(result.stopped).toBeUndefined()
    const refGraph = result.proofPhases?.refGraph
    expect(refGraph, JSON.stringify({ phases: result.proofPhases, rows: result.rows })).toBeDefined()
    expect(refGraph ?? 0).toBeGreaterThanOrEqual(graphDelayMs)
    const timing = result.preliminaryEntryTimings?.[entry]
    expect(timing, entry).toBeDefined()
    const spent = timing?.subphases?.refGraph
    expect(spent).toBeDefined()
    expect(spent ?? 0).toBeGreaterThanOrEqual(graphDelayMs)
    // The fsck figure is reported, and it is the operation's own: the defect was `refGraph = 0` beside a `witnessFsck`
    // that had swallowed the graph's time, and the assertion above is what fails on it. No relative `fsck < graph` bound
    // is asserted: the anc24 sample measured fsck 17 045 ms against refGraph 9 816 ms on the real store, so fsck
    // legitimately exceeds the graph spend and such a bound would only flake under load.
    expect(timing?.subphases?.witnessFsck).toBeDefined()
    expect(timing?.subphases?.witnessFsck ?? 0).toBeGreaterThanOrEqual(0)
    const row = result.rows.find((candidate) => candidate.entry === entry)
    expect(row?.operations).toMatchObject({ revParse: expect.any(Number), reachability: expect.any(Number) })
    expect(row?.operations?.witnessWalk).toBeGreaterThanOrEqual(graphDelayMs)
    expect(row?.workload).toMatchObject({ objectCount: expect.any(Number), packBytes: expect.any(Number) })
    if (row?.workload === undefined || "unavailable" in row.workload) throw new Error("expected retained workload")
    expect(row.workload.objectCount).toBeGreaterThan(0)
    // Every nested operation the walk names keeps its own number; the certificate stage is the one that would silently
    // lose its spend if only fsck and the graph were wired to the entry record.
    expect(timing?.subphases?.witnessCertificates).toBeDefined()
    expect(timing?.subphases?.witnessCertificates ?? 0).toBeLessThanOrEqual(timing?.phases.child ?? 0)
  }, 30_000)

  // #35047 (@dev/review2 REVISE bf2e0b30): the deadline cuts a custody walk already running only if the batch hands it
  // to every verifier call. The spent-deadline rows above are decided by the batch loop and pass without that wire.
  // 37792 (@cto c1f3a921): the preliminary pass hands each not-yet-started entry a fair share of what is left, so the
  // preliminary deadlines differ; every share and the held pass stay inside the one batch deadline.
  it("hands the batch deadline to the held pass and a fair share of it to each preliminary entry", async () => {
    const inspect = vi.mocked(inspectRetainedEntryInBatch)
    inspect.mockClear()
    // 34127 (@cto turn58): the batch deadline is expressed in the monotonic clock it measures entries with.
    const started = performance.now()
    const result = await retireRetainedBatch(options({ apply: true, proofDeadlineMs: 600_000 }))
    const finished = performance.now()
    expect(
      result.rows.map((row) => row.outcome),
      JSON.stringify(result.rows),
    ).toEqual(["retired", "retired", "retired"])
    const calls = inspect.mock.calls.map(([verify]) => ({
      phase: basename(verify.artifactDir as string),
      deadline: verify.deadline,
    }))
    expect(calls.map((call) => call.phase).sort()).toEqual(["held", "held", "held", "pre", "pre", "pre"])
    const held = calls.filter((call) => call.phase === "held").map((call) => call.deadline as number)
    const preliminary = calls.filter((call) => call.phase === "pre").map((call) => call.deadline as number)
    expect(new Set(held).size).toBe(1)
    const batchDeadline = held[0] as number
    expect(batchDeadline).toBeGreaterThanOrEqual(started + 600_000)
    expect(batchDeadline).toBeLessThanOrEqual(finished + 600_000)
    // Each entry takes an equal part of what is left when it starts, so a share it does not use returns to the pool and
    // the slices never shrink below the batch deadline's reach: every one sits inside the batch deadline, and a later
    // entry may hold the whole remainder.
    expect(preliminary).toHaveLength(3)
    for (const deadline of preliminary) {
      expect(deadline).toBeGreaterThan(started)
      expect(deadline).toBeLessThanOrEqual(batchDeadline)
    }
    expect(preliminary[0] as number).toBeLessThan(preliminary[1] as number)
    expect(preliminary[1] as number).toBeLessThanOrEqual(preliminary[2] as number)
  })

  // #45701: retention leases retained copies outside its window as owners, and every take counts beside the lease. The
  // count is the lease's bookkeeping, so a copy whose lease was taken still matches the manifest it was retained with.
  it("a take counted inside a retained copy leaves that copy's manifest proof intact", async () => {
    const leases = readdirSync(root).map((name) =>
      join(root, name, "modules", "vendor", "dep", "yrd-worktree-mutations"),
    )
    for (const lockDir of leases) {
      expect(existsSync(join(lockDir, "writer.lock")), lockDir).toBe(true)
      bumpWriterGeneration(lockDir)
    }
    const result = await retireRetainedBatch(options())
    expect(
      result.rows.map((row) => row.outcome),
      JSON.stringify(result.rows),
    ).toEqual(["would-retire", "would-retire", "would-retire"])
  })

  it("dry run names every candidate it would retire and deletes nothing", async () => {
    const result = await retireRetainedBatch(options())
    expect(result.apply).toBe(false)
    expect(result.stopped).toBeUndefined()
    expect(result.owners).toMatchObject({ leaseMissing: 0, unproved: 0 })
    expect(result.rows.map((row) => row.outcome)).toEqual(["would-retire", "would-retire", "would-retire"])
    expect(readdirSync(root)).toHaveLength(3)
    expect(result.windows).toEqual([])
    // #34960: a run with no unproved or unleased owner still writes both lists, empty, and names them.
    expect(readFileSync(result.owners!.unprovedList, "utf8")).toBe("")
    expect(readFileSync(result.owners!.leaseMissingList, "utf8")).toBe("")
    expect(dirname(result.owners!.unprovedList)).toBe(join(fixtureRoot, "artifacts", "owners"))
  })

  // Accepted requirement (#34960, @chief 2a1b5761): the 2026-11-18 production dry run stopped on 221 unproved owners
  // and 2,104 unleased ones but named one of each, so nobody could resolve them owner by owner. The existing tests
  // check the counts, never that every owner behind them is written out.
  // Amended by #34127 (@chief 2026-11-21 14:20): an unproved owner is REPORTED AND SKIPPED, never a batch stop, so the
  // run continues with the proved entries; the listing this requirement asked for stays exactly as it was.
  it("a dry run writes every unproved and every unleased owner and no longer stops on an unproved one", async () => {
    const unproved: string[] = []
    const unleased: string[] = []
    for (const suffix of ["a", "b"]) {
      // A clone with no writer lease is a live owner the batch cannot lease; its alternates name a lender store that
      // is not any repository's own `objects`, which is an object directory with no proved Git owner.
      const store = join(fixtureRoot, `store-${suffix}`)
      mkdirSync(join(store, "pack"), { recursive: true })
      mkdirSync(join(store, "info"), { recursive: true })
      const clone = join(fixtureRoot, `owner-list-${suffix}`)
      mkdirSync(clone, { recursive: true })
      git(clone, ["init", "-q", "-b", "main"])
      writeFileSync(join(clone, ".git", "objects", "info", "alternates"), `${store}\n`)
      unproved.push(store)
      unleased.push(join(clone, ".git"))
    }

    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    const report = vi.fn<(message: string) => void>()
    let result: Awaited<ReturnType<typeof retireRetainedBatch>>
    try {
      result = await retireRetainedBatch(options({ report }))
      // In-process callers own their diagnostic sink; this warning cannot escape to ambient stderr.
      expect(report).toHaveBeenCalledWith(expect.stringContaining("2 object director(ies) have no proved Git owner"))
      expect(report).toHaveBeenCalledWith(expect.stringContaining("identity-unknown-entries.txt"))
      expect(warning).not.toHaveBeenCalled()
    } finally {
      warning.mockRestore()
    }
    // No selected entry borrows from store-a or store-b, so nothing is kept for it and the batch carries on.
    expect(result.stopped).toBeUndefined()
    expect(result.rows.map((row) => row.outcome)).toEqual(["would-retire", "would-retire", "would-retire"])
    expect(result.owners?.unproved).toBe(2)
    expect(result.owners?.identityUnknownEntries).toBe(0)
    expect(readFileSync(result.owners!.unprovedList, "utf8")).toBe(`${unproved.sort().join("\n")}\n`)
    expect(readFileSync(result.owners!.identityUnknownList, "utf8")).toBe("")
    expect(result.owners?.identityUnknownBytes).toBe(
      allocatedBytes(unproved[0] as string) + allocatedBytes(unproved[1] as string),
    )
    const listed = readFileSync(result.owners!.leaseMissingList, "utf8").trimEnd().split("\n")
    expect(listed).toHaveLength(result.owners!.leaseMissing)
    expect(listed).toEqual([...listed].sort())
    expect(listed).toEqual(expect.arrayContaining(unleased))
    expect(readdirSync(root)).toHaveLength(3)
  })

  // @chief 2026-11-21 14:20 (on #34127): an unproved owner keeps the entries that borrow from it, names them, reports
  // its path and bytes, and the batch still reclaims the proved ones — instead of exiting 2 with 0 B reclaimed. The
  // never-delete half is proved by the borrowing entry still being on disk after an apply.
  it("an unproved owner keeps its borrowers and is never deleted, while the proved entries retire", async () => {
    // A real object store that is not any repository's own `objects`: the production shape of an unproved owner
    // (fixture `store-a`/`store-b` above are the same shape, named by a clone that is not a batch entry).
    const store = join(fixtureRoot, "store-x")
    mkdirSync(join(store, "pack"), { recursive: true })
    mkdirSync(join(store, "info"), { recursive: true })
    const borrower = join(root, readdirSync(root).sort()[0] as string)
    const alternates = join(borrower, "modules", "vendor", "dep", "objects", "info", "alternates")
    const declared = existsSync(alternates) ? readFileSync(alternates, "utf8") : ""
    writeFileSync(alternates, `${declared}${declared === "" || declared.endsWith("\n") ? "" : "\n"}${store}\n`)

    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    let dry: Awaited<ReturnType<typeof retireRetainedBatch>>
    let applied: Awaited<ReturnType<typeof retireRetainedBatch>>
    try {
      dry = await retireRetainedBatch(options())
      applied = await retireRetainedBatch(options({ apply: true }))
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("1 object director(ies) have no proved Git owner"))
    } finally {
      warning.mockRestore()
    }
    expect(dry.stopped).toBeUndefined()
    expect(dry.rows.find((row) => row.entry === borrower)?.outcome).toBe("kept")
    expect(dry.rows.find((row) => row.entry === borrower)?.reason).toContain("identity-unknown")
    expect(dry.rows.find((row) => row.entry === borrower)?.reason).toContain(store)
    expect(
      dry.rows.filter((row) => row.entry !== borrower).map((row) => row.outcome),
      JSON.stringify(dry.rows),
    ).toEqual(["would-retire", "would-retire"])
    expect(dry.owners?.identityUnknownEntries).toBe(1)
    expect(readFileSync(dry.owners!.identityUnknownList, "utf8")).toBe(borrower + "\t" + store + "\n")
    expect(readFileSync(dry.owners!.unprovedList, "utf8")).toBe(store + "\n")
    expect(dry.owners?.identityUnknownBytes).toBe(allocatedBytes(store))

    expect(applied.stopped).toBeUndefined()
    expect(applied.rows.find((row) => row.entry === borrower)?.outcome).toBe("kept")
    expect(readdirSync(root)).toEqual([basename(borrower)])
    expect(existsSync(join(store, "pack"))).toBe(true)
  })

  // Accepted requirement (#34920, @cto 34920-ranking-and-bare-r2 §2): a retained store whose config still names
  // its removed checkout (production: "../../../../../../var/wt/<env>/ag") is read as a detached store by every
  // gate, so the batch retires it instead of refusing at candidate contents on "cannot chdir". The existing
  // tests miss it because the fixture's module stores record no core.worktree.
  it.each([false, true])(
    "retires a store whose core.worktree names its removed checkout through every gate (apply %s)",
    async (apply) => {
      const checkout = join(fixtureRoot, "worktree-recorded")
      const previous = readdirSync(root).map((name) => join(root, name))
      expect(await runCli(["--repo", dirname(common), "worktree", "add", checkout, "HEAD"], sink(), sink())).toBe(0)
      const store = join(common, "worktrees", "worktree-recorded", "modules", "vendor", "dep")
      expect(existsSync(join(store, "config")), `module store at ${store}`).toBe(true)
      // Recorded before retention, as git records it for a live checkout: relative to the store, through
      // directories the removal deletes.
      git(fixtureRoot, [
        "config",
        "--file",
        join(store, "config"),
        "core.worktree",
        relative(store, join(checkout, "vendor", "dep")),
      ])
      expect(
        await runCli(["--repo", dirname(common), "worktree", "remove", checkout, "--retain", root], sink(), sink()),
      ).toBe(0)
      const entry = readdirSync(root)
        .map((name) => join(root, name))
        .find((candidate) => !previous.includes(candidate)) as string
      expect(readFileSync(join(entry, "modules", "vendor", "dep", "config"), "utf8")).toContain("worktree = ")
      const manifest = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }
      const result = await retireRetainedBatch(
        options({ entries: [entry], apply, clock: new Date(Date.parse(manifest.retainUntil) + 1000) }),
      )
      expect(JSON.stringify(result)).not.toContain("cannot chdir")
      expect(result.stopped, JSON.stringify(result.rows)).toBeUndefined()
      expect(
        result.rows.map((row) => row.outcome),
        JSON.stringify(result.rows),
      ).toEqual([apply ? "retired" : "would-retire"])
    },
  )

  it("apply retires every candidate in one measured lease window after an unchanged delta", async () => {
    const result = await retireRetainedBatch(options({ apply: true }))
    expect(result.stopped).toBeUndefined()
    expect(result.rows.map((row) => row.outcome)).toEqual(["retired", "retired", "retired"])
    expect(readdirSync(root)).toEqual([])
    expect(result.windows).toHaveLength(1)
    expect(result.windows[0]).toMatchObject({ delta: "unchanged" })
    expect(result.windows[0]?.holdMs).toBeGreaterThanOrEqual(result.windows[0]?.deltaMs ?? 0)
  })

  /**
   * Retained entries whose own module store holds a file object that no commit there names, so that it gets no name in
   * the lasting store (#48697); a branch of the dependency repository has it and witnesses it. Returns the new entries,
   * their branches and the last entry's object, which the dependency repository keeps as a loose one.
   */
  async function atRiskEntries(
    names: readonly string[],
  ): Promise<{ entries: string[]; branches: string[]; blob: string }> {
    const product = dirname(common)
    const dependency = join(fixtureRoot, "dependency")
    const entries: string[] = []
    const branches: string[] = []
    let blob = ""
    for (const name of names) {
      const worktree = join(fixtureRoot, name)
      expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], sink(), sink())).toBe(0)
      const dep = join(worktree, "vendor", "dep")
      const branch = `keep-${name}`
      const file = join(fixtureRoot, `${name}.ts`)
      writeFileSync(file, `export const value = "${name}"\n`)
      for (const store of [dep, dependency]) blob = git(store, ["hash-object", "-w", file])
      rmSync(file)
      const tree = execFileSync("git", ["-C", dependency, "mktree"], {
        encoding: "utf8",
        env: environment,
        input: `100644 blob ${blob}\t${name}.ts\n`,
      }).trim()
      git(dependency, ["branch", "-q", branch, git(dependency, ["commit-tree", tree, "-m", name])])
      branches.push(branch)
      const before = new Set(readdirSync(root))
      expect(
        await runCli(["--repo", product, "--json", "worktree", "remove", worktree, "--retain", root], sink(), sink()),
      ).toBe(0)
      const made = readdirSync(root).filter((entry) => !before.has(entry))
      expect(made).toHaveLength(1)
      entries.push(join(root, made[0] as string))
    }
    return { entries, branches, blob }
  }

  // AC #35062 (@cto 35047-existing-scope-0158 §1-2): members of one proof phase share one witness index, and the held
  // window joins one built from fresh reads, never the preliminary one. A witness branch deleted, or a witness store
  // whose fsck now fails, between the two passes keeps the affected entries; with no change every member retires.
  // The existing apply rows hold no at-risk objects, so custody never builds an index there and stale reuse of the
  // preliminary index into the held window would pass all of them.
  it.each(["unchanged", "witness deleted", "witness store corrupt"])(
    "members with at-risk objects share one index per phase and the held window's is fresh (%s)",
    async (change) => {
      const dependency = join(fixtureRoot, "dependency")
      const { entries, branches, blob } = await atRiskEntries(["risk-a", "risk-b"])
      const [riskA, riskB] = entries as [string, string]
      const loose = join(dependency, ".git", "objects", blob.slice(0, 2), blob.slice(2))
      expect(existsSync(loose)).toBe(true)
      const looseBytes = readFileSync(loose)
      // The fixture clock predates these entries; move it past their own retainUntil.
      const retainUntil = entries.map((entry) =>
        Date.parse(
          (JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }).retainUntil,
        ),
      )
      const spy = vi.mocked(inspectRetainedEntryInBatch)
      spy.mockClear()
      try {
        const result = await retireRetainedBatch(
          options({
            apply: true,
            clock: new Date(Math.max(eligible.getTime(), ...retainUntil) + 1000),
            afterScan: () => {
              if (change === "witness deleted") git(dependency, ["branch", "-q", "-D", branches[1] as string])
              if (change === "witness store corrupt") rmSync(loose)
            },
          }),
        )
        const calls = spy.mock.calls.map((call, at) => ({ call, result: spy.mock.results[at] }))
        const pre = calls.filter(({ call }) => call[0].artifactDir?.endsWith("/pre") === true)
        const held = calls.filter(({ call }) => call[0].artifactDir?.endsWith("/held") === true)
        expect(pre).toHaveLength(5)
        // Positive control: both new members reached custody and found their own branch in the preliminary pass.
        for (const [entry, branch] of [
          [riskA, branches[0]],
          [riskB, branches[1]],
        ] as const) {
          const found = pre.find(({ call }) => call[0].entry === entry)
          const proof = (await found?.result?.value) as Awaited<ReturnType<typeof inspectRetainedEntryInBatch>>
          expect(proof.verdict, proof.reasons.join("; ")).toBe("candidate")
          expect(proof.witnesses).toEqual(
            expect.arrayContaining([expect.objectContaining({ ref: `refs/heads/${branch}` })]),
          )
        }
        const outcome = (entry: string): string | undefined => result.rows.find((row) => row.entry === entry)?.outcome
        if (change === "unchanged") {
          expect(result.rows.map((row) => row.outcome)).toEqual(result.rows.map(() => "retired"))
          expect(readdirSync(root)).toEqual([])
        } else if (change === "witness deleted") {
          expect(outcome(riskA)).toBe("retired")
          expect(outcome(riskB)).toBe("kept")
          expect(result.rows.find((row) => row.entry === riskB)?.reason).toContain("preliminary and held proofs differ")
          expect(existsSync(riskB)).toBe(true)
        } else {
          expect(outcome(riskA)).toBe("kept")
          expect(outcome(riskB)).toBe("kept")
          expect(existsSync(riskA)).toBe(true)
          expect(existsSync(riskB)).toBe(true)
        }
        // Every preliminary member got one scope, every held member a second, fresh one.
        expect(new Set(pre.map(({ call }) => call[3])).size).toBe(1)
        expect(pre[0]?.call[3]).toBeDefined()
        expect(new Set(held.map(({ call }) => call[3])).size).toBe(1)
        expect(held[0]?.call[3]).toBeDefined()
        expect(held[0]?.call[3]).not.toBe(pre[0]?.call[3])
      } finally {
        if (!existsSync(loose)) writeFileSync(loose, looseBytes)
        for (const branch of branches) {
          if (git(dependency, ["branch", "--list", branch]) !== "") git(dependency, ["branch", "-q", "-D", branch])
        }
      }
    },
    180_000,
  )

  // AC #35062 (@cto 35062-vanished-witness-go-0445): custody now drops a witness store that is gone by ENOENT, but the
  // held phase is unchanged. A witness store outside every entry that existed at the scan and is removed before the
  // lease window still ends the batch through the estate delta, and nothing is deleted.
  /**
   * @failure #33010 (@cto c9e2666a, a6752202): a vanished store outside the selection is no longer a delta stop, so the
   *          witness an entry's custody proof leaned on can disappear without ending the batch. The entry's held
   *          re-verification builds its witness index from fresh reads, so it must keep the entry; if it did not, that
   *          exemption would delete the only copy.
   */
  it.each(["stays", "vanishes after the scan"])(
    "an entry whose only witness is an outside clone: the clone %s, and the held proof decides",
    async (arm) => {
      const dependency = join(fixtureRoot, "dependency")
      const { entries, branches } = await atRiskEntries(["risk-c"])
      const [riskC] = entries as [string]
      const spare = join(fixtureRoot, "spare-witness")
      git(fixtureRoot, ["clone", "-q", "--no-local", dependency, spare])
      const spareStore = join(spare, ".git", "objects")
      // The clone holds risk-c's commit as its own branch; the dependency no longer does, so the clone is its only witness.
      for (const branch of branches) {
        git(spare, ["branch", "-q", branch, `origin/${branch}`])
        git(dependency, ["branch", "-q", "-D", branch])
      }
      const retainUntil = entries.map((entry) =>
        Date.parse(
          (JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }).retainUntil,
        ),
      )
      try {
        const result = await retireRetainedBatch(
          options({
            apply: true,
            clock: new Date(Math.max(eligible.getTime(), ...retainUntil) + 1000),
            ...(arm === "stays" ? {} : { afterScan: () => rmSync(spare, { recursive: true, force: true }) }),
          }),
        )
        const row = result.rows.find((candidate) => candidate.entry === riskC)
        if (arm === "stays") {
          // Control: with its witness in place the entry retires, so the clone really is what its proof rests on.
          expect(row?.outcome, JSON.stringify(result.rows)).toBe("retired")
          return
        }
        // The delta counts the vanished clone and does not stop; the held re-verification, reading fresh, keeps risk-c.
        expect(result.windows[0], JSON.stringify(result.windows)).toMatchObject({ delta: "unchanged" })
        expect(result.windows.reduce((sum, window) => sum + window.vanishedStores, 0)).toBeGreaterThan(0)
        expect(row?.outcome, JSON.stringify(result.rows)).toBe("kept")
        expect(existsSync(riskC)).toBe(true)
        expect(existsSync(spareStore)).toBe(false)
      } finally {
        rmSync(spare, { recursive: true, force: true })
        for (const branch of branches) {
          if (git(dependency, ["branch", "--list", branch]) !== "") git(dependency, ["branch", "-q", "-D", branch])
        }
      }
    },
    180_000,
  )

  // Accepted requirement: a bounded lease ends with named remaining entries; the old multi-window loop
  // mistakes its own first deletion for an outsider's estate change when it reuses the original scan.
  it("ends after one lease window when the budget expires, naming the remaining entries", async () => {
    const input = options()
    const first = input.entries[0] as string
    const result = await retireRetainedBatch({
      ...input,
      apply: true,
      holdBudgetMs: 100,
      monotonic: () => (existsSync(first) ? 0 : 1000),
    })
    expect(result.rows.map((row) => row.outcome)).toEqual(["retired", "kept", "kept"])
    expect(result.windows).toHaveLength(1)
    expect(result.stopped).toContain("lease budget")
    expect(result.stopped).not.toContain("census-shifted")
    expect(result.rows.slice(1).every((row) => row.reason.includes("lease budget"))).toBe(true)
  })

  // #42533 (@cto 1fed80e2): on hab1 the delta alone took 112 s against the 60 s budget, so every candidate was kept
  // "lease budget exhausted" without one being tried. #45701 (@cto f2049fe0) moved that walk before the lease, so the
  // budget is the whole hold again and the walk spends none of it. From the scan on, each clock read here is 60 ms later,
  // so a walk that reads the clock already spends more than the 100 ms budget if the budget counts it.
  it("a long walk before the lease spends none of the hold budget, so an entry still retires", async () => {
    let now = 0
    let step = 0
    const result = await retireRetainedBatch({
      ...options(),
      apply: true,
      holdBudgetMs: 100,
      afterScan: () => {
        step = 60
      },
      monotonic: () => (now += step),
    })
    expect(result.rows[0]?.outcome, result.rows[0]?.reason).toBe("retired")
    expect(result.windows).toHaveLength(1)
  })

  // CTO d35ae483: a killed/failed recursive deletion must leave an incomplete entry excluded by the next
  // census. Existing failure tests concern proof/pointer cleanup, not interruption with store files remaining.
  it("removes the manifest before bulk deletion so an interrupted remainder cannot be selected again", async () => {
    const input = options({ apply: true })
    const first = input.entries[0] as string
    const fs = await vi.importActual<typeof import("node:fs")>("node:fs")
    const original = fs.rmSync
    const removal = vi.mocked(rmSync).mockImplementation((path, opts) => {
      if (String(path) === first && opts?.recursive) {
        original(join(first, "modules", "vendor", "dep", "objects"), { recursive: true })
        throw new Error("fixture interruption during bulk removal")
      }
      return original(path, opts)
    })
    try {
      const result = await retireRetainedBatch(input)
      expect(result.rows.map((row) => row.outcome)).toEqual(["failed", "kept", "kept"])
      expect(result.stopped).toContain("retirement-partial")
      expect(existsSync(join(first, "modules"))).toBe(true)
      expect(existsSync(join(first, "modules", "vendor", "dep", "objects"))).toBe(false)
      expect(existsSync(join(first, "manifest.json"))).toBe(false)
    } finally {
      removal.mockImplementation(original)
    }
  })

  // @cto dc77f630 condition 3, rescoped by @cto 2026-11-25 (#33010): a writer that takes no lease (a hand-run
  // clone) is caught by the delta, not the lease — and the delta stops only when the new borrower names an entry
  // this window deletes. A clone borrowing the product's own submodule store is churn: nothing it borrows is going.
  it("a lease-free clone borrowing a store this batch does not delete is churn, and the batch retires", async () => {
    const lender = join(common, "modules", "vendor", "dep", "objects")
    const result = await retireRetainedBatch(
      options({
        apply: true,
        afterScan: () => {
          const objects = join(fixtureRoot, "hand-clone", ".git", "objects")
          mkdirSync(join(objects, "info"), { recursive: true })
          mkdirSync(join(objects, "pack"), { recursive: true })
          writeFileSync(join(objects, "info", "alternates"), `${lender}\n`)
        },
      }),
    )
    expect(result.stopped).toBeUndefined()
    expect(result.rows.map((row) => row.outcome)).toEqual(["retired", "retired", "retired"])
    expect(result.windows).toEqual([
      expect.objectContaining({ delta: "unchanged", discoveredStores: expect.any(Number) }),
    ])
    expect(existsSync(join(fixtureRoot, "hand-clone"))).toBe(true)
  })

  // The case the rescoped delta exists for: a borrower of a SELECTED entry can appear anywhere, so the window's
  // bounded discovery walk must read it and stop before anything is deleted.
  it.each(["managed", "borrower-only"])(
    "a lease-free %s clone appearing between scan and delta keeps its selected lender",
    async (scope) => {
      const [first] = readdirSync(root).sort() as [string]
      const lender = join(root, first, "modules", "vendor", "dep", "objects")
      const extraRoot = mkdtempSync(join(tmpdir(), "git-super-borrower-delta-"))
      try {
        const borrower = join(scope === "managed" ? fixtureRoot : extraRoot, "hand-clone")
        const result = await retireRetainedBatch(
          options({
            apply: true,
            ...(scope === "borrower-only" ? { borrowerNamespaceRoots: [extraRoot] } : {}),
            afterScan: () => {
              const objects = join(borrower, ".git", "objects")
              mkdirSync(join(objects, "info"), { recursive: true })
              mkdirSync(join(objects, "pack"), { recursive: true })
              writeFileSync(join(objects, "info", "alternates"), `${lender}\n`)
            },
          }),
        )
        expect(result.stopped).toContain("census-shifted")
        expect(result.stopped).toContain(borrower)
        expect(result.rows.map((row) => row.outcome)).toEqual(["kept", "kept", "kept"])
        expect(readdirSync(root)).toHaveLength(3)
        expect(result.windows).toEqual([expect.objectContaining({ entries: [], delta: "changed" })])
      } finally {
        // raw-delete-allow: the borrower namespace is a mkdtemp fixture created by this test.
        rmSync(extraRoot, { recursive: true, force: true })
      }
    },
  )

  // @cto 2026-11-14 (34127 REVISE): the shape a churning worktree leaves mid-scan. A recorded store that is GONE by
  // the time the lease window opens is caught by the estate delta, not by the owner pass — so any future rule that
  // admits absence has to relax THIS stop, not just the identity-unknown one. Characterization: the stop is the
  // expected behaviour and this test must fail loudly if a change quietly admits it.
  it("a recorded store removed between the scan and the lease window ends the batch, named by the estate delta", async () => {
    // Inside an entry, so the owner pass skips it (entries are the deletion set, not lease owners) and the DELTA is
    // the first gate that can see it go. This is the gate a future "admit absence" rule would have to relax.
    const [first] = readdirSync(root).sort() as [string]
    const vanishing = join(root, first, "modules", "vendor", "vanishing", "objects")
    mkdirSync(join(vanishing, "info"), { recursive: true })
    mkdirSync(join(vanishing, "pack"), { recursive: true })
    const result = await retireRetainedBatch(
      options({ apply: true, afterScan: () => rmSync(vanishing, { recursive: true, force: true }) }),
    )
    expect(result.stopped).toContain("census-shifted")
    expect(result.stopped).toContain(`object directory ${vanishing} inside a selected entry vanished`)
    expect(result.stopped).not.toContain("identity-unknown")
    expect(
      result.rows.every((row) => row.outcome === "kept"),
      JSON.stringify(result.rows),
    ).toBe(true)
    expect(readdirSync(root)).toHaveLength(3)
    expect(result.windows).toEqual([expect.objectContaining({ entries: [], delta: "changed" })])
  })

  // @cto 2026-11-14 (34127): the undirected walk that used to keep every alternates-connected store is gone. A live
  // owner with no lease protects the stores it BORROWS FROM (survivorIntoRemoval / entryView), never a sibling that
  // merely borrows from the same common store: alternates is borrower -> lender, one direction only. Amends
  // @cto 76cc52e6, whose guard was kept for the lender case and deleted for the sibling case (see the next test).
  // #45701 (@cto c7db9a14 (a)): the walk runs before the lease, so a writer that takes a lease this window takes,
  // between the walk and the window, is caught by the take count beside that lease, and the window deletes nothing:
  // a time stop the next pass retries. The common lease and an outside owner's lease alike.
  it.each([
    ["the common lease", () => join(common, "yrd-worktree-mutations")],
    ["an outside owner's lease", () => join(common, "modules", "vendor", "dep", "yrd-worktree-mutations")],
  ])("a writer taking %s between the walk and the window ends it with nothing deleted", async (_, lockDir) => {
    const result = await retireRetainedBatch(
      options({ apply: true, afterWalk: async () => (await acquireExclusive(lockDir(), { timeoutMs: 0 })).release() }),
    )
    expect(result.stoppedKind, result.stopped).toBe("taken")
    expect(result.stopped).toContain(
      `writer-taken: ${join(lockDir(), "writer.lock")} was taken 1 time(s) by another writer`,
    )
    expect(result.stopped).toContain("the window deleted nothing")
    expect(
      result.rows.every((row) => row.outcome === "kept"),
      JSON.stringify(result.rows),
    ).toBe(true)
    expect(readdirSync(root)).toHaveLength(3)
    expect(result.windows).toEqual([expect.objectContaining({ entries: [], delta: "unchanged" })])
  })

  // #45701 (@cto c7db9a14 (b)): a writer killed while it holds the lease never releases it, and its lease file is left
  // behind; it counted on taking, so the window still sees it.
  it("a writer killed while holding the common lease still ends the window with nothing deleted", async () => {
    const lockDir = join(common, "yrd-worktree-mutations")
    const exclusive = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "exclusive.ts")
    const script = `const { acquireExclusive } = await import(${JSON.stringify(exclusive)}); await acquireExclusive(${JSON.stringify(lockDir)}, { timeoutMs: 0 }, "killed writer"); console.log("taken"); setInterval(() => {}, 1000)`
    const result = await retireRetainedBatch(
      options({
        apply: true,
        afterWalk: async () => {
          const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "inherit"] })
          const exited = new Promise<unknown>((resolve) => child.once("exit", resolve))
          await new Promise<void>((resolve, reject) => {
            child.stdout.on("data", (chunk) => String(chunk).includes("taken") && resolve())
            void exited.then((code) =>
              reject(new Error(`the writer exited (${String(code)}) before it took the lease`)),
            )
          })
          child.kill("SIGKILL")
          await exited
        },
      }),
    )
    expect(result.stoppedKind, result.stopped).toBe("taken")
    expect(result.stopped).toContain("was taken 1 time(s) by another writer")
    expect(
      result.rows.every((row) => row.outcome === "kept"),
      JSON.stringify(result.rows),
    ).toBe(true)
    expect(readdirSync(root)).toHaveLength(3)
  })

  // #45701 (@cto c7db9a14 (c)): retention counts its own takes too; with no other writer, an earlier pass never ends
  // the next, because each pass reads the counts afresh before its walk.
  it("with no other writer, retention's own earlier pass never ends the next one", async () => {
    const input = options()
    const first = input.entries[0] as string
    const one = await retireRetainedBatch({
      ...input,
      apply: true,
      holdBudgetMs: 100,
      monotonic: () => (existsSync(first) ? 0 : 1000),
    })
    expect(one.rows.map((row) => row.outcome)).toEqual(["retired", "kept", "kept"])
    const two = await retireRetainedBatch(options({ apply: true }))
    expect(two.stopped, JSON.stringify(two.rows)).toBeUndefined()
    expect(two.rows.map((row) => row.outcome)).toEqual(["retired", "retired"])
    expect(readdirSync(root)).toEqual([])
  })

  it("a live owner with no lease does not keep a sibling borrower of the same common store", async () => {
    const lock = join(common, "modules", "vendor", "dep", "yrd-worktree-mutations", "writer.lock")
    const keptAside = `${lock}.moved`
    cpSync(lock, keptAside)
    rmSync(lock)
    try {
      const dry = await retireRetainedBatch(options())
      expect(dry.owners?.liveUnleased).toBe(1)
      expect(dry.stopped).toBeUndefined()
      expect(
        dry.rows.map((row) => row.outcome),
        JSON.stringify(dry.rows),
      ).toEqual(["would-retire", "would-retire", "would-retire"])
      const applied = await retireRetainedBatch(options({ apply: true }))
      expect(applied.stopped).toBeUndefined()
      expect(applied.rows.map((row) => row.outcome)).toEqual(["retired", "retired", "retired"])
      expect(readdirSync(root)).toHaveLength(0)
    } finally {
      cpSync(keptAside, lock)
      rmSync(keptAside)
    }
  })

  // #41781: Yrd's queue holds an outside owner's writer lease (its repo, per worktree removal) for seconds at a time.
  // One try at the window's start stopped every scheduled drain that met it; the window now waits, bounded, and past
  // the wait still stops with the held lease named and nothing deleted.
  it("waits for a briefly held outside owner lease, then retires", async () => {
    const lock = join(common, "modules", "vendor", "dep", "yrd-worktree-mutations", "writer.lock")
    const held = tryAcquireFlock(lock, { create: false })
    expect(held?.held).toBe(true)
    let released = false
    const release = (): void => {
      if (released) return
      released = true
      held?.release()
    }
    // Released on the batch's own word that a try was refused and it is waiting, never on a wall-clock timer: under
    // host load 55-114 the scan before the window outlasted a 300 ms timer, so the lease was free before the first
    // try and nothing waited.
    const lines: string[] = []
    const report = (line: unknown): void => {
      lines.push(String(line))
      if (String(line).includes(`owner writer lease ${lock} is held; waiting`)) release()
    }
    try {
      const applied = await retireRetainedBatch(options({ apply: true, report }))
      expect(applied.stopped, JSON.stringify(applied.rows)).toBeUndefined()
      expect(applied.rows.map((row) => row.outcome)).toEqual(["retired", "retired", "retired"])
      expect(readdirSync(root)).toHaveLength(0)
      expect(lines.some((line) => /waited \d+ ms \(\d+ retr(y|ies)\) for a held owner writer lease/u.test(line))).toBe(
        true,
      )
    } finally {
      release()
    }
  })

  it("stops naming the held outside owner lease once the wait is spent, deleting nothing", async () => {
    const lock = join(common, "modules", "vendor", "dep", "yrd-worktree-mutations", "writer.lock")
    using held = tryAcquireFlock(lock, { create: false })
    expect(held?.held).toBe(true)
    // The batch says it is waiting when the wait starts (b89907b); without a sink that line reached console.warn.
    const lines: string[] = []
    const applied = await retireRetainedBatch(
      options({ apply: true, leaseWaitMs: 600, report: (line) => lines.push(String(line)) }),
    )
    expect(applied.stopped).toContain(`writer lease ${lock} is held`)
    expect(lines.filter((line) => line.includes(`owner writer lease ${lock} is held; waiting`))).toHaveLength(1)
    expect(applied.rows.every((row) => row.outcome === "kept")).toBe(true)
    expect(readdirSync(root)).toHaveLength(3)
  })

  /** One outside owner the window must lease, removed while the window waits on its held lease, as the queue's worktree
   * removal does: the Git directory goes, then the lease frees. Without `lend` the owner is a stand-alone repository.
   * With it, the owner is a live product worktree's module (as /hh/dev/.git/worktrees/41773/modules/ag was), and one
   * more entry is sealed by the real retention writer from a worktree whose module borrows from it. */
  async function vanishingOwnerRun(
    lend = false,
    tie?: (owner: string) => (entry: string) => readonly string[],
  ): Promise<{
    applied: Awaited<ReturnType<typeof retireRetainedBatch>>
    owner: string
    lines: string[]
    borrower?: string
  }> {
    const product = dirname(common)
    const checkout = join(fixtureRoot, "vanishing-owner")
    let owner = join(checkout, ".git")
    const gone = [checkout]
    let borrower: string | undefined
    let clock = eligible
    if (lend) {
      expect(await runCli(["--repo", product, "worktree", "add", checkout, "HEAD"], sink(), sink())).toBe(0)
      owner = git(join(checkout, "vendor", "dep"), ["rev-parse", "--absolute-git-dir"])
      gone.push(join(common, "worktrees", basename(checkout)))
      const lending = join(fixtureRoot, "lending-checkout")
      const before = new Set(readdirSync(root))
      expect(await runCli(["--repo", product, "worktree", "add", lending, "HEAD"], sink(), sink())).toBe(0)
      const module = git(join(lending, "vendor", "dep"), ["rev-parse", "--absolute-git-dir"])
      writeFileSync(join(module, "objects", "info", "alternates"), `${join(owner, "objects")}\n`, { flag: "a" })
      let errors = ""
      const stderr = { write: (value: string) => void (errors += value) }
      expect(
        await runCli(["--repo", product, "worktree", "remove", lending, "--retain", root], sink(), stderr),
        errors,
      ).toBe(0)
      borrower = join(root, readdirSync(root).find((name) => !before.has(name)) as string)
      const manifest = JSON.parse(readFileSync(join(borrower, "manifest.json"), "utf8")) as { retainUntil: string }
      clock = new Date(Date.parse(manifest.retainUntil) + 1000)
    } else {
      git(fixtureRoot, ["init", "-q", "-b", "main", checkout])
    }
    const held = tryAcquireFlock(join(owner, "yrd-worktree-mutations", "writer.lock"))
    expect(held?.held).toBe(true)
    const removeOwner = (): void => {
      for (const path of gone) rmSync(path, { recursive: true, force: true })
    }
    // The queue removes the worktree while it holds that lease: the owner goes, then the lease frees, at the moment the
    // window is waiting on it. A timer cannot place that moment; under load the scan alone outran 300 ms, the owner was
    // gone before the window, and the run took the before-the-window path instead.
    let waited = false
    const onLeaseWait = (): void => {
      if (waited) return
      waited = true
      removeOwner()
      held?.release()
    }
    const lines: string[] = []
    try {
      const applied = await retireRetainedBatch(
        options({
          apply: true,
          clock,
          report: (line) => lines.push(String(line)),
          onLeaseWait,
          ...(tie === undefined ? {} : { censusExtra: tie(owner) }),
        }),
      )
      return { applied, owner, lines, ...(borrower === undefined ? {} : { borrower }) }
    } finally {
      held?.release()
      removeOwner()
    }
  }

  /**
   * @failure #42533 (@cto f7f9ee21 (a)): the queue holds a repo's writer lease to remove one of its worktrees, so the
   * owner whose lease the window waits on can be gone when the lease frees. The retry met ENOENT on that owner's own
   * path and stopped the whole batch: hab1 2026-12-09, /hh/dev/.git/worktrees/41773/modules/ag, 0 of 16 retired after
   * 27 min. An owner tied to no entry now just leaves the lease set, named, and every entry still retires.
   */
  it("an outside owner that vanishes while its lease is awaited no longer stops the batch", async () => {
    const { applied, owner, lines } = await vanishingOwnerRun()
    expect(applied.stopped, JSON.stringify(applied.rows)).toBeUndefined()
    expect(applied.rows.map((row) => row.outcome)).toEqual(["retired", "retired", "retired"])
    expect(readdirSync(root)).toHaveLength(0)
    expect(applied.windows[0]?.vanishedMidRun).toEqual([{ owner, path: owner, entries: [] }])
    expect(lines.some((line) => line.includes(`outside owner ${owner} vanished during the run`))).toBe(true)
  })

  // The hab1 shape exactly: the owner is a live worktree's module under the common directory, so owners nest and the
  // missing path is the module's own Git directory. A copy that borrowed from that module is re-proved under the
  // lease after the module is gone; its census no longer names the owner, so it retires like the rest.
  it("a worktree module removed while its lease is awaited (the hab1 case) no longer stops the batch", async () => {
    const { applied, owner, lines, borrower } = await vanishingOwnerRun(true)
    expect(applied.stopped, JSON.stringify(applied.rows)).toBeUndefined()
    expect(owner).toContain(join(".git", "worktrees", "vanishing-owner", "modules"))
    expect(applied.rows.map((row) => row.outcome)).toEqual(["retired", "retired", "retired", "retired"])
    expect(applied.rows.map((row) => row.entry)).toContain(borrower)
    expect(readdirSync(root)).toHaveLength(0)
    expect(applied.windows[0]?.vanishedMidRun).toEqual([{ owner, path: owner, entries: [] }])
    expect(lines.some((line) => line.includes(`outside owner ${owner} vanished during the run`))).toBe(true)
  })

  // @cto 95111154: the other half of the rule. An entry whose census DOES tie it to the vanished owner is kept, named
  // with the reason, and only it: the rest still retire.
  it("an entry whose census ties it to an owner that vanishes mid-run is kept with the reason, and the rest retire", async () => {
    const tied = join(root, (readdirSync(root).sort() as [string])[0])
    const { applied, owner, lines } = await vanishingOwnerRun(
      false,
      (vanishing) => (entry) => (entry === tied ? [join(vanishing, "objects")] : []),
    )
    expect(applied.stopped, JSON.stringify(applied.rows)).toBeUndefined()
    const row = applied.rows.find((candidate) => candidate.entry === tied)
    expect(row?.outcome, JSON.stringify(applied.rows)).toBe("kept")
    expect(row?.reason).toBe(
      `skipped: outside owner ${owner} vanished during the run (${owner}); this entry's census ties it to that owner, so it is kept for a fresh scan`,
    )
    expect(applied.rows.filter((candidate) => candidate.entry !== tied).map((candidate) => candidate.outcome)).toEqual([
      "retired",
      "retired",
    ])
    expect(readdirSync(root).map((name) => join(root, name))).toEqual([tied])
    expect(applied.windows[0]?.vanishedMidRun).toEqual([{ owner, path: owner, entries: [tied] }])
    expect(
      lines.some((line) => line.includes(`vanished during the run (${owner}); kept 1 entry tied to it: ${tied}`)),
    ).toBe(true)
  })

  // The control the deletion above must not lose: a live owner with no lease that BORROWS FROM a candidate keeps it,
  // through the directed survivor check rather than any traversal of the store graph.
  it("a live owner with no lease keeps the entry it borrows from, named as a survivor", async () => {
    const [candidate] = readdirSync(root).sort() as [string]
    const entry = join(root, candidate)
    const borrower = join(fixtureRoot, "live-borrower", ".git")
    mkdirSync(join(borrower, "objects", "info"), { recursive: true })
    mkdirSync(join(borrower, "objects", "pack"), { recursive: true })
    writeFileSync(
      join(borrower, "objects", "info", "alternates"),
      `${join(entry, "modules", "vendor", "dep", "objects")}\n`,
    )
    try {
      const result = await retireRetainedBatch({ ...options({ apply: true }), entries: [entry] })
      const row = result.rows.find((candidate) => candidate.entry === entry)
      expect(row?.outcome, JSON.stringify(result.rows)).toBe("kept")
      expect(row?.reason).toContain("survivor borrower(s) into")
      expect(readdirSync(root)).toHaveLength(3)
      expect(result.owners?.liveUnleased).toBeGreaterThan(0)
    } finally {
      rmSync(join(fixtureRoot, "live-borrower"), { recursive: true, force: true })
    }
  })

  // @cto 76cc52e6: an owner inside a retained store whose env is closed (its manifest path is gone) cannot write,
  // so it needs no lease; the delta covers it. The third store stays out of the batch, so its module gitdirs are
  // outside owners with no writer.lock (the fixture only creates leases outside the root).
  it("owners inside a retained store of a closed env need no lease", async () => {
    const names = readdirSync(root).sort()
    const entries = names.slice(0, 2).map((name) => join(root, name))
    const result = await retireRetainedBatch({ ...options({ apply: true }), entries })
    expect(result.stopped).toBeUndefined()
    expect(result.owners?.cold).toBeGreaterThan(0)
    expect(result.owners?.liveUnleased).toBe(0)
    expect(result.rows.map((row) => row.outcome)).toEqual(["retired", "retired"])
    expect(readdirSync(root)).toEqual(names.slice(2))
  })

  // A present worktree keeps the owner live. A path under a regular file cannot exist, so ENOTDIR is absence proof
  // like ENOENT (#34920): historical namespace ancestors such as hh-dev%23main are now retirement-receipt files.
  it.each(["directory", "ancestor-file"])("a retained-store owner's absence proof (%s)", async (kind) => {
    const names = readdirSync(root).sort()
    const entries = names.slice(0, 2).map((name) => join(root, name))
    const manifest = JSON.parse(readFileSync(join(root, names[2] as string, "manifest.json"), "utf8")) as {
      path: string
    }
    rmSync(join(root, names[2] as string, "modules", "vendor", "dep", "yrd-worktree-mutations", "writer.lock"))
    const ancestor = join(fixtureRoot, "blocked-owner-parent")
    if (kind === "ancestor-file") {
      cpSync(
        join(root, names[2] as string, "modules", "vendor", "dep"),
        join(root, names[2] as string, "modules", "vendor", "other"),
        { recursive: true },
      )
      writeFileSync(ancestor, "not a directory\n")
      manifest.path = join(ancestor, "old-worktree")
      writeFileSync(join(root, names[2] as string, "manifest.json"), JSON.stringify(manifest))
    } else mkdirSync(manifest.path, { recursive: true })
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      const result = await retireRetainedBatch({ ...options(), entries })
      expect(result.owners?.coldProofFailedOwners).toEqual([])
      expect(result.owners?.coldProofFailed).toBe(0)
      if (kind === "ancestor-file") {
        expect(warning).not.toHaveBeenCalledWith(expect.stringContaining("ENOTDIR"))
        expect(result.owners?.liveUnleased).toBe(0)
        expect(result.rows.map((row) => row.outcome)).toEqual(["would-retire", "would-retire"])
      } else {
        expect(result.owners?.liveUnleased).toBeGreaterThan(0)
      }
    } finally {
      warning.mockRestore()
      rmSync(kind === "ancestor-file" ? ancestor : manifest.path, { recursive: true, force: true })
    }
  })

  it("an unrelated live owner with no lease does not stop retirement", async () => {
    const unrelated = join(fixtureRoot, "unrelated")
    mkdirSync(unrelated)
    git(unrelated, ["init", "-q"])
    git(unrelated, [
      "-c",
      "user.name=fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "commit",
      "--allow-empty",
      "-q",
      "-m",
      "unrelated",
    ])
    const result = await retireRetainedBatch(options({ apply: true }))
    expect(result.owners?.liveUnleased).toBe(1)
    expect(result.stopped).toBeUndefined()
    expect(
      result.rows.map((row) => row.outcome),
      JSON.stringify(result.rows),
    ).toEqual(["retired", "retired", "retired"])
  })

  /** Point the third store's manifest under a regular file and drop its lease, so only cold proof can clear it. */
  function strandThirdStore(): { entries: string[]; ancestor: string } {
    const names = readdirSync(root).sort()
    const third = join(root, names[2] as string)
    const manifest = JSON.parse(readFileSync(join(third, "manifest.json"), "utf8")) as { path: string }
    rmSync(join(third, "modules", "vendor", "dep", "yrd-worktree-mutations", "writer.lock"))
    const ancestor = join(fixtureRoot, "blocked-owner-parent")
    writeFileSync(ancestor, "not a directory\n")
    manifest.path = join(ancestor, "old-worktree")
    writeFileSync(join(third, "manifest.json"), JSON.stringify(manifest))
    return { entries: names.slice(0, 2).map((name) => join(root, name)), ancestor }
  }

  // ENOTDIR is absence. A directory replacing the non-directory ancestor does not revive its recorded worktree.
  it.each(["absent", "ancestor-dir"])(
    "classifies a worktree recorded under a non-directory as absent (%s)",
    async (mode) => {
      const { entries, ancestor } = strandThirdStore()
      try {
        const result = await retireRetainedBatch({
          ...options({
            apply: true,
            afterScan: () => {
              if (mode === "absent") return
              rmSync(ancestor)
              mkdirSync(ancestor)
            },
          }),
          entries,
        })
        expect(result.owners?.coldProofFailed).toBe(0)
        expect(result.owners?.liveUnleased).toBe(0)
        expect(result.stopped, JSON.stringify(result.rows)).toBeUndefined()
        expect(result.rows.map((row) => row.outcome)).toEqual(["retired", "retired"])
        expect(readdirSync(root)).toHaveLength(1)
      } finally {
        rmSync(ancestor, { recursive: true, force: true })
      }
    },
  )

  // @cto 34920-retention-calls-r1 item 2: unreadable cold evidence (here a malformed manifest) is incomplete owner
  // evidence. The dry run still reports but stops, apply deletes nothing, and the CLI exits 2 for both.
  it.each([false, true])("unreadable cold evidence stops the batch before any deletion (apply=%s)", async (apply) => {
    const names = readdirSync(root).sort()
    const third = join(root, names[2] as string)
    rmSync(join(third, "modules", "vendor", "dep", "yrd-worktree-mutations", "writer.lock"))
    writeFileSync(join(third, "manifest.json"), "{ not json")
    const entries = names.slice(0, 2).map((name) => join(root, name))
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined)
    try {
      // Library at an eligible clock: the stop alone decides, every other gate passes.
      const direct = await retireRetainedBatch({ ...options({ apply }), entries })
      expect(direct.stopped).toContain("@gate/retention-cold-proof: cold-proof-incomplete")
      expect(direct.owners?.coldProofFailed).toBeGreaterThan(0)
      expect(
        direct.rows.map((row) => row.outcome),
        JSON.stringify(direct.rows),
      ).toEqual(apply ? ["kept", "kept"] : ["would-retire", "would-retire"])
      expect(direct.windows).toEqual([])
      expect(readdirSync(root)).toHaveLength(3)
      expect(warning).toHaveBeenCalledWith(expect.stringContaining("stops before any deletion"))
      warning.mockClear()
      // The existing standalone and chunked CLI must deliver the same warning to its supplied stderr.
      // Direct library coverage cannot catch a dropped CommandContext.report at either command node.
      for (const chunked of [false, true]) {
        let output = ""
        let errors = ""
        const code = await runCli(
          [
            "--repo",
            dirname(common),
            "--json",
            "worktree",
            "retention",
            "retire-batch",
            "--root",
            root,
            "--common",
            common,
            "--namespace",
            fixtureRoot,
            "--artifact-dir",
            join(fixtureRoot, "artifacts"),
            ...(apply ? ["--apply"] : []),
            ...(chunked ? ["--chunk-size", "2"] : []),
            ...entries,
          ],
          {
            write: (value) => {
              output += value
            },
          },
          {
            write: (value) => {
              errors += value
            },
          },
        )
        const report = chunked
          ? (JSON.parse(output) as RetentionChunkResult).chunks[0]
          : (JSON.parse(output) as RetentionBatchResult)
        expect(code, output).toBe(2)
        expect(report?.stopped).toContain("@gate/retention-cold-proof: cold-proof-incomplete")
        expect(report?.owners?.coldProofFailed).toBeGreaterThan(0)
        expect(report?.rows.map((row) => row.entry)).toEqual(entries)
        expect(report?.rows.every((row) => row.outcome !== "retired")).toBe(true)
        expect(errors).toContain(`cannot prove cold owner ${join(third, "modules", "vendor", "dep")}`)
        expect(errors).toContain("batch stops before any deletion\n")
        expect(warning).not.toHaveBeenCalled()
        expect(readdirSync(root)).toHaveLength(3)
      }
    } finally {
      warning.mockRestore()
    }
  })

  it.each([false, true])(
    "distinguishes an unrelated revival from a new borrower at the held delta (borrows=%s)",
    async (borrows) => {
      const owner = join(common, "worktrees", "cold-owner")
      mkdirSync(owner, { recursive: true })
      git(owner, ["init", "--bare", "-q"])
      git(owner, ["fetch", "-q", join(fixtureRoot, "dependency"), "main:refs/heads/main"])
      git(owner, ["symbolic-ref", "HEAD", "refs/heads/main"])
      const worktree = join(fixtureRoot, "revived-owner")
      const gitdir = join(owner, "gitdir")
      writeFileSync(gitdir, `${join(worktree, ".git")}\n`)
      const lender = join(root, readdirSync(root).sort()[0]!)
      const alternates = join(owner, "objects", "info", "alternates")
      const result = await retireRetainedBatch(
        options({
          apply: true,
          afterScan: () => {
            mkdirSync(worktree)
            if (borrows) writeFileSync(alternates, `${join(lender, "modules", "vendor", "dep", "objects")}\n`)
          },
        }),
      )
      expect(result.owners?.cold).toBeGreaterThan(0)
      expect(result.owners?.liveUnleased).toBe(0)
      if (borrows) {
        expect(result.stopped, JSON.stringify(result.rows)).toContain(
          `alternates file ${alternates} now names selected entry ${lender}`,
        )
        expect(result.rows.find((row) => row.entry === lender)?.outcome).toBe("kept")
        expect(readdirSync(root)).toHaveLength(3)
      } else {
        expect(result.stopped).toBeUndefined()
        expect(
          result.rows.map((row) => row.outcome),
          JSON.stringify(result.rows),
        ).toEqual(["retired", "retired", "retired"])
      }
    },
  )

  it.each(["stable", "digest", "revived"])(
    "rechecks a connected cold lender at the deletion edge (%s)",
    async (mode) => {
      const owner = join(common, "worktrees", "cold-owner")
      mkdirSync(owner, { recursive: true })
      git(owner, ["init", "--bare", "-q"])
      git(owner, ["fetch", "-q", join(fixtureRoot, "dependency"), "main:refs/heads/main"])
      git(owner, ["symbolic-ref", "HEAD", "refs/heads/main"])
      const absent = join(fixtureRoot, "revived-owner")
      const gitdir = join(owner, "gitdir")
      writeFileSync(gitdir, `${join(absent, ".git")}\n`)
      const entry = join(root, readdirSync(root).sort()[0]!)
      // The correctly retained entry already borrows from the shared submodule store. Give that lender a second hop.
      const alternates = join(common, "modules", "vendor", "dep", "objects", "info", "alternates")
      const priorAlternates = existsSync(alternates) ? readFileSync(alternates, "utf8") : undefined
      writeFileSync(alternates, `${priorAlternates?.trimEnd() ?? ""}\n${join(owner, "objects")}\n`)

      const inspect = vi.mocked(inspectRetainedEntryInBatch)
      const original = await vi.importActual<typeof import("../src/retention-verify.ts")>("../src/retention-verify.ts")
      inspect.mockImplementation(async (...args) => {
        const proof = await original.inspectRetainedEntryInBatch(...args)
        if (basename(args[0].artifactDir ?? "") === "held" && proof.verdict === "candidate") {
          if (mode === "digest") writeFileSync(gitdir, `${join(absent, ".git")} `)
          if (mode === "revived") mkdirSync(absent)
        }
        return proof
      })
      try {
        const result = await retireRetainedBatch(options({ apply: true, entries: [entry] }))
        if (mode === "stable") {
          expect(result.rows[0]?.outcome, JSON.stringify(result.rows)).toBe("retired")
          expect(existsSync(entry)).toBe(false)
        } else {
          expect(result.rows[0]?.reason).toContain(
            `cold owner evidence changed: ${gitdir} or absent worktree ${absent}`,
          )
          expect(result.rows[0]?.outcome).toBe("kept")
          expect(existsSync(entry)).toBe(true)
        }
      } finally {
        inspect.mockImplementation(original.inspectRetainedEntryInBatch)
        if (priorAlternates === undefined) rmSync(alternates)
        else writeFileSync(alternates, priorAlternates)
      }
    },
  )

  it("keeps a member that a kept member still borrows from, naming the borrower", async () => {
    const [first, second] = readdirSync(root)
      .sort()
      .map((name) => join(root, name))
    // `first` gains an alternates line into `second`: its bytes no longer match its manifest, so it is kept, and
    // deleting `second` would break it.
    const borrower = join(first as string, "modules", "vendor", "dep", "objects")
    const target = join(second as string, "modules", "vendor", "dep", "objects")
    expect(existsSync(target)).toBe(true)
    writeFileSync(join(borrower, "info", "alternates"), `${target}\n`, { flag: "a" })
    const result = await retireRetainedBatch(options())
    const rows = new Map(result.rows.map((row) => [row.entry, row]))
    expect(rows.get(first as string)?.outcome).toBe("kept")
    expect(rows.get(second as string)?.outcome).toBe("kept")
    expect(rows.get(second as string)?.reason).toContain(`kept batch member ${first} still borrows from it`)
  })

  /** The fixture clock predates entries made after `beforeAll`; move it past their own retainUntil. */
  function clockAfter(entries: readonly string[], base: Date): Date {
    const retainUntil = entries.map((entry) =>
      Date.parse(
        (JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }).retainUntil,
      ),
    )
    return new Date(Math.max(base.getTime(), ...retainUntil) + 1000)
  }

  // 34127 (@cto 536e2c15): a store the pass recorded that is gone when custody reads it is a moving estate, not a
  // verdict. One re-inventory must recover the entry; the object set is never patched and the entry is not kept for a
  // race that has already stopped.
  it("a store gone at read time recovers on one rescan", async () => {
    const dependencyGitDir = realpathSync(join(fixtureRoot, "dependency", ".git"))
    const { entries } = await atRiskEntries(["vanish-once"])
    // The race is real, not a faked string: the store's HEAD is off disk while the format read runs, and back before
    // the rescan reads the estate. A store that merely *fails* is a different case and must stay a plain unknown.
    const raceHead = (): (() => void) => {
      const head = join(dependencyGitDir, "HEAD")
      const away = head + ".raced"
      renameSync(head, away)
      return () => renameSync(away, head)
    }
    let vanishedOnce = false
    const raceOnce: GitRun = (args, gitOptions) => {
      const gitDir = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? ""
      if (vanishedOnce || !args.includes("--show-object-format") || gitDir !== dependencyGitDir) {
        return defaultGitRun(args, gitOptions)
      }
      vanishedOnce = true
      const restore = raceHead()
      const result = defaultGitRun(args, gitOptions)
      // The store comes back after the format read has been classified: the restore is a macrotask, so every
      // microtask the caller runs on this result (including the vanished decision) still sees HEAD gone.
      setTimeout(restore, 0)
      return result
    }
    const result = await retireRetainedBatch(
      options({ entries, gitRun: raceOnce, clock: clockAfter(entries, eligible) }),
    )
    const row = result.rows.find((candidate) => candidate.entry === entries[0])
    expect(vanishedOnce).toBe(true)
    expect(row?.outcome, row?.reason).toBe("would-retire")
    expect(row?.reason ?? "").not.toContain("vanished under it")
    expect(row?.operations).toMatchObject({ revParse: expect.any(Number), witnessWalk: expect.any(Number) })
  })

  // #42533 (@cto 1fed80e2, @chief bf9f2fc5): a vanish round re-reads the vanished stores, never the whole estate. On hab1
  // each full scanEstate is about 10 minutes, and up to three rounds per chunk made one 17-entry apply run for hours. A
  // directory that only a full walk would reach is unreadable from the race on, so a full rescan fails the proof and the
  // bounded round does not touch it.
  it("a store gone at read time recovers without a second walk of the estate", async () => {
    const dependencyGitDir = realpathSync(join(fixtureRoot, "dependency", ".git"))
    const { entries } = await atRiskEntries(["vanish-bounded"])
    const walled = join(fixtureRoot, "walled-after-scan")
    let vanishedOnce = false
    const raceOnce: GitRun = (args, gitOptions) => {
      const gitDir = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? ""
      if (vanishedOnce || !args.includes("--show-object-format") || gitDir !== dependencyGitDir) {
        return defaultGitRun(args, gitOptions)
      }
      vanishedOnce = true
      mkdirSync(join(walled, "inside"), { recursive: true })
      chmodSync(walled, 0o000)
      const head = join(dependencyGitDir, "HEAD")
      renameSync(head, head + ".raced")
      const result = defaultGitRun(args, gitOptions)
      setTimeout(() => renameSync(head + ".raced", head), 0)
      return result
    }
    try {
      const result = await retireRetainedBatch(
        options({ entries, gitRun: raceOnce, clock: clockAfter(entries, eligible) }),
      )
      const row = result.rows.find((candidate) => candidate.entry === entries[0])
      expect(vanishedOnce).toBe(true)
      expect(row?.outcome, row?.reason).toBe("would-retire")
      expect(row?.reason ?? "").not.toContain(walled)
    } finally {
      chmodSync(walled, 0o755)
      rmSync(walled, { recursive: true, force: true })
    }
  })

  // #42533 (@cto 1fed80e2): the bounded vanish round finds no new store, by design. Its safety rests on the held-phase
  // estateDelta: a store that appears after the inventory and borrows from a selected entry still keeps that entry.
  it("a borrower appearing after the inventory keeps its lender with the bounded vanish round in place", async () => {
    const dependencyGitDir = realpathSync(join(fixtureRoot, "dependency", ".git"))
    const { entries } = await atRiskEntries(["vanish-new-borrower"])
    const lender = join(entries[0] as string, "modules", "vendor", "dep", "objects")
    expect(existsSync(lender)).toBe(true)
    const borrower = join(fixtureRoot, "late-clone")
    let vanishedOnce = false
    const raceOnce: GitRun = (args, gitOptions) => {
      const gitDir = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? ""
      if (vanishedOnce || !args.includes("--show-object-format") || gitDir !== dependencyGitDir) {
        return defaultGitRun(args, gitOptions)
      }
      vanishedOnce = true
      const objects = join(borrower, ".git", "objects")
      mkdirSync(join(objects, "info"), { recursive: true })
      mkdirSync(join(objects, "pack"), { recursive: true })
      writeFileSync(join(objects, "info", "alternates"), `${lender}\n`)
      const head = join(dependencyGitDir, "HEAD")
      renameSync(head, head + ".raced")
      const result = defaultGitRun(args, gitOptions)
      setTimeout(() => renameSync(head + ".raced", head), 0)
      return result
    }
    try {
      const result = await retireRetainedBatch(
        options({ apply: true, entries, gitRun: raceOnce, clock: clockAfter(entries, eligible) }),
      )
      const row = result.rows.find((candidate) => candidate.entry === entries[0])
      expect(vanishedOnce).toBe(true)
      expect(row?.outcome, row?.reason).toBe("kept")
      expect(result.stopped).toContain(borrower)
      expect(existsSync(entries[0] as string)).toBe(true)
    } finally {
      // raw-delete-allow: the late clone is a fixture this test created.
      rmSync(borrower, { recursive: true, force: true })
    }
  })

  // 34127 (@cto 536e2c15): a set that keeps moving is refused after the third rescan, and the reason names the paths
  // every round lost, so "the estate never settled" is never confused with "the store cannot be proven".
  it("an estate that keeps moving is unknown after three rescans, naming each round", async () => {
    const dependencyGitDir = realpathSync(join(fixtureRoot, "dependency", ".git"))
    const { entries } = await atRiskEntries(["keeps-moving"])
    const movingHead = (): (() => void) => {
      const head = join(dependencyGitDir, "HEAD")
      const away = head + ".raced"
      renameSync(head, away)
      return () => renameSync(away, head)
    }
    let rounds = 0
    const alwaysMoving: GitRun = (args, gitOptions) => {
      const gitDir = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? ""
      if (!args.includes("--show-object-format") || gitDir !== dependencyGitDir) {
        return defaultGitRun(args, gitOptions)
      }
      rounds += 1
      const restore = movingHead()
      const result = defaultGitRun(args, gitOptions)
      setTimeout(restore, 0)
      return result
    }
    const result = await retireRetainedBatch(
      options({ entries, gitRun: alwaysMoving, clock: clockAfter(entries, eligible) }),
    )
    const row = result.rows.find((candidate) => candidate.entry === entries[0])
    expect(rounds).toBeGreaterThanOrEqual(4)
    expect(row?.outcome, row?.reason).toBe("kept")
    expect(row?.reason).toContain("the estate vanished under it")
    expect(row?.reason).toContain("round 1:")
    expect(row?.reason).toContain("round 2:")
    expect(row?.reason).toContain("round 3:")
  })
})

// #34127 (@chief ce94a977, @cto 6817f70d + GO b682a7ed): `<namespace>/.retired/<date>` is the retained arm's own
// already-retired output. It stays scanned, so a borrower edge out of it still counts, but its object directories are
// never leased owners and never "unproved": they are a named exclusion. A dated directory whose name AND mtime are
// both older than the age limit, with no borrower from outside, is deleted by the same batch, one entry at a time.
describe("retired-namespace ageing (#34127)", () => {
  const DAY = 24 * 60 * 60 * 1000
  const AGE = 7 * DAY
  const dateName = (at: number): string => new Date(at).toISOString().slice(0, 10)
  /** A real object store under `.retired/<name>`, with the dated directory's mtime set last. */
  function retiredStore(name: string, mtime: number, store = "store"): { dir: string; objects: string } {
    const dir = join(fixtureRoot, ".retired", name)
    const objects = join(dir, store, "objects")
    mkdirSync(join(objects, "pack"), { recursive: true })
    mkdirSync(join(objects, "info"), { recursive: true })
    utimesSync(dir, new Date(mtime), new Date(mtime))
    return { dir, objects }
  }
  function borrow(borrowerObjects: string, lenderObjects: string): void {
    const alternates = join(borrowerObjects, "info", "alternates")
    const declared = existsSync(alternates) ? readFileSync(alternates, "utf8") : ""
    writeFileSync(alternates, `${declared}${declared === "" || declared.endsWith("\n") ? "" : "\n"}${lenderObjects}\n`)
  }
  const row = (result: Awaited<ReturnType<typeof retireRetainedBatch>>, dir: string) =>
    result.retiredAged?.find((entry) => entry.path === dir)

  it.each(["link", "dangling link", "file"])("refuses a .retired that is a %s, by name", async (kind) => {
    const old = eligible.getTime() - AGE - DAY
    const { dir } = retiredStore(dateName(old), old)
    const retired = join(fixtureRoot, ".retired")
    const elsewhere = join(fixtureRoot, "unrelated")
    if (kind === "file") {
      rmSync(retired, { recursive: true })
      writeFileSync(retired, "keep")
    } else {
      renameSync(retired, elsewhere)
      symlinkSync(kind === "link" ? elsewhere : join(fixtureRoot, "nowhere"), retired, "dir")
    }
    await expect(retireRetainedBatch(options({ apply: true, retiredMaxAgeMs: AGE }))).rejects.toThrow(retired)
    if (kind !== "file") expect(existsSync(join(elsewhere, basename(dir)))).toBe(true)
  })

  it("refuses an entry that is a link, by name", async () => {
    const alias = join(root, "alias")
    symlinkSync(options().entries[0]!, alias, "dir")
    await expect(retireRetainedBatch(options({ entries: [alias] }))).rejects.toThrow(alias)
  })

  it("keeps a copy whose modules folder is a link, and says so", async () => {
    const entry = options().entries[0]!
    renameSync(join(entry, "modules"), join(fixtureRoot, "unrelated"))
    symlinkSync(join(fixtureRoot, "unrelated"), join(entry, "modules"), "dir")
    const result = await retireRetainedBatch(options({ apply: true }))
    const kept = result.rows.find((candidate) => candidate.entry === entry)
    expect(kept?.outcome, kept?.reason).toBe("kept")
    expect(kept?.reason).toContain(join(entry, "modules"))
    expect(existsSync(join(fixtureRoot, "unrelated"))).toBe(true)
  })

  it("deletes nothing more once .retired itself was swapped during the pass", async () => {
    const now = eligible.getTime()
    const first = retiredStore(dateName(now - AGE - 2 * DAY), now - AGE - 2 * DAY)
    const second = retiredStore(dateName(now - AGE - DAY), now - AGE - DAY)
    const elsewhere = join(fixtureRoot, "unrelated")
    const original = vi.mocked(rmSync).getMockImplementation()!
    vi.mocked(rmSync).mockImplementation((path, how) => {
      original(path, how)
      if (path !== first.dir) return
      renameSync(dirname(first.dir), elsewhere)
      symlinkSync(elsewhere, dirname(first.dir), "dir")
    })
    try {
      const result = await retireRetainedBatch(options({ apply: true, retiredMaxAgeMs: AGE }))
      expect(row(result, first.dir)?.outcome).toBe("retired")
      expect(row(result, second.dir)?.outcome, row(result, second.dir)?.reason).not.toBe("retired")
    } finally {
      vi.mocked(rmSync).mockImplementation(original)
    }
    expect(existsSync(join(elsewhere, basename(second.dir)))).toBe(true)
  })

  it.each(["goes on", "stops"])(
    "keeps the rows of what it deleted when .retired can't be listed and the batch %s",
    async (then) => {
      const input = options({ apply: true, retiredMaxAgeMs: AGE })
      const first = input.entries[0]!
      const retired = dirname(retiredStore(dateName(eligible.getTime() - AGE - DAY), eligible.getTime()).dir)
      const original = vi.mocked(rmSync).getMockImplementation()!
      vi.mocked(rmSync).mockImplementation((path, how) => {
        original(path, how)
        if (path !== first) return
        original(retired, { recursive: true })
        writeFileSync(retired, "no folder any more")
        if (then === "stops") throw new Error("fixture interruption")
      })
      try {
        const result = await retireRetainedBatch(input)
        expect(result.rows[0]).toMatchObject({ entry: first, outcome: then === "stops" ? "failed" : "retired" })
        expect(result.retiredAged).toMatchObject([{ path: retired, outcome: "failed" }])
      } finally {
        vi.mocked(rmSync).mockImplementation(original)
      }
    },
  )

  it("leaves a .retired lender out of the owner proof, names it, and keeps it while an outside store borrows it", async () => {
    const old = eligible.getTime() - AGE - DAY
    const lender = retiredStore(dateName(old), old)
    const borrower = join(root, readdirSync(root).sort()[0] as string)
    borrow(join(borrower, "modules", "vendor", "dep", "objects"), lender.objects)
    const dry = await retireRetainedBatch(options({ retiredMaxAgeMs: AGE }))
    expect(readFileSync(dry.owners!.unprovedList, "utf8")).not.toContain(lender.objects)
    expect(dry.owners?.retiredExcluded).toBe(1)
    expect(readFileSync(dry.owners!.leaseMissingList, "utf8")).not.toContain(".retired")
    expect(readFileSync(dry.owners!.retiredExcludedList, "utf8")).toBe(`${lender.objects}\n`)
    // The lender is not an unleased or unproved owner, so the borrower is never held as identity-unknown for it (its
    // edited alternates still fail its own copy-manifest gate, which is the fixture, not the rule under test).
    expect(dry.owners?.identityUnknownEntries).toBe(0)
    expect(dry.rows.find((entry) => entry.entry === borrower)?.reason ?? "").not.toContain("identity-unknown")
    expect(row(dry, lender.dir)?.outcome).toBe("kept")
    expect(row(dry, lender.dir)?.reason).toContain(borrower)
    await retireRetainedBatch(options({ apply: true, retiredMaxAgeMs: AGE }))
    expect(existsSync(lender.dir)).toBe(true)
  })

  it("deletes an aged entry with no borrower, and keeps young, recently touched and undated ones by name", async () => {
    const now = eligible.getTime()
    const aged = retiredStore(dateName(now - AGE - DAY), now - AGE - DAY)
    const youngName = retiredStore(dateName(now - DAY), now - AGE - DAY)
    const touched = retiredStore(dateName(now - AGE - 2 * DAY), now - DAY)
    const undated = retiredStore("misc", now - AGE - DAY)
    writeFileSync(join(aged.objects, "pack", "old.pack"), "x".repeat(65_536))
    utimesSync(aged.dir, new Date(now - AGE - DAY), new Date(now - AGE - DAY))
    const dry = await retireRetainedBatch(options({ retiredMaxAgeMs: AGE }))
    expect(row(dry, aged.dir)?.outcome).toBe("would-retire")
    expect(row(dry, aged.dir)?.bytes).toBe(allocatedBytes(aged.dir))
    expect(existsSync(aged.dir)).toBe(true)
    expect(row(dry, youngName.dir)).toMatchObject({ outcome: "kept" })
    expect(row(dry, youngName.dir)?.reason).toContain("name date")
    expect(row(dry, touched.dir)).toMatchObject({ outcome: "kept" })
    expect(row(dry, touched.dir)?.reason).toContain("mtime")
    expect(row(dry, undated.dir)).toMatchObject({ outcome: "skipped" })
    expect(row(dry, undated.dir)?.reason).toContain("no date")
    const applied = await retireRetainedBatch(options({ apply: true, retiredMaxAgeMs: AGE }))
    expect(row(applied, aged.dir)?.outcome).toBe("retired")
    expect(existsSync(aged.dir)).toBe(false)
    for (const kept of [youngName.dir, touched.dir, undated.dir]) expect(existsSync(kept)).toBe(true)
  })

  it("a borrow between two .retired entries frees both only when both are aged", async () => {
    const now = eligible.getTime()
    const oldA = retiredStore(dateName(now - AGE - DAY), now - AGE - DAY, "a")
    const oldB = retiredStore(dateName(now - AGE - DAY), now - AGE - DAY, "b")
    borrow(oldA.objects, oldB.objects)
    utimesSync(oldA.dir, new Date(now - AGE - DAY), new Date(now - AGE - DAY))
    const youngC = retiredStore(dateName(now - DAY), now - DAY, "c")
    const oldD = retiredStore(dateName(now - AGE - 3 * DAY), now - AGE - 3 * DAY, "d")
    borrow(youngC.objects, oldD.objects)
    utimesSync(youngC.dir, new Date(now - DAY), new Date(now - DAY))
    const dry = await retireRetainedBatch(options({ retiredMaxAgeMs: AGE }))
    expect(row(dry, oldA.dir)?.outcome, JSON.stringify(dry.retiredAged)).toBe("would-retire")
    expect(row(dry, oldB.dir)?.outcome).toBe("would-retire")
    expect(row(dry, oldD.dir)?.outcome).toBe("kept")
    expect(row(dry, oldD.dir)?.reason).toContain(youngC.dir)
  })

  // @cto 59e3069c: the case the fixed point exists for. Both are dated past the limit, but the borrower was touched
  // recently, so it is kept by mtime; its borrow edge survives, so its lender must be kept with it.
  it("an old-named borrower kept by a recent mtime keeps its aged lender", async () => {
    const now = eligible.getTime()
    const touched = retiredStore(dateName(now - AGE - 2 * DAY), now - DAY, "touched")
    const lender = retiredStore(dateName(now - AGE - 3 * DAY), now - AGE - 3 * DAY, "lender")
    borrow(touched.objects, lender.objects)
    // A chain past it: touched -> mid -> far -> farthest, sorted farthest first. One pass drops only mid from the
    // deletable set; the final check then keeps far (its borrower mid is kept) but would delete farthest, whose borrower
    // far still sat in the stale set. Only the fixed point keeps the whole chain.
    const mid = retiredStore(dateName(now - AGE - 4 * DAY), now - AGE - 4 * DAY, "mid")
    const far = retiredStore(dateName(now - AGE - 5 * DAY), now - AGE - 5 * DAY, "far")
    borrow(touched.objects, mid.objects)
    borrow(mid.objects, far.objects)
    const farthest = retiredStore(dateName(now - AGE - 6 * DAY), now - AGE - 6 * DAY, "farthest")
    borrow(far.objects, farthest.objects)
    utimesSync(touched.dir, new Date(now - DAY), new Date(now - DAY))
    utimesSync(mid.dir, new Date(now - AGE - 4 * DAY), new Date(now - AGE - 4 * DAY))
    utimesSync(far.dir, new Date(now - AGE - 5 * DAY), new Date(now - AGE - 5 * DAY))
    const applied = await retireRetainedBatch(options({ apply: true, retiredMaxAgeMs: AGE }))
    expect(row(applied, touched.dir)?.outcome, JSON.stringify(applied.retiredAged)).toBe("kept")
    expect(row(applied, touched.dir)?.reason).toContain("mtime")
    expect(row(applied, lender.dir)?.outcome).toBe("kept")
    expect(row(applied, lender.dir)?.reason).toContain(touched.dir)
    expect(row(applied, mid.dir)?.reason).toContain(touched.dir)
    expect(row(applied, far.dir)?.outcome).toBe("kept")
    expect(row(applied, far.dir)?.reason).toContain(mid.dir)
    expect(row(applied, farthest.dir)?.outcome).toBe("kept")
    expect(row(applied, farthest.dir)?.reason).toContain(far.dir)
    for (const kept of [lender, mid, far, farthest]) expect(existsSync(kept.dir)).toBe(true)
  })

  it("does no ageing when the caller sets no age limit", async () => {
    const old = eligible.getTime() - AGE - DAY
    const aged = retiredStore(dateName(old), old)
    const result = await retireRetainedBatch(options({ apply: true }))
    expect(result.retiredAged).toBeUndefined()
    expect(existsSync(aged.dir)).toBe(true)
  })

  it("ages only managed roots while protecting their lenders from borrowers in the additional root", async () => {
    const borrowerRoot = mkdtempSync(join(tmpdir(), "git-super-borrower-namespace-"))
    try {
      const old = eligible.getTime() - AGE - DAY
      const lender = retiredStore(dateName(old), old)
      const outside = join(borrowerRoot, ".retired", dateName(old))
      const objects = join(outside, "store", "objects")
      mkdirSync(join(objects, "info"), { recursive: true })
      mkdirSync(join(objects, "pack"), { recursive: true })
      borrow(objects, lender.objects)
      utimesSync(outside, new Date(old), new Date(old))

      const result = await retireRetainedBatch(
        options({ apply: true, borrowerNamespaceRoots: [borrowerRoot], retiredMaxAgeMs: AGE }),
      )
      expect(row(result, lender.dir)).toMatchObject({ outcome: "kept", reason: expect.stringContaining(outside) })
      expect(row(result, outside)).toBeUndefined()
      expect(existsSync(outside)).toBe(true)
    } finally {
      // raw-delete-allow: the borrower namespace is a mkdtemp fixture created by this test.
      rmSync(borrowerRoot, { recursive: true, force: true })
    }
  })
  // Commander and the command node's param schema each drop a key they do not know; only a CLI run proves the 7-day
  // limit reaches the batch.
  it("a batch that stops before ageing names every .retired directory as skipped, and deletes none", async () => {
    const now = eligible.getTime()
    const aged = retiredStore(dateName(now - AGE - DAY), now - AGE - DAY)
    const result = await retireRetainedBatch({
      ...options(),
      apply: true,
      retiredMaxAgeMs: AGE,
      proofDeadlineMs: 1,
      monotonic: spentClock(),
    })
    expect(result.stopped).toBeDefined()
    expect(row(result, aged.dir)).toMatchObject({ outcome: "skipped" })
    expect(row(result, aged.dir)?.reason).toContain("the batch stopped first")
    expect(existsSync(aged.dir)).toBe(true)
  }, 120_000)

  it("the CLI ages .retired at 7 days, in the single and the chunked verb", async () => {
    const now = Date.now()
    for (const chunked of [false, true]) {
      const aged = retiredStore(dateName(now - AGE - 2 * DAY), now - AGE - 2 * DAY)
      const young = retiredStore(dateName(now - AGE + 2 * DAY), now - AGE - 2 * DAY)
      let output = ""
      let errors = ""
      const code = await runCli(
        [
          "--repo",
          dirname(common),
          "--json",
          "worktree",
          "retention",
          "retire-batch",
          "--root",
          root,
          "--common",
          common,
          "--namespace",
          fixtureRoot,
          "--artifact-dir",
          join(fixtureRoot, "artifacts"),
          ...(chunked ? ["--chunk-size", "1"] : []),
          ...readdirSync(root)
            .sort()
            .map((name) => join(root, name)),
        ],
        {
          write: (value) => {
            output += value
          },
        },
        {
          write: (value) => {
            errors += value
          },
        },
      )
      expect(code, errors).toBe(0)
      const report = JSON.parse(output) as RetentionBatchResult
      expect(row(report, aged.dir)?.outcome, `chunked=${String(chunked)}: ${output.slice(0, 400)}`).toBe("would-retire")
      expect(row(report, young.dir)?.outcome).toBe("kept")
      // raw-delete-allow: the .retired fixtures this test created under its own mkdtemp fixture root.
      rmSync(join(fixtureRoot, ".retired"), { recursive: true, force: true })
    }
  }, 120_000)

  // #43140 (@cto cdf0aac0): each window's delta proof must name the class it did not inspect and the opening estate
  // scan that covers it, on the real CLI line — the JSON window is not the operator's proof.
  it("the CLI apply prints the pruned class and the opening scan that covers it (#43140)", async () => {
    // The CLI reads the wall clock; make the fixtures eligible without a test clock, as their retainUntil is two days out.
    for (const name of readdirSync(root)) {
      const manifest = join(root, name, "manifest.json")
      const parsed = JSON.parse(readFileSync(manifest, "utf8")) as { retainUntil: string }
      writeFileSync(manifest, JSON.stringify({ ...parsed, retainUntil: new Date(Date.now() - 60_000).toISOString() }))
    }
    vi.stubEnv("TMPDIR", mkdtempSync(join(fixtureRoot, "tmp-")))
    let output = ""
    let errors = ""
    const code = await runCli(
      [
        "--repo",
        dirname(common),
        "worktree",
        "retention",
        "retire-batch",
        "--root",
        root,
        "--common",
        common,
        "--namespace",
        fixtureRoot,
        "--artifact-dir",
        join(fixtureRoot, "artifacts"),
        "--apply",
        ...readdirSync(root)
          .sort()
          .map((name) => join(root, name)),
      ],
      {
        write: (value) => {
          output += value
        },
      },
      {
        write: (value) => {
          errors += value
        },
      },
    )
    vi.unstubAllEnvs()
    expect(code, errors).toBe(0)
    const line = output.split("\n").find((row) => row.startsWith("lease hold "))
    if (line === undefined) throw new Error(`stdout=${output}\nstderr=${errors}`)
    expect(line, output).toMatch(
      /pruned: [\w.,]+, \d+ directories, covered by the opening estate scan at \d{4}-\d{2}-\d{2}T[\d:.]+Z; entries \d+$/u,
    )
  }, 120_000)
})
