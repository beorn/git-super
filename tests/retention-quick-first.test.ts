/**
 * @failure The nightly quick-first pass (#44485, @cto 9463d1c2 and 6fc31882) walks or deletes a store its fast path did
 *   not prove, runs past its time budget, or deletes past its byte cap: an unpushed commit lost, a 60-minute pass that
 *   eats the night, or a wrong proof that frees an unbounded set.
 * @level l2 (real git-super retained entries written by `worktree remove --retain`)
 * @consumer the nightly host-store-cleanup retained arm through yrd's `env retained --quick-first-seconds`
 * @testonly monotonic+afterChunk: a fake clock and a seam between chunks, so "the budget runs out after the first store"
 *   is a fact of the test rather than a race; no production path reads either.
 * @reach fs-walk <fixture-only: estate scans visit mkdtempSync(tmpdir()) Git repositories>
 */
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { tryAcquireFlock } from "@bearly/flock"
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest"
import { runCli } from "../src/cli.ts"
import { measureRetainedBytes } from "../src/retention-bytes.ts"
import { retireRetainedBatchInChunks, type RetentionChunkOptions } from "../src/retention-chunks.ts"
import { scanEstate } from "../src/retention-estate.ts"
import { retainRoot } from "./fixture.ts"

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
/** Entry paths by the worktree they were retained from. */
const entryOf = new Map<string, string>()

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-retention-quick-"))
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
  for (const name of ["pushed-a", "unpushed", "pushed-b", "pushed-c"]) {
    const worktree = join(fixtureRoot, name)
    const before = new Set(existsSync(root) ? readdirSync(root) : [])
    expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], sink(), sink())).toBe(0)
    if (name === "unpushed") {
      // A commit the dependency's remote never received: only this retained copy holds it.
      writeFileSync(join(worktree, "vendor", "dep", "dep.ts"), "export const dep = 'unpushed'\n")
      git(join(worktree, "vendor", "dep"), ["commit", "-q", "-am", "unpushed work"])
    }
    expect(
      await runCli(["--repo", product, "--json", "worktree", "remove", worktree, "--retain", root], sink(), sink()),
    ).toBe(0)
    const added = readdirSync(root).filter((entry) => !before.has(entry))
    expect(added).toHaveLength(1)
    entryOf.set(name, join(root, added[0] as string))
  }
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
  // raw-delete-allow: this file's own mkdtemp fixture root.
  rmSync(fixtureRoot, { recursive: true, force: true })
})

beforeEach(() => {
  // raw-delete-allow: the retained root and artifacts under this file's own mkdtemp fixture root, restored from pristine.
  rmSync(root, { recursive: true, force: true })
  cpSync(pristine, root, { recursive: true })
  // raw-delete-allow: the artifact directory under this file's own mkdtemp fixture root.
  rmSync(join(fixtureRoot, "artifacts"), { recursive: true, force: true })
})

const entry = (name: string): string => entryOf.get(name) as string

/** The caller's order, as Yrd's seeded shuffle hands it over; the quick pass must keep it. */
function options(order: readonly string[], extra: Partial<RetentionChunkOptions> = {}): RetentionChunkOptions {
  return {
    entries: order.map(entry),
    root,
    common,
    namespaceRoots: [fixtureRoot],
    artifactDir: join(fixtureRoot, "artifacts"),
    allowTemporaryArtifactDir: true,
    clock: eligible,
    apply: true,
    chunkSize: 1,
    quickOnly: true,
    byteCap: { limit: Number.MAX_SAFE_INTEGER, deletedBytes: 0, deletedStores: 0 },
    ...extra,
  }
}

describe("quick-first retained pass (#44485)", () => {
  it("deletes what the fast path proves and keeps an unpushed store by name, never walking it", async () => {
    const result = await retireRetainedBatchInChunks(options(["pushed-a", "unpushed", "pushed-b", "pushed-c"]))
    const row = (name: string) => result.rows.find((candidate) => candidate.entry === entry(name))
    expect(result.retired).toBe(3)
    expect(row("unpushed")).toMatchObject({ outcome: "kept", quickCheck: "unproven" })
    expect(row("unpushed")?.reason).toMatch(/quick check unproven, witness walk not attempted/u)
    // Never walked: no witness connectivity check or ref graph was paid for this store.
    expect(Object.keys(row("unpushed")?.gates ?? {})).not.toEqual(
      expect.arrayContaining([expect.stringMatching(/^(witnessFsck|refGraph)$/u)]),
    )
    expect(existsSync(entry("unpushed"))).toBe(true)
    for (const name of ["pushed-a", "pushed-b", "pushed-c"]) {
      expect(row(name)?.outcome).toBe("retired")
      expect(existsSync(entry(name))).toBe(false)
    }
    // The run's own measurement before each delete adds up to what it reports deleted.
    const measured = result.rows.reduce((sum, candidate) => sum + (candidate.bytes ?? 0), 0)
    expect(measured).toBeGreaterThan(0)
    expect(result.bytesDeleted).toBe(measured)
  }, 180_000)

  it("stops at its time budget by name and keeps every store it did not reach", async () => {
    const clock = { now: 0 }
    const result = await retireRetainedBatchInChunks(
      options(["pushed-a", "pushed-b", "unpushed", "pushed-c"], {
        monotonic: () => clock.now,
        deadlineMs: 60 * 60 * 1000,
        // The hour is spent after the first store.
        afterChunk: () => {
          clock.now += 60 * 60 * 1000
        },
      }),
    )
    expect(result.outcome).toBe("partial")
    expect(result.retired).toBe(1)
    expect(result.stopped).toMatch(/^deadline: 3 of 4 entries not examined/u)
    expect(existsSync(entry("pushed-a"))).toBe(false)
    for (const name of ["pushed-b", "unpushed", "pushed-c"]) expect(existsSync(entry(name))).toBe(true)
  }, 180_000)

  it("refuses the delete that would cross the byte cap, names the cap, and deletes nothing after it", async () => {
    const first = await measureRetainedBytes([entry("pushed-a")])
    expect(first.bytes).toBeGreaterThan(0)
    // Room for the first store and less than the second: the cap is crossed partway through the run.
    const limit = first.bytes + 1
    const result = await retireRetainedBatchInChunks(
      options(["pushed-a", "pushed-b", "pushed-c"], {
        byteCap: { limit, deletedBytes: 0, deletedStores: 0 },
      }),
    )
    expect(result.retired).toBe(1)
    expect(result.bytesDeleted).toBe(first.bytes)
    expect(result.stopped).toMatch(new RegExp(`^byte cap ${String(limit)} B reached after 1 stores`, "u"))
    expect(result.rows.find((row) => row.entry === entry("pushed-b"))).toMatchObject({ outcome: "kept" })
    expect(existsSync(entry("pushed-a"))).toBe(false)
    expect(existsSync(entry("pushed-b"))).toBe(true)
    expect(existsSync(entry("pushed-c"))).toBe(true)
  }, 180_000)

  it("refuses an uncapped quick pass that would delete", async () => {
    const errors: string[] = []
    const code = await runCli(
      [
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
        "--quick-only",
        "--apply",
        "--chunk-size",
        "1",
        entry("pushed-a"),
      ],
      sink(),
      { write: (value: string) => void errors.push(value) },
    )
    expect(code).not.toBe(0)
    expect(errors.join("")).toMatch(/--quick-only --apply needs --max-delete-bytes/u)
    expect(existsSync(entry("pushed-a"))).toBe(true)
  }, 60_000)
})
