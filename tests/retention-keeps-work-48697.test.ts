/**
 * @failure 48697: the clean-up of retained copies deletes the only copy of work nobody published and reports success: work
 *          in a store inside a store, under a local tag, only in a log, or under no name at all.
 * @level l2 (real copies written by the removal, retired by the real batch)
 * @consumer `git super worktree retention retire-batch` and the nightly clean-up
 * @reach fs-walk <fixture-only: mkdtemp Git repositories and local bare remotes the test owns>
 * @testonly none
 */
import { spawnSync } from "node:child_process"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { deflateSync } from "node:zlib"
import { describe, expect, it } from "vitest"
import { createLocalGitProcess } from "../src/process.ts"
import { retireRetainedBatch } from "../src/retention-batch.ts"
import type { WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { createGitWorktreeStore } from "../src/worktree.ts"
import { canonicalTmpdir, createRepository, git, retainRoot } from "./fixture.ts"

const LOCAL = ["-c", "protocol.file.allow=always"] as const

function published(root: string, name: string): string {
  const remote = join(root, `${name}.git`)
  mkdirSync(remote, { recursive: true })
  git(remote, "init", "-q", "--bare", "-b", "main")
  const repo = join(root, name)
  createRepository(repo, "kept.txt", `${name}\n`)
  git(repo, "remote", "add", "origin", remote)
  git(repo, "push", "-q", "origin", "main")
  return repo
}

function addComponent(repo: string, remote: string, path: string): void {
  git(repo, ...LOCAL, "submodule", "add", "-q", remote, path)
  git(repo, "commit", "-q", "-m", `add ${path}`)
  git(repo, "push", "-q", "origin", "main")
}

const inStore = (store: string, ...args: string[]) =>
  spawnSync("git", ["--git-dir", store, "--work-tree", store, ...args], { encoding: "utf8" })

const work = (repo: string): string => {
  writeFileSync(join(repo, "kept.txt"), "a day of work\n")
  git(repo, "commit", "-q", "-a", "-m", "work")
  return git(repo, "rev-parse", "HEAD")
}

/** Commit, then step back to where the checkout stood: only the log still knows the commit. */
const workLeft = (repo: string): string => {
  const start = git(repo, "rev-parse", "HEAD")
  git(repo, "checkout", "-q", "--detach")
  const made = work(repo)
  git(repo, "checkout", "-q", "--detach", start)
  return made
}

const stashed = (repo: string): string => {
  writeFileSync(join(repo, "kept.txt"), "a day of work\n")
  git(repo, "stash", "push", "-q", "-m", "work")
  return git(repo, "rev-parse", "refs/stash")
}

const branched = (repo: string): string => {
  const made = workLeft(repo)
  git(repo, "branch", "feature", made)
  return made
}

/**
 * A copy of an environment in which `make` worked, as it lay there before removals gave commits a name: no archive name in the
 * lasting stores, and with `collected` not the objects either. Then the batch with --apply (or a preview) over it.
 */
async function retire(
  component: "alpha" | "alpha/beta",
  make: (repo: string) => string | undefined,
  options: Readonly<{ collected?: boolean; elsewhere?: string; apply?: boolean; damage?: string | Uint8Array }> = {},
) {
  const root = mkdtempSync(join(canonicalTmpdir(), "git-super-48697-"))
  try {
    published(root, "beta")
    addComponent(published(root, "alpha"), join(root, "beta.git"), "beta")
    const product = published(root, "product")
    addComponent(product, join(root, "alpha.git"), "alpha")
    git(product, ...LOCAL, "submodule", "update", "-q", "--init", "--recursive")
    const env = join(root, "env")
    git(product, "worktree", "add", "-q", "--detach", env)
    git(env, ...LOCAL, "submodule", "update", "-q", "--init", "--recursive")
    const made = make(join(env, component))
    const common = join(product, ".git")
    const lasting = join(common, "modules", component === "alpha" ? "alpha" : "alpha/modules/beta")
    let proof: WorktreeRemovalProof | undefined
    const kept = retainRoot(root)
    await createGitWorktreeStore({
      repo: product,
      gitProcess: createLocalGitProcess(),
      report: () => undefined,
    }).remove(env, { retention: { root: kept, report: (written) => void (proof = written) } })
    const manifest = proof?.retention?.kind === "retained" ? proof.retention.manifest : undefined
    if (manifest === undefined) throw new Error(`the removal wrote no copy: ${JSON.stringify(proof?.retention)}`)
    for (const store of [join(common, "modules/alpha"), join(common, "modules/alpha/modules/beta")]) {
      for (const name of inStore(store, "for-each-ref", "--format=%(refname)", "refs/archive").stdout.split("\n")) {
        if (name !== "") inStore(store, "update-ref", "-d", name)
      }
      if (options.collected === true) {
        inStore(store, "reflog", "expire", "--expire=now", "--expire-unreachable=now", "--all")
        inStore(store, "gc", "-q", "--prune=now")
      }
    }
    if (options.elsewhere !== undefined) inStore(lasting, "update-ref", options.elsewhere, made!)
    if (options.damage !== undefined) {
      // A fetch from a bundle leaves a pack; one object by itself is damaged more simply.
      const packs = join(lasting, "objects/pack")
      for (const name of readdirSync(packs).filter((entry) => entry.endsWith(".pack"))) {
        const input = readFileSync(join(packs, name))
        for (const part of ["pack", "idx", "rev"]) rmSync(join(packs, name.replace(/pack$/u, part)), { force: true })
        spawnSync("git", ["--git-dir", lasting, "--work-tree", lasting, "unpack-objects", "-q"], { input })
      }
      const blob = inStore(lasting, "rev-parse", `${made!}:kept.txt`).stdout.trim()
      const object = join(lasting, "objects", blob.slice(0, 2), blob.slice(2))
      chmodSync(object, 0o644)
      writeFileSync(object, options.damage)
    }
    const said: string[] = []
    const batch = await retireRetainedBatch({
      entries: [dirname(manifest)],
      root: kept,
      common,
      namespaceRoots: [root],
      artifactDir: join(root, "evidence"),
      apply: options.apply ?? true,
      allowTemporaryArtifactDir: true,
      clock: new Date(Date.now() + 5 * 86_400_000),
      report: (line) => void said.push(line),
    })
    const names =
      made === undefined
        ? []
        : inStore(lasting, "for-each-ref", "--contains", made, "--format=%(refname)")
            .stdout.split("\n")
            .filter((name) => name !== "")
    return {
      row: batch.rows[0],
      stopped: batch.stopped,
      said,
      copy: existsSync(dirname(manifest)),
      made,
      names,
      whole: made !== undefined && inStore(lasting, "rev-list", "--objects", made).status === 0,
    }
  } finally {
    // raw-delete-allow: this isolated mkdtemp root owns every path beneath it
    await rm(root, { recursive: true, force: true })
  }
}

const KINDS: readonly [what: string, make: (repo: string) => string][] = [
  ["a branch", branched],
  ["a local tag", (repo) => (git(repo, "tag", "keep-me", workLeft(repo)), git(repo, "rev-parse", "keep-me"))],
  ["a stash", stashed],
  [
    "a note",
    (repo) => (git(repo, "notes", "add", "-m", "a thought", "HEAD"), git(repo, "rev-parse", "refs/notes/commits")),
  ],
  ["only a log", workLeft],
  ["no name at all", (repo) => git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "work")],
]

describe("a retained copy that is the last to hold a commit", { timeout: 30_000 }, () => {
  describe.each(["alpha", "alpha/beta"] as const)("in %s", (component) => {
    it.each(KINDS)("goes only once the lasting store has the commit under a name: %s", async (_what, make) => {
      const after = await retire(component, make, { collected: true })
      expect(after.stopped).toBeUndefined()
      expect(after.said).toEqual([expect.stringContaining(`kept as refs/archive/preserve-worktree/${after.made}`)])
      expect(after.names, after.row?.reason).toEqual([`refs/archive/preserve-worktree/${after.made}`])
      expect(after.whole).toBe(true)
      expect(after.copy).toBe(false)
      expect(after.row?.outcome).toBe("retired")
      expect(after.row?.reason).toContain(after.made?.slice(0, 12))
    })
  })

  it.each([
    ["the object still lies in the lasting store without a name", undefined],
    ["another branch has it there, which may go tomorrow", "refs/heads/another"],
    ["another branch of the server had it", "refs/remotes/origin/another"],
  ])("isn't safe because %s", async (_what, elsewhere) => {
    const after = await retire("alpha", workLeft, { ...(elsewhere === undefined ? {} : { elsewhere }) })
    expect(after.said).toEqual([expect.stringContaining(`kept as refs/archive/preserve-worktree/${after.made}`)])
    expect(after.names.filter((name) => name !== elsewhere)).toEqual([`refs/archive/preserve-worktree/${after.made}`])
    expect(after.copy).toBe(false)
  })

  it("stays in a preview, which writes no name and says how many commits need one", async () => {
    const after = await retire("alpha", workLeft, { collected: true, apply: false })
    expect(after.names).toEqual([])
    expect(after.said).toEqual([])
    expect(after.copy).toBe(true)
    expect(after.row?.reason).toContain("1 commit(s) need a name first")
  })

  it.each([
    ["is cut short", ""],
    ["has other content", deflateSync("blob 14\0another story\n")],
  ])("stays when an object of its commit %s in the lasting store", async (_what, damage) => {
    const after = await retire("alpha", branched, { damage })
    expect(after.row?.outcome).toBe("kept")
    expect(after.said).toEqual([])
    expect(after.row?.reason).toMatch(/its work could not be given a name or read back/u)
    expect(after.copy).toBe(true)
  })

  it("goes without a new name when it holds nothing of its own", async () => {
    const after = await retire("alpha", () => undefined, { collected: true })
    expect(after.said).toEqual([])
    expect(after.row?.outcome).toBe("retired")
    expect(after.copy).toBe(false)
  })
})
