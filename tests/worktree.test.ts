/**
 * @failure Worktree mutations can escape the shared repository lock or accept ambiguous process authority.
 * @level l1
 * @consumer Yrd worktree and deployment stores
 * @reach fs-walk <fixture-only: worktree stores and retention checks read isolated mkdtemp Git repositories>
 */
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { createHash } from "node:crypto"
import * as fsPromises from "node:fs/promises"
import { mkdir, mkdtemp, readFile, readlink, rename, rm, symlink, utimes, writeFile } from "node:fs/promises"
import { spawn, spawnSync, type ChildProcess } from "node:child_process"
import { once } from "node:events"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { tryAcquireFlock } from "@bearly/flock"
import { acquireExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS } from "../src/exclusive.ts"
import { findArchiveRefFor } from "../src/archive-ref.ts"
import {
  createGitWorktreeStore,
  createLocalGitWorktreeStore,
  runLocalGitWorktreeMutationSync,
  type GitWorktreeStoreOptions,
} from "../src/worktree.ts"
import { manifest, rehomeBorrowers, retainedManifestOf, type WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { trackRetainedPreparation } from "../src/retained-preparation.ts"
import type { GitProcessRequest } from "../src/process.ts"
import {
  canonicalTmpdir,
  createOwnedTmpRoot,
  createProductFixture,
  createRepository,
  NO_BACKGROUND_MAINTENANCE,
  releaseOwnedTmpRoot,
  retainRoot,
  retainedEntries,
} from "./fixture.ts"
import { runCli } from "../src/cli.ts"
import { discoverRepository } from "../src/push.ts"
import { createLocalGitProcess } from "../src/process.ts"
import type { SuperStatusResult } from "../src/status.ts"

vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return { ...fs, readdirSync: vi.fn(fs.readdirSync), readFileSync: vi.fn(fs.readFileSync) }
})

vi.mock("node:child_process", async (importOriginal) => {
  const process = await importOriginal<typeof import("node:child_process")>()
  return { ...process, spawnSync: vi.fn(process.spawnSync) }
})
vi.mock("node:fs/promises", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs/promises")>()
  return { ...fs, unlink: vi.fn(fs.unlink) }
})

function git(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", [...NO_BACKGROUND_MAINTENANCE, "-C", repo, ...args], { encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`)
  return result.stdout
}

async function addAlphaWorktree(store: ReturnType<typeof createLocalGitWorktreeStore>, root: string, name: string) {
  const linked = join(root, name)
  await store.add({ kind: "detached", path: linked, ref: "HEAD" })
  git(linked, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "packages/alpha"])
  const moduleDir = git(join(linked, "packages/alpha"), ["rev-parse", "--absolute-git-dir"]).trim()
  return { linked, moduleDir, objects: join(moduleDir, "objects") }
}

async function linkObjects(moduleDir: string, target: string, relativeLink = false) {
  const objects = join(moduleDir, "objects")
  await rm(objects, { recursive: true, force: true })
  const declaration = relativeLink ? relative(moduleDir, target) : target
  await symlink(declaration, objects, "dir")
  return declaration
}

function objectStoreSnapshot(objects: string) {
  return readdirSync(objects, { recursive: true, withFileTypes: true })
    .map((entry) => ({
      path: relative(objects, join(entry.parentPath, entry.name)),
      kind: entry.isFile() ? "file" : entry.isDirectory() ? "directory" : "other",
      bytes: entry.isFile() ? readFileSync(join(entry.parentPath, entry.name)) : null,
    }))
    .sort((a, b) => a.path.localeCompare(b.path))
}

function registrySnapshot(registry: string) {
  if (!existsSync(registry)) return []
  return readdirSync(registry)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ name, bytes: readFileSync(join(registry, name)) }))
}

// Historical guard fixtures must keep real borrowed metadata: the new writer
// deliberately stops producing it. Run while report() still has the source.
async function historicalRetainedBorrower(
  proof: WorktreeRemovalProof,
  repo: string,
  restoreSource = true,
): Promise<void> {
  if (proof.retained === null) return
  const original = join(proof.modules, "packages/alpha/objects")
  const objects = join(proof.retained, "packages/alpha/objects")
  const alternate = join(original, "info/alternates")
  if (restoreSource && lstatSync(original).isSymbolicLink()) {
    rmSync(objects, { recursive: true })
    symlinkSync(realpathSync(original), objects, "dir")
  } else if (restoreSource && existsSync(alternate)) {
    mkdirSync(join(objects, "info"), { recursive: true })
    writeFileSync(join(objects, "info/alternates"), readFileSync(alternate))
  } else if (restoreSource) return
  const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
  const snapshot = await manifest(proof.retained, {
    common,
    checkout: proof.path,
    gitDir: dirname(proof.modules),
    modules: proof.retained,
  })
  writeFileSync(
    retainedManifestOf(proof),
    JSON.stringify({
      ...(JSON.parse(readFileSync(retainedManifestOf(proof), "utf8")) as Record<string, unknown>),
      ...snapshot,
    }) + "\n",
  )
  const registry = join(common, "git-super-retained-borrowers")
  mkdirSync(registry, { recursive: true })
  const name = createHash("sha256").update(retainedManifestOf(proof)).digest("hex") + ".json"
  writeFileSync(
    join(registry, name),
    JSON.stringify({ retained: proof.retained, manifest: retainedManifestOf(proof) }) + "\n",
  )
}

describe("createGitWorktreeStore", () => {
  // Aborting a Git child is insufficient: metadata traversal must stop between filesystem operations too.
  it("starts no further metadata directory reads after the shared preparation cutoff", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-preparation-cutoff-"))
    const controller = new AbortController()
    try {
      const repo = join(root, "repo")
      createRepository(repo, "tracked.txt", "keep target\n")
      const plain = createLocalGitWorktreeStore({ repo })
      const target = join(root, "target")
      await plain.add({ kind: "detached", path: target, ref: "HEAD" })
      const admin = git(target, ["rev-parse", "--absolute-git-dir"]).trim()
      mkdirSync(join(admin, "budget-walk/nested"), { recursive: true })
      writeFileSync(join(admin, "budget-walk/nested/metadata"), "proof bytes\n")
      const afterCutoff: string[] = []
      let interrupted = false
      const original = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).readdir
      using _read = vi.spyOn(fsPromises, "readdir").mockImplementation((async (...args: unknown[]) => {
        if (controller.signal.aborted) afterCutoff.push(String(args[0]))
        const rows = await Reflect.apply(original, undefined, args)
        if (String(args[0]) === admin && !interrupted) {
          interrupted = true
          controller.abort(new Error("metadata work cutoff"))
        }
        return rows
      }) as typeof original)
      const bounded = createLocalGitWorktreeStore({
        repo,
        signal: controller.signal,
        remainingMs: () => (controller.signal.aborted ? 0 : 30_000),
      })
      await expect(bounded.remove(target, { retention: { root: retainRoot(root), report: () => {} } })).rejects.toThrow(
        "metadata work cutoff",
      )
      expect(interrupted).toBe(true)
      expect(afterCutoff).toEqual([])
      expect(readFileSync(join(target, "tracked.txt"), "utf8")).toBe("keep target\n")
      expect((await plain.list()).some((row) => row.path === target)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // A target can be verified gone while a later leaf deletion fails; void wrongly resembles complete cleanup.
  it("returns a named staging remainder after verified removal when leaf deletion fails", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-removal-remainder-"))
    const originalUnlink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).unlink
    let failedPath: string | undefined
    using _unlink = vi.spyOn(fsPromises, "unlink").mockImplementation(async (path) => {
      if (String(path).includes("/.trash/")) {
        failedPath = String(path)
        throw Object.assign(new Error("fixture leaf deletion denied"), { code: "EACCES" })
      }
      return originalUnlink(path)
    })
    using warned = vi.spyOn(console, "warn").mockImplementation(() => {})
    try {
      const repo = join(root, "repo")
      createRepository(repo, "tracked.txt", "keep staged bytes\n")
      const store = createLocalGitWorktreeStore({ repo })
      const target = join(root, "target")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      const outcome = await store.remove(target)
      expect(existsSync(target)).toBe(false)
      expect((await store.list()).some((row) => row.path === target)).toBe(false)
      expect(failedPath).toBeTypeOf("string")
      expect(outcome).toMatchObject({ remainder: [dirname(failedPath!)] })
      expect(readFileSync(join(dirname(failedPath!), "tracked.txt"), "utf8")).toBe("keep staged bytes\n")
      expect(warned).toHaveBeenCalled()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // A retained manifest precedes native removal and cannot prove that a suspended cleanup already removed its target.
  it("reports verified native removal and the pending leaf before staging deletion settles", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-removal-progress-"))
    const reached = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    let removal: Promise<unknown> | undefined
    let pendingPath: string | undefined
    const lines: string[] = []
    const originalUnlink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).unlink
    const unlink = vi.spyOn(fsPromises, "unlink").mockImplementation(async (path) => {
      if (pendingPath === undefined && String(path).includes("/.trash/")) {
        pendingPath = String(path)
        reached.resolve()
        await resume.promise
      }
      return originalUnlink(path)
    })
    try {
      const repo = join(root, "repo")
      createRepository(repo, "tracked.txt", "preserved bytes\n")
      const store = createLocalGitWorktreeStore({ repo, report: (line) => lines.push(line) })
      const target = join(root, "target")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      removal = store.remove(target)
      await reached.promise
      expect(existsSync(target)).toBe(false)
      expect((await store.list()).some((row) => row.path === target)).toBe(false)
      expect(lines).toContainEqual(expect.stringContaining(`${target}: native removal verified;`))
      expect(lines).toContainEqual(expect.stringContaining(`staging deletion in flight at ${dirname(pendingPath!)}`))
      expect(JSON.parse(readFileSync(`${dirname(pendingPath!)}.native-removed.json`, "utf8"))).toMatchObject({
        path: target,
      })
      expect(lines.some((line) => line.includes("remainder cleanup completed"))).toBe(false)
    } finally {
      resume.resolve()
      await removal
      unlink.mockRestore()
      await rm(root, { recursive: true, force: true })
    }
    expect(lines.filter((line) => line.includes("native removal verified;"))).toHaveLength(1)
    expect(lines.filter((line) => line.includes("remainder cleanup completed"))).toHaveLength(1)
    expect(existsSync(`${dirname(pendingPath!)}.native-removed.json`)).toBe(false)
  })

  /** The native process reply can fail after Git has removed the registration. */
  it("restores bytes without a cleanup marker when the native removal reply is lost", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-lost-removal-reply-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "tracked.txt", "committed fixture\n")
      const target = join(root, "target")
      const native = createLocalGitProcess()
      let removed = false
      const store = createGitWorktreeStore({
        repo,
        gitProcess: {
          async run(request) {
            const result = await native.run(request)
            if (request.args[0] !== "worktree" || request.args[1] !== "remove") return result
            expect(result.code).toBe(0)
            removed = true
            return { code: 1, stdout: "", stderr: "fixture lost the native removal reply" }
          },
        },
      })
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      await writeFile(join(target, "unique.txt"), "recoverable work\n")

      await expect(store.remove(target)).rejects.toThrow("fixture lost the native removal reply")

      expect(removed).toBe(true)
      expect((await store.list()).some((row) => row.path === target)).toBe(false)
      expect(readFileSync(join(target, "unique.txt"), "utf8")).toBe("recoverable work\n")
      expect(readdirSync(join(root, ".trash"))).toEqual([])
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture, never a caller-supplied worktree.
      await rm(root, { recursive: true, force: true })
    }
  })

  it("does not restore a verified removal when its progress report sink throws", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-removal-report-failure-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "tracked.txt", "preserved bytes\n")
      const store = createLocalGitWorktreeStore({
        repo,
        report: (line) => {
          if (line.includes("native removal verified")) throw new Error("progress sink failed")
        },
      })
      const target = join(root, "target")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      await expect(store.remove(target)).rejects.toThrow("progress sink failed")
      expect(existsSync(target)).toBe(false)
      expect((await store.list()).some((row) => row.path === target)).toBe(false)
      const trash = join(root, ".trash")
      const staged = readdirSync(trash, { withFileTypes: true }).filter((entry) => entry.isDirectory())
      expect(staged).toHaveLength(1)
      const remainder = join(trash, staged[0]!.name)
      expect(readFileSync(join(remainder, "tracked.txt"), "utf8")).toBe("preserved bytes\n")
      expect(JSON.parse(readFileSync(`${remainder}.native-removed.json`, "utf8"))).toMatchObject({ path: target })
      const lease = tryAcquireFlock(join(repo, ".git/yrd-worktree-mutations/writer.lock"))
      expect(lease).not.toBeNull()
      lease?.release()
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // The host's close policy must be rechecked inside native removal, including after lengthy preparation.
  it.each([1, 2])("keeps a worktree when conditional admission refuses at locked checkpoint %i", async (refuseAt) => {
    const root = await mkdtemp(join(tmpdir(), "git-super-conditional-remove-"))
    try {
      const repo = join(root, "repo")
      const head = createRepository(repo, "tracked.txt", "keep these bytes\n")
      const linked = join(root, "linked")
      const lines: string[] = []
      const store = createLocalGitWorktreeStore({ repo, report: (line) => lines.push(line) })
      await store.add({ kind: "new-branch", path: linked, branch: "task/conditional", ref: "HEAD" })
      let calls = 0
      const selection = {
        operation: "conditional removal fixture",
        beforeRemove: async (target: { path: string; head?: string; branch?: string }) => {
          calls++
          expect(target).toMatchObject({ path: linked, head, branch: "refs/heads/task/conditional" })
          const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
          const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
          for (const owner of [common, admin]) {
            const lock = tryAcquireFlock(join(owner, "yrd-worktree-mutations", "writer.lock"))
            if (lock !== null) {
              lock.release()
              throw new Error(`native admission did not hold writer lease ${owner}`)
            }
          }
          if (calls === refuseAt) throw new Error("caller policy now holds this worktree")
        },
      }
      await expect(store.remove(linked, selection)).rejects.toThrow("caller policy now holds this worktree")
      expect(calls).toBe(refuseAt)
      expect(readFileSync(join(linked, "tracked.txt"), "utf8")).toBe("keep these bytes\n")
      expect(await store.inspect(linked)).toMatchObject({ registered: true, head })
      expect(lines.some((line) => line.includes("native removal verified"))).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Branch release resets staged/dirty/private bytes or detaches a moved or non-local HEAD.
   * @level l1
   * @consumer Yrd drop preserves a live checkout while releasing its original branch (29600)
   * Existing removal coverage deletes directories and cannot prove in-place checkout preservation.
   * @testonly none
   */
  it.each(["preserve", "moved-tip", "late-moved-tip", "switched-same-tip", "non-local", "detached"])(
    "detaches only the expected local tip without touching checkout custody: %s",
    async (mode) => {
      const root = await mkdtemp("/var/tmp/git-super-detach-")
      try {
        const repo = join(root, "repo")
        const tip = createRepository(repo, "tracked.txt", "committed\n")
        const linked = join(root, "linked")
        const branch = "refs/heads/task/drop"
        const native = createLocalGitProcess()
        let newer = ""
        const store = createGitWorktreeStore({
          repo,
          gitProcess: {
            run: async (request) => {
              if (mode === "late-moved-tip" && request.args.includes("update-ref")) {
                git(repo, ["update-ref", branch, newer, tip])
              }
              return native.run(request)
            },
          },
        })
        await store.add({ kind: "new-branch", path: linked, branch: "task/drop", ref: tip })
        const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
        await store.lock(linked, "fixture custody lock")
        await writeFile(join(linked, ".agent-lease.json"), "private lease bytes\n")
        await writeFile(join(linked, ".gitignore"), "private/\n")
        await mkdir(join(linked, "private"))
        await writeFile(join(linked, "private", "secret"), Buffer.from([0, 255, 42]))
        await writeFile(join(linked, "untracked.txt"), "untracked custody\n")
        await writeFile(join(linked, "tracked.txt"), "staged\n")
        git(linked, ["add", "tracked.txt"])
        await writeFile(join(linked, "tracked.txt"), "dirty after staging\n")
        if (mode === "moved-tip" || mode === "late-moved-tip") {
          git(repo, [
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.test",
            "commit",
            "--allow-empty",
            "-qm",
            "newer tip",
          ])
          newer = git(repo, ["rev-parse", "HEAD"]).trim()
          if (mode === "moved-tip") git(repo, ["update-ref", branch, newer, tip])
        }
        if (mode === "non-local") {
          git(repo, ["update-ref", "refs/tags/not-a-branch", tip])
          git(linked, ["symbolic-ref", "HEAD", "refs/tags/not-a-branch"])
        }
        if (mode === "detached") git(linked, ["update-ref", "--no-deref", "HEAD", tip, tip])
        if (mode === "switched-same-tip") {
          git(repo, ["branch", "task/reassigned", tip])
          git(linked, ["symbolic-ref", "HEAD", "refs/heads/task/reassigned"])
        }
        const preservedPaths = [
          join(admin, "index"),
          join(admin, "locked"),
          ...["tracked.txt", ".agent-lease.json", ".gitignore", "private/secret", "untracked.txt"].map((path) =>
            join(linked, path),
          ),
        ]
        const before = preservedPaths.map((path) => readFileSync(path))
        const headBefore = readFileSync(join(admin, "HEAD"))
        if (mode === "preserve") {
          await expect(store.detachAt(linked, tip, branch)).resolves.toEqual({ branch, tip })
          expect(readFileSync(join(admin, "HEAD"), "utf8")).toBe(`${tip}\n`)
        } else {
          await expect(store.detachAt(linked, tip, branch)).rejects.toThrow(/tip|HEAD|reference|lock ref/u)
          expect(readFileSync(join(admin, "HEAD"))).toEqual(headBefore)
        }
        expect(preservedPaths.map((path) => readFileSync(path))).toEqual(before)
        expect(git(repo, ["rev-parse", branch]).trim()).toBe(
          mode === "moved-tip" || mode === "late-moved-tip" ? newer : tip,
        )
        expect(git(linked, ["show", ":tracked.txt"])).toBe("staged\n")
      } finally {
        // raw-delete-allow: root is this test's fresh isolated mkdtemp fixture.
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  /**
   * @failure Retiring a branch loses its only ref, deletes a checked-out branch, or deletes a newer tip.
   * @level l1
   * @consumer Yrd archive-first local branch retirement (28791)
   * Existing worktree removal tests exercise directories, not conditional branch-ref removal.
   */
  it("removes only an unchecked-out branch whose exact tip has archive custody", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-branch-retirement-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const store = createLocalGitWorktreeStore({ repo })
      const tip = git(repo, ["rev-parse", "HEAD"]).trim()
      const branch = "task/retire"
      const archiveRef = "refs/archive/2026-10-12/test/task/retire"
      git(repo, ["branch", branch])
      expect(findArchiveRefFor(repo, branch, tip)).toBeUndefined()
      expect(() => findArchiveRefFor(join(root, "missing"), branch, tip)).toThrow(/for-each-ref.*failed/u)
      // Another branch at the same tip is not this branch's retirement custody.
      git(repo, ["update-ref", `${archiveRef}-other`, tip])
      expect(findArchiveRefFor(repo, branch, tip)).toBeUndefined()
      await expect(store.removeBranch({ branch, tip, verify: { ref: archiveRef, oid: tip } })).rejects.toThrow()
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(tip)

      git(repo, ["update-ref", archiveRef, tip])
      // The prior actor and day come from the existing archive, never this invocation.
      expect(findArchiveRefFor(repo, branch, tip)).toBe(archiveRef)
      const linked = join(root, "linked")
      await store.add({ kind: "branch", path: linked, branch })
      await expect(store.removeBranch({ branch, tip, verify: { ref: archiveRef, oid: tip } })).rejects.toThrow(
        /checked out/u,
      )
      expect(git(linked, ["symbolic-ref", "HEAD"]).trim()).toBe(`refs/heads/${branch}`)
      git(linked, ["checkout", "--detach", "-q"])

      // Porcelain hides the branch during rebase/bisect; the operation still owns it.
      const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
      for (const state of ["rebase-merge/head-name", "rebase-apply/head-name", "BISECT_START"]) {
        const path = join(admin, state)
        await mkdir(dirname(path), { recursive: true })
        await writeFile(path, state === "BISECT_START" ? branch : `refs/heads/${branch}`)
        await expect(store.removeBranch({ branch, tip, verify: { ref: archiveRef, oid: tip } })).rejects.toThrow(
          /rebase|bisect/u,
        )
        expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(tip)
        await rename(path, `${path}.finished`)
      }

      git(repo, ["commit", "--allow-empty", "-qm", "newer tip"])
      const newer = git(repo, ["rev-parse", "HEAD"]).trim()
      git(repo, ["update-ref", `refs/heads/${branch}`, newer])
      await expect(store.removeBranch({ branch, tip, verify: { ref: archiveRef, oid: tip } })).rejects.toThrow()
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(newer)

      // A mismatched archive is not custody, even when the expected branch tip is current.
      await expect(
        store.removeBranch({ branch, tip: newer, verify: { ref: archiveRef, oid: newer } }),
      ).rejects.toThrow()
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(newer)
      git(repo, ["update-ref", `refs/heads/${branch}`, tip])

      // Caller authority can change during a writer-lock wait, after its preflight.
      const lockDir = join(repo, ".git", "yrd-worktree-mutations")
      const writer = await acquireExclusive(lockDir)
      let callerHeld = false
      let checkedUnderLock = false
      const contended = createLocalGitWorktreeStore({
        repo,
        report: () => {
          callerHeld = true
          writer.release()
        },
      })
      try {
        await expect(
          contended.removeBranch({
            branch,
            tip,
            verify: { ref: archiveRef, oid: tip },
            beforeRemove: async () => {
              const probe = tryAcquireFlock(join(lockDir, "writer.lock"))
              checkedUnderLock = probe === null
              probe?.release()
              if (callerHeld) throw new Error("caller acquired a hold during the lock wait")
            },
          }),
        ).rejects.toThrow("caller acquired a hold during the lock wait")
      } finally {
        writer.release()
      }
      expect(checkedUnderLock).toBe(true)
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(tip)
      await store.removeBranch({ branch, tip, verify: { ref: archiveRef, oid: tip } })
      expect(git(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]).trim()).toBe("")
      expect(git(repo, ["rev-parse", archiveRef]).trim()).toBe(tip)
      expect(git(linked, ["rev-parse", "HEAD"]).trim()).toBe(tip)
      // Recovery cannot silently omit malformed custody while declaring its census complete.
      const malformedArchive = "refs/archive/unreadable-custody"
      git(repo, ["update-ref", malformedArchive, tip])
      expect(() => findArchiveRefFor(repo, branch, tip)).toThrow(malformedArchive)
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture, never a caller-supplied worktree.
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Dropping a branch needs a shadow archive ref, or the archive-free removal skips the checkout,
   * operation, moved-tip or caller-hold protection the archived removal keeps.
   * @level l1
   * @consumer Yrd drop and local drop, which write no archive ref (30683)
   */
  // 31936: the caller's exact retained checkout may detach only if a refused
  // deletion restores its symbolic HEAD; a competing HEAD writer must survive.
  // The existing detach-only and unchecked-out deletion cases cannot prove this.
  it.each(["moved branch", "competing HEAD", "proof changed", "callback refused"] as const)(
    "restores retained checkout after %s",
    async (mode) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-branch-"))
      try {
        const repo = join(root, "repo")
        createRepository(repo, "root.txt", "root\n")
        const tip = git(repo, ["rev-parse", "HEAD"]).trim()
        const branch = "task/drop"
        const linked = join(root, "linked")
        git(repo, ["worktree", "add", "--quiet", "-b", branch, linked, tip])
        git(repo, ["commit", "--allow-empty", "-qm", "competing writer"])
        const newer = git(repo, ["rev-parse", "HEAD"]).trim()
        const proof = join(root, "discard-proof")
        await writeFile(proof, "valid")
        const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
        const native = createLocalGitProcess()
        let moved = false
        let callbackReads = 0
        let callbackDetached = false
        const store = createGitWorktreeStore({
          repo,
          gitProcess: {
            run: async (request) => {
              const result = await native.run(request)
              if (!moved && result.code === 0 && request.args.includes("--no-deref") && request.args.includes("HEAD")) {
                if (mode === "proof changed") await writeFile(proof, "changed during detach")
                else if (mode !== "callback refused") {
                  git(repo, ["update-ref", `refs/heads/${branch}`, newer, tip])
                  if (mode === "competing HEAD") git(linked, ["update-ref", "HEAD", newer, tip])
                }
                moved = true
              }
              return result
            },
          },
        })
        // The discard journal readback must occur after detach. Earlier cases
        // moved refs but never invalidated the caller's proof during that write.
        const failure = await store
          .removeBranch({
            branch,
            tip,
            retainedCheckout: linked,
            beforeRemove: async () => {
              callbackReads++
              callbackDetached = !readFileSync(join(admin, "HEAD"), "utf8").startsWith("ref:")
              if ((await readFile(proof, "utf8")) !== "valid") throw new Error("discard decision proof changed")
              if (mode === "callback refused") throw new Error("caller hold after detach")
            },
          })
          .then(
            () => undefined,
            (cause: unknown) => cause,
          )
        expect(moved).toBe(true)
        expect(callbackReads).toBe(1)
        expect(String(failure)).toContain(
          mode === "proof changed"
            ? "discard decision proof changed"
            : mode === "callback refused"
              ? "caller hold after detach"
              : `refs/heads/${branch}`,
        )
        expect(callbackDetached).toBe(true)
        expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(
          mode === "proof changed" || mode === "callback refused" ? tip : newer,
        )
        const head = spawnSync("git", ["-C", linked, "symbolic-ref", "--quiet", "HEAD"], { encoding: "utf8" })
        if (mode === "competing HEAD") {
          expect(String(failure)).toContain("restore")
          expect(head.status).toBe(1)
          expect(git(linked, ["rev-parse", "HEAD"]).trim()).toBe(newer)
        } else expect(head.stdout.trim()).toBe(`refs/heads/${branch}`)
      } finally {
        // raw-delete-allow: root is this test's isolated mkdtemp fixture.
        await rm(root, { recursive: true, force: true })
      }
    },
  )
  it("removes an unchecked-out branch at its exact tip and writes no archive ref", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-branch-removal-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const store = createLocalGitWorktreeStore({ repo })
      const tip = git(repo, ["rev-parse", "HEAD"]).trim()
      const branch = "task/drop"
      git(repo, ["branch", branch])
      const linked = join(root, "linked")
      await store.add({ kind: "branch", path: linked, branch })
      await expect(store.removeBranch({ branch, tip })).rejects.toThrow(/checked out/u)
      git(linked, ["checkout", "--detach", "-q"])
      const bisect = join(git(linked, ["rev-parse", "--absolute-git-dir"]).trim(), "BISECT_START")
      await writeFile(bisect, branch)
      await expect(store.removeBranch({ branch, tip })).rejects.toThrow(/bisect/u)
      await rename(bisect, `${bisect}.finished`)

      git(repo, ["commit", "--allow-empty", "-qm", "newer tip"])
      const newer = git(repo, ["rev-parse", "HEAD"]).trim()
      git(repo, ["update-ref", `refs/heads/${branch}`, newer])
      await expect(store.removeBranch({ branch, tip })).rejects.toThrow()
      const hold = async () => {
        throw new Error("caller hold")
      }
      await expect(store.removeBranch({ branch, tip: newer, beforeRemove: hold })).rejects.toThrow("caller hold")
      expect(git(repo, ["rev-parse", `refs/heads/${branch}`]).trim()).toBe(newer)

      const native = createLocalGitProcess()
      const transactions: (string | undefined)[] = []
      const ordinary = createGitWorktreeStore({
        repo,
        gitProcess: {
          run: async (request) => {
            if (request.args.includes("update-ref") && request.args.includes("--stdin")) {
              transactions.push(request.stdin)
            }
            return native.run(request)
          },
        },
      })
      await ordinary.removeBranch({ branch, tip: newer })
      expect(transactions).toEqual([`start\noption no-deref\ndelete refs/heads/${branch} ${newer}\nprepare\ncommit\n`])
      expect(git(repo, ["for-each-ref", "--format=%(refname)", `refs/heads/${branch}`]).trim()).toBe("")
      expect(git(repo, ["for-each-ref", "--format=%(refname)", "refs/archive/"]).trim()).toBe("")
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture, never a caller-supplied worktree.
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Recovery globally prunes another destroyed registration and its object custody (#27477).
   * @level l1
   * @consumer Worktree recovery callers
   * @testonly none
   */
  it("recovers only the requested destroyed registration", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-targeted-recovery-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const store = createLocalGitWorktreeStore({ repo })
      const target = join(root, "target")
      const other = join(root, "other")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      await store.add({ kind: "detached", path: other, ref: "HEAD" })
      const otherAdmin = git(other, ["rev-parse", "--absolute-git-dir"]).trim()
      // An unrelated interrupted registration must not prevent target recovery (#27477 CTO review).
      const unreadableAdmin = join(repo, ".git", "worktrees", "000-unreadable")
      await mkdir(unreadableAdmin)
      await rename(target, `${target}-moved`)
      await rename(other, `${other}-moved`)
      const before = objectStoreSnapshot(otherAdmin)
      await store.recoverDestroyed(target)
      expect(await store.inspect(target)).toEqual({ registered: false })
      expect(await store.inspect(other)).toMatchObject({ registered: true, detached: true })
      expect(objectStoreSnapshot(otherAdmin)).toEqual(before)
      expect(existsSync(unreadableAdmin)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /** @failure A failed removal leaves the checkout intact but Git cannot read its administration. */
  it("previews and repairs missing worktree administration only from matching custody", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-incomplete-admin-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const store = createLocalGitWorktreeStore({ repo })
      const checkout = join(root, "checkout")
      const retained = retainRoot(root)
      const taskRef = "refs/heads/task/retained-checkout"
      const head = git(repo, ["rev-parse", "HEAD"]).trim()
      git(repo, ["update-ref", taskRef, head])
      await store.add({ kind: "detached", path: checkout, ref: taskRef })
      const admin = git(checkout, ["rev-parse", "--absolute-git-dir"]).trim()
      const headFile = join(admin, "HEAD")
      const commonFile = join(admin, "commondir")
      const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const pointer = await readFile(join(checkout, ".git"), "utf8")
      const index = await readFile(join(admin, "index"))
      await mkdir(retained, { recursive: true })
      await writeFile(join(retained, "manifest.json"), JSON.stringify({ path: checkout, head }))
      await rm(headFile)
      await rm(commonFile)

      const reports: unknown[] = []
      const repair = {
        retained,
        taskRef,
        report: (proof: unknown) => {
          reports.push(proof)
        },
      }
      await store.recoverDestroyed(checkout, "preview incomplete administration", undefined, repair)
      expect(reports).toEqual([
        {
          state: "admin-incomplete",
          path: checkout,
          head,
          applied: false,
          writes: [
            { path: commonFile, content: `${common}\n` },
            { path: headFile, content: `ref: ${taskRef}\n` },
          ],
        },
      ])
      expect(existsSync(headFile)).toBe(false)
      expect(existsSync(commonFile)).toBe(false)

      await writeFile(join(repo, "next.txt"), "next\n")
      git(repo, ["add", "next.txt"])
      git(repo, ["commit", "-qm", "advance fixture task"])
      git(repo, ["update-ref", taskRef, "HEAD"])
      await expect(
        store.recoverDestroyed(checkout, "repair incomplete administration", undefined, { ...repair, apply: true }),
      ).rejects.toThrow(/retained manifest.*task ref/u)
      expect(existsSync(headFile)).toBe(false)
      expect(existsSync(commonFile)).toBe(false)

      git(repo, ["update-ref", taskRef, head])
      const other = join(root, "other")
      git(repo, ["worktree", "add", other, "task/retained-checkout"])
      await expect(
        store.recoverDestroyed(checkout, "repair incomplete administration", undefined, { ...repair, apply: true }),
      ).rejects.toThrow(/already checked out/u)
      expect(existsSync(headFile)).toBe(false)
      expect(existsSync(commonFile)).toBe(false)
      git(other, ["switch", "--detach"])
      await store.recoverDestroyed(checkout, "repair incomplete administration", undefined, { ...repair, apply: true })
      expect(reports[1]).toMatchObject({ state: "admin-incomplete", applied: true })
      expect(await readFile(join(checkout, ".git"), "utf8")).toBe(pointer)
      expect(await readFile(join(admin, "index"))).toEqual(index)
      expect(git(checkout, ["symbolic-ref", "HEAD"]).trim()).toBe(taskRef)
      expect(git(checkout, ["rev-parse", "HEAD"]).trim()).toBe(head)
      expect(git(checkout, ["--no-optional-locks", "status", "--porcelain"])).toBe("")

      const symbolicHead = `ref: ${taskRef}\n`
      await rm(commonFile)
      await store.recoverDestroyed(checkout, "repair missing common directory", undefined, { ...repair, apply: true })
      expect(reports[2]).toMatchObject({ writes: [{ path: commonFile, content: `${common}\n` }], applied: true })
      expect(await readFile(headFile, "utf8")).toBe(symbolicHead)
      await store.recoverDestroyed(checkout, "retry completed repair", undefined, { ...repair, apply: true })
      expect(reports[3]).toMatchObject({ state: "complete", writes: [], applied: false })

      git(checkout, ["update-index", "--add", "--cacheinfo", `160000,${head},child`])
      const child = join(checkout, "child")
      await mkdir(child)
      const childGitfile = `gitdir: ${join(root, "missing-child-store")}\n`
      await writeFile(join(child, ".git"), childGitfile)
      await rm(commonFile)

      await expect(
        store.recoverDestroyed(checkout, "repair with missing child store", undefined, { ...repair, apply: true }),
      ).rejects.toThrow(/worktree administration verified.*restored commondir.*git status failed.*child\/\.git/u)
      expect(await readFile(commonFile, "utf8")).toBe(`${common}\n`)
      expect(await readFile(join(child, ".git"), "utf8")).toBe(childGitfile)
      expect(git(checkout, ["rev-parse", "HEAD"]).trim()).toBe(head)
      expect(reports).toHaveLength(4)
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture.
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Destroyed-checkout recovery keeps a child store that still borrows from a removable donor, so the
   * retained copy loses objects when that donor goes (26497, @cto finding 4).
   * @level l1
   * @consumer Candidate and integration-root orphan lifecycle
   * @testonly none
   */
  it("retains a destroyed checkout's child payload that lives only in a removable donor", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-destroyed-donor-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const { linked, moduleDir, objects } = await addAlphaWorktree(store, root, "destroyed")
      const lender = await addAlphaWorktree(store, root, "lender")
      await writeFile(join(objects, "info/alternates"), `${lender.objects}\n`)
      const author = join(lender.linked, "packages/alpha")
      git(author, ["checkout", "-qb", "donor-only"])
      await writeFile(join(author, "donor.txt"), "only the removable donor holds these bytes\n")
      git(author, ["add", "donor.txt"])
      git(author, ["commit", "-qm", "donor-only custody"])
      const tip = git(author, ["rev-parse", "HEAD"]).trim()
      git(join(linked, "packages/alpha"), ["update-ref", "refs/heads/borrowed", tip])
      const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
      await rename(linked, `${linked}-moved`)
      let retainedChild: string | undefined
      await store.recoverDestroyed(linked, "recover destroyed checkout with a removable donor", {
        root: retainRoot(root),
        report(proof: WorktreeRemovalProof) {
          retainedChild = join(proof.retained!, relative(join(admin, "modules"), moduleDir))
        },
      })
      expect(await store.inspect(linked)).toEqual({ registered: false })
      if (retainedChild === undefined) throw new Error("recovery published no retention proof")
      // The donor goes; the retained copy must still read the commit and its blob by itself.
      await rename(lender.objects, `${lender.objects}-gone`)
      const read = (...args: string[]): string =>
        git(fixture.product, ["--git-dir", retainedChild!, "--work-tree", fixture.product, ...args])
      expect(read("rev-parse", "refs/heads/borrowed").trim()).toBe(tip)
      expect(read("show", `${tip}:donor.txt`)).toBe("only the removable donor holds these bytes\n")
      const alternates = join(retainedChild, "objects/info/alternates")
      expect(existsSync(alternates) ? readFileSync(alternates, "utf8") : "").not.toContain(lender.objects)
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture, never a caller-supplied worktree.
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Destroyed-checkout recovery erases unique historical child data or releases its hold before custody (#29385).
   * @level l1
   * @consumer Candidate and integration-root orphan lifecycle
   * @testonly none
   * Verification-window mutations must refuse before publication; report-time mutations exercise the later boundary.
   */
  it.each([
    "unlocked",
    "dead-holder",
    "retention-failure",
    "changed-holder",
    "recreated-checkout",
    "remove-failure",
    "remove-failure-new-holder",
    "changed-during-verification",
    "recreated-during-verification",
  ])("retains destroyed-checkout module custody before unregistering: %s", async (mode) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-destroyed-custody-"))
    let verifiedOutsideRoot = false
    try {
      const fixture = createProductFixture(root)
      const native = createLocalGitProcess()
      const store = createGitWorktreeStore({
        repo: fixture.product,
        gitProcess: {
          run: (request) => {
            if (request.args.includes("fsck")) {
              if (mode === "changed-during-verification") {
                writeFileSync(join(admin, "HEAD"), `${git(fixture.product, ["rev-parse", "HEAD~1"]).trim()}\n`)
              }
              if (mode === "recreated-during-verification" && !existsSync(linked)) {
                mkdirSync(linked)
                writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`)
                writeFileSync(join(linked, "new-authored-payload"), "arrived during verification\n")
              }
            }
            if (mode === "unlocked" && request.args.includes("fsck")) {
              const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
              const rootWriter = tryAcquireFlock(join(common, "yrd-worktree-mutations", "writer.lock"))
              rootWriter?.release()
              expect(rootWriter, "destroyed recovery must verify outside the root writer").not.toBeNull()
              verifiedOutsideRoot = true
            }
            if (mode.startsWith("remove-failure") && request.args[0] === "worktree" && request.args[1] === "remove") {
              if (mode === "remove-failure-new-holder") writeFileSync(join(admin, "locked"), "manual replacement\n")
              return Promise.resolve({ code: 1, stdout: "", stderr: "controlled native removal failure" })
            }
            return native.run(request)
          },
        },
      })
      const { linked, moduleDir } = await addAlphaWorktree(store, root, "destroyed")
      const child = join(linked, "packages/alpha")
      git(child, ["checkout", "-qb", "unique-child"])
      await writeFile(join(child, "unique.txt"), "only this child store owns these bytes\n")
      git(child, ["add", "unique.txt"])
      git(child, ["commit", "-qm", "unique child custody"])
      const tip = git(child, ["rev-parse", "HEAD"]).trim()
      // Retention must include stores no longer named by the current root gitlinks.
      git(linked, ["rm", "-fq", "packages/alpha"])
      git(linked, ["commit", "-qm", "remove historical gitlink"])
      const head = git(linked, ["rev-parse", "HEAD"]).trim()
      const admin = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
      const hold = mode === "unlocked" ? undefined : "pid:2147483647"
      if (hold !== undefined) await store.lock(linked, hold)
      await rename(linked, `${linked}-moved`)
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report(proof: WorktreeRemovalProof) {
          expect(existsSync(admin)).toBe(true)
          expect(
            hold === undefined
              ? !existsSync(join(admin, "locked"))
              : readFileSync(join(admin, "locked"), "utf8").trim() === hold,
          ).toBe(true)
          expect(proof).toMatchObject({ checkout: "absent", head, repositories: [] })
          const retainedChild = join(proof.retained!, relative(join(admin, "modules"), moduleDir))
          expect(
            git(fixture.product, [
              "--git-dir",
              retainedChild,
              "--work-tree",
              fixture.product,
              "rev-parse",
              "refs/heads/unique-child",
            ]).trim(),
          ).toBe(tip)
          expect(
            git(fixture.product, [
              "--git-dir",
              retainedChild,
              "--work-tree",
              fixture.product,
              "show",
              `${tip}:unique.txt`,
            ]),
          ).toBe("only this child store owns these bytes\n")
          proofs.push(proof)
          if (mode === "retention-failure") throw new Error("retention receipt unavailable")
          if (mode === "changed-holder") writeFileSync(join(admin, "locked"), "manual replacement\n")
          if (mode === "recreated-checkout") {
            queueMicrotask(() => {
              mkdirSync(linked)
              writeFileSync(join(linked, ".git"), `gitdir: ${admin}\n`)
              writeFileSync(join(linked, "new-authored-payload"), "arrived after admission\n")
            })
          }
        },
      }
      const recovery = store.recoverDestroyed(linked, "recover native destroyed fixture", retention)
      if (
        [
          "retention-failure",
          "changed-holder",
          "recreated-checkout",
          "remove-failure",
          "remove-failure-new-holder",
          "changed-during-verification",
          "recreated-during-verification",
        ].includes(mode)
      ) {
        await expect(recovery).rejects.toThrow(
          mode === "retention-failure"
            ? "retention receipt unavailable"
            : mode.startsWith("remove-failure")
              ? "controlled native removal failure"
              : mode === "recreated-checkout" || mode === "recreated-during-verification"
                ? /checkout|appeared|exists/u
                : /lock|hold/u,
        )
        expect(await store.inspect(linked)).toMatchObject({
          registered: true,
          locked: mode === "changed-holder" || mode === "remove-failure-new-holder" ? "manual replacement" : hold,
        })
        expect(existsSync(moduleDir)).toBe(true)
        if (mode === "recreated-checkout") {
          expect(readFileSync(join(linked, "new-authored-payload"), "utf8")).toBe("arrived after admission\n")
        }
        expect(
          git(fixture.product, [
            "--git-dir",
            moduleDir,
            "--work-tree",
            fixture.product,
            "rev-parse",
            "refs/heads/unique-child",
          ]).trim(),
        ).toBe(tip)
      } else {
        await recovery
        if (mode === "unlocked") expect(verifiedOutsideRoot).toBe(true)
        expect(await store.inspect(linked)).toEqual({ registered: false })
        expect(existsSync(admin)).toBe(false)
      }
      if (mode.endsWith("during-verification")) {
        expect(proofs).toHaveLength(0)
        expect(readdirSync(retention.root)).toEqual([])
      } else {
        expect(proofs).toHaveLength(1)
        const manifest = JSON.parse(await readFile(retainedManifestOf(proofs[0]!), "utf8")) as { checkout?: string }
        expect(manifest.checkout).toBe("absent")
      }
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture, never a caller-supplied checkout or Git store.
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Recovery hides unreadable administration pointers when no registered target matches (#27477).
   * @level l1
   * @consumer Worktree recovery callers
   * @testonly none
   */
  it("names unreadable administration pointers when no registered target matches", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-unreadable-recovery-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const target = join(root, "target")
      await createLocalGitWorktreeStore({ repo }).add({ kind: "detached", path: target, ref: "HEAD" })
      const admin = git(target, ["rev-parse", "--absolute-git-dir"]).trim()
      const inventory = git(repo, ["worktree", "list", "--porcelain", "-z"])
      await rename(target, `${target}-moved`)
      await rm(join(admin, "gitdir"))
      const local = createLocalGitProcess()
      const store = createGitWorktreeStore({
        repo,
        gitProcess: {
          run: (request) =>
            request.args.join(" ") === "worktree list --porcelain -z"
              ? Promise.resolve({ code: 0, stdout: inventory, stderr: "" })
              : local.run(request),
        },
      })
      const refusal = await store.recoverDestroyed(target).then(
        () => {
          throw new Error("recovery accepted a registration without administration identity")
        },
        (error: unknown) => String(error),
      )
      expect(refusal).toContain("has no administration identity")
      expect(refusal).toContain(join(admin, "gitdir"))
      expect(existsSync(admin)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Registration inventory and inspection disagree or omit a malformed row (#27477).
   * @level l1
   * @consumer Landing recovery and worktree inspection
   * @testonly none
   */
  it("lists registered branches and locked linked worktrees", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-registration-list-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const linked = join(root, "linked")
      const store = createLocalGitWorktreeStore({ repo })
      await store.add({ kind: "detached", path: linked, ref: "HEAD", lockReason: "fixture holder" })
      const rows = await store.list()
      expect(rows).toEqual([
        { path: repo, head: git(repo, ["rev-parse", "HEAD"]).trim(), branch: "refs/heads/main", detached: false },
        { path: linked, head: git(repo, ["rev-parse", "HEAD"]).trim(), detached: true, locked: "fixture holder" },
      ])
      for (const { path, branch: _branch, ...fields } of rows) {
        expect(await store.inspect(path)).toEqual({ registered: true, ...fields })
      }
      const stale = join(root, "stale")
      await store.add({ kind: "detached", path: stale, ref: "HEAD" })
      await rename(stale, `${stale}-moved`)
      expect((await store.list()).find((entry) => entry.path === stale)).toMatchObject({
        prunable: "gitdir file points to non-existent location",
      })
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses malformed worktree list records for listing and inspection", async () => {
    const store = createGitWorktreeStore({
      repo: "/not-opened-by-fixture",
      gitProcess: { run: async () => ({ code: 0, stdout: "HEAD abc\0detached\0\0", stderr: "" }) },
    })
    await expect(store.list()).rejects.toThrow("git worktree list")
    await expect(store.inspect("/missing")).rejects.toThrow("git worktree list")
  })

  /**
   * @failure A .git-less removal remnant resolves to its ancestor repository and inspects unrelated custody (27477).
   * @level l1
   * @consumer Git-super status and landing worktree removal
   * @testonly none
   */
  // Empty-submodule coverage does not protect the requested root itself losing its Git identity.
  it.each(["status", "remove", "inspect"] as const)(
    "refuses ancestor custody for a .git-less %s root",
    async (operation) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-ancestor-custody-"))
      try {
        const parent = join(root, "parent")
        createRepository(parent, "tracked.txt", "parent data\n")
        const remnant = join(parent, "remnant")
        await mkdir(remnant)
        await writeFile(join(remnant, "remaining.txt"), "interrupted removal\n")
        const parentGit = join(parent, ".git")
        await writeFile(join(parentGit, "tent-state-write.lock"), "")
        vi.mocked(readdirSync).mockClear()
        vi.mocked(spawnSync).mockClear()
        const requests: GitProcessRequest[] = []
        let refusal: string
        if (operation === "status") {
          const out = {
            output: "",
            write(value: string) {
              this.output += value
              return true
            },
          }
          const err = {
            output: "",
            write(value: string) {
              this.output += value
              return true
            },
          }
          const code = await runCli(["--repo", remnant, "--json", "status"], out, err)
          expect(code, out.output).not.toBe(0)
          refusal = err.output
        } else {
          const local = createLocalGitProcess()
          const store = createGitWorktreeStore({
            repo: parent,
            gitProcess: {
              run: async (request) => {
                requests.push(request)
                return local.run(request)
              },
            },
          })
          const action: Promise<unknown> =
            operation === "inspect" ? store.inspectRemoval(remnant) : store.remove(remnant)
          refusal = await action.then(
            () => {
              throw new Error("removal accepted a directory without its own Git identity")
            },
            (error: unknown) => (error instanceof Error ? error.message : String(error)),
          )
        }
        expect(refusal).toContain(remnant)
        expect(refusal).toContain("not a worktree root")
        expect(refusal).toContain(parent)
        const commands =
          operation === "status"
            ? vi.mocked(spawnSync).mock.calls.map(([, argv]) => (argv as string[]).slice(2))
            : requests.map((request) => request.args)
        expect(commands).toEqual([
          ["rev-parse", "--show-toplevel"],
          ["rev-parse", "--show-prefix"],
        ])
        expect(vi.mocked(readdirSync).mock.calls.some(([path]) => String(path) === parentGit)).toBe(false)
        expect(await readFile(join(remnant, "remaining.txt"), "utf8")).toBe("interrupted removal\n")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  /**
   * @failure Root admission for an explicit --repo also refuses ordinary status from a subdirectory (#27477).
   * @level l1
   * @consumer Git-super CLI users standing inside their repository
   * @testonly none
   */
  it("keeps default status discovery from a subdirectory", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-default-status-"))
    const previous = process.cwd()
    try {
      const parent = join(root, "parent")
      createRepository(parent, "tracked.txt", "parent data\n")
      const child = join(parent, "child")
      await mkdir(child)
      process.chdir(child)
      const out = {
        output: "",
        write(value: string) {
          this.output += value
          return true
        },
      }
      const err = {
        output: "",
        write(value: string) {
          this.output += value
          return true
        },
      }
      expect(await runCli(["--json", "status"], out, err), err.output).toBe(0)
      expect((JSON.parse(out.output) as SuperStatusResult).consultedRepositories[0]?.root).toBe(parent)
    } finally {
      process.chdir(previous)
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Caller inspection admits a private checkout that removal refuses, loses file-content evidence, or changes Git state before admission (27058).
   * @level l1
   * @consumer Bearly worktree admission and Git-super removal
   * @testonly none
   */
  // Removal-only tests cannot prove a read-only caller preflight or matching refusal diagnostics.
  it.each([
    "empty",
    "uninitialized-public",
    "nonempty",
    "non-directory",
    "symlink",
    "unsafe-ancestor",
    "retained-borrower",
    "missing-identity",
    "borrower-missing-identity",
    "deletion-store",
    "snapshot-race",
    "absent",
    "absent-empty",
    "absent-checkout",
    "absent-content",
    "absent-file",
    "absent-owned-store",
    "absent-included-store",
  ] as const)("shares inspection and removal admission for private %s checkout", async (kind) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-removal-inspection-"))
    try {
      const repo = join(root, "product")
      const component = join(root, "component")
      createRepository(repo, "root.txt", "root\n")
      createRepository(component, "component.txt", "component\n")
      const excluded = "vendor/private"
      git(repo, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--name",
        "private-store",
        component,
        excluded,
      ])
      if (kind === "uninitialized-public" || kind === "absent-included-store") {
        git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", component, "vendor/public"])
      }
      git(repo, ["commit", "-q", "-am", "add private fixture"])
      if (kind.startsWith("absent") && kind !== "absent-owned-store") {
        git(repo, ["update-index", "--force-remove", excluded])
        if (kind === "absent-included-store") {
          git(repo, ["config", "-f", ".gitmodules", "--remove-section", "submodule.private-store"])
          git(repo, ["add", ".gitmodules"])
        } else {
          git(repo, ["rm", ".gitmodules"])
        }
        git(repo, ["commit", "-q", "-m", "remove private identity, retain common store"])
      }
      const linked = join(root, "linked")
      // Native fixture preparation creates no mechanics writer lock; inspection must not create one either.
      git(repo, ["worktree", "add", "--detach", linked, "HEAD"])
      const checkout = join(linked, excluded)
      if (kind === "absent-included-store") {
        git(linked, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "vendor/public"])
      }
      if (kind === "absent-owned-store") {
        git(linked, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", excluded])
        git(linked, ["submodule", "deinit", "-f", "--", excluded])
        for (const parent of [repo, linked]) {
          git(parent, ["update-index", "--force-remove", excluded])
          git(parent, ["rm", ".gitmodules"])
          git(parent, ["commit", "-q", "-m", "remove private identity, retain owned store"])
        }
      }
      if (kind === "absent-empty" || kind === "absent-checkout" || kind === "absent-content") {
        await mkdir(checkout, { recursive: true })
        if (kind === "absent-checkout") await writeFile(join(checkout, ".git"), "private pointer; do not read\n")
        if (kind === "absent-content") await writeFile(join(checkout, "keep.txt"), "private content; do not read\n")
      }
      if (kind === "missing-identity" || kind === "borrower-missing-identity") {
        const parent = kind === "missing-identity" ? linked : repo
        git(parent, ["update-index", "--force-remove", excluded])
        git(parent, ["rm", "--cached", ".gitmodules"])
        git(parent, ["commit", "-q", "-m", "remove private parent identity"])
      }
      if (kind === "deletion-store") {
        git(linked, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", excluded])
        git(linked, ["submodule", "deinit", "-f", "--", excluded])
      }
      if (kind === "nonempty") await writeFile(join(checkout, "keep.txt"), "keep\n")
      if (kind === "non-directory" || kind === "absent-file") {
        await rm(checkout, { recursive: true, force: true })
        await mkdir(dirname(checkout), { recursive: true })
        await writeFile(checkout, "private file content; preserve me\n")
      }
      if (kind === "symlink") {
        await rm(checkout, { recursive: true })
        await symlink(component, checkout, "dir")
      }
      if (kind === "unsafe-ancestor") {
        await rm(join(linked, "vendor"), { recursive: true })
        await symlink(component, join(linked, "vendor"), "dir")
      }
      const common = git(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      if (kind === "retained-borrower") {
        await writeFile(join(common, "git-super-retained-borrowers"), "unresolved fixture\n")
      }
      const directory = git(linked, ["rev-parse", "--absolute-git-dir"]).trim()
      const privateStore = git(kind === "deletion-store" || kind === "absent-owned-store" ? linked : repo, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "modules/private-store",
      ]).trim()
      expect(existsSync(privateStore)).toBe(true)
      const privateBefore = objectStoreSnapshot(privateStore)
      const storeBefore = objectStoreSnapshot(common)
      const registration = git(repo, ["worktree", "list", "--porcelain"])
      const local = createLocalGitProcess()
      const requests: GitProcessRequest[] = []
      const store = createGitWorktreeStore({
        repo,
        gitProcess: {
          run(request) {
            requests.push(request)
            if (
              [checkout, join(repo, excluded)].some(
                (privateCheckout) => request.repo === privateCheckout || request.repo.startsWith(`${privateCheckout}/`),
              )
            ) {
              throw new Error(`private checkout was probed: ${request.repo}`)
            }
            return local.run(request)
          },
        },
      })
      const selection = { excludedSubmodules: [excluded] }
      const inspection = await store.inspectRemoval(linked, selection).then(
        (result) => ({ result, error: undefined }),
        (error: unknown) => ({ result: undefined, error }),
      )
      expect(objectStoreSnapshot(common)).toEqual(storeBefore)
      expect(existsSync(join(directory, "yrd-worktree-mutations"))).toBe(false)
      expect(existsSync(join(common, "yrd-worktree-mutations"))).toBe(false)
      expect(git(repo, ["worktree", "list", "--porcelain"])).toBe(registration)
      expect(requests.every((request) => !request.args.includes("worktree") && !request.args.includes("repack"))).toBe(
        true,
      )
      if (kind === "snapshot-race") {
        expect(inspection.error).toBeUndefined()
        await writeFile(join(checkout, "arrived-after-inspection.txt"), "preserve me\n")
      }
      const enumerationsBefore = vi.mocked(readdirSync).mock.calls.length
      const removal = await store.remove(linked, selection).then(
        () => undefined,
        (error: unknown) => error,
      )
      if (kind === "absent-owned-store") {
        expect(
          vi
            .mocked(readdirSync)
            .mock.calls.slice(enumerationsBefore)
            .some(
              ([directory]) => String(directory) === privateStore || String(directory).startsWith(`${privateStore}/`),
            ),
        ).toBe(false)
        expect(existsSync(privateStore)).toBe(true)
      }
      expect(objectStoreSnapshot(privateStore)).toEqual(privateBefore)
      if (kind === "absent" || kind === "absent-empty" || kind === "absent-included-store") {
        expect(inspection.error).toBeUndefined()
        expect(inspection.result?.notCompared).toContainEqual(
          expect.objectContaining({
            path: excluded,
            reason: "excluded",
            message: expect.stringContaining("absent at HEAD and on disk, nothing to protect"),
            exclusion: expect.objectContaining({
              classification: "absent",
              checkout: kind === "absent-empty" ? "empty" : "absent",
            }),
          }),
        )
        expect(removal).toBeUndefined()
        expect(existsSync(linked)).toBe(false)
      } else if (kind === "empty" || kind === "uninitialized-public") {
        expect(inspection.error).toBeUndefined()
        expect(inspection.result?.consultedRepositories).toEqual([{ path: ".", root: linked }])
        expect(inspection.result?.notCompared).toContainEqual(
          expect.objectContaining({
            path: excluded,
            reason: "excluded",
            message: expect.stringContaining("nothing to preserve in the checkout"),
          }),
        )
        expect(inspection.result?.uninitializedSubmodules).toEqual(
          kind === "uninitialized-public" ? ["vendor/public"] : [],
        )
        expect(removal).toBeUndefined()
        expect(existsSync(linked)).toBe(false)
      } else {
        expect(removal).toBeInstanceOf(Error)
        if (
          kind === "missing-identity" ||
          kind === "borrower-missing-identity" ||
          kind === "absent-checkout" ||
          kind === "absent-content" ||
          kind === "absent-file"
        ) {
          expect(inspection.error).toBeUndefined()
          const observation = inspection.result?.notCompared.find((entry) => entry.reason === "inconsistent")
          expect(observation).toMatchObject({ path: excluded, exclusion: { classification: "unclassified" } })
          expect(removal).toMatchObject({ notCompared: expect.arrayContaining([observation]) })
          if (kind === "absent-checkout" || kind === "absent-content" || kind === "absent-file") {
            expect(observation).toMatchObject({
              exclusion: { checkout: kind === "absent-checkout" ? "checkout" : "content" },
            })
          }
        } else if (kind === "snapshot-race") {
          expect((removal as Error).message).toContain("checkout is nonempty")
          expect(await readFile(join(checkout, "arrived-after-inspection.txt"), "utf8")).toBe("preserve me\n")
        } else {
          expect(inspection.error).toBeInstanceOf(Error)
          expect((removal as Error).message).toBe((inspection.error as Error).message)
        }
        if (kind === "deletion-store") expect((removal as Error).message).toContain("inside deletion custody")
        if (kind === "non-directory") expect((removal as Error).message).toContain("checkout is non-directory")
        if (kind === "non-directory" || kind === "absent-file") {
          expect(await readFile(checkout, "utf8")).toBe("private file content; preserve me\n")
          expect(git(repo, ["worktree", "list", "--porcelain"])).toBe(registration)
        }
        expect((removal as Error).message).toContain(excluded)
        expect(existsSync(linked)).toBe(true)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    "no stores",
    "independent",
    "borrowing",
    "unreadable",
    "checkout lender",
    "redirected",
    "whitespace",
    "common pointer",
    "late",
    "repaired",
    "replaced",
  ] as const)("checks an incomplete registration during an excluded removal preview with %s", async (custody) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-incomplete-registration-"))
    try {
      const fixture = createProductFixture(root)
      const excluded = "vendor/private"
      git(fixture.product, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", fixture.alpha, excluded])
      git(fixture.product, ["commit", "-q", "-m", "add excluded component"])
      const target = join(root, "target")
      const unrelated = join(root, "unrelated")
      const registered = join(root, "registered")
      git(fixture.product, ["worktree", "add", "-q", "--detach", target, "HEAD"])
      git(fixture.product, ["worktree", "add", "-q", "--detach", unrelated, "HEAD"])
      let registeredAdmin: string | undefined
      if (custody === "replaced") {
        git(fixture.product, ["worktree", "add", "-q", "--detach", registered, "HEAD"])
        registeredAdmin = git(registered, ["rev-parse", "--absolute-git-dir"]).trim()
      }
      const targetAdmin = git(target, ["rev-parse", "--absolute-git-dir"]).trim()
      const unrelatedAdmin = git(unrelated, ["rev-parse", "--absolute-git-dir"]).trim()
      const borrowerStore = join(unrelatedAdmin, "modules", "vendor", "alpha")
      const alternates = join(borrowerStore, "objects", "info", "alternates")
      const checkoutLender =
        custody === "checkout lender" || custody === "late" || custody === "repaired" || custody === "replaced"
      const targetStore = checkoutLender
        ? join(target, "fixture-lender")
        : join(targetAdmin, "modules", "vendor", "alpha")
      await writeFile(join(fixture.product, ".git", "info", "exclude"), "\n/fixture-lender\n", { flag: "a" })
      if (custody !== "no stores") {
        git(fixture.product, ["clone", "-q", "--bare", fixture.alpha, targetStore])
        const reference = custody === "borrowing" || custody === "checkout lender" ? targetStore : fixture.alpha
        git(fixture.product, ["clone", "-q", "--bare", "--shared", reference, borrowerStore])
        if (custody === "unreadable") {
          await rename(alternates, `${alternates}.original`)
          await symlink(`${alternates}.missing`, alternates)
        }
        if (custody === "redirected") {
          const hop = join(target, "fixture-lender")
          const alias = join(root, "outside-alias")
          await symlink(join(fixture.alpha, ".git", "objects"), hop)
          await symlink(hop, alias)
          await writeFile(alternates, `${alias}\n`)
        }
        if (custody === "whitespace") {
          const donor = join(fixture.alpha, ".git", "objects")
          await symlink(join(targetStore, "objects"), `${donor} `)
          await writeFile(alternates, `${donor} \n`)
        }
      }
      if (custody === "common pointer") await writeFile(join(unrelatedAdmin, "commondir"), "../.. \n")
      await rename(join(unrelatedAdmin, "HEAD"), join(root, "unrelated-HEAD"))
      const privateStore = git(fixture.product, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        `modules/${excluded}`,
      ]).trim()
      const privateSnapshot = objectStoreSnapshot(privateStore)
      const preservedStore = custody === "no stores" ? privateStore : join(root, "preserved-excluded-store")
      if (preservedStore !== privateStore) await rename(privateStore, preservedStore)

      if (custody === "late" || custody === "repaired" || custody === "replaced") {
        let admissions = 0
        await expect(
          createLocalGitWorktreeStore({ repo: fixture.product }).remove(target, {
            localOnly: true,
            excludedSubmodules: [excluded],
            beforeRemove: async () => {
              if (++admissions !== 2) return
              if (registeredAdmin !== undefined) {
                const priorAdmin = join(root, "prior-registration")
                await rename(registeredAdmin, priorAdmin)
                await fsPromises.cp(priorAdmin, registeredAdmin, { recursive: true })
                return
              }
              await writeFile(alternates, `${join(targetStore, "objects")}\n`)
              if (custody === "repaired") await rename(join(root, "unrelated-HEAD"), join(unrelatedAdmin, "HEAD"))
            },
          }),
        ).rejects.toThrow(
          custody === "replaced"
            ? "was replaced during removal"
            : custody === "repaired"
              ? "gained a HEAD during removal"
              : "would be removed",
        )
        expect(admissions).toBe(2)
        expect(existsSync(target)).toBe(true)
        expect(existsSync(unrelated)).toBe(true)
        return
      }

      let stderr = ""
      const code = await runCli(
        [
          "--repo",
          fixture.product,
          "worktree",
          "remove",
          target,
          "--retain",
          retainRoot(root),
          "--local-only",
          "--exclude-submodule",
          excluded,
          "--dry-run",
        ],
        { write: () => undefined },
        {
          write: (text) => {
            stderr += text
          },
        },
      )

      expect(code, stderr).toBe(custody === "independent" || custody === "no stores" ? 0 : 2)
      expect(stderr).toContain(unrelatedAdmin)
      expect(stderr).toContain("missing HEAD")
      expect(stderr).toContain("yrd env close")
      if (custody === "independent" || custody === "unreadable") expect(stderr).toContain(alternates)
      if (custody === "borrowing" || custody === "checkout lender") expect(stderr).toContain("would be removed")
      if (custody === "redirected") expect(stderr).toContain("redirected object store")
      if (custody === "whitespace") expect(stderr).toContain("unrecognized alternate entry")
      if (custody === "common pointer") expect(stderr).toContain("unrecognized common directory")
      expect(existsSync(target)).toBe(true)
      expect(existsSync(unrelated)).toBe(true)
      expect(objectStoreSnapshot(preservedStore)).toEqual(privateSnapshot)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure The removal CLI drops the shared exclusion or omits named preserved-store observations (27058 AC3/AC5).
   * @level l1
   * @consumer git-super worktree remove CLI and JSON readers
   * @testonly none
   */
  // Engine-only removal cannot prove command parsing, forwarding or the operator-facing receipt.
  it.each([false, true])("routes removal exclusions and names the untouched store; json=%s", async (json) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-private-remove-cli-"))
    try {
      const fixture = createProductFixture(root)
      const excluded = "vendor/private"
      const name = "sensitive-store"
      git(fixture.product, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--name",
        name,
        "-q",
        fixture.alpha,
        excluded,
      ])
      git(fixture.product, ["commit", "-q", "-m", "add fixture private component"])
      const privateStore = git(fixture.product, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        `modules/${name}`,
      ]).trim()
      const before = objectStoreSnapshot(privateStore)
      const linked = join(root, "linked")
      await createLocalGitWorktreeStore({ repo: fixture.product }).add({
        kind: "detached",
        path: linked,
        ref: "HEAD",
      })
      let stdout = ""
      let stderr = ""
      const code = await runCli(
        [
          "--repo",
          fixture.product,
          ...(json ? ["--json"] : []),
          "worktree",
          "remove",
          linked,
          "--retain",
          retainRoot(root),
          "--exclude-submodule",
          excluded,
          "--exclude-submodule",
          excluded,
        ],
        {
          write: (text) => {
            stdout += text
          },
        },
        {
          write: (text) => {
            stderr += text
          },
        },
      )
      expect(code).toBe(0)
      expect(existsSync(linked)).toBe(false)
      expect(objectStoreSnapshot(privateStore)).toEqual(before)
      expect(stderr).toContain(excluded)
      expect(stderr).toContain(privateStore)
      expect(stderr).toMatch(/preserved.*untouched|untouched.*preserv/u)
      if (json) {
        const result = JSON.parse(stdout) as {
          state: string
          notCompared: Array<{ path: string; reason: string; message: string }>
          proof: { notCompared: unknown }
        }
        expect(result.state).toBe("updated")
        expect(result.notCompared).toContainEqual({
          path: excluded,
          reason: "excluded",
          message: expect.stringContaining(privateStore),
        })
        expect(result.proof.notCompared).toEqual(result.notCompared)
      } else {
        expect(stdout).toContain("updated")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Removal walks private stores in surviving common custody despite an empty excluded checkout (27058 AC3/AC5).
   * @level l1
   * @consumer git-super retained worktree removal
   * @testonly none
   */
  // In-deletion refusal cannot prove the distinct success case or detect a forbidden recursive parent enumeration.
  it("leaves an excluded common store untouched and never enumerates it during removal", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-private-common-custody-"))
    try {
      const fixture = createProductFixture(root)
      const excluded = "vendor/private"
      const name = "sensitive-store"
      git(fixture.product, [
        "-c",
        "protocol.file.allow=always",
        "submodule",
        "add",
        "--name",
        name,
        "-q",
        fixture.alpha,
        excluded,
      ])
      git(fixture.product, ["commit", "-q", "-m", "add fixture private component"])
      const privateStore = git(fixture.product, [
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        `modules/${name}`,
      ]).trim()
      const before = objectStoreSnapshot(privateStore)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const linked = join(root, "linked")
      await store.add({ kind: "detached", path: linked, ref: "HEAD" })
      expect(readdirSync(join(linked, excluded))).toEqual([])
      const proofs: WorktreeRemovalProof[] = []
      const options = {
        excludedSubmodules: [excluded],
        retention: {
          root: retainRoot(root),
          report: (proof: WorktreeRemovalProof) => {
            proofs.push(proof)
          },
        },
      }
      vi.mocked(readdirSync).mockClear()
      vi.mocked(readFileSync).mockClear()
      await store.remove(linked, options)
      const privateQueries = [
        ...vi
          .mocked(readFileSync)
          .mock.calls.filter(([path]) => String(path) === privateStore || String(path).startsWith(`${privateStore}/`)),
        ...vi.mocked(readdirSync).mock.calls.filter(([path, options]) => {
          const queried = String(path)
          const recursive =
            typeof options === "object" && options !== null && "recursive" in options && options.recursive === true
          return (
            queried === privateStore ||
            queried.startsWith(`${privateStore}/`) ||
            (recursive && privateStore.startsWith(`${queried}/`))
          )
        }),
      ]
      expect(privateQueries).toEqual([])
      expect(existsSync(linked)).toBe(false)
      expect(objectStoreSnapshot(privateStore)).toEqual(before)
      expect(proofs).toHaveLength(1)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Excluded empty checkout hides a private Git store that native removal deletes or retention reads/copies (27058 AC3/AC5).
   * @level l1
   * @consumer git-super worktree removal
   * @testonly none
   */
  // Public retention tests authorize hashing/copying; empty-checkout tests do not carry a private owned store.
  it.each([false, true])(
    "refuses an excluded store inside deletion custody before touching it; retain=%s",
    async (retain) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-private-removal-custody-"))
      try {
        const fixture = createProductFixture(root)
        const excluded = "vendor/private"
        const name = "sensitive-store"
        git(fixture.product, [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          "--name",
          name,
          "-q",
          fixture.alpha,
          excluded,
        ])
        git(fixture.product, ["commit", "-q", "-m", "add fixture private component"])
        const linked = join(root, "linked")
        const privateCheckout = join(linked, excluded)
        const requests: GitProcessRequest[] = []
        const local = createLocalGitProcess()
        const store = createGitWorktreeStore({
          repo: fixture.product,
          gitProcess: {
            run(request) {
              if (request.repo === privateCheckout || request.repo.startsWith(`${privateCheckout}/`)) {
                requests.push(request)
                throw new Error(`private checkout was probed: ${request.repo}`)
              }
              return local.run(request)
            },
          },
        })
        await store.add({ kind: "detached", path: linked, ref: "HEAD" })
        // Fixture preparation may initialize its own data; the exclusion boundary starts at removal below.
        git(linked, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", excluded])
        const privateStore = git(linked, [
          "rev-parse",
          "--path-format=absolute",
          "--git-path",
          `modules/${name}`,
        ]).trim()
        expect(git(privateCheckout, ["rev-parse", "--absolute-git-dir"]).trim()).toBe(privateStore)
        git(linked, ["submodule", "deinit", "-f", "--", excluded])
        expect(readdirSync(privateCheckout)).toEqual([])
        const lease = join(privateStore, "yrd-worktree-mutations", "writer.lock")
        expect(existsSync(lease)).toBe(false)
        const retained = retainRoot(root)
        const options = {
          excludedSubmodules: [excluded],
          ...(retain ? { retention: { root: retained, report: () => {} } } : {}),
        }
        const failure = await store.remove(linked, options).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).message).toContain(excluded)
        expect((failure as Error).message).toContain(privateStore)
        expect((failure as Error).message).toMatch(/custody|deletion/u)
        expect(requests).toEqual([])
        expect(existsSync(linked)).toBe(true)
        expect(readdirSync(privateCheckout)).toEqual([])
        expect(existsSync(privateStore)).toBe(true)
        expect(existsSync(lease)).toBe(false)
        expect(retainedEntries(retained)).toEqual([])
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(linked)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  /**
   * @failure Retained removal loses linked object payload or changes its donor (26270).
   * @level l1
   * @consumer git-super worktree remove --retain
   * @testonly none
   */
  // AC: normalize same-common objects links, including relative declarations.
  // Regular-file retention cannot prove objects-link payload and retained HEAD/index lookup.
  it.each([false, true])(
    "normalizes an objects symlink without touching its target; relative=%s",
    async (relativeLink) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-linked-objects-"))
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const owner = await addAlphaWorktree(store, root, "owner")
        const borrower = await addAlphaWorktree(store, root, "borrower")
        await linkObjects(borrower.moduleDir, owner.objects, relativeLink)
        const targetBefore = objectStoreSnapshot(owner.objects)
        const headBefore = await readFile(join(borrower.moduleDir, "HEAD"))
        const indexBefore = await readFile(join(borrower.moduleDir, "index"))
        const proofs: WorktreeRemovalProof[] = []
        await store.remove(borrower.linked, {
          retention: { root: retainRoot(root), report: (proof) => proofs.push(proof) },
        })
        expect(existsSync(borrower.linked)).toBe(false)
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).not.toContain(borrower.linked)
        expect(proofs).toHaveLength(1)
        const proof = proofs[0]!
        const retained = join(proof.retained!, "packages/alpha")
        expect(lstatSync(join(retained, "objects")).isDirectory()).toBe(true)
        // Native submodule update made a thick donor; all its physical payload
        // is copied, so this specimen needs no alternate at all.
        expect(await readFile(join(retained, "objects/info/alternates"), "utf8")).toBe("")
        expect(await readFile(join(retained, "HEAD"))).toEqual(headBefore)
        expect(await readFile(join(retained, "index"))).toEqual(indexBefore)
        // Retained config bytes keep the original checkout path; recovery supplies its own workspace.
        expect(git(root, ["--git-dir", retained, "--work-tree", root, "rev-parse", "HEAD"]).trim()).toBe(
          fixture.alphaBase,
        )
        expect(git(root, ["--git-dir", retained, "--work-tree", root, "show", ":alpha.ts"])).toBe(
          "export const alpha = 1\n",
        )
        const manifest = JSON.parse(await readFile(retainedManifestOf(proof), "utf8")) as {
          externalObjectStores: readonly { path: string; declaration: string; target: string }[]
        }
        expect(manifest.externalObjectStores).toEqual([])
        expect(objectStoreSnapshot(owner.objects)).toEqual(targetBefore)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  /**
   * @failure An objects link makes removal skip dirty payload instead of preserving its registered checkout (26270).
   * @level l1
   * @consumer git-super worktree remove --retain
   * @testonly none
   */
  // AC: dirt must refuse independently of the positive retention path; ordinary metadata fixtures have no objects link.
  it("refuses a dirty objects-link worktree and keeps its payload", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-dirty-linked-objects-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      await linkObjects(borrower.moduleDir, owner.objects)
      const targetBefore = objectStoreSnapshot(owner.objects)
      await writeFile(join(borrower.linked, "packages/alpha/keep.txt"), "keep this change\n")
      await expect(
        store.remove(borrower.linked, { retention: { root: retainRoot(root), report: () => {} } }),
      ).rejects.toThrow("packages/alpha/keep.txt")
      expect(await readFile(join(borrower.linked, "packages/alpha/keep.txt"), "utf8")).toBe("keep this change\n")
      expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(borrower.linked)
      expect(objectStoreSnapshot(owner.objects)).toEqual(targetBefore)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure An unsafe objects link permits deletion of its target or silently retains an unusable store (26270).
   * @level l1
   * @consumer git-super worktree remove --retain
   * @testonly none
   */
  // AC: preserve an internal metadata donor; checkout, missing and unknown targets refuse by name.
  // Existing metadata tests reject arbitrary files, not working or dangling objects links.
  it.each(["checkout", "gitdir", "missing", "outside-common"] as const)(
    "preserves internal objects and refuses unsafe targets; target=%s",
    async (kind) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-unsafe-linked-objects-"))
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const borrower = await addAlphaWorktree(store, root, "borrower")
        let target: string
        if (kind === "checkout" || kind === "gitdir") {
          target =
            kind === "checkout" ? join(borrower.linked, "ignored-objects") : join(borrower.moduleDir, "own-objects")
          if (kind === "checkout") {
            const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
            await writeFile(join(common, "info/exclude"), "ignored-objects/\n")
          }
          await rename(borrower.objects, target)
          await symlink(target, borrower.objects, "dir")
        } else {
          target =
            kind === "missing" ? join(borrower.moduleDir, "missing-objects") : join(fixture.alpha, ".git/objects")
          await linkObjects(borrower.moduleDir, target)
        }
        if (kind !== "missing") {
          expect(git(join(borrower.linked, "packages/alpha"), ["rev-parse", "HEAD"]).trim()).toBe(fixture.alphaBase)
        }
        const proofs: WorktreeRemovalProof[] = []
        const failure = await store
          .remove(borrower.linked, {
            retention: { root: retainRoot(root), report: (proof) => proofs.push(proof) },
          })
          .then(
            () => undefined,
            (error: unknown) => error,
          )
        if (kind === "gitdir") {
          expect(failure).toBeUndefined()
          expect(existsSync(borrower.linked)).toBe(false)
          const retained = join(proofs[0]!.retained!, "packages/alpha")
          expect(lstatSync(join(retained, "objects")).isDirectory()).toBe(true)
          expect(git(root, ["--git-dir", retained, "--work-tree", root, "fsck", "--full"])).not.toContain("missing")
          return
        }
        expect(failure).toBeInstanceOf(Error)
        expect((failure as Error).message).toContain(borrower.objects)
        expect((failure as Error).message).toContain(target)
        expect(existsSync(borrower.linked)).toBe(true)
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(borrower.linked)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  // Retained regular-file alternates are absent from the symlink and live-rehome lifecycles.
  // Cross-common rows distinguish surviving ancestors from foreign/admin impostors,
  // traverse an accepted ancestor's lender edge, and exclude an owner deleted with its checkout.
  // @failure Removing a lender strands a retained alternates-only copy, directly or transitively (#26497).
  // @level l1
  // @consumer worktree remove retained-copy custody
  it.each([
    "direct",
    "transitive",
    "symlink-transitive",
    "enclosing-primary",
    "foreign",
    "ancestor-lender",
    "deleted-owner",
    "head-only",
  ] as const)("protects a historical registered retained alternates closure; shape=%s", async (shape) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-alternates-"))
    try {
      let fixture = createProductFixture(root)
      if (!["direct", "transitive", "symlink-transitive"].includes(shape)) {
        // A native submodule common sits below the enclosing repository's modules.
        const enclosing = join(root, "enclosing")
        createRepository(enclosing, "root.txt", "root\n")
        git(enclosing, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", fixture.product, "component"])
        git(enclosing, ["commit", "-qam", "add component"])
        let component = join(enclosing, "component")
        let primary = join(enclosing, ".git")
        if (shape === "head-only") {
          const parent = join(root, "parent-linked")
          await createLocalGitWorktreeStore({ repo: enclosing }).add({ kind: "detached", path: parent, ref: "HEAD" })
          git(parent, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "component"])
          component = join(parent, "component")
          primary = git(parent, ["rev-parse", "--absolute-git-dir"]).trim()
          expect(existsSync(join(primary, "HEAD"))).toBe(true)
          expect(existsSync(join(primary, "config"))).toBe(false)
          await symlink(join(enclosing, ".git/objects"), join(primary, "objects"), "dir")
          expect(lstatSync(join(primary, "objects")).isSymbolicLink()).toBe(true)
        }
        fixture = { ...fixture, product: component }
        let store = createLocalGitWorktreeStore({ repo: component })
        const borrower = await addAlphaWorktree(store, root, "borrower")
        const unrelated = await addAlphaWorktree(store, root, "unrelated")
        let common = git(component, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
        let target = join(primary, "objects")
        if (shape === "foreign") {
          const foreign = join(root, "foreign")
          createRepository(foreign, "foreign.txt", "foreign\n")
          target = join(foreign, ".git/objects")
        }
        if (shape === "deleted-owner") {
          // Native Git relocates the common into the actual checkout being deleted.
          const moved = join(borrower.linked, "ignored-primary")
          git(enclosing, ["init", "-q", "--separate-git-dir", moved])
          primary = moved
          common = join(primary, "modules/component")
          await writeFile(join(component, ".git"), `gitdir: ${common}\n`)
          git(root, ["--git-dir", common, "--work-tree", component, "config", "core.worktree", component])
          git(root, [
            "--git-dir",
            common,
            "--work-tree",
            component,
            "worktree",
            "repair",
            component,
            borrower.linked,
            unrelated.linked,
          ])
          for (const worktree of [borrower, unrelated]) {
            const admin = git(worktree.linked, ["rev-parse", "--absolute-git-dir"]).trim()
            const module = join(admin, "modules/packages/alpha")
            await writeFile(join(worktree.linked, "packages/alpha/.git"), `gitdir: ${module}\n`)
            git(root, [
              "--git-dir",
              module,
              "--work-tree",
              worktree.linked,
              "config",
              "core.worktree",
              join(worktree.linked, "packages/alpha"),
            ])
            worktree.moduleDir = module
            worktree.objects = join(module, "objects")
          }
          await writeFile(join(common, "info/exclude"), "ignored-primary/\n")
          target = join(primary, "objects")
          store = createLocalGitWorktreeStore({ repo: component })
        }
        const sourceBefore = objectStoreSnapshot(borrower.objects)
        const proofs: WorktreeRemovalProof[] = []
        const nativePositive = shape === "enclosing-primary" || shape === "deleted-owner"
        if (nativePositive) await writeFile(join(borrower.objects, "info/alternates"), target + "\n")
        const retention = {
          root: retainRoot(root),
          report: async (proof: WorktreeRemovalProof) => {
            if (nativePositive && proof.path === borrower.linked) {
              // Do not replace native normalized alternates with source bytes.
              expect(readFileSync(join(proof.retained!, "packages/alpha/objects/info/alternates"), "utf8")).toBe(
                target + "\n",
              )
              await historicalRetainedBorrower(proof, component, false)
            } else if (!nativePositive) {
              // Reconstruct historical metadata only after the native writer completed.
              writeFileSync(join(borrower.objects, "info/alternates"), target + "\n")
              await historicalRetainedBorrower(proof, component)
            }
            proofs.push(proof)
          },
        }
        expect(git(join(borrower.linked, "packages/alpha"), ["rev-parse", "HEAD"]).trim()).toBe(fixture.alphaBase)
        if (shape === "deleted-owner") {
          await expect(store.remove(borrower.linked, { retention })).rejects.toThrow("unknown removal custody")
          expect(existsSync(target)).toBe(true)
          expect(existsSync(borrower.linked)).toBe(true)
          expect(proofs).toEqual([])
          return
        }
        await store.remove(borrower.linked, { retention })
        const proof = proofs[0]!
        const objects = join(proof.retained!, "packages/alpha/objects")
        if (shape === "ancestor-lender") await writeFile(join(target, "info/alternates"), unrelated.objects + "\n")
        const before = objectStoreSnapshot(common)
        const inspection = await store.inspectRemoval(unrelated.linked).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(objectStoreSnapshot(common)).toEqual(before)
        if (shape === "enclosing-primary") {
          expect(inspection).toBeUndefined()
          expect(await readFile(join(objects, "info/alternates"), "utf8")).toBe(target + "\n")
          for (const entry of sourceBefore.filter((entry) => entry.bytes !== null)) {
            expect(await readFile(join(objects, entry.path))).toEqual(entry.bytes)
          }
          expect(git(root, ["--git-dir", dirname(objects), "--work-tree", root, "fsck", "--full"])).not.toContain(
            "missing",
          )
          const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
          try {
            await store.remove(unrelated.linked, { retention })
            expect(stderr).toHaveBeenCalledWith(
              expect.stringContaining(
                `retained borrower ${proof.retained} has no objects links or alternates into removable linked stores; dropped registry entry `,
              ),
            )
          } finally {
            stderr.mockRestore()
          }
          expect(existsSync(unrelated.linked)).toBe(false)
          expect(existsSync(target)).toBe(true)
        } else {
          expect(inspection).toBeInstanceOf(Error)
          expect((inspection as Error).message).toContain(
            shape === "ancestor-lender" ? "borrows from removal store" : "unknown removal custody",
          )
          expect((inspection as Error).message).toContain(target)
          expect(existsSync(unrelated.linked)).toBe(true)
        }
        return
      }
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const intermediate = shape === "direct" ? undefined : await addAlphaWorktree(store, root, "intermediate")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      const unrelated = await addAlphaWorktree(store, root, "unrelated")
      if (intermediate) await writeFile(join(intermediate.objects, "info/alternates"), owner.objects + "\n")
      if (shape === "symlink-transitive") await linkObjects(borrower.moduleDir, intermediate!.objects)
      else await writeFile(join(borrower.objects, "info/alternates"), (intermediate?.objects ?? owner.objects) + "\n")
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report: async (proof: WorktreeRemovalProof) => {
          await historicalRetainedBorrower(proof, fixture.product)
          proofs.push(proof)
        },
      }
      await store.remove(borrower.linked, { retention })
      const proof = proofs[0]!
      const stored = JSON.parse(await readFile(retainedManifestOf(proof), "utf8")) as Record<string, unknown>
      const oldEntry = join(root, "old", dirname(retainedManifestOf(proof)).split("/").at(-1)!)
      await writeFile(
        retainedManifestOf(proof),
        JSON.stringify({
          ...stored,
          retained: join(oldEntry, "modules"),
          manifest: join(oldEntry, "manifest.json"),
        }) + "\n",
      )
      const relocatedProof = await readFile(retainedManifestOf(proof))
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const registry = join(common, "git-super-retained-borrowers")
      expect(existsSync(registry)).toBe(true)
      const pointers = readdirSync(registry).filter((name) => name.endsWith(".json"))
      expect(pointers).toHaveLength(1)
      const pointer = join(registry, pointers[0]!)
      await store.remove(unrelated.linked, { retention })
      expect(existsSync(pointer)).toBe(true)
      await expect(store.remove(owner.linked, { retention })).rejects.toThrow(proof.retained!)
      expect(existsSync(owner.linked)).toBe(true)
      expect(existsSync(owner.objects)).toBe(true)
      expect(await readFile(retainedManifestOf(proof))).toEqual(relocatedProof)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure A concurrent removal refused on a sibling retained copy's transient packed-refs.lock while
   *          this same store was still compacting that copy; the lock's holder was the store itself and
   *          the file was already gone by the time the refusal was built (hh 38712, CI flake e413dcdc).
   * @level l1
   * @consumer Yrd worktree removals: one borrower's copy is proved independent while a sibling's retention finishes
   */
  it("waits for a retained copy this store is still compacting instead of refusing on its packed-refs.lock", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-compaction-wait-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      await linkObjects(borrower.moduleDir, owner.objects)
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report: async (proof: WorktreeRemovalProof) => {
          await historicalRetainedBorrower(proof, fixture.product)
          proofs.push(proof)
        },
      }
      await store.remove(borrower.linked, { retention })
      const retained = proofs[0]!.retained!
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const lock = join(retained, "packages/alpha", "packed-refs.lock")

      // A copy with nothing in flight does not wait: the removal refuses at once and names the copy's
      // own barrier. #39592: manifest() sorts directory entries by name, so "objects" deterministically
      // precedes "packed-refs.lock" on every filesystem; the bare-copy check below still pins the lock arm.
      writeFileSync(lock, "")
      const finished = await store.remove(owner.linked, { retention }).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(finished).toBeInstanceOf(Error)
      expect((finished as Error).message).toContain(retained)
      expect((finished as Error).message).toMatch(/Git objects link .*packages\/alpha\/objects/u)
      await rm(lock, { force: true })

      // The lock branch itself is unchanged: a copy with no other barrier in the way stops at the lock
      // and names its path and holder, whichever entry the walk reads first.
      const bare = join(root, "bare-copy")
      mkdirSync(join(bare, "packages", "alpha"), { recursive: true })
      writeFileSync(join(bare, "packages", "alpha", "packed-refs.lock"), "")
      await expect(manifest(bare, { common, checkout: bare, modules: bare })).rejects.toThrow(
        /Git lock .*packed-refs\.lock prevents worktree removal; resolve its holder/u,
      )

      // #39592: manifest() sorts directory entries by name so a copy with multiple barriers always names
      // the lexically-first barrier regardless of filesystem entry or creation order.
      for (const [label, order] of [
        ["forward", Array.from({ length: 20 }, (_, i) => i)],
        ["reverse", Array.from({ length: 20 }, (_, i) => 19 - i)],
      ] as const) {
        const multi = join(root, `multi-barrier-${label}`)
        mkdirSync(join(multi, "packages", "alpha"), { recursive: true })
        for (const i of order) {
          writeFileSync(join(multi, "packages", "alpha", `${String(i).padStart(2, "0")}.lock`), "")
        }
        await expect(manifest(multi, { common, checkout: multi, modules: multi })).rejects.toThrow(
          /Git lock .*packages\/alpha\/00\.lock prevents worktree removal/u,
        )
      }

      // The same lock while this store is still compacting that copy: the removal joins the work, then
      // refuses for the copy's real dependency instead of for the lock it is itself creating. Held long
      // enough that a refusal would arrive before the release.
      let release!: () => void
      const compacting = trackRetainedPreparation(
        common,
        new Promise<void>((resolve) => {
          release = resolve
        }),
      )
      writeFileSync(lock, "")
      const removal = store.remove(owner.linked, { retention }).then(
        (value) => ({ kind: "removed" as const, value }),
        (error: unknown) => ({ kind: "refused" as const, error }),
      )
      const early = await Promise.race([
        removal,
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 3_000)),
      ])
      expect(early, "the removal waits for the in-flight compaction instead of refusing on its lock").toBe(undefined)
      await rm(lock, { force: true })
      release()
      await compacting
      const refused = await removal
      expect(refused.kind).toBe("refused")
      expect((refused as { error: Error }).error.message).toContain(retained)
      expect((refused as { error: Error }).error.message).not.toContain("Git lock")
      expect(existsSync(owner.linked)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 60_000)

  // @failure The last closure crosses the enrollment deadline but its plan still authorizes pointer writes.
  // @level l1
  // @consumer retention enroll five-minute no-partial-plan boundary
  // Entry-count bounds and checks before each child miss time spent inside the final metadata read.
  it("refuses apply when the final empty alternates read crosses the inspection deadline", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-enroll-last-deadline-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      const alternate = join(owner.objects, "info/alternates")
      await writeFile(alternate, "")
      await linkObjects(borrower.moduleDir, owner.objects)
      const retainedRoot = retainRoot(root)
      await store.remove(borrower.linked, {
        retention: {
          root: retainedRoot,
          report: async (proof) => await historicalRetainedBorrower(proof, fixture.product),
        },
      })
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const registry = join(common, "git-super-retained-borrowers")
      for (const name of readdirSync(registry)) await rm(join(registry, name))
      const writer = join(common, "yrd-worktree-mutations/writer.lock")
      const writerBytes = await readFile(writer)
      let now = Date.now()
      const clock = vi.spyOn(Date, "now").mockImplementation(() => now)
      const realRead = vi.mocked(readFileSync).getMockImplementation()!
      vi.mocked(readFileSync).mockImplementation((...args: Parameters<typeof readFileSync>) => {
        const bytes = realRead(...args)
        if (String(args[0]) === alternate) now += 5 * 60_000 + 1
        return bytes
      })
      let stdout = "",
        stderr = ""
      try {
        const code = await runCli(
          [
            "--repo",
            fixture.product,
            "--json",
            "worktree",
            "retention",
            "enroll",
            "--root",
            retainedRoot,
            "--common",
            common,
            "--apply",
          ],
          {
            write: (text) => {
              stdout += String(text)
            },
          },
          {
            write: (text) => {
              stderr += String(text)
            },
          },
        )
        expect(code, stderr).toBe(1)
        const report = JSON.parse(stdout) as { boundHit: boolean; enrolled: number; inspected: number }
        expect(report.boundHit).toBe(true)
        expect(report.enrolled).toBe(0)
        expect(readdirSync(registry)).toEqual([])
        expect(await readFile(writer)).toEqual(writerBytes)
      } finally {
        clock.mockRestore()
        vi.mocked(readFileSync).mockImplementation(realRead)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports a non-ENOENT manifest read failure and refuses the whole apply before writes", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-enroll-manifest-io-"))
    try {
      const fixture = createProductFixture(root)
      const retainedRoot = retainRoot(root)
      await mkdir(retainedRoot, { recursive: true })
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      await writeFile(join(borrower.objects, "info/alternates"), owner.objects + "\n")
      const proofs: WorktreeRemovalProof[] = []
      await store.remove(borrower.linked, {
        retention: { root: retainedRoot, report: (proof) => proofs.push(proof) },
      })
      const proof = proofs[0]!
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const manifestPath = retainedManifestOf(proof)
      const writerDir = join(common, "yrd-worktree-mutations")
      const writerBefore = readdirSync(writerDir)
        .sort()
        .map((name) => [name, readFileSync(join(writerDir, name))])
      const registry = join(common, "git-super-retained-borrowers")
      const registryBefore = registrySnapshot(registry)
      const realRead = vi.mocked(readFileSync).getMockImplementation()!
      vi.mocked(readFileSync).mockImplementation((...args: Parameters<typeof readFileSync>) => {
        if (String(args[0]) === manifestPath) {
          throw Object.assign(new Error("fixture device read failure"), { code: "EIO" })
        }
        return realRead(...args)
      })
      const stdout = {
        text: "",
        write(text: string) {
          this.text += text
        },
      }
      const stderr = {
        text: "",
        write(text: string) {
          this.text += text
        },
      }
      try {
        const code = await runCli(
          [
            "--repo",
            fixture.product,
            "--json",
            "worktree",
            "retention",
            "enroll",
            "--root",
            retainedRoot,
            "--common",
            common,
            "--apply",
          ],
          { write: stdout.write.bind(stdout) },
          { write: stderr.write.bind(stderr) },
        )
        expect(code).toBe(1)
        const report = JSON.parse(stdout.text) as { complete: boolean; enrolled: number; errors: string[] }
        expect(report.complete).toBe(false)
        expect(report.enrolled).toBe(0)
        expect(report.errors.join("\n")).toContain("(EIO): fixture device read failure")
        expect(registrySnapshot(registry)).toEqual(registryBefore)
        expect(
          readdirSync(writerDir)
            .sort()
            .map((name) => [name, readFileSync(join(writerDir, name))]),
        ).toEqual(writerBefore)
      } finally {
        vi.mocked(readFileSync).mockImplementation(realRead)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // @failure A retained dependency declared through common/worktrees is discarded when its realpath is durable (#26497).
  // @level l1
  // @consumer worktree remove retained-copy custody
  // The existing alternate closure table covers only declarations whose canonical paths also identify the lender.
  it.each(["alias-only", "durable-then-alias", "objects-link-alias", "relative-objects-link"] as const)(
    "keeps retained custody for a volatile alias path; declaration=%s",
    async (shape) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-alternate-alias-"))
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const owner = await addAlphaWorktree(store, root, "owner")
        const borrower = await addAlphaWorktree(store, root, "borrower")
        const commonPath = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
        const durable = join(commonPath, "modules/packages/alpha/objects")
        await rm(owner.objects, { recursive: true, force: true })
        await symlink(durable, owner.objects, "dir")
        const volatileAlias = owner.objects
        const canonical = realpathSync(volatileAlias)
        expect(canonical).toBe(durable)
        let objectsAliasTopology: { declaration: string; canonical: string; proofTarget: string } | undefined
        if (shape === "objects-link-alias" || shape === "relative-objects-link") {
          await linkObjects(borrower.moduleDir, volatileAlias, shape === "relative-objects-link")
        } else {
          const lines = shape === "alias-only" ? [volatileAlias] : [canonical, volatileAlias]
          await writeFile(join(borrower.objects, "info/alternates"), lines.join("\n") + "\n")
        }
        const proofs: WorktreeRemovalProof[] = []
        const retention = {
          root: retainRoot(root),
          report: async (proof: WorktreeRemovalProof) => {
            await historicalRetainedBorrower(proof, fixture.product)
            proofs.push(proof)
          },
        }
        await store.remove(borrower.linked, { retention })
        expect(proofs).toHaveLength(1)
        if (shape === "objects-link-alias" || shape === "relative-objects-link") {
          const retainedObjects = join(proofs[0]!.retained!, "packages/alpha/objects")
          const manifestBytes = await readFile(retainedManifestOf(proofs[0]!))
          const stored = JSON.parse(manifestBytes.toString()) as {
            externalObjectStores: readonly { path: string; target: string }[]
          }
          const proofTarget = stored.externalObjectStores.find((row) => row.path === "packages/alpha/objects")?.target
          expect(proofTarget).toBe(durable)
          await rm(retainedObjects, { recursive: true, force: true })
          const declaration =
            shape === "relative-objects-link" ? relative(dirname(retainedObjects), volatileAlias) : volatileAlias
          await symlink(declaration, retainedObjects, "dir")
          objectsAliasTopology = {
            declaration: await readlink(retainedObjects),
            canonical: realpathSync(retainedObjects),
            proofTarget: proofTarget!,
          }
          expect(objectsAliasTopology).toEqual({ declaration, canonical: durable, proofTarget: durable })
          expect(await readFile(retainedManifestOf(proofs[0]!))).toEqual(manifestBytes)
        }
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        try {
          if (objectsAliasTopology !== undefined) {
            const removalError = await store.remove(owner.linked, { retention }).then(
              () => null,
              (error: unknown) => error,
            )
            if (removalError === null) {
              throw new Error(
                `owner removal succeeded despite volatile objects-link alias: ${JSON.stringify(objectsAliasTopology)}`,
              )
            }
            expect(removalError).toBeInstanceOf(Error)
            expect((removalError as Error).message).toContain(proofs[0]!.retained!)
          } else {
            await expect(store.remove(owner.linked, { retention })).rejects.toThrow(proofs[0]!.retained!)
          }
        } finally {
          stderr.mockRestore()
        }
        expect(existsSync(owner.linked)).toBe(true)
        expect(existsSync(canonical)).toBe(true)
        const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
        expect(
          readdirSync(join(common, "git-super-retained-borrowers")).filter((name) => name.endsWith(".json")),
        ).toHaveLength(1)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  // @failure Unprovable retained alternate custody deletes a lender, or unrelated dangling history blocks it (#26497).
  // @level l1
  // @consumer worktree remove retained-copy custody
  // Existing symlink tests cannot witness the regular-file closure and pointer-drop union.
  it("preserves unprovable retained alternate custody and releases only the independent union", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-alternate-proof-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      const unrelated = await addAlphaWorktree(store, root, "unrelated")
      await writeFile(join(borrower.objects, "info/alternates"), owner.objects + "\n")
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report: async (proof: WorktreeRemovalProof) => {
          await historicalRetainedBorrower(proof, fixture.product)
          proofs.push(proof)
        },
      }
      await store.remove(borrower.linked, { retention })
      const proof = proofs[0]!
      const alternate = join(proof.retained!, "packages/alpha/objects/info/alternates")
      const manifestBytes = await readFile(retainedManifestOf(proof))
      const alternateBytes = await readFile(alternate)
      const legacyProof = JSON.parse(manifestBytes.toString()) as Record<string, unknown>
      delete legacyProof.entries
      delete legacyProof.externalObjectStores
      await writeFile(retainedManifestOf(proof), JSON.stringify(legacyProof) + "\n")
      const legacyBytes = await readFile(retainedManifestOf(proof))
      const commonForLegacy = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const pointerRoot = join(commonForLegacy, "git-super-retained-borrowers")
      const pointerPath = join(
        pointerRoot,
        readdirSync(pointerRoot).find((name) => name.endsWith(".json"))!,
      )
      const pointerBytes = await readFile(pointerPath)
      await writeFile(alternate, join(commonForLegacy, "modules/packages/alpha/objects") + "\n")
      // Unknown legacy proof fields plus a currently independent graph must preserve custody while unrelated cleanup proceeds.
      const legacyCleanupStderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
      try {
        await store.remove(unrelated.linked, { retention })
      } finally {
        legacyCleanupStderr.mockRestore()
      }
      expect(existsSync(pointerPath)).toBe(true)
      expect(await readFile(pointerPath)).toEqual(pointerBytes)
      expect(await readFile(retainedManifestOf(proof))).toEqual(legacyBytes)
      await writeFile(retainedManifestOf(proof), manifestBytes)
      await writeFile(alternate, alternateBytes)
      await rm(retainedManifestOf(proof))
      await expect(store.remove(owner.linked, { retention })).rejects.toThrow(proof.retained!)
      expect(existsSync(owner.objects)).toBe(true)
      await writeFile(
        retainedManifestOf(proof),
        JSON.stringify({
          ...(JSON.parse(manifestBytes.toString()) as Record<string, unknown>),
          externalObjectStores: [{ path: "packages/alpha/objects", target: 42 }],
        }),
      )
      await expect(store.remove(owner.linked, { retention })).rejects.toThrow("invalid retained objects dependency")
      expect(existsSync(owner.objects)).toBe(true)
      await writeFile(retainedManifestOf(proof), manifestBytes)
      const originalProof = JSON.parse(manifestBytes.toString()) as Record<string, unknown>
      await writeFile(alternate, join(commonForLegacy, "modules/packages/alpha/objects") + "\n")
      const retainedChildren = readdirSync(retention.root).sort()
      for (const partial of [{ externalObjectStores: [] }, { entries: {} }]) {
        const asymmetric = { ...originalProof, ...partial }
        if (!("entries" in partial)) delete asymmetric.entries
        if (!("externalObjectStores" in partial)) delete asymmetric.externalObjectStores
        await writeFile(retainedManifestOf(proof), JSON.stringify(asymmetric) + "\n")
        await expect(store.remove(owner.linked, { retention })).rejects.toThrow("invalid retained dependency manifest")
        expect(existsSync(owner.objects)).toBe(true)
        expect(await readFile(pointerPath)).toEqual(pointerBytes)
        expect(readdirSync(retention.root).sort()).toEqual(retainedChildren)
      }
      await writeFile(retainedManifestOf(proof), manifestBytes)
      await writeFile(alternate, alternateBytes)
      const realRead = vi.mocked(readFileSync).getMockImplementation()!
      vi.mocked(readFileSync).mockImplementation((...args: Parameters<typeof readFileSync>) => {
        if (String(args[0]) === alternate) {
          throw Object.assign(new Error("fixture unreadable alternates"), { code: "EACCES" })
        }
        return realRead(...args)
      })
      try {
        await expect(store.remove(owner.linked, { retention })).rejects.toThrow("alternates")
        expect(existsSync(owner.objects)).toBe(true)
      } finally {
        vi.mocked(readFileSync).mockImplementation(realRead)
      }
      const unknown = join(root, "unknown/objects")
      await mkdir(join(unknown, "info"), { recursive: true })
      await writeFile(alternate, unknown + "\n")
      await expect(store.remove(owner.linked, { retention })).rejects.toThrow("unknown")
      expect(existsSync(owner.objects)).toBe(true)
      const dangling = join(root, "gone/objects")
      await writeFile(alternate, dangling + "\n" + owner.objects + "\n")
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
      try {
        await expect(store.remove(owner.linked, { retention })).rejects.toThrow(proof.retained!)
        expect(existsSync(owner.objects)).toBe(true)
        const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
        await writeFile(alternate, dangling + "\n" + join(common, "modules/packages/alpha/objects") + "\n")
        stderr.mockClear()
        await store.remove(owner.linked, { retention })
        expect(existsSync(owner.linked)).toBe(false)
        const diagnostics = stderr.mock.calls.map(([line]) => String(line)).filter((line) => line.includes("dangling"))
        expect(diagnostics).toHaveLength(1)
        expect(diagnostics[0]).toContain(dangling)
        expect(
          readdirSync(join(common, "git-super-retained-borrowers")).filter((name) => name.endsWith(".json")),
        ).toEqual([])
      } finally {
        stderr.mockRestore()
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  }, 30_000)

  // @failure An empty or durable-only alternates file spuriously registers a fresh copy as a linked borrower (#26497).
  // @level l1
  // @consumer worktree remove retention registration
  // The linked and refusal cases cannot prove that independent copies publish no borrower pointer.
  it.each(["empty", "durable-only"] as const)("does not register a fresh %s alternate copy", async (shape) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-independent-copy-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const source = await addAlphaWorktree(store, root, "source")
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const declaration = shape === "empty" ? "" : join(common, "modules/packages/alpha/objects") + "\n"
      await writeFile(join(source.objects, "info/alternates"), declaration)
      const proofs: WorktreeRemovalProof[] = []
      await store.remove(source.linked, {
        retention: { root: retainRoot(root), report: (proof) => proofs.push(proof) },
      })
      expect(existsSync(source.linked)).toBe(false)
      expect(proofs).toHaveLength(1)
      expect(await readFile(join(proofs[0]!.retained!, "packages/alpha/objects/info/alternates"), "utf8")).toBe(
        declaration,
      )
      expect(registrySnapshot(join(common, "git-super-retained-borrowers"))).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // @failure Fresh retention registers a dependency that native deletion destroys in the same command (#26497).
  // @level l1
  // @consumer worktree remove retention transaction
  // The fresh retained copy's own alternate can resolve into the deletion set before any pointer exists.
  it.each(["self-path", "volatile-alias"] as const)(
    "normalizes a self alternate and preserves an unsafe durable alias; path=%s",
    async (shape) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-self-borrow-"))
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const source = await addAlphaWorktree(store, root, "source")
        const liveBorrower = await addAlphaWorktree(store, root, "live-borrower")
        const retainedRoot = retainRoot(root)
        let declared = source.objects
        if (shape === "volatile-alias") {
          const commonPath = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
          const durable = join(commonPath, "modules/packages/alpha/objects")
          await rm(source.objects, { recursive: true, force: true })
          await symlink(durable, source.objects, "dir")
          declared = source.objects
          expect(realpathSync(declared)).toBe(durable)
        }
        const alternate = join(source.objects, "info/alternates")
        await writeFile(alternate, declared + "\n")
        const alternateBefore = await readFile(alternate)
        const liveBorrowerAlternate = join(liveBorrower.objects, "info/alternates")
        await writeFile(liveBorrowerAlternate, declared + "\n")
        const liveBorrowerAlternateBefore = await readFile(liveBorrowerAlternate)
        await mkdir(retainedRoot, { recursive: true })
        const retainedRootBefore = readdirSync(retainedRoot).sort()
        const proofs: WorktreeRemovalProof[] = []
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        try {
          const removal = store.remove(source.linked, {
            retention: { root: retainedRoot, report: (proof) => proofs.push(proof) },
          })
          if (shape === "self-path") await removal
          else await expect(removal).rejects.toThrow("retained")
        } finally {
          stderr.mockRestore()
        }
        if (shape === "self-path") {
          expect(existsSync(source.linked)).toBe(false)
          expect(proofs).toHaveLength(1)
          const copied = join(proofs[0]!.retained!, "packages/alpha")
          expect(git(root, ["--git-dir", copied, "--work-tree", root, "fsck", "--full"])).not.toContain("missing")
          expect(existsSync(liveBorrower.linked)).toBe(true)
          expect(git(join(liveBorrower.linked, "packages/alpha"), ["fsck", "--full"])).not.toContain("missing")
          return
        }
        expect(existsSync(source.linked)).toBe(true)
        expect(existsSync(source.objects)).toBe(true)
        expect(await readFile(alternate)).toEqual(alternateBefore)
        expect(existsSync(liveBorrower.linked)).toBe(true)
        expect(await readFile(liveBorrowerAlternate)).toEqual(liveBorrowerAlternateBefore)
        expect(proofs).toEqual([])
        expect(readdirSync(retainedRoot).sort()).toEqual(retainedRootBefore)
        const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
        expect(registrySnapshot(join(common, "git-super-retained-borrowers"))).toEqual([])
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  // @failure A reporting crash loses the source or leaves the retained copy dependent on a removable owner (#26497).
  // @level l1
  // @consumer worktree remove retention crash boundary
  // Successful removal tests do not exercise interruption after the final proof and before native deletion.
  it("preserves the canonical retained copy and source across a reporting crash", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-retained-alternate-crash-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      await writeFile(join(borrower.objects, "info/alternates"), owner.objects + "\n")
      let retained: string | null = null
      await expect(
        store.remove(borrower.linked, {
          retention: {
            root: retainRoot(root),
            report: (proof) => {
              retained = proof.retained
              throw new Error("fixture report crash")
            },
          },
        }),
      ).rejects.toThrow("fixture report crash")
      expect(existsSync(borrower.linked)).toBe(true)
      expect(retained).not.toBeNull()
      await store.remove(owner.linked, { retention: { root: retainRoot(root), report: () => {} } })
      expect(existsSync(owner.objects)).toBe(false)
      const copied = join(retained!, "packages/alpha")
      expect(git(root, ["--git-dir", copied, "--work-tree", root, "fsck", "--full"])).not.toContain("missing")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure A store owner is removed while a retained copy still points at it, or a stale dependency never releases it (26270).
   * @level l1
   * @consumer git-super retained object-store custody
   * @testonly none
   */
  // AC: live and retained objects links protect an owner; unknown registry data refuses, gone/repointed copies release it loudly.
  // Alternates rehoming cannot see live objects symlinks or retained copies.
  it.each(["gone", "repointed"] as const)(
    "protects an objects owner until its retained borrower is resolved; resolution=%s",
    async (resolution) => {
      const root = await createOwnedTmpRoot("git-super-retained-object-custody-")
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const owner = await addAlphaWorktree(store, root, "owner")
        const borrower = await addAlphaWorktree(store, root, "borrower")
        await linkObjects(borrower.moduleDir, owner.objects)
        const targetBefore = objectStoreSnapshot(owner.objects)
        const proofs: WorktreeRemovalProof[] = []
        const retention = {
          root: retainRoot(root),
          report: async (proof: WorktreeRemovalProof) => {
            await historicalRetainedBorrower(proof, fixture.product)
            proofs.push(proof)
          },
        }
        await expect(store.remove(owner.linked, { retention })).rejects.toThrow(borrower.linked)
        expect(existsSync(owner.linked)).toBe(true)
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(owner.linked)
        expect(git(join(borrower.linked, "packages/alpha"), ["rev-parse", "HEAD"]).trim()).toBe(fixture.alphaBase)
        expect(git(join(borrower.linked, "packages/alpha"), ["show", ":alpha.ts"])).toBe("export const alpha = 1\n")
        expect(objectStoreSnapshot(owner.objects)).toEqual(targetBefore)
        // An unresolvable live dependency must refuse by name instead of looking independent.
        await linkObjects(borrower.moduleDir, join(fixture.product, ".git/missing-objects"))
        const unknownLive = await store.remove(owner.linked, { retention }).then(
          () => undefined,
          (error: unknown) => error,
        )
        expect(unknownLive).toBeInstanceOf(Error)
        expect((unknownLive as Error).message).toContain(borrower.linked)
        expect((unknownLive as Error).message).toContain(borrower.objects)
        expect(existsSync(owner.linked)).toBe(true)
        await linkObjects(borrower.moduleDir, owner.objects)
        await store.remove(borrower.linked, { retention })
        const proof = proofs[0]!
        await expect(store.remove(owner.linked, { retention })).rejects.toThrow(proof.retained!)
        expect(existsSync(owner.linked)).toBe(true)
        expect(objectStoreSnapshot(owner.objects)).toEqual(targetBefore)
        const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
        const registry = join(common, "git-super-retained-borrowers")
        const entry = join(registry, readdirSync(registry)[0]!)
        if (resolution === "gone") {
          const registered = await readFile(entry)
          await writeFile(entry, "unknown registry bytes\n")
          await expect(store.remove(owner.linked, { retention })).rejects.toThrow(entry)
          expect(existsSync(owner.linked)).toBe(true)
          await writeFile(entry, registered)
          await rm(dirname(retainedManifestOf(proof)), { recursive: true, force: true })
        } else {
          const replacement = join(common, "modules/packages/alpha/objects")
          await rm(join(proof.retained!, "packages/alpha/objects"))
          await symlink(replacement, join(proof.retained!, "packages/alpha/objects"), "dir")
        }
        const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
        try {
          await store.remove(owner.linked, { retention })
          expect(stderr.mock.calls.map(([line]) => String(line)).join("")).toContain(proof.retained!)
        } finally {
          stderr.mockRestore()
        }
        expect(existsSync(owner.linked)).toBe(false)
        expect(existsSync(entry)).toBe(false)
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).not.toContain(owner.linked)
      } finally {
        await releaseOwnedTmpRoot(root)
      }
    },
  )

  /**
   * @failure inspectRemoval unlinks retained-borrower registry entries that a later remove still needs (28218).
   * @level l1
   * @consumer git-super inspectRemoval callers (tent/yrd census)
   * @testonly none
   */
  // AC: inspect is a snapshot; a gone retained copy still leaves the registry bytes unchanged.
  // remove() is the only writer that may drop stale registry rows.
  it("leaves the retained-borrower registry unchanged when inspecting a gone retained copy", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-inspect-retained-registry-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      await linkObjects(borrower.moduleDir, owner.objects)
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report: async (proof: WorktreeRemovalProof) => {
          await historicalRetainedBorrower(proof, fixture.product)
          proofs.push(proof)
        },
      }
      await store.remove(borrower.linked, { retention })
      const retained = proofs[0]?.retained
      if (typeof retained !== "string") throw new Error("retention omitted the retained copy")
      await rm(retained, { recursive: true, force: true })
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const registry = join(common, "git-super-retained-borrowers")
      const before = registrySnapshot(registry)
      expect(before.length).toBeGreaterThan(0)
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
      try {
        await store.inspectRemoval(owner.linked)
      } finally {
        stderr.mockRestore()
      }
      expect(registrySnapshot(registry)).toEqual(before)
      expect(existsSync(owner.linked)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Repointing a retained objects link to another linked owner drops its custody record and permits that owner's deletion (26270).
   * @level l1
   * @consumer git-super retained object-store custody
   * @testonly none
   */
  // AC: custody follows the actual retained link between linked owners, even after the original owner is removed.
  // Gone/primary-target stale rows cannot detect a dependency transferred to a second removable store.
  it("keeps retained objects custody after repointing to another linked owner", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-repointed-object-custody-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const nextOwner = await addAlphaWorktree(store, root, "next-owner")
      const borrower = await addAlphaWorktree(store, root, "borrower")
      await linkObjects(borrower.moduleDir, owner.objects)
      const nextTargetBefore = objectStoreSnapshot(nextOwner.objects)
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report: async (proof: WorktreeRemovalProof) => {
          await historicalRetainedBorrower(proof, fixture.product)
          proofs.push(proof)
        },
      }
      await store.remove(borrower.linked, { retention })
      const proof = proofs[0]!
      const retained = join(proof.retained!, "packages/alpha")
      await rm(join(retained, "objects"))
      await symlink(nextOwner.objects, join(retained, "objects"), "dir")
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const registry = join(common, "git-super-retained-borrowers")
      const entry = join(registry, readdirSync(registry)[0]!)
      await store.remove(owner.linked, { retention })
      expect(existsSync(owner.linked)).toBe(false)
      expect(existsSync(entry)).toBe(true)
      expect(JSON.parse(await readFile(entry, "utf8"))).toMatchObject({
        retained: proof.retained,
        manifest: retainedManifestOf(proof),
      })
      await expect(store.remove(nextOwner.linked, { retention })).rejects.toThrow(proof.retained!)
      expect(existsSync(nextOwner.linked)).toBe(true)
      expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(nextOwner.linked)
      expect(await readlink(join(retained, "objects"))).toBe(nextOwner.objects)
      expect(git(root, ["--git-dir", retained, "--work-tree", root, "rev-parse", "HEAD"]).trim()).toBe(
        fixture.alphaBase,
      )
      expect(git(root, ["--git-dir", retained, "--work-tree", root, "show", ":alpha.ts"])).toBe(
        "export const alpha = 1\n",
      )
      expect(objectStoreSnapshot(nextOwner.objects)).toEqual(nextTargetBefore)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Concurrent retained removals overwrite dependency registrations and permit their shared owner's deletion (26270).
   * @level l1
   * @consumer git-super retained object-store custody
   * @testonly none
   */
  // AC: both concurrent retains remain registered and both block owner removal; existing lock tests have no custody records.
  it("keeps both concurrent retained objects borrowers registered", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-concurrent-object-custody-"))
    try {
      const fixture = createProductFixture(root)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const owner = await addAlphaWorktree(store, root, "owner")
      const borrowers = [
        await addAlphaWorktree(store, root, "borrower-a"),
        await addAlphaWorktree(store, root, "borrower-b"),
      ]
      for (const borrower of borrowers) await linkObjects(borrower.moduleDir, owner.objects)
      const proofs: WorktreeRemovalProof[] = []
      const retention = {
        root: retainRoot(root),
        report: async (proof: WorktreeRemovalProof) => {
          await historicalRetainedBorrower(proof, fixture.product)
          proofs.push(proof)
        },
      }
      await Promise.all(borrowers.map((borrower) => store.remove(borrower.linked, { retention })))
      expect(proofs).toHaveLength(2)
      const common = git(fixture.product, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim()
      const registry = join(common, "git-super-retained-borrowers")
      const entries = readdirSync(registry).map(
        (name) => JSON.parse(readFileSync(join(registry, name), "utf8")) as { retained: string },
      )
      expect(entries.map((entry) => entry.retained).sort()).toEqual(proofs.map((proof) => proof.retained).sort())
      for (const proof of proofs) {
        const retained = join(proof.retained!, "packages/alpha")
        expect(await readlink(join(retained, "objects"))).toBe(owner.objects)
        expect(git(root, ["--git-dir", retained, "--work-tree", root, "rev-parse", "HEAD"]).trim()).toBe(
          fixture.alphaBase,
        )
        expect(git(root, ["--git-dir", retained, "--work-tree", root, "show", ":alpha.ts"])).toBe(
          "export const alpha = 1\n",
        )
      }
      const failure = await store.remove(owner.linked, { retention }).then(
        () => undefined,
        (error: unknown) => error,
      )
      expect(failure).toBeInstanceOf(Error)
      const first = proofs.find((proof) => (failure as Error).message.includes(proof.retained!))
      expect(first, "owner refusal names one of the two registered retained copies").toBeDefined()
      const remaining = proofs.find((proof) => proof !== first)!
      await rm(dirname(retainedManifestOf(first!)), { recursive: true, force: true })
      const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
      try {
        await expect(store.remove(owner.linked, { retention })).rejects.toThrow(remaining.retained!)
      } finally {
        stderr.mockRestore()
      }
      expect(existsSync(owner.linked)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Retained removal treats uncertain child checkouts as clean and deletes their checkout or adjacent root payload (26270).
   * @level l1
   * @consumer git-super worktree remove --retain
   * @testonly none
   */
  // AC: the removal caller must reject symlink checkouts and dangling child metadata, with or without root dirt.
  // Status-only unknown-state tests do not prove that the destructive caller observes the uncertainty.
  it.each(["symlink-checkout", "dangling-gitdir"] as const)(
    "preserves an uncertain child during retained removal; shape=%s",
    async (shape) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-uncertain-retain-"))
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const linked = await addAlphaWorktree(store, root, "linked")
        const child = join(linked.linked, "packages/alpha")
        const targetBefore = objectStoreSnapshot(fixture.alpha)
        if (shape === "symlink-checkout") {
          await rm(child, { recursive: true, force: true })
          await symlink(fixture.alpha, child, "dir")
        } else {
          await writeFile(join(child, ".git"), `gitdir: ${join(root, "missing-alpha-gitdir")}\n`)
        }
        const retention = { root: retainRoot(root), report: () => {} }
        // Clean-root refusal prevents root dirt from masking a missing uncertainty guard.
        await expect(store.remove(linked.linked, { retention })).rejects.toThrow(child)
        expect(existsSync(linked.linked)).toBe(true)
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(linked.linked)
        await writeFile(join(linked.linked, "rootkeep.txt"), "keep root payload\n")
        await expect(store.remove(linked.linked, { retention })).rejects.toThrow(child)
        expect(await readFile(join(linked.linked, "rootkeep.txt"), "utf8")).toBe("keep root payload\n")
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(linked.linked)
        expect(objectStoreSnapshot(fixture.alpha)).toEqual(targetBefore)
        if (shape === "symlink-checkout") expect(await readlink(child)).toBe(fixture.alpha)
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  /**
   * @failure Empty submodules are mistaken for the parent repo, blocking safe removal; hidden files or staged pins must not be discarded (26264).
   * @level l1
   * @consumer git-super status and worktree removal
   * @testonly none
   * @timeout Why 30 s and not vitest's 5 s default: this case creates three real repositories with submodules, runs the
   *          CLI six times and performs four retained removals through the filesystem. Measured 2026-11-29 on the dev
   *          host (warm: 2.1 s; three cold runs: 3.4 s, 4.0 s, 4.2 s of test body, 5.7 s wall), so a loaded 2-vCPU CI
   *          runner crosses 5 s and the run fails as "Test timed out" (beorn/git-super CI run 46309892396). 30 s is the
   *          same bound the sibling worktree-add fixture uses.
   */
  it("reports never-checked-out submodules and removes only clean worktrees", { timeout: 30_000 }, async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-uninitialized-"))
    try {
      const fixture = createProductFixture(root)
      const alias = join(root, "aliased-product")
      await symlink(fixture.product, alias, "dir")
      // The shared guard must accept a checkout below a symlinked parent.
      expect(await discoverRepository(createLocalGitProcess(), join(alias, "packages/alpha"), "test", true)).toBe(
        join(fixture.product, "packages/alpha"),
      )
      const store = createLocalGitWorktreeStore({ repo: fixture.product })
      const linked = join(root, "clean")
      await store.add({ kind: "detached", path: linked, ref: "HEAD" })
      // Native add leaves gitlinks as empty directories. Never initialize them.
      expect(git(linked, ["submodule", "status"])).toContain(`-${fixture.alphaBase} packages/alpha`)
      const out = {
        output: "",
        write(value: string) {
          this.output += value
        },
      }
      const err = {
        output: "",
        write(value: string) {
          this.output += value
        },
      }
      expect(await runCli(["--repo", linked, "--json", "status"], out, err), err.output).toBe(0)
      expect(JSON.parse(out.output)).toMatchObject({
        records: [],
        uninitializedSubmodules: ["packages/alpha", "vendor/beta"],
        consultedRepositories: [{ path: ".", root: linked }],
      })
      out.output = ""
      err.output = ""
      expect(await runCli(["--repo", linked, "status"], out, err)).toBe(0)
      expect(out.output).toBe("")
      expect(err.output).toContain("packages/alpha: not checked out")
      expect(err.output).toContain("vendor/beta: not checked out")
      await store.remove(linked, { retention: { root: retainRoot(root), report: () => {} } })
      expect(existsSync(linked)).toBe(false)
      expect(git(fixture.product, ["worktree", "list", "--porcelain"])).not.toContain(linked)

      for (const dirt of ["root", "staged-pin", "uninitialized-payload"]) {
        const dirty = join(root, dirt)
        await store.add({ kind: "detached", path: dirty, ref: "HEAD" })
        if (dirt === "root") await writeFile(join(dirty, "untracked.txt"), "keep me\n")
        else if (dirt === "staged-pin") {
          git(dirty, ["update-index", "--cacheinfo", `160000,${fixture.betaBase},packages/alpha`])
          out.output = ""
          err.output = ""
          expect(await runCli(["--repo", dirty, "--json", "status"], out, err), err.output).toBe(0)
          expect(JSON.parse(out.output)).toMatchObject({
            records: ["M  packages/alpha"],
            uninitializedSubmodules: ["packages/alpha", "vendor/beta"],
          })
        } else {
          // Git can hide ignored files in an uninitialized gitlink directory.
          await writeFile(join(dirty, "packages/alpha", ".gitignore"), "*\n")
          await writeFile(join(dirty, "packages/alpha", "private.txt"), "keep me\n")
        }
        await expect(
          store.remove(dirty, {
            retention: { root: retainRoot(root), report: () => {} },
          }),
          dirt,
        ).rejects.toThrow(/dirty|not empty/u)
        expect(existsSync(dirty)).toBe(true)
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(dirty)
        if (dirt === "uninitialized-payload") {
          expect(await readFile(join(dirty, "packages/alpha", "private.txt"), "utf8")).toBe("keep me\n")
        }
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Tree materialization gives up after 30 s while a queue merge still holds the shared writer lock (25274).
   * @level l1
   * @consumer Yrd post-merge tree materialization
   */
  it("resolves a writer-lock wait of four minutes by default: under yrd's five-minute per-call cap with room for the add", () => {
    // The inequality against yrd's constant is pinned by the host's test; this is the value it relies on.
    expect(DEFAULT_MUTATION_LOCK_WAIT_MS).toBe(4 * 60_000)
  })

  it("waits for a merge holding the writer lock before adding a worktree, using the shared default wait", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-worktree-writer-wait-"))
    const repo = join(root, "owner")
    const linked = join(root, "linked")
    git(root, ["init", "-q", "-b", "main", repo])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    await writeFile(join(repo, "seed.txt"), "seed\n")
    git(repo, ["add", "seed.txt"])
    git(repo, ["commit", "-q", "-m", "seed"])

    const held = await acquireExclusive(
      join(repo, ".git", "yrd-worktree-mutations"),
      { timeoutMs: 0 },
      "git super merge",
    )
    // The lock remains real; advance only the reporter's clock past 30 seconds.
    // The old assertion saw its first line but missed a silent long wait (25274 slice 2).
    const release = Bun.sleep(1_500).then(() => held.release())
    const reports: string[] = []
    let operation: Promise<void> | undefined
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] })
    try {
      const store = createLocalGitWorktreeStore({
        repo,
        report: (line: string) => reports.push(line),
      })
      operation = store.add({ kind: "detached", path: linked, ref: "HEAD" })
      for (let poll = 0; poll < 100 && reports.length === 0; poll += 1) await Bun.sleep(10)
      expect(reports).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(31_000)
      expect(reports.length).toBeGreaterThanOrEqual(4)
      await operation
      expect(existsSync(linked)).toBe(true)
      for (const line of reports) {
        expect(line).toMatch(
          /^git-super worktree: waiting for writer lock held by live holder: locks: writer\.lock \d+\(self\) FLOCK WRITE 0-EOF; recorded note, not authority: git super merge \(pid:\d+, age \d+ms\)\n$/u,
        )
      }
    } finally {
      try {
        await release
        if (operation !== undefined) await Promise.allSettled([operation])
      } finally {
        vi.useRealTimers()
        await rm(root, { recursive: true, force: true })
      }
    }
  }, 30_000)

  // The supplied port must own status too: a transport fault is not an empty or unborn checkout.
  it.each(["refusal", "timeout"] as const)("refuses a mid-status supplied-port %s before removal", async (kind) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-status-port-"))
    const repo = join(root, "repo")
    const linked = join(root, "linked")
    createRepository(repo, "root.txt", "root\n")
    const native = createLocalGitProcess()
    let reachedStatus = false
    const store = createGitWorktreeStore({
      repo,
      gitProcess: {
        async run(request) {
          if (request.args.includes("--porcelain=v1")) {
            reachedStatus = true
            if (kind === "refusal") throw new Error("supplied status port refused")
            return { code: 0, stdout: "", stderr: "", timedOut: true }
          }
          return native.run(request)
        },
      },
    })
    try {
      await store.add({ kind: "detached", path: linked, ref: "HEAD" })
      await expect(store.remove(linked)).rejects.toThrow(
        kind === "refusal" ? /supplied status port refused/u : /timed out/u,
      )
      expect(reachedStatus).toBe(true)
      expect(existsSync(join(linked, "root.txt"))).toBe(true)
      expect(git(repo, ["worktree", "list", "--porcelain"])).toContain(`worktree ${linked}`)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("uses the canonical GitProcess request internally", async () => {
    const repo = await mkdtemp(join(tmpdir(), "git-super-process-port-"))
    const requests: GitProcessRequest[] = []
    const store = createGitWorktreeStore({
      repo,
      gitProcess: {
        async run(request) {
          requests.push(request)
          if (request.args.includes("extensions.worktreeConfig")) {
            return { code: 1, stdout: "", stderr: "", timedOut: false }
          }
          return { code: 0, stdout: `${join(repo, ".git")}\n`, stderr: "", timedOut: false }
        },
      },
    })

    try {
      await store.ready()
      expect(requests.map(({ repo: requestRepo, args }) => ({ repo: requestRepo, args }))).toEqual([
        { repo, args: ["config", "--local", "--get", "--type=bool", "extensions.worktreeConfig"] },
        { repo, args: ["rev-parse", "--path-format=absolute", "--git-common-dir"] },
      ])
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it("checks the heal guards before locking and still takes the lock when repair is required", async () => {
    const repo = await mkdtemp(join(tmpdir(), "git-super-config-heal-lock-"))
    const commonDir = join(repo, ".git")
    const lockDirectory = join(commonDir, "yrd-worktree-mutations")
    const requests: GitProcessRequest[] = []
    const held = await acquireExclusive(lockDirectory, { timeoutMs: 0 }, "outer mutation")
    const store = createGitWorktreeStore({
      repo,
      timeouts: { mutationLock: 0 },
      gitProcess: {
        async run(request) {
          requests.push(request)
          if (request.args.includes("extensions.worktreeConfig") || request.args.includes("core.bare")) {
            return { code: 0, stdout: "true\n", stderr: "", timedOut: false }
          }
          return { code: 0, stdout: `${commonDir}\n`, stderr: "", timedOut: false }
        },
      },
    })

    const stderr = vi.spyOn(process.stderr, "write")
    try {
      await expect(store.ready()).rejects.toThrow(
        /timeout=0ms; live holder: .*?; recorded note, not authority: holder=outer mutation.*operation=worktree configuration repair/iu,
      )
      expect(stderr).not.toHaveBeenCalled()
      expect(requests.map(({ args }) => args)).toEqual([
        ["config", "--local", "--get", "--type=bool", "extensions.worktreeConfig"],
        ["config", "--local", "--get", "--type=bool", "core.bare"],
        ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      ])
    } finally {
      stderr.mockRestore()
      held.release()
      await rm(repo, { recursive: true, force: true })
    }
  })

  it("refuses to build without the one injected Git capability", () => {
    // A JavaScript caller can still omit it, so this run-time refusal stays.
    // What is GONE is the companion assertion that TWO capabilities are
    // rejected: the options type now carries exactly one capability field, so
    // "two were supplied" is unrepresentable rather than merely detected.
    expect(() => createGitWorktreeStore({ repo: "/repo" } as unknown as GitWorktreeStoreOptions)).toThrow(
      /requires one injected GitProcess/iu,
    )
  })

  it("lets pool policy reset a slot branch at an explicit base", async () => {
    const repo = await mkdtemp(join(tmpdir(), "git-super-reset-branch-"))
    const calls: Array<{ repo: string; args: readonly string[] }> = []
    const store = createGitWorktreeStore({
      repo,
      gitProcess: {
        run: async (request) => {
          calls.push({ repo: request.repo, args: request.args })
          if (request.args[0] === "rev-parse") return { code: 0, stdout: `${join(repo, ".git")}\n`, stderr: "" }
          return { code: 0, stdout: "", stderr: "" }
        },
      },
    })

    try {
      const path = join(repo, ".worktrees/repo-wt5")
      await store.add({
        kind: "reset-branch",
        path,
        branch: "wt5",
        ref: "refs/remotes/origin/main",
        hooks: "quarantine",
      })

      expect(calls.at(-1)).toEqual({
        repo,
        args: ["-c", "core.hooksPath=/dev/null", "worktree", "add", "-B", "wt5", path, "refs/remotes/origin/main"],
      })
    } finally {
      await rm(repo, { recursive: true, force: true })
    }
  })

  it("adds and fully removes a real linked worktree through the local adapter", async () => {
    const root = await mkdtemp(join(tmpdir(), "git super worktree "))
    const repo = join(root, "owner")
    const linked = join(root, "linked worktree")
    git(root, ["init", "-q", "-b", "main", repo])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    await writeFile(join(repo, "seed.txt"), "seed\n")
    git(repo, ["add", "seed.txt"])
    git(repo, ["commit", "-q", "-m", "seed"])

    try {
      const store = createLocalGitWorktreeStore({ repo })
      await store.add({ kind: "detached", path: linked, ref: "HEAD" })
      expect(existsSync(linked)).toBe(true)
      await store.lock(linked, "test locked cleanup")

      expect(runLocalGitWorktreeMutationSync({ kind: "remove", repo, path: linked, unlock: true }).exitCode).toBe(0)
      expect(existsSync(linked)).toBe(false)
      expect(git(repo, ["worktree", "list", "--porcelain"])).not.toContain(linked)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Automatic removal can rehome a loan introduced after caller inspection.
   * @level l1
   * @consumer Yrd automatic environment cleanup; manual removal retains its rehome policy.
   */
  it.each([{ noRehome: false }, { noRehome: true }])(
    "removes or keeps a lender with borrower alternates (noRehome=$noRehome)",
    async ({ noRehome }) => {
      const root = await mkdtemp(join(tmpdir(), "git-super-rehome-"))
      const subRemote = join(root, "sub-remote.git")
      const repo = join(root, "owner")
      const lender = join(root, "lender")
      const borrower = join(root, "borrower")
      const retainedDir = retainRoot(root)

      git(root, ["init", "-q", "--bare", "-b", "main", subRemote])
      const subWork = join(root, "sub-work")
      git(root, ["clone", "-q", subRemote, subWork])
      git(subWork, ["config", "user.email", "test@example.com"])
      git(subWork, ["config", "user.name", "Test"])
      await writeFile(join(subWork, "sub.txt"), "sub content\n")
      git(subWork, ["add", "sub.txt"])
      git(subWork, ["commit", "-q", "-m", "init sub"])
      git(subWork, ["push", "-q", "origin", "main"])

      git(root, ["init", "-q", "-b", "main", repo])
      git(repo, ["config", "user.email", "test@example.com"])
      git(repo, ["config", "user.name", "Test"])
      await writeFile(join(repo, "root.txt"), "root\n")
      git(repo, ["add", "root.txt"])
      git(repo, ["commit", "-q", "-m", "init root"])
      git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subRemote, "vendor/sub"])
      git(repo, ["commit", "-q", "-m", "add submodule"])

      try {
        const store = createLocalGitWorktreeStore({ repo })
        await store.add({ kind: "detached", path: lender, ref: "HEAD" })
        await store.materializeSubmodules(lender)

        await store.add({ kind: "detached", path: borrower, ref: "HEAD" })
        const borrowerSub = join(borrower, "vendor/sub")
        const lenderSubAdmin = join(repo, ".git", "worktrees", "lender", "modules", "vendor/sub")
        const borrowerSubAdmin = join(repo, ".git", "worktrees", "borrower", "modules", "vendor/sub")
        const durableSubObjects = join(repo, ".git", "modules", "vendor/sub", "objects")
        const lenderSubObjects = join(lenderSubAdmin, "objects")

        await store.materializeSubmodules(borrower)
        const altFile = join(borrowerSubAdmin, "objects", "info", "alternates")
        // Caller inspection is earlier than the removal owner's final admission.
        expect(await readFile(altFile, "utf8")).not.toContain(lenderSubObjects)
        const loan = `${lenderSubObjects}\n${durableSubObjects}\n`
        await writeFile(altFile, loan, "utf8")

        if (noRehome) {
          let stdout = ""
          let stderr = ""
          const exit = await runCli(
            ["--repo", repo, "--json", "worktree", "remove", lender, "--retain", retainedDir, "--no-rehome"],
            {
              write: (text) => {
                stdout += text
              },
            },
            {
              write: (text) => {
                stderr += text
              },
            },
          )
          expect(exit).toBe(0)
          expect(stderr).toBe("")
          const result = JSON.parse(stdout)
          expect(result).toMatchObject({ state: "unchanged", reason: "borrowed", borrowers: [borrower] })
          expect(existsSync(lender)).toBe(true)
          expect(await readFile(altFile, "utf8")).toBe(loan)
          expect(retainedEntries(retainedDir)).toEqual([])
          return
        }

        await store.remove(lender, {
          retention: {
            root: retainedDir,
            report: () => {},
          },
        })
        expect(existsSync(lender)).toBe(false)

        const altContent = await readFile(altFile, "utf8")
        expect(altContent).not.toContain(lenderSubObjects)
        expect(altContent).toContain(durableSubObjects)

        const fsck = spawnSync("git", ["-C", borrowerSub, "fsck", "--full"], { encoding: "utf8" })
        expect(fsck.status).toBe(0)
        expect(fsck.stderr).toBe("")
      } finally {
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("dissociates borrower with repack -a -d when lender is packed with a unique commit (25908 cure)", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-repack-"))
    const subRemote = join(root, "sub-remote.git")
    const repo = join(root, "owner")
    const lender = join(root, "lender")
    const borrower = join(root, "borrower")
    const retainedDir = retainRoot(root)

    git(root, ["init", "-q", "--bare", "-b", "main", subRemote])
    const subWork = join(root, "sub-work")
    git(root, ["clone", "-q", subRemote, subWork])
    git(subWork, ["config", "user.email", "test@example.com"])
    git(subWork, ["config", "user.name", "Test"])
    await writeFile(join(subWork, "sub.txt"), "sub content\n")
    git(subWork, ["add", "sub.txt"])
    git(subWork, ["commit", "-q", "-m", "init sub"])
    const nested = join(root, "nested")
    const nestedCommit = createRepository(nested, "nested.txt", "nested content\n")
    git(subWork, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      "--name",
      "hooks/nested",
      nested,
      "nested",
    ])
    git(subWork, ["commit", "-q", "-am", "add nested borrower"])
    git(subWork, ["push", "-q", "origin", "main"])

    git(root, ["init", "-q", "-b", "main", repo])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    await writeFile(join(repo, "root.txt"), "root\n")
    git(repo, ["add", "root.txt"])
    git(repo, ["commit", "-q", "-m", "init root"])
    git(repo, [
      "-c",
      "protocol.file.allow=always",
      "submodule",
      "add",
      "-q",
      "--name",
      "refs/sub",
      subRemote,
      "vendor/sub",
    ])
    git(repo, ["commit", "-q", "-m", "add submodule"])
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive"])

    try {
      const store = createLocalGitWorktreeStore({ repo })
      await store.add({ kind: "detached", path: lender, ref: "HEAD" })
      await store.materializeSubmodules(lender)

      const lenderSub = join(lender, "vendor/sub")
      git(lenderSub, ["config", "user.email", "test@example.com"])
      git(lenderSub, ["config", "user.name", "Test"])
      await writeFile(join(lenderSub, "lender-private.txt"), "lender only\n")
      git(lenderSub, ["add", "lender-private.txt"])
      git(lenderSub, ["commit", "-q", "-m", "lender only commit"])
      const lenderCommit = git(lenderSub, ["rev-parse", "HEAD"]).trim()

      git(lender, ["add", "vendor/sub"])
      git(lender, ["commit", "-q", "-m", "update sub in lender"])

      git(lenderSub, ["repack", "-a", "-d"])

      await store.add({ kind: "detached", path: borrower, ref: "HEAD" })
      const borrowerSub = join(borrower, "vendor/sub")
      const lenderSubAdmin = join(repo, ".git", "worktrees", "lender", "modules", "refs/sub")
      const borrowerSubAdmin = join(repo, ".git", "worktrees", "borrower", "modules", "refs/sub")
      const durableSubObjects = join(repo, ".git", "modules", "refs/sub", "objects")
      const lenderSubObjects = join(lenderSubAdmin, "objects")

      await store.materializeSubmodules(borrower)
      const altFile = join(borrowerSubAdmin, "objects", "info", "alternates")
      await writeFile(altFile, `${lenderSubObjects}\n${durableSubObjects}\n`, "utf8")
      const nestedAdmin = join(borrowerSubAdmin, "modules", "hooks/nested")
      const nestedAlternates = join(nestedAdmin, "objects/info/alternates")
      await writeFile(nestedAlternates, `${join(lenderSubAdmin, "modules/hooks/nested/objects")}\n`, "utf8")

      git(borrowerSub, ["update-ref", "refs/heads/main", lenderCommit])
      git(borrowerSub, ["symbolic-ref", "HEAD", "refs/heads/main"])

      expect(git(borrowerSub, ["cat-file", "-t", lenderCommit]).trim()).toBe("commit")

      // 28823: dependency inspection must descend through a namespace called refs,
      // but never enumerate the Git store's refs/logs/hooks. Object-read assertions
      // alone pass while irrelevant metadata makes every writer wait.
      for (const name of ["refs", "logs", "hooks"]) await mkdir(join(borrowerSubAdmin, name), { recursive: true })
      vi.mocked(readdirSync).mockClear()
      await store.remove(lender, {
        retention: {
          root: retainedDir,
          report: () => {},
        },
      })
      expect(existsSync(lender)).toBe(false)
      expect(existsSync(lenderSubAdmin)).toBe(false)

      const visited = new Set(vi.mocked(readdirSync).mock.calls.map(([path]) => String(path)))
      expect(visited.has(join(borrowerSubAdmin, "objects", "info"))).toBe(true)
      expect(visited.has(join(nestedAdmin, "objects", "info"))).toBe(true)
      expect(await readFile(nestedAlternates, "utf8")).toBe("")
      expect(git(join(borrowerSub, "nested"), ["cat-file", "-t", nestedCommit]).trim()).toBe("commit")
      for (const name of ["refs", "logs", "hooks"]) expect(visited.has(join(borrowerSubAdmin, name)), name).toBe(false)

      const fsck = spawnSync("git", ["-C", borrowerSub, "fsck", "--full"], { encoding: "utf8" })
      expect(fsck.status).toBe(0)
      expect(fsck.stderr).toBe("")

      const readCommit = spawnSync("git", ["-C", borrowerSub, "cat-file", "-t", lenderCommit], { encoding: "utf8" })
      expect(readCommit.status).toBe(0)
      expect(readCommit.stdout.trim()).toBe("commit")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each([
    { lies: "packed", base: "named here" },
    { lies: "loose", base: "only in the lender" },
    { lies: "packed", base: "only in the lender" },
  ])("keeps a borrower's $lies commit without a name whole, its base $base (#48697)", async ({ lies, base }) => {
    const root = await mkdtemp(join(tmpdir(), "git-super-unnamed-"))
    try {
      const lenderModules = join(root, "lender/modules")
      const lender = join(lenderModules, "sub")
      const borrower = join(root, "worktrees/borrower/modules/sub")
      const [author, work] = [join(root, "author"), join(root, "work")]
      const first = createRepository(author, "one.txt", "one\n")
      await writeFile(join(author, "two.txt"), "two\n")
      git(author, ["add", "two.txt"])
      git(author, ["commit", "-q", "-m", "second"])
      const second = git(author, ["rev-parse", "HEAD"]).trim()
      git(root, ["clone", "-q", "--bare", author, lender])
      await mkdir(dirname(borrower), { recursive: true })
      git(root, ["clone", "-q", "--shared", "--separate-git-dir", borrower, lender, work])
      git(work, ["config", "user.email", "test@example.com"])
      git(work, ["config", "user.name", "Test"])
      git(work, ["remote", "remove", "origin"])
      git(work, ["checkout", "-q", "--detach", second])
      await writeFile(join(work, "three.txt"), "three\n")
      git(work, ["add", "three.txt"])
      git(work, ["commit", "-q", "-m", "without a name"])
      const unnamed = git(work, ["rev-parse", "HEAD"]).trim()
      await writeFile(join(work, "note.txt"), "in no commit\n")
      const loose = git(work, ["hash-object", "-w", "note.txt"]).trim()
      if (lies === "packed") {
        git(work, ["add", "note.txt"])
        git(work, ["repack", "-a", "-d", "-l", "-q"])
        git(work, ["rm", "-q", "--cached", "note.txt"])
      }
      await rm(join(work, "note.txt"))
      git(work, ["checkout", "-q", "-B", "main", base === "named here" ? second : first])
      git(work, ["reflog", "expire", "--expire=now", "--all"])

      expect(await rehomeBorrowers(root, join(root, "lender"), lenderModules)).toHaveLength(1)
      await rm(join(root, "lender"), { recursive: true })

      expect(git(work, ["rev-list", "--objects", unnamed])).toContain("three.txt")
      expect(git(work, ["show", `${unnamed}:one.txt`])).toBe("one\n")
      expect(git(work, ["cat-file", "blob", loose])).toBe("in no commit\n")
      expect(git(work, ["for-each-ref", "--format=%(refname)"]).trim().split("\n")).toEqual([
        `refs/archive/preserve-worktree/${unnamed}`,
        "refs/heads/main",
      ])
      expect(readdirSync(borrower).filter((name) => name.startsWith("unnamed-"))).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("stops at a borrower's commit that is broken already, and names the others first (#48697)", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-broken-"))
    try {
      const lenderModules = join(root, "lender/modules")
      const lender = join(lenderModules, "sub")
      const borrower = join(root, "worktrees/borrower/modules/sub")
      const [author, work] = [join(root, "author"), join(root, "work")]
      createRepository(author, "one.txt", "one\n")
      git(root, ["clone", "-q", "--bare", author, lender])
      await mkdir(dirname(borrower), { recursive: true })
      git(root, ["clone", "-q", "--shared", "--separate-git-dir", borrower, lender, work])
      git(work, ["config", "user.email", "test@example.com"])
      git(work, ["config", "user.name", "Test"])
      const unnamed = async (file: string) => {
        git(work, ["checkout", "-q", "--detach", "main"])
        await writeFile(join(work, file), `${file}\n`)
        git(work, ["add", file])
        git(work, ["commit", "-q", "-m", file])
        return git(work, ["rev-parse", "HEAD"]).trim()
      }
      const whole = await unnamed("whole.txt")
      const broken = await unnamed("broken.txt")
      const file = git(work, ["rev-parse", "HEAD:broken.txt"]).trim()
      git(work, ["checkout", "-q", "main"])
      git(work, ["reflog", "expire", "--expire=now", "--all"])
      await rm(join(borrower, "objects", file.slice(0, 2), file.slice(2)), { force: true })
      const alternates = join(borrower, "objects/info/alternates")
      const loan = await readFile(alternates, "utf8")

      await expect(rehomeBorrowers(root, join(root, "lender"), lenderModules)).rejects.toThrow(
        `holds 1 commit(s) on no branch or tag that couldn't be read whole (${broken.slice(0, 12)})`,
      )
      expect(await readFile(alternates, "utf8")).toBe(loan)
      expect(git(work, ["for-each-ref", "--format=%(objectname)", "refs/archive"]).trim()).toBe(whole)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports the timeout bound in seconds when repack times out (25908 P4)", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-repack-timeout-"))
    try {
      const lenderModules = join(root, "lender/modules")
      const borrowerModules = join(root, "worktrees/borrower/modules/sub/objects/info")
      const { mkdir } = await import("node:fs/promises")
      await mkdir(borrowerModules, { recursive: true })
      await mkdir(lenderModules, { recursive: true })
      await writeFile(join(borrowerModules, "alternates"), `${join(lenderModules, "sub/objects")}\n`, "utf8")

      const fakeSpawn = (() => ({
        error: Object.assign(new Error("spawnSync git ETIMEDOUT"), { code: "ETIMEDOUT" }),
        status: null,
        signal: null,
        output: [],
        pid: 1234,
        stdout: "",
        stderr: "",
      })) as unknown as typeof spawnSync

      await expect(rehomeBorrowers(root, join(root, "lender"), lenderModules, { spawn: fakeSpawn })).rejects.toThrow(
        /timed out after 120s bound/,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Re-homing descends into a loose-object fan-out directory that its own `git repack -a -d`
   *          has just emptied and removed, so the removal aborts ENOENT although the borrower still
   *          reads (28572).
   * @level l1
   * @consumer Yrd automatic environment cleanup
   * @testonly none
   */
  it("re-homes a borrower whose loose-object fan-out directory vanished mid-walk (28572)", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-rehome-vanished-fanout-"))
    try {
      const lenderModules = join(root, "lender/modules")
      const borrowerObjects = join(root, "worktrees/borrower/modules/sub/objects")
      const fanout = join(borrowerObjects, "7e")
      await mkdir(join(borrowerObjects, "info"), { recursive: true })
      await mkdir(fanout, { recursive: true })
      await mkdir(lenderModules, { recursive: true })
      const alternates = join(borrowerObjects, "info", "alternates")
      await writeFile(alternates, `${join(lenderModules, "sub/objects")}\n`, "utf8")

      // The re-home's own repack prunes emptied fan-out directories inside the store the walk is
      // still enumerating, so one is listed and then gone before the walk enters it.
      const readdir = vi.mocked(readdirSync)
      const original = readdir.getMockImplementation()
      readdir.mockImplementation(((path: unknown, options: unknown) => {
        if (String(path) === fanout) {
          throw Object.assign(new Error(`ENOENT: no such file or directory, scandir '${fanout}'`), { code: "ENOENT" })
        }
        return (original as (input: unknown, opts: unknown) => unknown)(path, options)
      }) as typeof readdirSync)

      const answered = { status: 0, error: undefined, stdout: "", stderr: "", signal: null, output: [], pid: 1 }
      const fakeSpawn = ((command: string, args: string[], options: object) =>
        args[0] === "init" ? spawnSync(command, args, options) : answered) as unknown as typeof spawnSync
      try {
        await rehomeBorrowers(root, join(root, "lender"), lenderModules, { spawn: fakeSpawn })
        expect(await readFile(alternates, "utf8")).toBe("")
        expect(readdir.mock.calls.some(([path]) => String(path) === fanout)).toBe(false)
      } finally {
        readdir.mockImplementation(original as never)
      }
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure A `.lock` barrier refusal says "resolve its holder" without naming the file's age or
   *          whether any holder exists, sending a reader after a dead owner (28572).
   * @level l1
   * @consumer Yrd automatic environment cleanup
   * @testonly none
   */
  it("names a lock barrier's age and absent holder in the removal refusal (28572)", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-lock-barrier-"))
    const repo = join(root, "owner")
    const linked = join(root, "linked")
    createRepository(repo, "seed.txt", "seed\n")
    try {
      const store = createLocalGitWorktreeStore({ repo })
      await store.add({ kind: "detached", path: linked, ref: "HEAD" })
      const barrier = join(repo, ".git", "worktrees", "linked", "objects", "maintenance.lock")
      await mkdir(dirname(barrier), { recursive: true })
      await writeFile(barrier, "")
      const stale = new Date(Date.now() - 90 * 60_000)
      await utimes(barrier, stale, stale)

      const refusal = await store.remove(linked, { retention: { root: retainRoot(root), report: () => {} } }).then(
        () => {
          throw new Error("removal accepted a stale lock barrier")
        },
        (error: unknown) => (error instanceof Error ? error.message : String(error)),
      )
      expect(refusal).toContain(barrier)
      expect(refusal).toContain("resolve its holder")
      expect(refusal).toMatch(/age 1h3\dm \(mtime /)
      expect(refusal).toMatch(/no lock holder|lock holders unreadable/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  const account = "node_modules/.cache/wrangler/wrangler-account.json"
  const env = "node_modules/pkg/.env.local"
  /** @failure Automatic removal could erase ignored notes, including a note added during staging.
   * @level l2 @consumer Yrd automatic worktree removal @testonly none */
  it.each(["root", "component", "late component", "clear", "node_modules/.notes", account, env] as const)(
    "keeps ignored payload through native staging (%s)",
    async (mode) => {
      const root = await createOwnedTmpRoot("git-super-ignored-payload-")
      try {
        const fixture = createProductFixture(root)
        const store = createLocalGitWorktreeStore({ repo: fixture.product })
        const { linked } = await addAlphaWorktree(store, root, "target")
        const component = mode === "root" ? "" : "packages/alpha"
        const checkout = join(linked, component)
        const file = mode.startsWith("node_modules/") ? mode : "generated/notes.txt"
        const note = join(checkout, file)
        const ignore = git(checkout, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]).trim()
        await mkdir(dirname(ignore), { recursive: true })
        await writeFile(ignore, "/generated/\nnode_modules/\n")
        const addNote = async () => {
          await mkdir(dirname(note), { recursive: true })
          await writeFile(note, "authored bytes\n")
        }
        if (mode !== "clear" && mode !== "late component") await addNote()
        const before = git(fixture.product, ["worktree", "list", "--porcelain"])
        let admissions = 0
        const close = store.remove(linked, {
          keepIgnoredPayload: true,
          derivable: { segments: ["node_modules"] },
          beforeRemove: async () => {
            if (++admissions === 2 && mode === "late component") await addNote()
          },
        })
        if (mode === "clear") {
          await close
          expect(existsSync(linked)).toBe(false)
          return
        }
        await expect(close).rejects.toThrow(`ignored payload at ${JSON.stringify(join(component, file))}`)
        if (mode === "late component") expect(admissions).toBe(2)
        expect(await readFile(note, "utf8")).toBe("authored bytes\n")
        expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toBe(before)
      } finally {
        await releaseOwnedTmpRoot(root)
      }
    },
  )

  /** @failure Automatic removal kept every installed worktree: package node_modules are ignored, with no way to
   * call them derivable. @level l2 @consumer Yrd automatic worktree removal @testonly none */
  it("removes a worktree whose only ignored paths are derivable", async () => {
    const root = await createOwnedTmpRoot("git-super-derivable-payload-")
    try {
      const store = createLocalGitWorktreeStore({ repo: createProductFixture(root).product })
      const { linked } = await addAlphaWorktree(store, root, "target")
      const checkout = join(linked, "packages/alpha")
      const ignore = git(checkout, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"]).trim()
      await writeFile(ignore, "node_modules/\n")
      const pnpm = ".bun/pnpm@9.15.9/node_modules/pnpm/dist/node_modules/.modules.yaml"
      for (const file of [".bin/tool", pnpm, ".vitest-cache/result"]) {
        const installed = join(checkout, "lib/node_modules", file)
        await mkdir(dirname(installed), { recursive: true })
        await writeFile(installed, "installed\n")
      }
      await store.remove(linked, { keepIgnoredPayload: true, derivable: { segments: ["node_modules"] } })
      expect(existsSync(linked)).toBe(false)
    } finally {
      await releaseOwnedTmpRoot(root)
    }
  })

  it.each([
    ...(process.platform === "linux" ? [{ mode: "late holder", reason: "holder cwd moved to staging" }] : []),
    { mode: "unreadable", reason: "process CWD census incomplete" },
    { mode: "throws", reason: "process CWD check failed" },
    { mode: "timeout", reason: "staged worktree check timed out" },
    { mode: "unstageable", reason: "EXDEV" },
    { mode: "clear", reason: "" },
  ])("checks staged worktree custody before native removal ($mode)", async ({ mode, reason }) => {
    const root = await createOwnedTmpRoot("git-super-staged-custody-")
    const repo = join(root, "repo")
    const target = join(root, "target")
    const fs = await import("node:fs")
    const originalRename = fs.renameSync
    const baseProcess = createLocalGitProcess()
    let holder: ChildProcess | undefined
    let staged = false
    let calledNativeRemove = false
    const store = createGitWorktreeStore({
      repo,
      remainingMs: () => (staged && mode === "timeout" ? 25 : 60_000),
      gitProcess: {
        run: async (request) => {
          if (request.args[0] === "worktree" && request.args[1] === "remove") {
            calledNativeRemove = true
            if (mode !== "clear") return { code: 1, stdout: "", stderr: "fixture intercepted native removal" }
          }
          return baseProcess.run(request)
        },
      },
    })
    createRepository(repo, "root.txt", "root\n")
    const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(from) === target) {
        if (mode === "unstageable") throw Object.assign(new Error("EXDEV cross-device rename"), { code: "EXDEV" })
        staged = true
      }
      return originalRename(from, to)
    })
    const warn = mode === "unstageable" ? vi.spyOn(console, "warn").mockImplementation(() => {}) : undefined
    try {
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      const checkStagedWorktree = vi.fn(async (stage: string, signal: AbortSignal) => {
        expect(await readFile(join(stage, "root.txt"), "utf8")).toBe("root\n")
        if (mode === "late holder") {
          expect(holder?.pid).toBeDefined()
          expect(await readlink(`/proc/${holder!.pid}/cwd`)).toBe(stage)
        }
        if (mode === "throws") throw new Error(reason)
        if (mode === "timeout") {
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }))
        }
        return reason === "" || mode === "timeout" ? { ok: true as const } : { ok: false as const, reason }
      })
      const removal = store.remove(target, {
        beforeRemove: async () => {
          if (mode !== "late holder" || holder !== undefined) return
          holder = spawn(process.execPath, ["-e", "setInterval(() => {}, 60_000)"], {
            cwd: target,
            stdio: "ignore",
          })
          await once(holder, "spawn")
        },
        checkStagedWorktree,
      })
      if (mode === "clear") {
        await removal
        expect(calledNativeRemove).toBe(true)
        expect(existsSync(target)).toBe(false)
      } else {
        await expect(removal).rejects.toThrow(reason)
        expect(calledNativeRemove).toBe(false)
        expect(await readFile(join(target, "root.txt"), "utf8")).toBe("root\n")
        expect((await store.inspect(target)).registered).toBe(true)
      }
      expect(checkStagedWorktree).toHaveBeenCalledTimes(mode === "unstageable" ? 0 : 1)
    } finally {
      renameSpy.mockRestore()
      warn?.mockRestore()
      if (holder !== undefined && holder.exitCode === null && holder.signalCode === null) {
        const exited = once(holder, "exit")
        holder.kill()
        await exited
      }
      await releaseOwnedTmpRoot(root)
    }
  })

  /**
   * @failure Failed removal strands contents without reporting the recovery path and both causes (#27707).
   * @level l1
   * @consumer Worktree removal callers
   * @testonly none
   */
  it.each([
    { failure: "preparation", restoreFails: false, markerFails: false, fallbackFails: false },
    { failure: "preparation", restoreFails: true, markerFails: false, fallbackFails: false },
    { failure: "removal", restoreFails: false, markerFails: false, fallbackFails: false },
    { failure: "removal", restoreFails: true, markerFails: false, fallbackFails: false },
    { failure: "removal", restoreFails: true, markerFails: true, fallbackFails: false },
    { failure: "removal", restoreFails: true, markerFails: true, fallbackFails: true },
    { failure: "staged custody", restoreFails: true, markerFails: false, fallbackFails: false },
  ])("preserves contents after $failure failure", async ({ failure, restoreFails, markerFails, fallbackFails }) => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-removal-recovery-"))
    const fs = await import("node:fs")
    const originalCopy = fs.copyFileSync
    const originalRename = fs.renameSync
    // When both recognisers fail the store warns that the recovery record is UNMARKED.
    // Capture that one line and assert it below; a marker-only failure recovers through the
    // name suffix and stays silent. spyOn works under both supported runners:
    // under the root harness it reuses the setup spy (which otherwise fails the test on any
    // output); under git-super own config it makes a real spy. Every other case keeps
    // whatever spy its runner installs, so stray output still fails.
    const warnMock = markerFails ? vi.spyOn(console, "warn").mockImplementation(() => {}) : null
    let stagingPath: string | undefined
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const target = join(root, "target")
      const baseProcess = createLocalGitProcess()
      const store = createGitWorktreeStore({
        repo,
        gitProcess: {
          run: async (request) => {
            if (failure === "removal" && request.args.includes("worktree") && request.args.includes("remove")) {
              return { code: 1, stdout: "", stderr: "injected removal failure" }
            }
            return baseProcess.run(request)
          },
        },
      })
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      // Untracked contents must survive too, not only the committed fixture.
      await writeFile(join(target, "uncommitted.txt"), "unique work\n")
      const renameSpy = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
        if (String(from) === target) stagingPath = String(to)
        if (restoreFails && String(from) === stagingPath && String(to) === target) {
          throw new Error("injected restoration failure")
        }
        if (fallbackFails && String(from) === stagingPath && String(to).endsWith(".restore-failed")) {
          throw new Error("injected suffix fallback failure")
        }
        return originalRename(from, to)
      })
      const copySpy = vi.spyOn(fs, "copyFileSync").mockImplementation((from, to, mode) => {
        if (failure === "preparation" && String(to) === join(target, ".git")) {
          throw new Error("injected preparation failure")
        }
        return originalCopy(from, to, mode)
      })
      const originalWrite = fs.writeFileSync
      const writeSpy = vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
        if (markerFails && String(file).endsWith(".restore-failed")) {
          throw new Error("injected marker write failure")
        }
        return originalWrite(file, data, options)
      })
      let error: unknown
      try {
        await store.remove(
          target,
          failure === "staged custody"
            ? { checkStagedWorktree: async () => ({ ok: false, reason: "injected staged custody failure" }) }
            : {},
        )
      } catch (caught) {
        error = caught
      } finally {
        copySpy.mockRestore()
        renameSpy.mockRestore()
        writeSpy.mockRestore()
      }
      expect(error).toBeInstanceOf(Error)
      expect((error as Error).message).toContain(`injected ${failure} failure`)
      // When the in-directory marker cannot be written the record is re-homed under the
      // clean-root sweep's existing '.restore-failed' name suffix (#28906 REVISE); otherwise
      // it stays at the staging path.
      const retained = restoreFails
        ? markerFails && !fallbackFails
          ? `${stagingPath!}.restore-failed`
          : stagingPath
        : target
      expect(retained).toBeDefined()
      expect(await readFile(join(retained!, "root.txt"), "utf8")).toBe("root\n")
      expect(await readFile(join(retained!, "uncommitted.txt"), "utf8")).toBe("unique work\n")
      if (restoreFails) {
        expect((error as Error).message).toContain(retained!)
        expect((error as Error).message).toContain("injected restoration failure")
        if (markerFails) {
          expect((error as Error).message).toContain("injected marker write failure")
          if (fallbackFails) {
            // Both recognisers failed, so the one error the caller holds must say the record
            // is unmarked and will be reclaimed as leftover, on its own channel too (#28906).
            expect((error as Error).message).toMatch(/UNMARKED/)
            expect((error as Error).message).toContain("injected suffix fallback failure")
            expect(warnMock).toHaveBeenCalledTimes(1)
            expect(warnMock).toHaveBeenCalledWith(expect.stringContaining("name-suffix fallback failed"))
          } else {
            // The marker write failed but the record stays recognisable to the sweep through
            // its existing name-suffix contract, so recovery survives and nothing is reclaimed
            // as leftover: no UNMARKED text, and no warning (#28906 REVISE).
            expect(existsSync(stagingPath!)).toBe(false)
            expect((error as Error).message).toContain(".restore-failed' name suffix")
            expect((error as Error).message).not.toMatch(/UNMARKED/)
            expect(warnMock).not.toHaveBeenCalled()
          }
        } else {
          // The retained staging directory must carry the recovery marker so the clean-root
          // sweep preserves it even after the admin entry is pruned (#28800 / #28906).
          expect(existsSync(join(stagingPath!, ".restore-failed"))).toBe(true)
          expect(readFileSync(join(stagingPath!, ".restore-failed"), "utf8")).toContain(target)
        }
      } else {
        expect(existsSync(stagingPath!)).toBe(false)
        expect(git(target, ["rev-parse", "--is-inside-work-tree"]).trim()).toBe("true")
      }
    } finally {
      await rm(root, { recursive: true, force: true })
      // Restore the console spy only after the assertions above have read its calls:
      // mockRestore clears the call history, so restoring it in the inner finally made
      // the once-check read zero.
      warnMock?.mockRestore()
    }
  })

  /**
   * @failure Worktree removal holds the mutation lock through bulk filesystem deletion (#27551).
   * @level l1
   * @consumer Worktree removal callers
   * @testonly none
   */
  it("releases the mutation lock during phase 2 bulk deletion allowing concurrent mutation (#27551)", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-two-phase-removal-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const store = createLocalGitWorktreeStore({ repo })
      const target = join(root, "target")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })

      for (let i = 0; i < 20; i++) {
        await writeFile(join(target, `file-${i}.txt`), "content\n")
      }

      let concurrentAcquiredDuringPhase2 = false
      const fs = await import("node:fs")
      const origUnlink = (await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises")).unlink
      const mutationLockFile = join(repo, ".git", "yrd-worktree-mutations", "writer.lock")
      const syncRemoval = vi.spyOn(fs, "rmSync")
      let syncTrashCalls = 0
      const unlinkSpy = vi.spyOn(fsPromises, "unlink").mockImplementation(async (targetPath) => {
        if (String(targetPath).includes(".trash")) {
          const lock = tryAcquireFlock(mutationLockFile, {
            body: JSON.stringify({ pid: process.pid, holder: "concurrent test" }),
          })
          if (lock !== null) {
            concurrentAcquiredDuringPhase2 = true
            lock.release()
          }
        }
        return origUnlink(targetPath)
      })

      try {
        await store.remove(target)
      } finally {
        unlinkSpy.mockRestore()
        syncTrashCalls = syncRemoval.mock.calls.filter(([path]) => String(path).includes(".trash")).length
        syncRemoval.mockRestore()
      }

      expect(concurrentAcquiredDuringPhase2).toBe(true)
      expect(syncTrashCalls).toBe(0)
      expect(existsSync(target)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Worktree removal performs repo-wide pruning that destroys missing-dir lender admin entries (#27551).
   * @level l1
   * @consumer Worktree removal callers
   * @testonly none
   */
  it("leaves a missing-dir lender's admin entry and borrower intact when removing another worktree (#27551)", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-lender-intact-"))
    try {
      const fixtureRoot = join(root, "fixture")
      const fixture = createProductFixture(fixtureRoot)
      const store = createLocalGitWorktreeStore({ repo: fixture.product })

      // Create lender B with submodule packages/alpha
      const lender = join(root, "lender")
      await store.add({ kind: "detached", path: lender, ref: "HEAD" })
      git(lender, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "packages/alpha"])
      const lenderAdmin = git(lender, ["rev-parse", "--absolute-git-dir"]).trim()
      const lenderSubAdmin = git(join(lender, "packages/alpha"), ["rev-parse", "--absolute-git-dir"]).trim()

      // Create borrower C borrowing from lender B
      const borrower = join(root, "borrower")
      await store.add({ kind: "detached", path: borrower, ref: "HEAD" })
      git(borrower, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "packages/alpha"])
      const borrowerSub = join(borrower, "packages/alpha")
      const borrowerSubAdmin = git(borrowerSub, ["rev-parse", "--absolute-git-dir"]).trim()
      const altFile = join(borrowerSubAdmin, "objects", "info", "alternates")
      await writeFile(altFile, `${join(lenderSubAdmin, "objects")}\n`, "utf8")

      // Now lender B's working directory is deleted OUT OF BAND
      await rm(lender, { recursive: true, force: true })
      expect(existsSync(lender)).toBe(false)
      expect(existsSync(lenderAdmin)).toBe(true)

      // Create worktree A (target)
      const target = join(root, "target")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })
      expect(existsSync(target)).toBe(true)

      // Remove worktree A
      await store.remove(target)
      expect(existsSync(target)).toBe(false)

      // Lender B's admin directory and sub-admin directory must STILL exist
      expect(existsSync(lenderAdmin)).toBe(true)
      expect(existsSync(lenderSubAdmin)).toBe(true)

      // Borrower C's git operations still succeed
      const fsck = spawnSync("git", ["-C", borrowerSub, "fsck", "--full"], { encoding: "utf8" })
      expect(fsck.status).toBe(0)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  /**
   * @failure Worktree removal suppresses git verification error when removal is incomplete (#27551).
   * @level l1
   * @consumer Worktree removal callers
   * @testonly none
   */
  it("throws when git reports success but path or registration remains (#27551)", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-not-fully-removed-"))
    try {
      const repo = join(root, "repo")
      createRepository(repo, "root.txt", "root\n")
      const baseProcess = createLocalGitProcess()
      const store = createGitWorktreeStore({
        repo,
        gitProcess: {
          run: async (request) => {
            if (request.args.includes("remove") && request.args.includes("worktree")) {
              return { code: 0, stdout: "", stderr: "" }
            }
            return baseProcess.run(request)
          },
        },
      })
      const target = join(root, "target")
      await store.add({ kind: "detached", path: target, ref: "HEAD" })

      await expect(store.remove(target)).rejects.toThrow(/git reported success but did not fully remove worktree/)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("submodule materialization under host load", () => {
  /**
   * @failure 2026-11-25: a landing tree materialized its submodules under the store's 30 s operation bound, and at
   *          load 67 one vendored checkout outlived it every run, so /hh/dev-rev/current sat 40 minutes behind main
   *          while the tree was still being built and the promote step reported a stuck landing.
   * @level l1
   * @consumer the shared-main updater's landing trees and every worktree store that materializes submodules.
   */
  async function repositoryWithSubmodule(root: string): Promise<string> {
    const subRemote = join(root, "sub-remote.git")
    const repo = join(root, "owner")
    const subWork = join(root, "sub-work")
    git(root, ["init", "-q", "--bare", "-b", "main", subRemote])
    git(root, ["clone", "-q", subRemote, subWork])
    git(subWork, ["config", "user.email", "test@example.com"])
    git(subWork, ["config", "user.name", "Test"])
    writeFileSync(join(subWork, "sub.txt"), "sub content\n")
    git(subWork, ["add", "sub.txt"])
    git(subWork, ["commit", "-q", "-m", "init sub"])
    git(subWork, ["push", "-q", "origin", "main"])
    git(root, ["init", "-q", "-b", "main", repo])
    git(repo, ["config", "user.email", "test@example.com"])
    git(repo, ["config", "user.name", "Test"])
    writeFileSync(join(repo, "root.txt"), "root\n")
    git(repo, ["add", "root.txt"])
    git(repo, ["commit", "-q", "-m", "init root"])
    git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subRemote, "vendor/sub"])
    git(repo, ["commit", "-q", "-m", "add submodule"])
    return repo
  }

  it("runs its checkouts on the materialize bound, never the interactive operation bound", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-materialize-bound-"))
    try {
      const repo = await repositoryWithSubmodule(root)
      const real = createLocalGitProcess()
      const checkoutTimeouts: (number | undefined)[] = []
      const store = createGitWorktreeStore({
        repo,
        timeouts: { materialize: 7_000 },
        gitProcess: {
          async run(request) {
            if (request.args[0] === "checkout") checkoutTimeouts.push(request.timeoutMs)
            return real.run(request)
          },
        },
      })
      const tree = join(root, "tree")
      await store.add({ kind: "detached", path: tree, ref: "HEAD" })
      await store.materializeSubmodules(tree)
      expect(checkoutTimeouts.length).toBeGreaterThan(0)
      expect(new Set(checkoutTimeouts)).toEqual(new Set([7_000]))
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("names a killed checkout as a LOAD-BOUND timeout instead of a broken tree", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-materialize-load-"))
    try {
      const repo = await repositoryWithSubmodule(root)
      const real = createLocalGitProcess()
      const store = createGitWorktreeStore({
        repo,
        gitProcess: {
          async run(request) {
            const result = await real.run(request)
            return request.args[0] === "checkout" ? { ...result, timedOut: true } : result
          },
        },
      })
      const tree = join(root, "tree")
      await store.add({ kind: "detached", path: tree, ref: "HEAD" })
      await expect(store.materializeSubmodules(tree)).rejects.toThrow(
        /LOAD-BOUND timeout, not a broken tree; retry once the load falls/u,
      )
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("store.materializeSubmodules checkoutOmissions (hh#37605)", () => {
  /**
   * @failure A landing tree materialized with an omission still checks out the omitted component directory, so every
   * landing pays its full size again (hh /hh/dev-rev: 6.2 GB of vendor/terminfo.dev/content per tree), or the
   * omission also drops the component's other files.
   * @level l1
   * @consumer hh shared-main updater materializeLandingTree (/hh/dev-rev landing trees)
   */
  it("leaves the named directory out of a component's fresh checkout and keeps the rest", async () => {
    const root = await mkdtemp(join(tmpdir(), "git-super-omit-"))
    const subRemote = join(root, "sub-remote.git")
    const repo = join(root, "owner")
    const tree = join(root, "landing")
    try {
      git(root, ["init", "-q", "--bare", "-b", "main", subRemote])
      const subWork = join(root, "sub-work")
      git(root, ["clone", "-q", subRemote, subWork])
      git(subWork, ["config", "user.email", "test@example.com"])
      git(subWork, ["config", "user.name", "Test"])
      await mkdir(join(subWork, "content", "deep"), { recursive: true })
      await mkdir(join(subWork, "src"), { recursive: true })
      await writeFile(join(subWork, "content", "deep", "data.json"), "{}\n")
      await writeFile(join(subWork, "src", "main.ts"), "export {}\n")
      await writeFile(join(subWork, "package.json"), "{}\n")
      git(subWork, ["add", "."])
      git(subWork, ["commit", "-q", "-m", "init sub"])
      git(subWork, ["push", "-q", "origin", "main"])

      git(root, ["init", "-q", "-b", "main", repo])
      git(repo, ["config", "user.email", "test@example.com"])
      git(repo, ["config", "user.name", "Test"])
      await writeFile(join(repo, "root.txt"), "root\n")
      git(repo, ["add", "root.txt"])
      git(repo, ["commit", "-q", "-m", "init root"])
      git(repo, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", subRemote, "vendor/sub"])
      git(repo, ["commit", "-q", "-m", "add submodule"])

      const store = createLocalGitWorktreeStore({ repo })
      await store.add({ kind: "detached", path: tree, ref: "HEAD" })
      await store.materializeSubmodules(tree, { checkoutOmissions: new Map([["vendor/sub", ["content"]]]) })

      const present = async (path: string): Promise<boolean> =>
        fsPromises.access(path).then(
          () => true,
          () => false,
        )
      expect(await present(join(tree, "vendor/sub/content"))).toBe(false)
      expect(await readFile(join(tree, "vendor/sub/src/main.ts"), "utf8")).toBe("export {}\n")
      expect(await readFile(join(tree, "vendor/sub/package.json"), "utf8")).toBe("{}\n")
      // The omission is a sparse checkout, so the content comes back on demand without a new tree.
      git(join(tree, "vendor/sub"), ["sparse-checkout", "disable"])
      expect(await readFile(join(tree, "vendor/sub/content/deep/data.json"), "utf8")).toBe("{}\n")
    } finally {
      // raw-delete-allow: root is this test's fresh mkdtemp fixture, never a caller-supplied worktree.
      await rm(root, { recursive: true, force: true })
    }
  })
})
