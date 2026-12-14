/**
 * @failure 38198: `worktree remove --retain` writes a retained copy of an environment that holds nothing unique
 *          (spending the estate one copy at a time), or it skips that copy on a broken read — a failed fetch, no
 *          remote-tracking refs, an unpublished commit, a dirty worktree — and destroys the only copy of the work.
 * @level l1
 * @consumer yrd env close --retain, whose receipt must say `not-retained` with the refs that proved it
 * @reach fs-walk <fixture-only: mkdtemp Git repositories and one local bare remote the test owns>
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import type { WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { canonicalTmpdir, createRepository, git, retainRoot, retainedEntries } from "./fixture.ts"

/** A product repo whose `main` is pushed to a local bare remote, so remote-tracking refs are real evidence. */
function repoWithRemote(root: string): { repo: string; remote: string } {
  const remote = join(root, "origin.git")
  mkdirSync(remote, { recursive: true })
  git(remote, "init", "-q", "--bare", "-b", "main")
  const repo = join(root, "product")
  createRepository(repo, "product.ts", "export const product = 1\n")
  git(repo, "remote", "add", "origin", remote)
  git(repo, "push", "-q", "origin", "main")
  return { repo, remote }
}

async function removeWithRetention(
  repo: string,
  linked: string,
  retentionRoot: string,
): Promise<{ proof: WorktreeRemovalProof }> {
  const store = createLocalGitWorktreeStore({ repo })
  const proofs: WorktreeRemovalProof[] = []
  await store.remove(linked, {
    retention: { root: retentionRoot, report: (proof) => void proofs.push(proof) },
  })
  expect(proofs).toHaveLength(1)
  return { proof: proofs[0] as WorktreeRemovalProof }
}

describe("worktree remove --retain with the nothing-unpublished predicate (#38198)", () => {
  it("writes no copy when every head is published and the worktree is clean", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-38198-published-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const retentionRoot = retainRoot(root)
      const lines: string[] = []
      // The report stream is the operator's only view of the verdict, so the skip has to name it.
      const store = createLocalGitWorktreeStore({ repo, report: (line) => void lines.push(line) })
      const proofs: WorktreeRemovalProof[] = []
      await store.remove(linked, {
        retention: { root: retentionRoot, report: (proof) => void proofs.push(proof) },
      })
      expect(lines.join("\n")).toContain("nothing-unpublished:")
      expect(proofs).toHaveLength(1)
      const proof = proofs[0] as WorktreeRemovalProof
      expect(proof.retained).toBeNull()
      expect(proof.retention?.kind).toBe("not-retained")
      if (proof.retention?.kind !== "not-retained") throw new Error("expected a not-retained receipt")
      expect(proof.retention.provedBy).toContain("refs/remotes/origin/main")
      expect(proof.retention.reason).toContain("refs/remotes/origin/main")
      // No copy anywhere: the estate did not grow by one entry for an environment holding nothing unique.
      expect(retainedEntries(retentionRoot)).toEqual([])
      expect(existsSync(linked)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("writes the copy when the environment holds a commit no remote ref reaches", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-38198-unpublished-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      writeFileSync(join(linked, "local.ts"), "export const local = 1\n")
      git(linked, "add", "local.ts")
      git(linked, "commit", "-q", "-m", "local only")
      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, linked, retentionRoot)
      expect(proof.retention?.kind).toBe("retained")
      expect(proof.publicationDecision?.state).toBe("unpublished")
      const entries = readdirSync(retentionRoot)
      expect(entries).toHaveLength(1)
      const manifestPath = join(retentionRoot, entries[0] as string, "manifest.json")
      expect(existsSync(manifestPath)).toBe(true)
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as {
        publicationDecision?: WorktreeRemovalProof["publicationDecision"]
      }
      expect(manifest.publicationDecision).toEqual(proof.publicationDecision)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("never treats a dirty worktree as nothing to keep", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-38198-dirty-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      writeFileSync(join(linked, "uncommitted.ts"), "export const local = 1\n")
      const retentionRoot = retainRoot(root)
      const store = createLocalGitWorktreeStore({ repo })
      const proofs: WorktreeRemovalProof[] = []
      // Retention's own dirty-store gate refuses this; what the predicate must NOT do is answer `published` and let
      // the uncommitted file die. Either way the environment and its file survive.
      await expect(
        store.remove(linked, {
          retention: { root: retentionRoot, report: (proof) => void proofs.push(proof) },
        }),
      ).rejects.toThrow(/dirty/u)
      expect(existsSync(join(linked, "uncommitted.ts"))).toBe(true)
      expect(proofs).toEqual([])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("writes the copy when publication cannot be proved at all", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-38198-unknown-"))
    try {
      const repo = join(root, "product")
      createRepository(repo, "product.ts", "export const product = 1\n")
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { proof } = await removeWithRetention(repo, linked, retainRoot(root))
      // No remote-tracking refs: unknown, never "nothing to keep".
      expect(proof.retention?.kind).toBe("retained")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

/**
 * #40856: a PATH shim records every git argv the store runs, so "this route made no network access" is proved from the
 * commands themselves rather than asserted. The shim execs the real Git, so behaviour is unchanged.
 */
function recordingGitEnv(root: string): Readonly<{ env: NodeJS.ProcessEnv; calls: () => string[] }> {
  const bin = join(root, "bin")
  mkdirSync(bin, { recursive: true })
  const log = join(root, "git-calls.log")
  writeFileSync(log, "")
  const real = spawnSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).stdout.trim()
  if (real === "") throw new Error("no git on PATH to record")
  writeFileSync(join(bin, "git"), `#!/bin/sh\nprintf '%s %s\\n' "$PWD" "$*" >> '${log}'\nexec '${real}' "$@"\n`, {
    mode: 0o755,
  })
  return {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    calls: () =>
      readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line !== ""),
  }
}

const transportCalls = (calls: readonly string[]): string[] =>
  calls.filter((line) => / (fetch|ls-remote|pull|push|clone) /.test(` ${line} `))

describe("worktree remove --retain makes no network access when the route is local-only (#40856)", () => {
  it("a local-only removal runs no fetch or ls-remote and keeps the copy", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-40856-local-only-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { env, calls } = recordingGitEnv(root)
      const proofs: WorktreeRemovalProof[] = []
      const store = createLocalGitWorktreeStore({ repo, env })
      await store.remove(linked, {
        localOnly: true,
        retention: { root: retainRoot(root), report: (proof) => void proofs.push(proof) },
      })
      expect(transportCalls(calls())).toEqual([])
      const proof = proofs[0] as WorktreeRemovalProof
      expect(proof.retention?.kind).toBe("retained")
      if (proof.retention?.kind === "retained") expect(existsSync(proof.retention.manifest)).toBe(true)
      expect(existsSync(linked)).toBe(false)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("a dry run runs no fetch or ls-remote and removes nothing", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-40856-dry-run-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { env, calls } = recordingGitEnv(root)
      const store = createLocalGitWorktreeStore({ repo, env })
      await store.remove(linked, {
        dryRun: true,
        retention: { root: retainRoot(root), report: () => undefined },
      })
      expect(transportCalls(calls())).toEqual([])
      expect(existsSync(linked)).toBe(true)
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(linked)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // @dev/21 review #40856: explicit local-only must not ride along with the remote component-custody proof.
  it("refuses local-only with component custody before any Git and keeps the worktree", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-40856-local-only-custody-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { env, calls } = recordingGitEnv(root)
      const store = createLocalGitWorktreeStore({ repo, env })
      await expect(
        store.remove(linked, {
          localOnly: true,
          componentCustody: { primaryRoot: repo, targetBranch: "main" },
          retention: { root: retainRoot(root), report: () => undefined },
        }),
      ).rejects.toThrow(/cannot also ask for component custody/)
      expect(calls()).toEqual([])
      expect(existsSync(linked)).toBe(true)
      expect(git(repo, "worktree", "list", "--porcelain")).toContain(linked)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("refuses a dry run with component custody before any Git and keeps the worktree", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-40856-dry-run-custody-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { env, calls } = recordingGitEnv(root)
      const store = createLocalGitWorktreeStore({ repo, env })
      // A preview implies local-only, so asking for the remote custody proof is the same contradiction.
      await expect(
        store.remove(linked, {
          dryRun: true,
          componentCustody: { primaryRoot: repo, targetBranch: "main" },
          retention: { root: retainRoot(root), report: () => undefined },
        }),
      ).rejects.toThrow(/cannot also ask for component custody/)
      expect(calls()).toEqual([])
      expect(existsSync(linked)).toBe(true)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  // The ordinary route keeps the fresh advertisement #37792 requires; only the local-only route drops it.
  it("an ordinary removal still refreshes the remote once", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-40856-ordinary-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { env, calls } = recordingGitEnv(root)
      const proofs: WorktreeRemovalProof[] = []
      const store = createLocalGitWorktreeStore({ repo, env })
      await store.remove(linked, {
        retention: { root: retainRoot(root), report: (proof) => void proofs.push(proof) },
      })
      expect(calls().filter((line) => line.includes("fetch --all --prune --quiet"))).toHaveLength(1)
      expect((proofs[0] as WorktreeRemovalProof).retention?.kind).toBe("not-retained")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})

describe("linked worktree publication scope and close receipt (#44723)", () => {
  it("skips the copy for a clean published linked job despite an unpublished sibling, leaving the sibling intact", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-44723-sibling-"))
    try {
      const { repo } = repoWithRemote(root)
      const job = join(root, "job")
      const sibling = join(root, "sibling")
      git(repo, "worktree", "add", "-q", "-b", "published-job", job, "main")
      git(repo, "worktree", "add", "-q", "-b", "unrelated", sibling, "main")
      writeFileSync(join(sibling, "sibling-only.ts"), "export const sibling = 1\n")
      git(sibling, "add", "sibling-only.ts")
      git(sibling, "commit", "-q", "-m", "only on unrelated sibling branch")
      const siblingTip = git(sibling, "rev-parse", "HEAD").trim()

      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, job, retentionRoot)
      expect(proof.retention?.kind).toBe("not-retained")
      expect(proof.publicationDecision).toEqual({
        state: "published",
        heads: ["refs/heads/published-job"],
        provedBy: ["refs/remotes/origin/main"],
      })
      expect(retainedEntries(retentionRoot)).toEqual([])
      expect(existsSync(job)).toBe(false)
      // Sibling worktree and its unpublished branch stay intact in the shared repository.
      expect(existsSync(join(sibling, "sibling-only.ts"))).toBe(true)
      expect(git(sibling, "rev-parse", "HEAD").trim()).toBe(siblingTip)
      expect(git(repo, "rev-parse", "refs/heads/unrelated").trim()).toBe(siblingTip)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps a copy when the closing linked job holds unpublished detached work", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-44723-detached-"))
    try {
      const { repo } = repoWithRemote(root)
      const job = join(root, "job")
      git(repo, "worktree", "add", "-q", "--detach", job, "main")
      writeFileSync(join(job, "detached.ts"), "export const detached = 1\n")
      git(job, "add", "detached.ts")
      git(job, "commit", "-q", "-m", "detached commit")

      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, job, retentionRoot)
      expect(proof.retention?.kind).toBe("retained")
      expect(proof.publicationDecision?.state).toBe("unpublished")
      expect(proof.publicationDecision?.heads).toEqual(["HEAD"])
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps a copy when the closing linked job holds an unpublished per-worktree refs/worktree ref", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-44723-worktree-ref-"))
    try {
      const { repo } = repoWithRemote(root)
      const job = join(root, "job")
      git(repo, "worktree", "add", "-q", "-b", "published-job", job, "main")
      writeFileSync(join(job, "wip.ts"), "export const wip = 1\n")
      git(job, "add", "wip.ts")
      git(job, "commit", "-q", "-m", "saved only in refs/worktree")
      const wipSha = git(job, "rev-parse", "HEAD").trim()
      git(job, "update-ref", "refs/worktree/saved", wipSha)
      git(job, "reset", "-q", "--hard", "main")

      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, job, retentionRoot)
      expect(proof.retention?.kind).toBe("retained")
      expect(proof.publicationDecision?.state).toBe("unpublished")
      expect(proof.publicationDecision?.heads).toContain("refs/worktree/saved")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reads unknown and keeps a copy when a rebase is in progress in the closing linked job", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-44723-rebase-"))
    try {
      const { repo } = repoWithRemote(root)
      const job = join(root, "job")
      git(repo, "worktree", "add", "-q", "-b", "published-job", job, "main")
      const jobGitDir = git(job, "rev-parse", "--absolute-git-dir").trim()
      mkdirSync(join(jobGitDir, "rebase-merge"), { recursive: true })

      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, job, retentionRoot)
      expect(proof.retention?.kind).toBe("retained")
      expect(proof.publicationDecision?.state).toBe("unknown")
      if (proof.publicationDecision?.state !== "unknown") throw new Error("expected unknown publicationDecision")
      expect(proof.publicationDecision.reason).toContain("rebase-merge")
      if (proof.retention?.kind !== "retained") throw new Error("expected retained receipt")
      const manifest = JSON.parse(readFileSync(proof.retention.manifest, "utf8")) as {
        publicationDecision?: WorktreeRemovalProof["publicationDecision"]
      }
      expect(manifest.publicationDecision).toEqual(proof.publicationDecision)
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("ignores ORIG_HEAD alone when no operation is in progress", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-44723-orig-head-"))
    try {
      const { repo } = repoWithRemote(root)
      const job = join(root, "job")
      git(repo, "worktree", "add", "-q", "-b", "published-job", job, "main")
      const jobGitDir = git(job, "rev-parse", "--absolute-git-dir").trim()
      writeFileSync(join(jobGitDir, "ORIG_HEAD"), `${git(job, "rev-parse", "HEAD").trim()}\n`)

      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, job, retentionRoot)
      expect(proof.retention?.kind).toBe("not-retained")
      expect(proof.publicationDecision?.state).toBe("published")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps a copy when a private per-worktree module store holds an unpublished branch", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-44723-private-module-"))
    try {
      const subRemote = join(root, "sub-origin.git")
      mkdirSync(subRemote, { recursive: true })
      git(subRemote, "init", "-q", "--bare", "-b", "main")
      const subSeed = join(root, "sub-seed")
      createRepository(subSeed, "sub.ts", "export const sub = 1\n")
      git(subSeed, "remote", "add", "origin", subRemote)
      git(subSeed, "push", "-q", "origin", "main")

      const { repo } = repoWithRemote(root)
      git(repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subRemote, "vendor/sub")
      git(repo, "commit", "-q", "-m", "add submodule")
      git(repo, "push", "-q", "origin", "main")

      const job = join(root, "job")
      git(repo, "worktree", "add", "-q", "-b", "published-job", job, "main")
      git(job, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q")
      const subCheckout = join(job, "vendor/sub")
      // Commit on a private branch inside the per-worktree module store, then detach back to published main.
      const publishedSubHead = git(subCheckout, "rev-parse", "HEAD").trim()
      git(subCheckout, "checkout", "-q", "-b", "private-wip")
      writeFileSync(join(subCheckout, "private.ts"), "export const priv = 1\n")
      git(subCheckout, "add", "private.ts")
      git(subCheckout, "commit", "-q", "-m", "private submodule wip")
      git(subCheckout, "checkout", "-q", "--detach", publishedSubHead)

      const retentionRoot = retainRoot(root)
      const { proof } = await removeWithRetention(repo, job, retentionRoot)
      expect(proof.retention?.kind).toBe("retained")
      expect(proof.publicationDecision?.state).toBe("unpublished")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
