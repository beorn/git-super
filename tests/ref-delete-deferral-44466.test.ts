/**
 * @failure A sandboxed seat could not delete a branch: git takes `<common-dir>/packed-refs.lock` for every ref delete,
 * the sandbox keeps that directory read-only, and the retirement failed with the branch left behind (hh#44466 part 4).
 * @level l1 (real repository, a briefly held, a still held or an unwritable packed-refs.lock, the real removeBranch
 * transaction)
 * @consumer Yrd retireLocalBranch during `yrd env close`; the shared-main updater drains the filed request
 * @testonly none
 * retire-when: the seat sandbox grants ref deletes in the common dir, or branch retirement stops deleting refs.
 * Existing removeBranch tests never make the lock refuse, so none sees a deferral or its absence.
 */
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { readRefDeleteRequest, refDeleteRequestsDirectory, listRefDeleteRequests } from "../src/ref-delete-requests.ts"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import { canonicalTmpdir, createRepository, NO_BACKGROUND_MAINTENANCE } from "./fixture.ts"

function git(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", [...NO_BACKGROUND_MAINTENANCE, "-C", repo, ...args], { encoding: "utf8" })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`)
  return result.stdout.trim()
}

const env = { path: "/bays/probe", admin: "probe", bay: "probe", openedAt: "2026-12-11T10:00:00.000Z" }
const deferral = { requester: "@dev/fixer", reason: "merged", env }

async function withRepository(run: (repo: string, tip: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(canonicalTmpdir(), "git-super-ref-delete-44466-"))
  try {
    const repo = join(root, "repo")
    const tip = createRepository(repo, "root.txt", "root\n")
    git(repo, ["branch", "task/env", tip])
    await run(repo, tip)
  } finally {
    chmodSync(join(root, "repo", ".git"), 0o755)
    await rm(root, { recursive: true, force: true })
  }
}

describe("hh#44466 part 4: a branch delete the packed-refs lock refuses", () => {
  it("deletes directly when packed-refs.lock exists but git's own delete can still take it (@cto pmr-1211-H row 6)", async () => {
    await withRepository(async (repo, tip) => {
      // A concurrent gc or pack-refs holds the lock past git's default 1 s wait, then releases it.
      const lock = join(repo, ".git", "packed-refs.lock")
      writeFileSync(lock, "")
      const released = new Promise<void>((resolve) => setTimeout(() => (rmSync(lock), resolve()), 1500))
      const outcome = await createLocalGitWorktreeStore({ repo }).removeBranch({ branch: "task/env", tip, deferral })
      await released
      expect(outcome).toEqual({ kind: "removed" })
      expect(spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "refs/heads/task/env"]).status).toBe(1)
      expect(existsSync(refDeleteRequestsDirectory(join(repo, ".git")))).toBe(false)
    })
  })

  it("throws, keeps the branch and files nothing when another git still holds the lock after the wait", async () => {
    await withRepository(async (repo, tip) => {
      writeFileSync(join(repo, ".git", "packed-refs.lock"), "")
      const store = createLocalGitWorktreeStore({ repo, timeouts: { operation: 3000 } })
      await expect(store.removeBranch({ branch: "task/env", tip, deferral })).rejects.toThrow(
        /File exists\.[\s\S]*; branch task\/env kept: another git still held packed-refs\.lock after 1500ms/u,
      )
      expect(git(repo, ["rev-parse", "refs/heads/task/env"])).toBe(tip)
      expect(existsSync(refDeleteRequestsDirectory(join(repo, ".git")))).toBe(false)
    })
  })

  // Root ignores directory modes, so it cannot see the refusal a sandboxed seat sees: skipped by name, not passed.
  it.skipIf(process.getuid?.() === 0)(
    "is filed for the updater and reported queued, with the branch kept, when git may not create the lock",
    async () => {
      await withRepository(async (repo, tip) => {
        // A sandboxed seat: git's open(packed-refs.lock) in a read-only common dir fails with EACCES.
        mkdirSync(refDeleteRequestsDirectory(join(repo, ".git")), { recursive: true })
        chmodSync(join(repo, ".git"), 0o555)
        const store = createLocalGitWorktreeStore({ repo })
        const outcome = await store.removeBranch({ branch: "task/env", tip, deferral })
        expect(outcome).toMatchObject({ kind: "queued", alreadyStood: false })
        if (outcome.kind !== "queued") throw new Error("unreachable")
        expect(outcome.lock).toBe(join(repo, ".git", "packed-refs.lock"))
        expect(git(repo, ["rev-parse", "refs/heads/task/env"])).toBe(tip)
        expect(outcome.request.startsWith(`${refDeleteRequestsDirectory(join(repo, ".git"))}/`)).toBe(true)
        expect(readRefDeleteRequest(outcome.request)).toMatchObject({
          version: 1,
          ref: "refs/heads/task/env",
          tip,
          store: join(repo, ".git"),
          requester: "@dev/fixer",
          reason: "merged",
          env,
        })

        // A retried retirement files nothing new.
        const again = await store.removeBranch({ branch: "task/env", tip, deferral })
        chmodSync(join(repo, ".git"), 0o755)
        expect(again).toMatchObject({ kind: "queued", request: outcome.request, alreadyStood: true })
        expect(listRefDeleteRequests(join(repo, ".git"))).toEqual([outcome.request])
      })
    },
  )

  // hh#43896 2c (@cto 1c964529): a `yrd drop --local` has no environment, so it holds the tip under a ref first and
  // files the request on that hold. The hold runs only after git refused the lock, and a hold that fails files nothing.
  it.skipIf(process.getuid?.() === 0)(
    "files a request resting on the ref its hold wrote, and none when the hold fails",
    async () => {
      await withRepository(async (repo, tip) => {
        mkdirSync(refDeleteRequestsDirectory(join(repo, ".git")), { recursive: true })
        chmodSync(join(repo, ".git"), 0o555)
        const store = createLocalGitWorktreeStore({ repo })
        const failing = store.removeBranch({
          branch: "task/env",
          tip,
          deferral: {
            requester: "@dev/fixer",
            reason: "discard",
            hold: async () => {
              throw new Error("could not write /store/refs/yrd-local/main/dropped/task/env")
            },
          },
        })
        await expect(failing).rejects.toThrow("/store/refs/yrd-local/main/dropped/task/env")
        expect(listRefDeleteRequests(join(repo, ".git"))).toEqual([])

        const held = "refs/yrd-local/main/dropped/task/env"
        const outcome = await store.removeBranch({
          branch: "task/env",
          tip,
          deferral: {
            requester: "@dev/fixer",
            reason: "discard",
            hold: async () => {
              git(repo, ["update-ref", held, tip])
              return held
            },
          },
        })
        chmodSync(join(repo, ".git"), 0o755)
        expect(outcome).toMatchObject({ kind: "queued", alreadyStood: false, held })
        if (outcome.kind !== "queued") throw new Error("unreachable")
        expect(git(repo, ["rev-parse", "refs/heads/task/env"])).toBe(tip)
        const request = readRefDeleteRequest(outcome.request)
        expect(request).toMatchObject({ ref: "refs/heads/task/env", tip, requester: "@dev/fixer", held })
        expect(request.env).toBeUndefined()
      })
    },
  )

  it("reads a request resting on neither an environment nor a held ref as malformed", async () => {
    await withRepository(async (repo) => {
      const file = join(repo, "request.json")
      const fields = { version: 1, ref: "refs/heads/b", tip: "a".repeat(40), store: "/s", requester: "@dev/fixer" }
      writeFileSync(file, JSON.stringify({ ...fields, uid: 1, reason: "r", at: "2026-12-11T00:00:00Z" }))
      expect(() => readRefDeleteRequest(file)).toThrow("exactly one of env or held")
      writeFileSync(file, JSON.stringify({ ...fields, uid: 1, reason: "r", at: "t", env, held: "refs/x" }))
      expect(() => readRefDeleteRequest(file)).toThrow("exactly one of env or held")
    })
  })

  it("stays the loud refusal it was without a deferral, and for any other failure", async () => {
    await withRepository(async (repo, tip) => {
      const store = createLocalGitWorktreeStore({ repo, timeouts: { operation: 2000 } })
      writeFileSync(join(repo, ".git", "packed-refs.lock"), "")
      await expect(store.removeBranch({ branch: "task/env", tip })).rejects.toThrow(/packed-refs\.lock/u)
      renameSync(join(repo, ".git", "packed-refs.lock"), join(repo, "..", "released.lock"))
      // A verify line that no longer holds is not the lock: it refuses, and nothing is filed.
      await expect(
        store.removeBranch({
          branch: "task/env",
          tip,
          verify: { ref: "refs/heads/main", oid: "0".repeat(tip.length) },
          deferral,
        }),
      ).rejects.toThrow()
      expect(git(repo, ["rev-parse", "refs/heads/task/env"])).toBe(tip)
      expect(existsSync(refDeleteRequestsDirectory(join(repo, ".git")))).toBe(false)
    })
  })

  it("deletes as before when git can take the lock", async () => {
    await withRepository(async (repo, tip) => {
      expect(await createLocalGitWorktreeStore({ repo }).removeBranch({ branch: "task/env", tip, deferral })).toEqual({
        kind: "removed",
      })
      expect(spawnSync("git", ["-C", repo, "rev-parse", "--verify", "--quiet", "refs/heads/task/env"]).status).toBe(1)
    })
  })
})
