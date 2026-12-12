/**
 * @failure A sandboxed seat could not delete a branch: git takes `<common-dir>/packed-refs.lock` for every ref delete,
 * the sandbox keeps that directory read-only, and the retirement failed with the branch left behind (hh#44466 part 4).
 * @level l1 (real repository, a held or unwritable packed-refs.lock, the real removeBranch transaction)
 * @consumer Yrd retireLocalBranch during `yrd env close`; the shared-main updater drains the filed request
 * @testonly none
 * retire-when: the seat sandbox grants ref deletes in the common dir, or branch retirement stops deleting refs.
 * Existing removeBranch tests never make the lock refuse, so none sees a deferral or its absence.
 */
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs"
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
  it("is filed for the updater and reported queued, with the branch kept, when the lock is held", async () => {
    await withRepository(async (repo, tip) => {
      writeFileSync(join(repo, ".git", "packed-refs.lock"), "")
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
      expect(again).toMatchObject({ kind: "queued", request: outcome.request, alreadyStood: true })
      expect(listRefDeleteRequests(join(repo, ".git"))).toEqual([outcome.request])
    })
  })

  it("is filed when the sandbox denies creating the lock", async () => {
    if (process.getuid?.() === 0) return // root ignores directory modes; the held-lock case covers the same path.
    await withRepository(async (repo, tip) => {
      mkdirSync(refDeleteRequestsDirectory(join(repo, ".git")), { recursive: true })
      chmodSync(join(repo, ".git"), 0o555)
      const outcome = await createLocalGitWorktreeStore({ repo }).removeBranch({ branch: "task/env", tip, deferral })
      chmodSync(join(repo, ".git"), 0o755)
      expect(outcome).toMatchObject({ kind: "queued" })
      expect(git(repo, ["rev-parse", "refs/heads/task/env"])).toBe(tip)
    })
  })

  it("stays the loud refusal it was without a deferral, and for any other failure", async () => {
    await withRepository(async (repo, tip) => {
      const store = createLocalGitWorktreeStore({ repo })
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
