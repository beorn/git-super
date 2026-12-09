/**
 * @failure 42853: `worktree remove --retain <path>` created any directory it was handed, so a glob that matched nothing
 *          (`hh-dev*main/retained-modules`) became a second, unswept retention store: 12 retained trees and 6.5 GB under
 *          a directory literally named `hh-dev*main` between 2026-11-21 and 2026-12-09.
 * @level l1
 * @consumer yrd env close, tools/worktree.ts retire and /pm-wip-sweep step 5, each passing a retain root
 * @reach fs-walk <fixture-only: mkdtemp Git repositories the test owns>
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import type { WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { canonicalTmpdir, createRepository, git } from "./fixture.ts"

/** A repository with a linked worktree holding one commit no remote reaches, so removal must retain a copy. */
function linkedWithUnpublishedWork(root: string): { repo: string; linked: string } {
  const repo = join(root, "product")
  createRepository(repo, "product.ts", "export const product = 1\n")
  const linked = join(root, "env")
  git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
  git(linked, "commit", "-q", "--allow-empty", "-m", "unpublished work")
  return { repo, linked }
}

async function inTmpRoot(prefix: string, run: (root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(canonicalTmpdir(), prefix))
  try {
    await run(root)
  } finally {
    // raw-delete-allow: teardown of this test's own mkdtempSync fixture root under tmpdir.
    await rm(root, { recursive: true, force: true })
  }
}

async function remove(repo: string, linked: string, retentionRoot: string): Promise<WorktreeRemovalProof[]> {
  const proofs: WorktreeRemovalProof[] = []
  await createLocalGitWorktreeStore({ repo }).remove(linked, {
    retention: { root: retentionRoot, report: (proof) => void proofs.push(proof) },
  })
  return proofs
}

describe("worktree remove refuses a retain root it would have to invent (#42853)", () => {
  it("refuses a missing root by name, creates nothing and leaves the worktree", async () => {
    await inTmpRoot("git-super-42853-missing-", async (root) => {
      const { repo, linked } = linkedWithUnpublishedWork(root)
      const retentionRoot = join(root, "retained-modules")
      await expect(remove(repo, linked, retentionRoot)).rejects.toThrow(
        `retain root ${retentionRoot} does not exist: create it, or pass the store yrd reports (yrd env retained --json)`,
      )
      expect(existsSync(retentionRoot)).toBe(false)
      expect(existsSync(linked)).toBe(true)
    })
  })

  it("refuses a root holding an unexpanded glob character, even when that directory exists", async () => {
    await inTmpRoot("git-super-42853-glob-", async (root) => {
      const { repo, linked } = linkedWithUnpublishedWork(root)
      const retentionRoot = join(root, "hh-dev*main", "retained-modules")
      mkdirSync(retentionRoot, { recursive: true })
      await expect(remove(repo, linked, retentionRoot)).rejects.toThrow(/unexpanded glob character/u)
      expect(readdirSync(retentionRoot)).toEqual([])
      expect(existsSync(linked)).toBe(true)
    })
  })

  it("retains into an existing root as before", async () => {
    await inTmpRoot("git-super-42853-existing-", async (root) => {
      const { repo, linked } = linkedWithUnpublishedWork(root)
      const retentionRoot = join(root, "retained-modules")
      mkdirSync(retentionRoot)
      // No submodule stores here, so the receipt retains nothing; the point is that an existing root is accepted.
      const proofs = await remove(repo, linked, retentionRoot)
      expect(proofs).toHaveLength(1)
      expect(existsSync(linked)).toBe(false)
    })
  })
})
