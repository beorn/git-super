/**
 * @failure 48697: `worktree remove --retain` leaves out the copy because a quick look finds nothing unpublished, or lets a
 *          dirty worktree die; 40856: it asks a remote.
 * @level l1
 * @consumer yrd env close --retain
 * @reach fs-walk <fixture-only: mkdtemp Git repositories and one local bare remote the test owns>
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import { retainedManifestOf, type WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { canonicalTmpdir, createRepository, git, retainRoot } from "./fixture.ts"

const LOCAL = ["-c", "protocol.file.allow=always"] as const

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

describe("worktree remove --retain", () => {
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
})

describe("the certificate of a retained copy (#48697)", () => {
  it("names the commits that got a name, and those only the folder's own log knew", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-48697-certificate-"))
    try {
      repoWithRemote(join(root, "alpha"))
      const { repo } = repoWithRemote(root)
      git(repo, ...LOCAL, "submodule", "add", "-q", join(root, "alpha/origin.git"), "alpha")
      git(repo, "commit", "-q", "-m", "alpha")
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "--detach", linked, "main")
      git(linked, ...LOCAL, "submodule", "update", "-q", "--init")
      const undone = (at: string) => {
        git(at, "commit", "-q", "--allow-empty", "-m", "work")
        const commit = git(at, "rev-parse", "HEAD")
        git(at, "reset", "-q", "--hard", "HEAD~1")
        return commit
      }
      const inAlpha = undone(join(linked, "alpha"))
      const inRoot = undone(linked)
      const lines: string[] = []
      const proofs: WorktreeRemovalProof[] = []
      await createLocalGitWorktreeStore({ repo, report: (line) => void lines.push(line) }).remove(linked, {
        retention: { root: retainRoot(root), report: (proof) => void proofs.push(proof) },
      })
      const manifest = JSON.parse(readFileSync(retainedManifestOf(proofs[0]!), "utf8")) as unknown
      expect(manifest).toMatchObject({
        commits: {
          kept: [{ repository: join(repo, ".git/modules/alpha"), commit: inAlpha }],
          onlyInRootLog: [inRoot],
          notCompared: "loose objects other than commits",
        },
      })
      expect(lines.join("")).toContain(
        `1 commit(s) only its own log knew, still in ${join(repo, ".git")} without a name: ${inRoot}`,
      )
      expect(git(repo, "cat-file", "-t", inRoot)).toBe("commit")
    } finally {
      // raw-delete-allow: this isolated mkdtemp root owns every path beneath it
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

  it("a dry run runs no fetch or ls-remote, removes nothing and leaves every Git file as it was", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-40856-dry-run-"))
    try {
      const { repo } = repoWithRemote(root)
      const linked = join(root, "env")
      git(repo, "worktree", "add", "-q", "-b", "dev", linked, "main")
      const { env, calls } = recordingGitEnv(root)
      const retention = { root: retainRoot(root), report: () => undefined }
      const gitFiles = () =>
        Object.fromEntries(
          readdirSync(join(repo, ".git"), { recursive: true, withFileTypes: true })
            .filter((entry) => entry.isFile())
            .map((entry) => join(entry.parentPath, entry.name))
            .map((file) => [file, readFileSync(file).toString("base64")]),
        )
      const before = gitFiles()
      await createLocalGitWorktreeStore({ repo, env }).remove(linked, { dryRun: true, retention })
      expect(gitFiles()).toEqual(before)

      git(repo, "config", "extensions.worktreeConfig", "true")
      git(repo, "config", "core.bare", "true")
      const bare = gitFiles()
      const refused = createLocalGitWorktreeStore({ repo, env }).remove(linked, { dryRun: true, retention })
      await expect(refused).rejects.toThrow(/work tree/u)
      expect(gitFiles()).toEqual(bare)
      git(repo, "config", "--unset", "core.bare")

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

  it("a removal writes the copy although everything is published, and asks no remote either", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-48697-published-"))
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
      expect(transportCalls(calls())).toEqual([])
      expect(proofs[0]?.retention?.kind).toBe("retained")
    } finally {
      await rm(root, { recursive: true, force: true })
    }
  })
})
