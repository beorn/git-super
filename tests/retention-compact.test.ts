/**
 * @failure Compaction of a retained child drops a ref value, rewrites the proof after a failed pack, or deletes the copy, so later retention verify either certifies damage or never shrinks the inode pile.
 * @level l1
 * @consumer Yrd environment close through git-super worktree remove --retain; #27443 C1
 * @reach fs-walk <fixture-only: mkdtempSync Git repos under canonicalTmpdir()>
 * @testonly none
 */
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import * as childProcess from "node:child_process"
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { basename, join, relative, sep } from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import {
  compactRetainedModules,
  compactRetainedRoot,
  findRetainedGitDirs,
  type CompactionOptions,
} from "../src/retention-compact.ts"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import { createLocalGitProcess } from "../src/process.ts"
import { verifyRetainedEntry } from "../src/retention-verify.ts"
import {
  rebuildRetainedCopyProof,
  retainedCopyOf,
  retainedManifestOf,
  type RetentionEnrollReport,
  manifest,
  metadataFileDigest,
  type WorktreeRemovalProof,
} from "../src/worktree-removal.ts"
import { canonicalTmpdir, createRepository, git as gitCwd, retainRoot } from "./fixture.ts"
import { runCli } from "../src/cli.ts"
import { acquireExclusive } from "../src/exclusive.ts"
import { rebuildRetainedCopyProof as readPublicRetainedProof } from "../src/index.ts"

vi.hoisted(() => vi.resetModules())
vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>()
  return {
    ...actual,
    readFileSync: vi.fn(actual.readFileSync),
    readSync: vi.fn(actual.readSync),
    openSync: vi.fn(actual.openSync),
    existsSync: vi.fn(actual.existsSync),
    lstatSync: vi.fn(actual.lstatSync),
    readdirSync: vi.fn(actual.readdirSync),
    rmSync: vi.fn(actual.rmSync),
    writeFileSync: vi.fn(actual.writeFileSync),
    renameSync: vi.fn(actual.renameSync),
  }
})
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>()
  return { ...actual, spawnSync: vi.fn(actual.spawnSync) }
})

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Git Super Test",
  GIT_AUTHOR_EMAIL: "git-super@example.test",
  GIT_COMMITTER_NAME: "Git Super Test",
  GIT_COMMITTER_EMAIL: "git-super@example.test",
  GIT_TERMINAL_PROMPT: "0",
}

const roots: string[] = []

// The close deadline cannot seal while this shared proof primitive blocks its event loop.
// Existing compaction tests verify digests but permit an unbounded synchronous whole-file read.
it("hashes proof metadata without synchronous filesystem reads", async () => {
  const root = mkdtempSync(join(canonicalTmpdir(), "git-super-async-metadata-"))
  roots.push(root)
  const path = join(root, "metadata")
  const contents = Buffer.alloc(256 * 1024, 97)
  writeFileSync(path, contents)
  vi.mocked(fs.readFileSync).mockClear()
  vi.mocked(fs.readSync).mockClear()
  vi.mocked(fs.openSync).mockClear()
  const actual = await metadataFileDigest(path)
  expect(fs.readFileSync).not.toHaveBeenCalled()
  expect(fs.readSync).not.toHaveBeenCalled()
  expect(fs.openSync).not.toHaveBeenCalled()
  expect(actual).toBe(createHash("sha256").update(contents).digest("hex"))
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function gitAt(gitDir: string, args: readonly string[]): string {
  const result = spawnSync("git", ["--git-dir", gitDir, ...args], { encoding: "utf8", env: environment })
  if (result.status !== 0) {
    throw new Error(result.stderr || `git ${args.join(" ")} failed in ${gitDir}`)
  }
  return result.stdout.trim()
}

function addLooseRemotes(gitDir: string, count: number): void {
  gitAt(gitDir, ["config", "core.logAllRefUpdates", "true"])
  const head = gitAt(gitDir, ["rev-parse", "HEAD"])
  for (let i = 1; i <= count; i += 1) {
    gitAt(gitDir, ["update-ref", `refs/remotes/origin/topic-${String(i)}`, head])
  }
}

function digest(bytes: string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/** A whole tree's bytes, so a skip can be proven to have changed NOTHING about the child. */
function treeDigest(root: string): string {
  const rows: string[] = []
  const visit = (path: string, relative: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )) {
      const child = join(path, entry.name)
      const childRelative = relative === "" ? entry.name : `${relative}/${entry.name}`
      if (entry.isDirectory()) visit(child, childRelative)
      else rows.push(`${childRelative} ${createHash("sha256").update(readFileSync(child)).digest("hex")}`)
    }
  }
  visit(root, "")
  return digest(rows.join("\n"))
}

function inRun(common: string = sep): CompactionOptions {
  return { common, preState: { kind: "in-run" } }
}

function outputSink(): { output: string; write(value: string): void } {
  return {
    output: "",
    write(value) {
      this.output += value
    },
  }
}

function writeProof(
  entry: string,
  modulesCopy: string,
  files: Readonly<Record<string, string>>,
  entries: unknown,
): WorktreeRemovalProof {
  const manifestPath = join(entry, "manifest.json")
  const proof: WorktreeRemovalProof = {
    path: join(entry, "checkout"),
    head: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    repositories: [],
    modules: join(entry, "original-modules"),
    retained: modulesCopy,
    createdAt: "2026-10-11T00:00:00.000Z",
    retention: { kind: "retained", manifest: manifestPath, retainUntil: "2020-01-01T00:00:00.000Z" },
    writerLocks: [],
    createdWriterLocks: [],
    notCompared: [],
  }
  // The STORE file keeps the long-standing top-level shape (the census and sweep read `manifest`/`retainUntil` from
  // it); only the returned proof carries the #38198 union.
  writeFileSync(
    manifestPath,
    `${JSON.stringify(
      {
        ...proof,
        manifest: manifestPath,
        retainUntil: "2020-01-01T00:00:00.000Z",
        files,
        entries,
        externalObjectStores: [],
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  )
  return proof
}

async function buildSyntheticEntry(remoteCount = 12): Promise<{
  root: string
  entry: string
  gitDir: string
  nested: string
  proof: WorktreeRemovalProof
}> {
  const root = mkdtempSync(join(canonicalTmpdir(), "git-super-retention-compact-"))
  roots.push(root)
  const donor = join(root, "donor")
  const nestedDonor = join(root, "nested-donor")
  createRepository(donor, "file.ts", "export const n = 1\n")
  createRepository(nestedDonor, "nested.ts", "export const nested = 1\n")
  const entry = join(root, "retained", "child")
  const modulesCopy = join(entry, "modules")
  const gitDir = join(modulesCopy, "dep")
  const nested = join(gitDir, "modules", "nested")
  mkdirSync(gitDir, { recursive: true })
  cpSync(join(donor, ".git"), gitDir, { recursive: true })
  mkdirSync(nested, { recursive: true })
  cpSync(join(nestedDonor, ".git"), nested, { recursive: true })
  addLooseRemotes(gitDir, remoteCount)
  addLooseRemotes(nested, remoteCount)
  const recorded = await manifest(modulesCopy, {
    common: sep,
    checkout: join(entry, "checkout"),
    gitDir: join(entry, "original-modules", ".."),
    modules: modulesCopy,
  })
  const proof = writeProof(entry, modulesCopy, recorded.files, recorded.entries)
  return { root, entry, gitDir, nested, proof }
}

/** @failure 30783: a native manifest key rename silently breaks Yrd's admitted-close identity check.
 * @level l2 @consumer Yrd reads only the native writer's head/createdAt keys through the public rebuild reader.
 * The synthetic compaction fixtures write their own proof, so they cannot detect a native writer format change.
 */
it("exposes native removal head and createdAt under the consumer field names (30783)", async () => {
  const root = mkdtempSync(join(canonicalTmpdir(), "git-super-close-proof-fields-"))
  roots.push(root)
  const dependency = join(root, "dependency")
  const product = join(root, "product")
  createRepository(dependency, "dep.ts", "export const dep = 1\n")
  createRepository(product, "file.ts", "export const n = 1\n")
  gitCwd(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep")
  gitCwd(product, "commit", "-q", "-m", "add vendor/dep")
  const head = gitCwd(product, "rev-parse", "HEAD")
  const worktree = join(root, "candidate")
  const retainedRoot = retainRoot(root)
  expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink())).toBe(0)
  let captured: WorktreeRemovalProof | undefined
  const store = createLocalGitWorktreeStore({ repo: product })
  await store.remove(worktree, {
    retention: {
      root: retainedRoot,
      report: (proof) => {
        captured = proof
      },
    },
  })
  if (captured === undefined) throw new Error("native remove returned no proof")
  const rebuilt = readPublicRetainedProof(join(retainedManifestOf(captured), ".."), retainedRoot)
  if (typeof rebuilt === "string") throw new Error(rebuilt)
  expect(rebuilt.path).toBe(worktree)
  expect(rebuilt.stored).toMatchObject({ head, createdAt: captured.createdAt })
  expect(Number.isFinite(Date.parse(String(rebuilt.stored.createdAt)))).toBe(true)
})

describe("compactRetainedModules", () => {
  // Existing ref-preservation cases do not prove that cancellation stops the NEXT unit of work.
  it("keeps the proof and remote reflogs when the shared signal expires after pack-refs", async () => {
    const { proof, gitDir } = await buildSyntheticEntry(2)
    const originalProof = readFileSync(retainedManifestOf(proof))
    const controller = new AbortController()
    const runner = createLocalGitProcess(environment)
    const run = vi.fn(async (request: Parameters<typeof runner.run>[0]) => {
      const result = await runner.run(request)
      if (request.args.includes("pack-refs")) controller.abort(new Error("shared work cutoff"))
      return result
    })
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(
        await compactRetainedModules(retainedCopyOf(proof), {
          ...inRun(),
          gitProcess: { run },
          execution: { signal: controller.signal, remainingMs: () => 10_000 },
        }),
      ).toMatchObject({ status: "failed" })
      expect(run).toHaveBeenCalledTimes(3)
      expect(
        run.mock.calls.every(([request]) => request.signal === controller.signal && request.timeoutMs! <= 10_000),
      ).toBe(true)
      expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(true)
      expect(readFileSync(retainedManifestOf(proof))).toEqual(originalProof)
      expect(existsSync(proof.retained!)).toBe(true)
      expect(warned).toHaveBeenCalledWith(expect.stringContaining("shared work cutoff"))
    } finally {
      warned.mockRestore()
    }
  })

  it.each(["signal", "allowance"])("starts no compaction I/O after an exhausted %s", async (expired) => {
    const { proof } = await buildSyntheticEntry(2)
    const originalProof = readFileSync(retainedManifestOf(proof))
    const controller = new AbortController()
    if (expired === "signal") controller.abort(new Error("shared work cutoff"))
    const run = vi.fn(async () => {
      throw new Error("unexpected child after cutoff")
    })
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    vi.mocked(fs.lstatSync).mockClear()
    vi.mocked(fs.readdirSync).mockClear()
    try {
      expect(
        await compactRetainedModules(retainedCopyOf(proof), {
          ...inRun(),
          gitProcess: { run },
          execution: { signal: controller.signal, remainingMs: () => (expired === "allowance" ? 0 : 10_000) },
        }),
      ).toMatchObject({ status: "failed" })
      expect(run).not.toHaveBeenCalled()
      expect(fs.lstatSync).not.toHaveBeenCalled()
      expect(fs.readdirSync).not.toHaveBeenCalled()
      expect(readFileSync(retainedManifestOf(proof))).toEqual(originalProof)
      expect(warned).toHaveBeenCalled()
    } finally {
      warned.mockRestore()
    }
  })

  // Full close-budget acceptance: compaction must leave the event loop available to seal the deadline.
  // Existing tests prove retained bytes and refs but allow blocking discovery, Git and proof publication.
  it("compacts retained metadata without synchronous filesystem or child operations", async () => {
    const { proof } = await buildSyntheticEntry(2)
    const blockingOperations = {
      read: vi.mocked(fs.readFileSync),
      exists: vi.mocked(fs.existsSync),
      stat: vi.mocked(fs.lstatSync),
      list: vi.mocked(fs.readdirSync),
      remove: vi.mocked(fs.rmSync),
      write: vi.mocked(fs.writeFileSync),
      rename: vi.mocked(fs.renameSync),
      child: vi.mocked(childProcess.spawnSync),
    }
    for (const operation of Object.values(blockingOperations)) operation.mockClear()
    expect(await compactRetainedModules(retainedCopyOf(proof), inRun())).toEqual({ status: "ok" })
    expect(
      Object.fromEntries(
        Object.entries(blockingOperations).map(([name, operation]) => [name, operation.mock.calls.length]),
      ),
    ).toEqual({
      read: 0,
      exists: 0,
      stat: 0,
      list: 0,
      remove: 0,
      write: 0,
      rename: 0,
      child: 0,
    })
  })

  it("packs every ref value, drops remote-tracking reflogs, and keeps HEAD plus local reflogs byte-identical", async () => {
    const { gitDir, nested, proof } = await buildSyntheticEntry()
    const before = {
      refs: gitAt(gitDir, ["for-each-ref", "--format=%(refname) %(objectname)"]),
      nestedRefs: gitAt(nested, ["for-each-ref", "--format=%(refname) %(objectname)"]),
      head: readFileSync(join(gitDir, "HEAD")),
      headValue: gitAt(gitDir, ["rev-parse", "HEAD"]),
      mainLog: readFileSync(join(gitDir, "logs/refs/heads/main")),
      headLog: readFileSync(join(gitDir, "logs/HEAD")),
    }
    expect(existsSync(join(gitDir, "refs/remotes/origin/topic-1"))).toBe(true)
    expect(existsSync(join(gitDir, "logs/refs/remotes/origin/topic-1"))).toBe(true)
    expect(existsSync(join(nested, "refs/remotes/origin/topic-1"))).toBe(true)

    expect(await compactRetainedModules(retainedCopyOf(proof), inRun())).toEqual({ status: "ok" })

    expect(gitAt(gitDir, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(before.refs)
    expect(gitAt(nested, ["for-each-ref", "--format=%(refname) %(objectname)"])).toBe(before.nestedRefs)
    expect(readFileSync(join(gitDir, "HEAD"))).toEqual(before.head)
    expect(gitAt(gitDir, ["rev-parse", "HEAD"])).toBe(before.headValue)
    expect(readFileSync(join(gitDir, "logs/refs/heads/main"))).toEqual(before.mainLog)
    expect(readFileSync(join(gitDir, "logs/HEAD"))).toEqual(before.headLog)
    expect(readFileSync(join(gitDir, "packed-refs"), "utf8")).toContain("refs/remotes/origin/topic-1")
    expect(readFileSync(join(nested, "packed-refs"), "utf8")).toContain("refs/remotes/origin/topic-1")
    expect(existsSync(join(gitDir, "refs/remotes/origin/topic-1"))).toBe(false)
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
    expect(existsSync(join(nested, "logs/refs/remotes"))).toBe(false)
    expect(existsSync(join(gitDir, "logs/refs/heads/main"))).toBe(true)
  })

  it("keeps the at-close proof and rewrites files/entries atomically with a compaction record", async () => {
    const { entry, proof } = await buildSyntheticEntry()
    const beforeBytes = readFileSync(retainedManifestOf(proof), "utf8")
    const before = JSON.parse(beforeBytes) as {
      createdAt: string
      retainUntil: string
      files: Record<string, string>
    }
    expect(await compactRetainedModules(retainedCopyOf(proof), inRun())).toEqual({ status: "ok" })
    const afterBytes = readFileSync(retainedManifestOf(proof), "utf8")
    const after = JSON.parse(afterBytes) as {
      createdAt: string
      retainUntil: string
      files: Record<string, string>
      entries: Record<string, unknown>
      compaction: {
        packedRefs: boolean
        dropped: string
        refValuesEqual: boolean
        filesBefore: number
        filesAfter: number
        previousManifestDigest: string
      }
    }
    expect(after.createdAt).toBe(before.createdAt)
    expect(after.retainUntil).toBe(before.retainUntil)
    expect(after.compaction).toMatchObject({
      packedRefs: true,
      dropped: "logs/refs/remotes/",
      refValuesEqual: true,
      previousManifestDigest: digest(beforeBytes),
    })
    expect(after.compaction.filesAfter).toBeLessThan(after.compaction.filesBefore)
    expect(after.compaction.filesBefore).toBe(Object.keys(before.files).length)
    const actual = await manifest(proof.retained as string, {
      common: sep,
      checkout: proof.path,
      gitDir: join(entry, "original-modules", ".."),
      modules: proof.retained as string,
    })
    expect(actual.files).toEqual(after.files)
    expect(actual.entries).toEqual(after.entries)
  })

  it("does not rewrite the proof or delete the copy when pack-refs fails", async () => {
    const { gitDir, proof } = await buildSyntheticEntry()
    mkdirSync(join(gitDir, "packed-refs.lock"))
    const before = readFileSync(retainedManifestOf(proof))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(await compactRetainedModules(retainedCopyOf(proof), inRun())).toEqual({
        status: "failed",
        child: gitDir,
        step: "pack-refs",
      })
      expect(readFileSync(retainedManifestOf(proof))).toEqual(before)
      expect(existsSync(proof.retained as string)).toBe(true)
      expect(existsSync(join(gitDir, "HEAD"))).toBe(true)
      expect(
        warn.mock.calls.some((call) => String(call[0]).includes(gitDir) && String(call[0]).includes("pack-refs")),
      ).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it("refuses rewrite when an objects-link sits outside the real common dir", async () => {
    const { proof, gitDir, entry, root } = await buildSyntheticEntry()
    const objects = join(gitDir, "objects")
    const outside = join(root, "outside-objects")
    rmSync(objects, { recursive: true, force: true })
    mkdirSync(outside, { recursive: true })
    symlinkSync(outside, objects)
    const recorded = await manifest(proof.retained as string, {
      common: sep,
      checkout: proof.path,
      gitDir: join(entry, "original-modules", ".."),
      modules: proof.retained as string,
    })
    const stored = JSON.parse(readFileSync(retainedManifestOf(proof), "utf8")) as Record<string, unknown>
    writeFileSync(
      retainedManifestOf(proof),
      `${JSON.stringify({ ...stored, files: recorded.files, entries: recorded.entries }, null, 2)}\n`,
    )
    const before = readFileSync(retainedManifestOf(proof))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const result = await compactRetainedModules(retainedCopyOf(proof), inRun(join(entry, "not-the-common")))
      expect(result.status).toBe("failed")
      if (result.status !== "failed") throw new Error("expected failed compaction")
      expect(result.step).toBe("rewrite-proof")
      expect(readFileSync(retainedManifestOf(proof))).toEqual(before)
      expect(existsSync(proof.retained as string)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  })

  it("gate-2 refuses a damaged child before packing and does not rewrite the proof", async () => {
    const { gitDir, proof } = await buildSyntheticEntry()
    writeFileSync(join(gitDir, "config"), `${readFileSync(join(gitDir, "config"), "utf8")}\n# damaged\n`)
    const before = readFileSync(retainedManifestOf(proof))
    const packedBefore = existsSync(join(gitDir, "packed-refs"))
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      expect(
        await compactRetainedModules(retainedCopyOf(proof), { common: sep, preState: { kind: "gate-2" } }),
      ).toEqual({
        status: "failed",
        child: proof.retained,
        step: "gate-2",
      })
      expect(readFileSync(retainedManifestOf(proof))).toEqual(before)
      expect(existsSync(join(gitDir, "refs/remotes/origin/topic-1"))).toBe(true)
      expect(existsSync(join(gitDir, "packed-refs"))).toBe(packedBefore)
    } finally {
      warn.mockRestore()
    }
  })

  it("keeps remove() resolved when pack-refs fails after native --force", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-retention-compact-remove-fail-"))
    roots.push(root)
    const dependency = join(root, "dependency")
    const product = join(root, "product")
    mkdirSync(dependency, { recursive: true })
    gitCwd(dependency, "init", "-q", "-b", "main")
    writeFileSync(join(dependency, "dep.ts"), "export const dep = 1\n")
    gitCwd(dependency, "add", "dep.ts")
    gitCwd(dependency, "commit", "-q", "-m", "dep")
    mkdirSync(product, { recursive: true })
    gitCwd(product, "init", "-q", "-b", "main")
    gitCwd(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep")
    gitCwd(product, "commit", "-q", "-m", "add vendor/dep")
    const worktree = join(root, "candidate")
    const retainedRoot = retainRoot(root)
    expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink())).toBe(0)
    const moduleGitDir = gitCwd(join(worktree, "vendor/dep"), "rev-parse", "--absolute-git-dir")
    addLooseRemotes(moduleGitDir, 8)
    let captured: WorktreeRemovalProof | undefined
    const store = createLocalGitWorktreeStore({ repo: product })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const outcome = await store.remove(worktree, {
        retention: {
          root: retainedRoot,
          report: async (proof) => {
            captured = proof
            if (proof.retained === null) return
            for (const gitDir of await findRetainedGitDirs(proof.retained)) {
              mkdirSync(join(gitDir, "packed-refs.lock"))
            }
          },
        },
      })
      expect(existsSync(worktree)).toBe(false)
      expect(outcome).toMatchObject({ compaction: { status: "failed", step: "pack-refs" } })
      expect(captured?.retained).toEqual(expect.any(String))
      const recordedManifest = JSON.parse(readFileSync(retainedManifestOf(captured!), "utf8")) as {
        compaction?: unknown
      }
      expect(recordedManifest.compaction).toBeUndefined()
      expect(existsSync(captured!.retained as string)).toBe(true)
    } finally {
      warn.mockRestore()
    }
  }, 120_000)

  it("keeps remove() resolved when retained-directory discovery fails after native --force", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-retention-compact-discover-fail-"))
    roots.push(root)
    const dependency = join(root, "dependency")
    const product = join(root, "product")
    mkdirSync(dependency, { recursive: true })
    gitCwd(dependency, "init", "-q", "-b", "main")
    writeFileSync(join(dependency, "dep.ts"), "export const dep = 1\n")
    gitCwd(dependency, "add", "dep.ts")
    gitCwd(dependency, "commit", "-q", "-m", "dep")
    mkdirSync(product, { recursive: true })
    gitCwd(product, "init", "-q", "-b", "main")
    gitCwd(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep")
    gitCwd(product, "commit", "-q", "-m", "add vendor/dep")
    const worktree = join(root, "candidate")
    const retainedRoot = retainRoot(root)
    expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink())).toBe(0)
    const moduleGitDir = gitCwd(join(worktree, "vendor/dep"), "rev-parse", "--absolute-git-dir")
    addLooseRemotes(moduleGitDir, 8)
    let captured: WorktreeRemovalProof | undefined
    let locked: string | undefined
    const store = createLocalGitWorktreeStore({ repo: product })
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const outcome = await store.remove(worktree, {
        retention: {
          root: retainedRoot,
          report: (proof) => {
            captured = proof
            if (proof.retained === null) return
            locked = proof.retained
            chmodSync(proof.retained, 0o000)
          },
        },
      })
      expect(existsSync(worktree)).toBe(false)
      expect(outcome).toMatchObject({ compaction: { status: "failed", child: locked, step: "discovery" } })
      expect(captured?.retained).toEqual(locked)
      const recordedManifest = JSON.parse(readFileSync(retainedManifestOf(captured!), "utf8")) as {
        compaction?: unknown
      }
      expect(recordedManifest.compaction).toBeUndefined()
      expect(existsSync(captured!.retained as string)).toBe(true)
    } finally {
      if (locked !== undefined) chmodSync(locked, 0o755)
      warn.mockRestore()
    }
  }, 120_000)

  it("passes every retention-verify gate on a compacted real-writer child", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-retention-compact-live-"))
    roots.push(root)
    const dependency = join(root, "dependency")
    const product = join(root, "product")
    mkdirSync(dependency, { recursive: true })
    gitCwd(dependency, "init", "-q", "-b", "main")
    writeFileSync(join(dependency, "dep.ts"), "export const dep = 1\n")
    gitCwd(dependency, "add", "dep.ts")
    gitCwd(dependency, "commit", "-q", "-m", "dep")
    mkdirSync(product, { recursive: true })
    gitCwd(product, "init", "-q", "-b", "main")
    gitCwd(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep")
    gitCwd(product, "commit", "-q", "-m", "add vendor/dep")
    const worktree = join(root, "candidate")
    const retainedRoot = retainRoot(root)
    expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink())).toBe(0)
    const moduleGitDir = gitCwd(join(worktree, "vendor/dep"), "rev-parse", "--absolute-git-dir")
    addLooseRemotes(moduleGitDir, 8)
    expect(
      await runCli(
        ["--repo", product, "--json", "worktree", "remove", worktree, "--retain", retainedRoot],
        outputSink(),
        outputSink(),
      ),
    ).toBe(0)
    const entries = readdirSync(retainedRoot)
    expect(entries).toHaveLength(1)
    const entry = join(retainedRoot, entries[0] as string)
    const recorded = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as {
      retainUntil: string
      compaction?: { packedRefs: boolean; refValuesEqual: boolean }
    }
    expect(recorded.compaction).toMatchObject({ packedRefs: true, refValuesEqual: true })
    const result = await verifyRetainedEntry({
      entry,
      root: retainedRoot,
      namespaceRoots: [root],
      artifactDir: join(root, "pass"),
      allowTemporaryArtifactDir: true,
      clock: new Date(Date.parse(recorded.retainUntil) + 1000),
    })
    expect(result.gates.map((gate) => gate.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"])
    expect(result.verdict).toBe("candidate")
  }, 120_000)
})

/**
 * @failure C3 compaction over a declared root replays a stored proof's stale paths, compacts an
 * unverified or foreign manifest, keeps going after a refusal, or deletes an entry.
 * @level l1
 * @consumer #27443 C3 existing-stock compaction through git-super worktree retention compact
 * @reach fs-walk <fixture-only: mkdtempSync Git repos under canonicalTmpdir()>
 * @testonly none
 */
async function buildRetainedEntry(
  retainedRoot: string,
  name: string,
  remoteCount = 8,
): Promise<{ entry: string; gitDir: string }> {
  const donor = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-donor-"))
  roots.push(donor)
  createRepository(donor, "file.ts", "export const n = 1\n")
  const entry = join(retainedRoot, name)
  const modulesCopy = join(entry, "modules")
  const gitDir = join(modulesCopy, "dep")
  mkdirSync(gitDir, { recursive: true })
  cpSync(join(donor, ".git"), gitDir, { recursive: true })
  addLooseRemotes(gitDir, remoteCount)
  const recorded = await manifest(modulesCopy, {
    common: sep,
    checkout: join(entry, "checkout"),
    gitDir: join(entry, "original-modules", ".."),
    modules: modulesCopy,
  })
  writeFileSync(
    join(entry, "manifest.json"),
    `${JSON.stringify(
      {
        path: join(entry, "checkout"),
        modules: join(entry, "original-modules"),
        retained: modulesCopy,
        manifest: join(entry, "manifest.json"),
        files: recorded.files,
        entries: recorded.entries,
        externalObjectStores: [],
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  )
  return { entry, gitDir }
}

function storedProof(entry: string): Record<string, unknown> {
  return JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as Record<string, unknown>
}

function writeStoredProof(entry: string, proof: Record<string, unknown>): void {
  writeFileSync(join(entry, "manifest.json"), `${JSON.stringify(proof, null, 2)}\n`)
}

describe("compactRetainedRoot (C3 existing stock)", () => {
  it("compacts every eligible child, drops remote-tracking reflogs, and records the compaction", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const a = await buildRetainedEntry(retainedRoot, "a-entry")
    const b = await buildRetainedEntry(retainedRoot, "b-entry")
    expect(existsSync(join(a.gitDir, "logs/refs/remotes/origin/topic-1"))).toBe(true)

    const report = await compactRetainedRoot(retainedRoot)

    expect(report.children).toBe(2)
    expect(report.counts.eligible).toBe(2)
    expect(report.processed).toEqual([a.entry, b.entry])
    expect(report.failed).toBeNull()
    for (const { gitDir } of [a, b]) {
      expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
      expect(existsSync(join(gitDir, "logs/refs/heads/main"))).toBe(true)
      expect(readFileSync(join(gitDir, "packed-refs"), "utf8")).toContain("refs/remotes/origin/topic-1")
    }
    expect(storedProof(a.entry).compaction).toMatchObject({
      packedRefs: true,
      dropped: "logs/refs/remotes/",
      refValuesEqual: true,
    })
  })

  it("#37625: a duplicate sweep of one root yields while another holds it, and writes nothing", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-37625-held-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const { entry, gitDir } = await buildRetainedEntry(retainedRoot, "held-entry")
    const reflog = join(gitDir, "logs/refs/remotes/origin/topic-1")
    expect(existsSync(reflog)).toBe(true)

    // Exactly where a concurrent sweep holds it: beside the root, never inside it.
    const holder = await acquireExclusive(
      join(scratch, "." + basename(retainedRoot) + ".retained-compaction"),
      { timeoutMs: 0 },
      "test sweep",
    )
    try {
      const yielded = await compactRetainedRoot(retainedRoot)
      expect(yielded.heldByAnotherSweep).toBe(true)
      expect(yielded.processed).toEqual([])
      expect(yielded.children).toBe(0)
      expect(yielded.failed).toBeNull()
      // Nothing was touched: the reflog the racing sweep used to delete mid-walk is still there.
      expect(existsSync(reflog)).toBe(true)
      expect(storedProof(entry).compaction).toBeUndefined()
    } finally {
      holder.release()
    }

    const after = await compactRetainedRoot(retainedRoot)
    expect(after.heldByAnotherSweep).toBe(false)
    expect(after.processed).toEqual([entry])
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
  })

  it("#37625: two sweeps started together never both write one root", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-37625-pair-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const { entry, gitDir } = await buildRetainedEntry(retainedRoot, "pair-entry")

    const [first, second] = await Promise.all([compactRetainedRoot(retainedRoot), compactRetainedRoot(retainedRoot)])

    const held = [first, second].filter((report) => report.heldByAnotherSweep)
    const ran = [first, second].filter((report) => !report.heldByAnotherSweep)
    expect(held).toHaveLength(1)
    expect(ran).toHaveLength(1)
    const [ranOne] = ran
    if (ranOne === undefined) throw new Error("#37625: expected exactly one sweep to run")
    expect(ranOne.failed).toBeNull()
    expect(ranOne.processed).toEqual([entry])
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
  })

  it("rebuilds a stale-root proof from the child's own directory instead of replaying its paths", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-stale-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const { entry, gitDir } = await buildRetainedEntry(retainedRoot, "stale-entry")
    writeStoredProof(entry, {
      ...storedProof(entry),
      retained: join(scratch, "hh-dev%23main", "retained-modules", "stale-entry", "modules"),
      manifest: join(scratch, "hh-dev%23main", "retained-modules", "stale-entry", "manifest.json"),
    })

    const report = await compactRetainedRoot(retainedRoot)

    expect(report.failed).toBeNull()
    expect(report.processed).toEqual([entry])
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
    // The rewritten proof names the location that exists now, not the stale root it recorded.
    const after = storedProof(entry)
    expect(after.retained).toBe(join(entry, "modules"))
    expect(after.manifest).toBe(join(entry, "manifest.json"))
  })

  it("leaves a compacted stale-root child passing every retention-verify gate in place", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-stale-verify-"))
    roots.push(scratch)
    const dependency = join(scratch, "dependency")
    const product = join(scratch, "product")
    mkdirSync(dependency, { recursive: true })
    gitCwd(dependency, "init", "-q", "-b", "main")
    writeFileSync(join(dependency, "dep.ts"), "export const dep = 1\n")
    gitCwd(dependency, "add", "dep.ts")
    gitCwd(dependency, "commit", "-q", "-m", "dep")
    mkdirSync(product, { recursive: true })
    gitCwd(product, "init", "-q", "-b", "main")
    gitCwd(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep")
    gitCwd(product, "commit", "-q", "-m", "add vendor/dep")
    const worktree = join(scratch, "candidate")
    const retainedRoot = retainRoot(scratch)
    expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink())).toBe(0)
    addLooseRemotes(gitCwd(join(worktree, "vendor/dep"), "rev-parse", "--absolute-git-dir"), 8)
    expect(
      await runCli(
        ["--repo", product, "--json", "worktree", "remove", worktree, "--retain", retainedRoot],
        outputSink(),
        outputSink(),
      ),
    ).toBe(0)
    const names = readdirSync(retainedRoot)
    expect(names).toHaveLength(1)
    const entry = join(retainedRoot, names[0] as string)
    // Pre-C1 stock: no compaction record, and the recorded LOCATION names the older workdir root
    // that no longer exists. Everything else is the real writer's own proof.
    const legacy = storedProof(entry)
    delete legacy.compaction
    writeStoredProof(entry, {
      ...legacy,
      retained: join(scratch, "hh-dev%23main", "retained", names[0] as string, "modules"),
      manifest: join(scratch, "hh-dev%23main", "retained", names[0] as string, "manifest.json"),
    })
    const retainUntil = String(legacy.retainUntil)

    const report = await compactRetainedRoot(retainedRoot)
    expect(report.failed).toBeNull()
    expect(report.processed).toEqual([entry])

    // The point of C3 is a SMALLER entry that is still verifiable. A proof left naming the dead root
    // is refused at gate 1 by the very command that certifies it, so the location must be rewritten.
    const verified = await verifyRetainedEntry({
      entry,
      root: retainedRoot,
      namespaceRoots: [scratch],
      artifactDir: join(scratch, "pass"),
      allowTemporaryArtifactDir: true,
      clock: new Date(Date.parse(retainUntil) + 1000),
    })
    expect(verified.gates.map((gate) => gate.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"])
    expect(verified.verdict).toBe("candidate")
  }, 120_000)

  it("skips and reports already-compacted, no-entries-map, incomplete-proof and no-manifest children by class", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-classes-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const eligible = await buildRetainedEntry(retainedRoot, "a-eligible")
    const compacted = await buildRetainedEntry(retainedRoot, "b-compacted")
    writeStoredProof(compacted.entry, {
      ...storedProof(compacted.entry),
      compaction: { at: "2026-01-01T00:00:00.000Z" },
    })
    const legacy = await buildRetainedEntry(retainedRoot, "c-legacy")
    const legacyProof = storedProof(legacy.entry)
    delete legacyProof.entries
    writeStoredProof(legacy.entry, legacyProof)
    mkdirSync(join(retainedRoot, "d-no-manifest"))
    writeFileSync(join(retainedRoot, "d-no-manifest", "note.txt"), "orphan\n")
    mkdirSync(join(retainedRoot, "e-unreadable"))
    writeFileSync(join(retainedRoot, "e-unreadable", "manifest.json"), "{ not json\n")
    const incomplete = await buildRetainedEntry(retainedRoot, "f-incomplete")
    const incompleteProof = storedProof(incomplete.entry)
    delete incompleteProof.modules
    writeStoredProof(incomplete.entry, incompleteProof)
    // A skip must be proven inert: the child's proof bytes and its whole copy stay byte-identical.
    const legacyProofBefore = readFileSync(join(legacy.entry, "manifest.json"), "utf8")
    const legacyCopyBefore = treeDigest(legacy.gitDir)
    const incompleteCopyBefore = treeDigest(incomplete.gitDir)

    const report = await compactRetainedRoot(retainedRoot)

    expect(report.counts).toEqual({
      eligible: 1,
      refused: 0,
      "stopped-partial": 0,
      "already-compacted": 1,
      "no-entries-map": 1,
      "incomplete-proof": 1,
      "no-manifest": 2,
    })
    expect(report.processed).toEqual([eligible.entry])
    const classes = Object.fromEntries(report.entries.map((row) => [row.entry, row.classification]))
    expect(classes[compacted.entry]).toBe("already-compacted")
    expect(classes[legacy.entry]).toBe("no-entries-map")
    expect(classes[incomplete.entry]).toBe("incomplete-proof")
    expect(classes[join(retainedRoot, "d-no-manifest")]).toBe("no-manifest")
    // An unreadable manifest is reported with WHY it failed, never silently treated as absent.
    const unreadable = report.entries.find((row) => row.entry === join(retainedRoot, "e-unreadable"))
    expect(unreadable?.classification).toBe("no-manifest")
    expect(unreadable?.detail).toContain("unreadable JSON")
    // A proof missing a location field names the missing field; the value is never invented (CTO F1).
    const missing = report.entries.find((row) => row.entry === incomplete.entry)
    expect(missing?.detail).toContain("modules")
    expect(existsSync(join(legacy.gitDir, "logs/refs/remotes"))).toBe(true)
    expect(existsSync(join(compacted.gitDir, "logs/refs/remotes"))).toBe(true)
    expect(existsSync(join(legacy.gitDir, "packed-refs"))).toBe(false)
    expect(readFileSync(join(legacy.entry, "manifest.json"), "utf8")).toBe(legacyProofBefore)
    expect(treeDigest(legacy.gitDir)).toBe(legacyCopyBefore)
    expect(treeDigest(incomplete.gitDir)).toBe(incompleteCopyBefore)
    expect(storedProof(compacted.entry).compaction).toEqual({ at: "2026-01-01T00:00:00.000Z" })
  })

  it("counts --limit over eligible children only, in sorted order", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-limit-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    mkdirSync(join(retainedRoot, "a-skip"))
    const first = await buildRetainedEntry(retainedRoot, "b-first")
    const second = await buildRetainedEntry(retainedRoot, "c-second")

    const report = await compactRetainedRoot(retainedRoot, { limit: 1 })

    expect(report.limit).toBe(1)
    expect(report.processed).toEqual([first.entry])
    expect(existsSync(join(first.gitDir, "logs/refs/remotes"))).toBe(false)
    expect(existsSync(join(second.gitDir, "logs/refs/remotes"))).toBe(true)
  })

  it("dry-run verifies each eligible child and writes nothing", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-dry-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const { entry, gitDir } = await buildRetainedEntry(retainedRoot, "a-entry")
    const before = readFileSync(join(entry, "manifest.json"), "utf8")

    const report = await compactRetainedRoot(retainedRoot, { dryRun: true })

    expect(report.dryRun).toBe(true)
    expect(report.processed).toEqual([entry])
    expect(report.failed).toBeNull()
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(true)
    expect(existsSync(join(gitDir, "packed-refs"))).toBe(false)
    expect(readFileSync(join(entry, "manifest.json"), "utf8")).toBe(before)
  })

  it("reports a gate-2 refusal by class and carries on to the next eligible child", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-damaged-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const damaged = await buildRetainedEntry(retainedRoot, "a-damaged")
    const after = await buildRetainedEntry(retainedRoot, "b-after")
    writeFileSync(join(damaged.gitDir, "description"), "tampered after the proof was written\n")
    const proofBefore = readFileSync(join(damaged.entry, "manifest.json"), "utf8")
    const copyBefore = treeDigest(damaged.gitDir)

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let report: Awaited<ReturnType<typeof compactRetainedRoot>>
    try {
      report = await compactRetainedRoot(retainedRoot)
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(
            `git-super: retained compaction failed for ${join(damaged.entry, "modules")}: gate-2:`,
          ),
        ],
      ])
    } finally {
      warn.mockRestore()
    }

    // A refusal that happened before any write is a known class: skipped, left byte-identical, and
    // the run keeps going (CTO ruling 2026-10-12). It is never silence: the report names it.
    expect(report.failed).toBeNull()
    expect(report.processed).toEqual([after.entry])
    const refused = report.entries.find((row) => row.entry === damaged.entry)
    expect(refused?.classification).toBe("refused")
    expect(refused?.step).toBe("gate-2")
    expect(report.counts["refused"]).toBe(1)
    expect(report.counts.eligible).toBe(1)
    expect(readFileSync(join(damaged.entry, "manifest.json"), "utf8")).toBe(proofBefore)
    expect(treeDigest(damaged.gitDir)).toBe(copyBefore)
    expect(existsSync(join(after.gitDir, "logs/refs/remotes"))).toBe(false)
  })

  it("still stops the run on a failure that began mutating the copy", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-postmutation-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const first = await buildRetainedEntry(retainedRoot, "a-unwritable")
    const after = await buildRetainedEntry(retainedRoot, "b-after")
    chmodSync(first.gitDir, 0o500)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const report = await compactRetainedRoot(retainedRoot)
      expect(warn.mock.calls).toEqual([
        [expect.stringContaining(`git-super: retained compaction failed for ${first.gitDir}: pack-refs:`)],
      ])
      expect(warn.mock.calls[0]?.[0]).toContain("Permission denied")

      // pack-refs cannot write: that is past the point of no return, so it stops the run rather than
      // joining the known refusals.
      expect(report.failed?.entry).toBe(first.entry)
      expect(report.failed?.step).toBe("pack-refs")
      expect(report.processed).toEqual([])
      const stopped = report.entries.find((row) => row.entry === first.entry)
      expect(stopped?.classification).toBe("stopped-partial")
      expect(stopped?.detail).toContain("partial")
      expect(report.counts["stopped-partial"]).toBe(1)
      expect(report.counts["refused"]).toBe(0)
      expect(existsSync(join(after.gitDir, "logs/refs/remotes"))).toBe(true)
    } finally {
      warn.mockRestore()
      chmodSync(first.gitDir, 0o755)
    }
  }, 120_000)

  it("labels a mid-run stop stopped-partial, never refused, and leaves the next sibling alone", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-stopped-partial-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const compacted = await buildRetainedEntry(retainedRoot, "a-compacted")
    const unwritable = await buildRetainedEntry(retainedRoot, "b-unwritable")
    const untouched = await buildRetainedEntry(retainedRoot, "c-untouched")
    chmodSync(unwritable.gitDir, 0o500)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const report = await compactRetainedRoot(retainedRoot)
      expect(warn.mock.calls).toEqual([
        [expect.stringContaining(`git-super: retained compaction failed for ${unwritable.gitDir}: pack-refs:`)],
      ])
      expect(warn.mock.calls[0]?.[0]).toContain("Permission denied")

      // The first child compacted, the second failed after its copy had begun to change, and the run
      // stopped there. That child is PARTIAL: it carries its own label and is never counted with the
      // refusals, so an operator reading `refused` can still believe every named child is untouched
      // (CTO 2026-10-12, on @dev/review2's two-gitdir probe).
      expect(report.processed).toEqual([compacted.entry])
      expect(report.failed).toEqual({ entry: unwritable.entry, step: "pack-refs" })
      const stopped = report.entries.find((row) => row.entry === unwritable.entry)
      expect(stopped?.classification).toBe("stopped-partial")
      expect(stopped?.step).toBe("pack-refs")
      expect(stopped?.detail).toContain("partial")
      expect(report.counts["stopped-partial"]).toBe(1)
      expect(report.counts["refused"]).toBe(0)
      expect(existsSync(join(compacted.gitDir, "logs/refs/remotes"))).toBe(false)
      expect(existsSync(join(untouched.gitDir, "logs/refs/remotes"))).toBe(true)
    } finally {
      warn.mockRestore()
      chmodSync(unwritable.gitDir, 0o755)
    }
  }, 120_000)

  it("labels the SAME child stopped-partial once its first gitdir compacted and a later one failed", async () => {
    // The case that makes `stopped-partial` true, and the one that triggered the original bug: ONE
    // child whose first gitdir is compacted before its second fails (CTO 6de5bcf7). The three-children
    // row above covers the cross-entry stop; its stopped child never changed, so it cannot prove this.
    const { root, entry, gitDir, nested } = await buildSyntheticEntry()
    const retainedRoot = retainRoot(root)
    const sibling = await buildRetainedEntry(retainedRoot, "z-sibling")
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(true)
    expect(existsSync(join(nested, "logs/refs/remotes"))).toBe(true)
    chmodSync(nested, 0o500)
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const report = await compactRetainedRoot(retainedRoot)
      expect(warn.mock.calls).toEqual([
        [expect.stringContaining(`git-super: retained compaction failed for ${nested}: pack-refs:`)],
      ])
      expect(warn.mock.calls[0]?.[0]).toContain("Permission denied")

      expect(report.failed).toEqual({ entry, step: "pack-refs" })
      const stopped = report.entries.find((row) => row.entry === entry)
      expect(stopped?.classification).toBe("stopped-partial")
      expect(stopped?.step).toBe("pack-refs")
      expect(stopped?.detail).toContain("partial")
      expect(report.counts["stopped-partial"]).toBe(1)
      expect(report.counts["refused"]).toBe(0)
      // The first gitdir really was compacted, so this child is NOT untouched.
      expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
      expect(existsSync(join(sibling.gitDir, "logs/refs/remotes"))).toBe(true)
    } finally {
      warn.mockRestore()
      chmodSync(nested, 0o755)
    }
  }, 120_000)

  it("refuses a manifest whose recorded entry name is not this child", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-foreign-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const { entry } = await buildRetainedEntry(retainedRoot, "a-entry")
    writeStoredProof(entry, {
      ...storedProof(entry),
      retained: join(retainedRoot, "someone-else", "modules"),
    })

    const report = await compactRetainedRoot(retainedRoot)

    // Another pre-mutation refusal: the class is the family and step names which refusal.
    expect(report.failed).toBeNull()
    expect(report.processed).toEqual([])
    const row = report.entries.find((candidate) => candidate.entry === entry)
    expect(row?.classification).toBe("refused")
    expect(row?.step).toBe("foreign-proof")
  })

  it("refuses an absent root loudly instead of reporting an empty success", async () => {
    await expect(compactRetainedRoot(join(canonicalTmpdir(), "git-super-c3-absent-root"))).rejects.toThrow(
      /is absent or not a directory/,
    )
  })

  it("refuses a symlinked retained root before reading or compacting children", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-root-alias-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const child = await buildRetainedEntry(retainedRoot, "a-entry")
    const beforeProof = readFileSync(join(child.entry, "manifest.json"))
    const beforeTree = treeDigest(child.entry)
    const alias = join(scratch, "retained-alias")
    symlinkSync(retainedRoot, alias, "dir")

    await expect(compactRetainedRoot(alias)).rejects.toThrow(/root .*absent or not a directory/u)
    expect(readFileSync(join(child.entry, "manifest.json"))).toEqual(beforeProof)
    expect(treeDigest(child.entry)).toBe(beforeTree)
  })

  it("compacts over the CLI and reports JSON counts", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-cli-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const { gitDir } = await buildRetainedEntry(retainedRoot, "a-entry")
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(
      ["--repo", repo, "--json", "worktree", "retention", "compact", "--root", retainedRoot],
      stdout,
      stderr,
    )

    expect(code, stderr.output).toBe(0)
    const result = JSON.parse(stdout.output) as {
      counts: Record<string, number>
      processed: string[]
      failed: unknown
    }
    expect(result.counts.eligible).toBe(1)
    expect(result.processed).toHaveLength(1)
    expect(result.failed).toBeNull()
    expect(existsSync(join(gitDir, "logs/refs/remotes"))).toBe(false)
  })

  it("exits 1 when a child was refused, even though the run carried on past it", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-c3-cli-refused-"))
    roots.push(scratch)
    const retainedRoot = join(scratch, "retained-modules")
    mkdirSync(retainedRoot, { recursive: true })
    const damaged = await buildRetainedEntry(retainedRoot, "a-damaged")
    const healthy = await buildRetainedEntry(retainedRoot, "b-healthy")
    writeFileSync(join(damaged.gitDir, "description"), "tampered after the proof was written\n")
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const stdout = outputSink()
    const stderr = outputSink()

    const warn = vi.spyOn(console, "warn").mockImplementation(() => {})
    let code: number
    try {
      code = await runCli(
        ["--repo", repo, "--json", "worktree", "retention", "compact", "--root", retainedRoot],
        stdout,
        stderr,
      )
      expect(warn.mock.calls).toEqual([
        [
          expect.stringContaining(
            `git-super: retained compaction failed for ${join(damaged.entry, "modules")}: gate-2:`,
          ),
        ],
      ])
    } finally {
      warn.mockRestore()
    }

    expect(code, stderr.output).toBe(1)
    const result = JSON.parse(stdout.output) as {
      counts: Record<string, number>
      processed: string[]
      failed: unknown
    }
    expect(result.failed).toBeNull()
    expect(result.counts["refused"]).toBe(1)
    expect(result.processed).toEqual([healthy.entry])
    expect(existsSync(join(healthy.gitDir, "logs/refs/remotes"))).toBe(false)
    expect(existsSync(join(damaged.gitDir, "logs/refs/remotes"))).toBe(true)
  })
})

// @failure Historical alternates-only copies cannot be enrolled safely without rewriting their relocated proofs.
// @level l1
// @consumer worktree retention enroll CLI and retained lender guard
// Compact's mutating relocation tests cannot prove enrollment dry-run, pointer selection, or idempotence.
describe("retention enrollment", () => {
  // @failure Enrollment stops midway after the scan-and-lease deadline expires during publication (#26497, CTO b6d9b2b1).
  // @level l1
  // @consumer retention enrollment CLI and retained borrower custody guard
  // Existing deadline coverage only checks before publication; this pins that a bounded admitted list publishes as one complete batch.
  it("finishes all borrower pointer publications when the deadline passes after the first pointer", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-deadline-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const first = await buildRetainedEntry(root, "a-linked")
    const second = await buildRetainedEntry(root, "b-linked")
    const lender = join(common, "worktrees/lender/modules/dep/objects")
    mkdirSync(join(lender, "info"), { recursive: true })
    writeFileSync(join(first.gitDir, "objects/info/alternates"), lender + "\n")
    writeFileSync(join(second.gitDir, "objects/info/alternates"), lender + "\n")
    const manifests = [
      readFileSync(join(first.entry, "manifest.json")),
      readFileSync(join(second.entry, "manifest.json")),
    ]
    const registry = join(common, "git-super-retained-borrowers")
    const start = 1_000_000
    const clock = vi.spyOn(Date, "now").mockImplementation(() => {
      const published = existsSync(registry) && readdirSync(registry).some((name) => name.endsWith(".json"))
      return published ? start + 5 * 60_000 + 1 : start
    })
    const stdout = outputSink()
    const stderr = outputSink()
    const args = ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common]
    try {
      await runCli([...args, "--apply"], stdout, stderr)
    } finally {
      clock.mockRestore()
    }
    const report = JSON.parse(stdout.output) as RetentionEnrollReport
    expect(readFileSync(join(first.entry, "manifest.json"))).toEqual(manifests[0])
    expect(readFileSync(join(second.entry, "manifest.json"))).toEqual(manifests[1])
    const jsonPointers = existsSync(registry) ? readdirSync(registry).filter((name) => name.endsWith(".json")) : []
    expect({
      boundHit: report.boundHit,
      complete: report.complete,
      enrolled: report.enrolled,
      jsonPointerCount: jsonPointers.length,
    }).toEqual({
      boundHit: false,
      complete: true,
      enrolled: 2,
      jsonPointerCount: 2,
    })
  })

  it("publishes nothing when the lease-bound replan reaches the deadline before its first pointer", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-prepublish-deadline-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const child = await buildRetainedEntry(root, "child")
    const lender = join(common, "worktrees/lender/modules/dep/objects")
    mkdirSync(join(lender, "info"), { recursive: true })
    writeFileSync(join(child.gitDir, "objects/info/alternates"), lender + "\n")
    const registry = join(common, "git-super-retained-borrowers")
    const lock = join(common, "yrd-worktree-mutations/writer.lock")
    const now = 1_000_000
    const args = [
      "--repo",
      repo,
      "--json",
      "worktree",
      "retention",
      "enroll",
      "--root",
      root,
      "--common",
      common,
      "--apply",
    ]
    let dryRunDateCalls = 0
    const calibrationClock = vi.spyOn(Date, "now").mockImplementation(() => {
      dryRunDateCalls++
      return now
    })
    const dryRun = outputSink()
    try {
      expect(await runCli(args.slice(0, -1), dryRun, outputSink())).toBe(0)
    } finally {
      calibrationClock.mockRestore()
    }
    const dryReport = JSON.parse(dryRun.output) as RetentionEnrollReport
    expect(dryReport.proposed).toHaveLength(1)
    // The dry-run measures one deadline-start call plus exactly one plan over this fixed fixture.
    // During apply, the same bounded plan runs under the real enrollment lease. Expire only on the
    // next clock call after those planned reads, which is the prepublication admission check.
    const planDateCalls = dryRunDateCalls - 1
    expect(planDateCalls).toBeGreaterThan(1)
    let leaseClockReads = 0
    let expiredUnderEnrollmentLease = false
    const deadlineClock = vi.spyOn(Date, "now").mockImplementation(() => {
      let holder: unknown
      if (existsSync(lock)) {
        const lockBytes = readFileSync(lock, "utf8")
        // The lock file is created before its JSON body is published; only that exact empty stage
        // has no holder. Malformed contents and read failures must remain visible to the test.
        if (lockBytes !== "") holder = (JSON.parse(lockBytes) as { holder?: unknown }).holder
      }
      if (holder === "git-super worktree retention enroll") {
        leaseClockReads++
        if (leaseClockReads === planDateCalls + 1) {
          expiredUnderEnrollmentLease = true
          return now + 5 * 60_000 + 1
        }
      }
      return now
    })
    const stdout = outputSink()
    const stderr = outputSink()
    try {
      expect(await runCli(args, stdout, stderr)).toBe(1)
      const report = JSON.parse(stdout.output) as RetentionEnrollReport
      expect(expiredUnderEnrollmentLease).toBe(true)
      expect(leaseClockReads).toBe(planDateCalls + 1)
      expect(report.boundHit).toBe(true)
      expect(report.complete).toBe(false)
      expect(report.enrolled).toBe(0)
      expect(report.errors.join("\n")).toContain("exceeded its deadline before pointer publication; nothing applied")
      expect(existsSync(registry)).toBe(false)
    } finally {
      deadlineClock.mockRestore()
    }
  })

  it("plans relocated linked copies without writes and applies exact pointers idempotently", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const linked = await buildRetainedEntry(root, "linked")
    await buildRetainedEntry(root, "durable")
    const lender = join(common, "worktrees/lender/modules/dep/objects")
    mkdirSync(join(lender, "info"), { recursive: true })
    writeFileSync(join(linked.gitDir, "objects/info/alternates"), lender + "\n")
    const original = {
      ...storedProof(linked.entry),
      retained: join(scratch, "old/linked/modules"),
      manifest: join(scratch, "old/linked/manifest.json"),
    }
    writeStoredProof(linked.entry, original)
    const bytes = readFileSync(join(linked.entry, "manifest.json"))
    const before = treeDigest(scratch)
    const stdout = outputSink(),
      stderr = outputSink()
    const args = ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common]
    expect(await runCli(args, stdout, stderr), stderr.output).toBe(0)
    const plan = JSON.parse(stdout.output) as RetentionEnrollReport
    expect(plan.proposed).toEqual([
      expect.objectContaining({
        retained: join(linked.entry, "modules"),
        manifest: join(linked.entry, "manifest.json"),
      }),
    ])
    expect(treeDigest(scratch)).toBe(before)
    expect(existsSync(join(common, "yrd-worktree-mutations"))).toBe(false)
    const applied = outputSink()
    const held = await acquireExclusive(join(common, "yrd-worktree-mutations"))
    const applying = runCli([...args, "--apply"], applied, stderr)
    try {
      await vi.waitFor(() => expect(stderr.output).toContain("waiting for common writer lock held by"), {
        timeout: 1_000,
      })
      expect(existsSync(join(common, "git-super-retained-borrowers"))).toBe(false)
      const durable = join(common, "modules/durable/objects")
      mkdirSync(join(durable, "info"), { recursive: true })
      writeFileSync(join(linked.gitDir, "objects/info/alternates"), durable + "\n")
    } finally {
      held.release()
    }
    expect(await applying, stderr.output).toBe(0)
    const appliedReport = JSON.parse(applied.output) as RetentionEnrollReport
    expect(appliedReport.enrolled).toBe(0)
    expect(appliedReport.proposed).toEqual([])
    writeFileSync(join(linked.gitDir, "objects/info/alternates"), lender + "\n")
    const recomputed = outputSink()
    expect(await runCli([...args, "--apply"], recomputed, stderr), stderr.output).toBe(0)
    const recomputedReport = JSON.parse(recomputed.output) as RetentionEnrollReport
    expect(recomputedReport.enrolled).toBe(1)
    expect(readFileSync(join(linked.entry, "manifest.json"))).toEqual(bytes)
    const registry = join(common, "git-super-retained-borrowers")
    const names = readdirSync(registry)
    expect(names).toHaveLength(1)
    const pointer = join(registry, names[0]!)
    const pointerBytes = readFileSync(pointer)
    const repeat = outputSink()
    expect(await runCli([...args, "--apply"], repeat, stderr), stderr.output).toBe(0)
    const repeatedReport = JSON.parse(repeat.output) as RetentionEnrollReport
    expect(repeatedReport.enrolled).toBe(0)
    expect(repeatedReport.entries.some((row) => row.classification === "already-enrolled")).toBe(true)
    expect(readFileSync(pointer)).toEqual(pointerBytes)
  })

  it("uses recorded path and modules as exact removal roots without requiring gitDir", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-recorded-roots-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const child = await buildRetainedEntry(root, "child")
    const originalCheckout = join(common, "worktrees", "owner")
    const originalModules = join(originalCheckout, "modules")
    const siblingLender = join(common, "worktrees", "owner-sibling", "modules", "dep", "objects")
    expect(relative(originalCheckout, siblingLender)).toMatch(/^\.\./u)
    mkdirSync(join(siblingLender, "info"), { recursive: true })
    writeFileSync(join(child.gitDir, "objects/info/alternates"), siblingLender + "\n")
    const proof = storedProof(child.entry)
    proof.path = originalCheckout
    proof.modules = originalModules
    delete proof.gitDir
    expect(proof).not.toHaveProperty("gitDir")
    expect(proof.path).toBe(originalCheckout)
    expect(proof.modules).toBe(originalModules)
    writeStoredProof(child.entry, proof)

    const args = [
      "--repo",
      repo,
      "--json",
      "worktree",
      "retention",
      "enroll",
      "--root",
      root,
      "--common",
      common,
      "--apply",
    ]
    const stdout = outputSink()
    const stderr = outputSink()
    expect(await runCli(args, stdout, stderr), stderr.output).toBe(0)
    const report = JSON.parse(stdout.output) as RetentionEnrollReport
    expect(report.entries[0]).toEqual(expect.objectContaining({ classification: "enrolled" }))
    expect(report.enrolled).toBe(1)
    expect(readFileSync(join(child.entry, "manifest.json"))).toEqual(Buffer.from(`${JSON.stringify(proof, null, 2)}\n`))
    const pointerFiles = readdirSync(join(common, "git-super-retained-borrowers"))
    expect(pointerFiles).toHaveLength(1)
  })
  // Identity failures are a reader contract; successful compaction cannot witness preservation on refusal.
  it.each([
    "incoherent-pair",
    "relative-record",
    "redirected-manifest",
    "redirected-modules",
    "missing-child",
  ] as const)("refuses %s without guessing a runtime proof", async (shape) => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-identity-"))
    roots.push(scratch)
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const { entry } = await buildRetainedEntry(root, "child")
    if (shape === "incoherent-pair") {
      writeStoredProof(entry, { ...storedProof(entry), manifest: join(scratch, "foreign/child/manifest.json") })
    }
    if (shape === "relative-record") writeStoredProof(entry, { ...storedProof(entry), retained: "child/modules" })
    if (shape === "redirected-manifest") {
      const bytes = readFileSync(join(entry, "manifest.json"))
      rmSync(join(entry, "manifest.json"))
      writeFileSync(join(scratch, "proof"), bytes)
      symlinkSync(join(scratch, "proof"), join(entry, "manifest.json"))
    }
    if (shape === "redirected-modules") {
      const moved = join(scratch, "moved-modules")
      cpSync(join(entry, "modules"), moved, { recursive: true })
      rmSync(join(entry, "modules"), { recursive: true })
      symlinkSync(moved, join(entry, "modules"), "dir")
    }
    if (shape === "missing-child") rmSync(entry, { recursive: true })
    const result = rebuildRetainedCopyProof(entry, root)
    expect(typeof result).toBe("string")
    const expected = {
      "incoherent-pair": "foreign-proof: incoherent recorded manifest/retained pair",
      "relative-record": "foreign-proof: incoherent recorded manifest/retained pair",
      "redirected-manifest": "no-manifest:",
      "redirected-modules": "missing-copy: retained directory is absent or redirected:",
      "missing-child": "foreign-proof: cannot resolve actual retained child",
    }[shape]
    expect(result).toContain(expected)
  })

  it("refuses two actual candidates for one recorded entry across declared roots", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-duplicate-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "x\n")
    const common = join(repo, ".git"),
      root = join(scratch, "one"),
      otherRoot = join(scratch, "two")
    mkdirSync(root)
    mkdirSync(otherRoot)
    const copy = await buildRetainedEntry(root, "child")
    const lender = join(common, "worktrees/lender/modules/dep/objects")
    mkdirSync(join(lender, "info"), { recursive: true })
    writeFileSync(join(copy.gitDir, "objects/info/alternates"), lender + "\n")
    writeStoredProof(copy.entry, {
      ...storedProof(copy.entry),
      manifest: join(scratch, "old/child/manifest.json"),
      retained: join(scratch, "old/child/modules"),
    })
    cpSync(copy.entry, join(otherRoot, "child"), { recursive: true })
    const args = [
      "--repo",
      repo,
      "--json",
      "worktree",
      "retention",
      "enroll",
      "--root",
      root,
      "--common",
      common,
      "--apply",
    ]
    const stderr = outputSink()
    expect(await runCli(args, outputSink(), stderr), stderr.output).toBe(0)
    const stdout = outputSink()
    expect(
      await runCli(
        args.map((arg) => (arg === root ? otherRoot : arg)),
        stdout,
        stderr,
      ),
    ).toBe(1)
    const report = JSON.parse(stdout.output) as RetentionEnrollReport
    expect(report.enrolled).toBe(0)
    expect(report.entries[0]?.reason).toContain("two candidates for recorded entry")
    expect(readdirSync(join(common, "git-super-retained-borrowers"))).toHaveLength(1)
  })

  // @failure Enrollment mistakes legacy absent dependency identities for invalid/no-dependency proof (#26497).
  // @level l1
  // @consumer retention enrollment CLI and retained borrower custody report
  // Existing coverage only checks legacy compaction skips; it cannot prove enrollment inspects actual custody without rewriting proof bytes.
  it("labels legacy custody from the actual graph and retains an existing no-link registration", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-legacy-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const linked = await buildRetainedEntry(root, "legacy-linked")
    const independent = await buildRetainedEntry(root, "legacy-independent")
    const linkedProof = storedProof(linked.entry)
    delete linkedProof.entries
    delete linkedProof.externalObjectStores
    writeStoredProof(linked.entry, linkedProof)
    const independentProof = storedProof(independent.entry)
    delete independentProof.entries
    delete independentProof.externalObjectStores
    writeStoredProof(independent.entry, independentProof)
    const lender = join(common, "worktrees/lender/modules/dep/objects")
    mkdirSync(join(lender, "info"), { recursive: true })
    writeFileSync(join(linked.gitDir, "objects/info/alternates"), lender + "\n")
    const registry = join(common, "git-super-retained-borrowers")
    mkdirSync(registry)
    const independentManifest = join(independent.entry, "manifest.json")
    const registration = join(registry, `${digest(independentManifest)}.json`)
    writeFileSync(
      registration,
      JSON.stringify({ retained: join(independent.entry, "modules"), manifest: independentManifest }) + "\n",
    )
    const before = [
      readFileSync(join(linked.entry, "manifest.json")),
      readFileSync(join(independent.entry, "manifest.json")),
    ]
    const registrationBefore = readFileSync(registration)
    const args = ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common]
    const stdout = outputSink()
    const exitCode = await runCli(args, stdout, outputSink())
    expect(exitCode).toBe(0)
    const report = JSON.parse(stdout.output) as {
      entries: Array<{ entry: string; classification: string; reason: string | null }>
    }
    const linkedRow = report.entries.find((row) => row.entry === linked.entry)!
    const independentRow = report.entries.find((row) => row.entry === independent.entry)!
    expect({
      linked: { classification: linkedRow.classification, reason: linkedRow.reason },
      registeredIndependent: { reason: independentRow.reason },
    }).toEqual({
      linked: { classification: "would-enroll", reason: expect.stringContaining("legacy-unrecorded") },
      registeredIndependent: {
        reason: expect.stringMatching(/legacy-retained.*actual.*(independent|no linked|not linked)/i),
      },
    })
    expect(existsSync(registration)).toBe(true)
    expect(readFileSync(registration)).toEqual(registrationBefore)
    expect(readFileSync(join(linked.entry, "manifest.json"))).toEqual(before[0])
    expect(readFileSync(join(independent.entry, "manifest.json"))).toEqual(before[1])

    const applied = outputSink()
    expect(await runCli([...args, "--apply"], applied, outputSink())).toBe(0)
    const appliedReport = JSON.parse(applied.output) as RetentionEnrollReport
    expect(appliedReport.enrolled).toBe(1)
    expect(appliedReport.entries.find((row) => row.entry === linked.entry)?.classification).toBe("enrolled")
    expect(readFileSync(registration)).toEqual(registrationBefore)
    expect(readFileSync(join(linked.entry, "manifest.json"))).toEqual(before[0])
    expect(readFileSync(join(independent.entry, "manifest.json"))).toEqual(before[1])
    expect(readdirSync(registry).filter((name) => name.endsWith(".json"))).toHaveLength(2)
  })

  it("applies a valid legacy proposal while refusing an invalid modern leg", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-modern-refusal-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "export const n = 1\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const modern = await buildRetainedEntry(root, "a-modern")
    const legacy = await buildRetainedEntry(root, "b-legacy")
    writeStoredProof(modern.entry, {
      ...storedProof(modern.entry),
      externalObjectStores: [{ path: "dep/objects", target: 7 }],
    })
    const legacyProof = storedProof(legacy.entry)
    delete legacyProof.entries
    delete legacyProof.externalObjectStores
    writeStoredProof(legacy.entry, legacyProof)
    const lender = join(common, "worktrees/lender/modules/dep/objects")
    mkdirSync(join(lender, "info"), { recursive: true })
    writeFileSync(join(legacy.gitDir, "objects/info/alternates"), lender + "\n")

    const stdout = outputSink()
    const stderr = outputSink()
    const args = [
      "--repo",
      repo,
      "--json",
      "worktree",
      "retention",
      "enroll",
      "--root",
      root,
      "--common",
      common,
      "--apply",
    ]
    const exitCode = await runCli(args, stdout, stderr)
    expect(exitCode).toBe(1)
    const report = JSON.parse(stdout.output) as RetentionEnrollReport
    expect(report.complete).toBe(false)
    expect(report.enrolled).toBe(1)
    expect(report.entries.find((row) => row.entry === modern.entry)).toEqual(
      expect.objectContaining({
        classification: "not-enrolled",
        reason: expect.stringContaining("invalid retained objects dependency"),
      }),
    )
    expect(report.entries.find((row) => row.entry === legacy.entry)?.classification).toBe("enrolled")
    expect(
      readdirSync(join(common, "git-super-retained-borrowers")).filter((name) => name.endsWith(".json")),
    ).toHaveLength(1)
  })

  it.each([
    ["entries missing with empty external stores", { externalObjectStores: [] }],
    ["external stores missing with empty entries", { entries: {} }],
  ])("refuses an incomplete modern dependency proof during enrollment: %s", async (_label, partial) => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-asymmetric-proof-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "x\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    const entry = await buildRetainedEntry(root, "modern")
    const proof = { ...storedProof(entry.entry), ...partial }
    if (!("entries" in partial)) delete (proof as Record<string, unknown>).entries
    if (!("externalObjectStores" in partial)) delete (proof as Record<string, unknown>).externalObjectStores
    writeStoredProof(entry.entry, proof)
    const stdout = outputSink()
    expect(
      await runCli(
        ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common, "--apply"],
        stdout,
        outputSink(),
      ),
    ).toBe(1)
    const report = JSON.parse(stdout.output) as RetentionEnrollReport
    expect(report.complete).toBe(false)
    expect(report.entries[0]).toEqual(
      expect.objectContaining({
        classification: "not-enrolled",
        reason: expect.stringContaining("invalid retained dependency manifest"),
      }),
    )
  })

  it("reports missing manifests and invalid roots/common, and never applies a bounded partial plan", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-bounds-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "x\n")
    const common = join(repo, ".git"),
      root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    mkdirSync(join(root, "missing-proof"))
    const args = ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common]
    const stdout = outputSink(),
      stderr = outputSink()
    expect(await runCli(args, stdout, stderr)).toBe(1)
    expect((JSON.parse(stdout.output) as RetentionEnrollReport).entries[0]?.reason).toContain("no-manifest")
    expect(existsSync(join(common, "yrd-worktree-mutations"))).toBe(false)
    expect(
      await runCli(
        args.map((arg) => (arg === root ? join(scratch, "absent") : arg)),
        outputSink(),
        outputSink(),
      ),
    ).not.toBe(0)
    expect(
      await runCli(
        args.map((arg) => (arg === common ? root : arg)),
        outputSink(),
        outputSink(),
      ),
    ).not.toBe(0)
    const malformed = await buildRetainedEntry(root, "malformed-proof")
    writeStoredProof(malformed.entry, {
      ...storedProof(malformed.entry),
      externalObjectStores: [{ path: "dep/objects", target: 42 }],
    })
    const malformedOutput = outputSink()
    expect(await runCli(args, malformedOutput, outputSink())).toBe(1)
    expect(
      (JSON.parse(malformedOutput.output) as RetentionEnrollReport).entries.find((row) => row.entry === malformed.entry)
        ?.reason,
    ).toContain("invalid retained objects dependency")
    expect(existsSync(join(common, "git-super-retained-borrowers"))).toBe(false)
    const childrenBeforeBound = readdirSync(root).length
    for (let i = 0; i < 10001 - childrenBeforeBound; i++) mkdirSync(join(root, "entry-" + i))
    const bounded = outputSink()
    expect(await runCli([...args, "--apply"], bounded, outputSink())).toBe(1)
    const report = JSON.parse(bounded.output) as RetentionEnrollReport
    expect(report.boundHit).toBe(true)
    expect(report.children).toBe(10001)
    expect(report.inspected).toBe(0)
    expect(report.enrolled).toBe(0)
    expect(existsSync(join(common, "yrd-worktree-mutations"))).toBe(false)
  })

  it("accepts 10,000 inspected children and refuses 10,001 before inspection", async () => {
    const scratch = mkdtempSync(join(canonicalTmpdir(), "git-super-enroll-exact-bound-"))
    roots.push(scratch)
    const repo = join(scratch, "repo")
    createRepository(repo, "file.ts", "x\n")
    const common = join(repo, ".git")
    const root = retainRoot(scratch)
    mkdirSync(root, { recursive: true })
    for (let i = 0; i < 10000; i++) mkdirSync(join(root, `entry-${i}`))
    const stdout = outputSink()
    expect(
      await runCli(
        ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common],
        stdout,
        outputSink(),
      ),
    ).toBe(1)
    expect(JSON.parse(stdout.output) as RetentionEnrollReport).toEqual(
      expect.objectContaining({ children: 10000, inspected: 10000, boundHit: false, complete: false }),
    )
    mkdirSync(join(root, "entry-10000"))
    const over = outputSink()
    expect(
      await runCli(
        ["--repo", repo, "--json", "worktree", "retention", "enroll", "--root", root, "--common", common, "--apply"],
        over,
        outputSink(),
      ),
    ).toBe(1)
    expect(JSON.parse(over.output) as RetentionEnrollReport).toEqual(
      expect.objectContaining({ children: 10001, inspected: 0, boundHit: true, enrolled: 0 }),
    )
  })
})
