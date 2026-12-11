/**
 * A worktree opened before a submodule was removed from the superproject keeps its old submodule
 * checkout as an untracked nested repository (`?? vendor/retired/`). Removal content proof admits
 * that leftover checkout when it is clean, its HEAD and every local branch are on its remote, and
 * it has no stash; otherwise it refuses and names what is unique (#44145).
 *
 * @failure yrd env close and git-super worktree removal treat a clean leftover checkout of a removed
 *   submodule (such as vendor/terminfo.dev after #40995) as unsaved work and refuse with exit 2.
 * @level l2 (real temporary Git repositories, bare remotes, submodules, and linked worktrees)
 * @consumer yrd env close, yrd env-cleanup, and git super worktree remove
 * @reach fs-walk <fixture-only: temporary native Git repositories under tmpdir>
 * @testonly none
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { createLocalGitWorktreeStore, inspectRemovalStatus } from "../src/worktree.ts"
import { canonicalTmpdir, git, retainRoot } from "./fixture.ts"

const roots: string[] = []

afterEach(() => {
  // raw-delete-allow: teardown of this file's own mkdtempSync fixture roots under tmpdir.
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

type RemovedSubmoduleFixture = Readonly<{
  root: string
  superRepo: string
  worktree: string
  leftover: string
  retain: string
}>

function createRemovedSubmoduleFixture(label: string): RemovedSubmoduleFixture {
  const root = mkdtempSync(join(canonicalTmpdir(), `git-super-44145-${label}-`))
  roots.push(root)

  const subRemote = join(root, "retired-remote.git")
  const subSeed = join(root, "retired-seed")
  mkdirSync(subSeed, { recursive: true })
  git(root, "init", "-q", "--bare", "-b", "main", subRemote)
  git(subSeed, "init", "-q", "-b", "main")
  writeFileSync(join(subSeed, ".gitignore"), "node_modules/\n")
  writeFileSync(join(subSeed, "index.ts"), "export const retired = 1\n")
  git(subSeed, "add", ".gitignore", "index.ts")
  git(subSeed, "commit", "-q", "-m", "initial retired submodule")
  git(subSeed, "remote", "add", "origin", subRemote)
  git(subSeed, "push", "-q", "-u", "origin", "main")

  const superRemote = join(root, "super-remote.git")
  const superRepo = join(root, "super")
  mkdirSync(superRepo, { recursive: true })
  git(root, "init", "-q", "--bare", "-b", "main", superRemote)
  git(superRepo, "init", "-q", "-b", "main")
  writeFileSync(join(superRepo, "README.md"), "super\n")
  git(superRepo, "add", "README.md")
  git(superRepo, "commit", "-q", "-m", "initial super")
  git(superRepo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", subRemote, "vendor/retired")
  git(superRepo, "commit", "-q", "-m", "add vendor/retired submodule")
  git(superRepo, "remote", "add", "origin", superRemote)
  git(superRepo, "push", "-q", "-u", "origin", "main")

  // Open a linked worktree BEFORE the submodule removal, with the submodule initialized.
  const worktree = join(root, "wt-before-removal")
  git(superRepo, "worktree", "add", "-q", "-b", "task/44145-fixture", worktree, "main")
  git(worktree, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q", "vendor/retired")
  // Ignored dependency folder inside the leftover checkout (like node_modules in vendor/terminfo.dev).
  mkdirSync(join(worktree, "vendor/retired/node_modules/pkg"), { recursive: true })
  writeFileSync(join(worktree, "vendor/retired/node_modules/pkg/index.js"), "module.exports = 1\n")

  // Remove the submodule on superproject main (just like #40995 removed vendor/terminfo.dev).
  git(superRepo, "rm", "-q", "-f", "vendor/retired")
  git(superRepo, "commit", "-q", "-m", "chore: remove vendor/retired from superproject")
  git(superRepo, "push", "-q", "origin", "main")

  // Advance the worktree past the removal commit: Git leaves the old submodule checkout behind as untracked.
  git(worktree, "merge", "-q", "--ff-only", "origin/main")
  expect(git(worktree, "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=all")).toBe(
    "?? vendor/retired/",
  )

  return {
    root,
    superRepo,
    worktree,
    leftover: join(worktree, "vendor/retired"),
    retain: retainRoot(root),
  }
}

describe("leftover checkout of a removed submodule in removal content proof (#44145)", () => {
  test("admits a clean leftover checkout whose HEAD and branches are on its remote, and removes the worktree", async () => {
    const fx = createRemovedSubmoduleFixture("clean")
    const status = inspectRemovalStatus(fx.worktree)

    expect(status.records).toEqual([])
    expect(status.onRemote?.some((entry) => entry.includes("vendor/retired"))).toBe(true)

    const store = createLocalGitWorktreeStore({ repo: fx.superRepo })
    await store.remove(fx.worktree, { retention: { root: fx.retain, report: () => {} } })
    expect(existsSync(fx.worktree)).toBe(false)
  })

  test("refuses and names an edited file inside the leftover checkout", async () => {
    const fx = createRemovedSubmoduleFixture("edited-file")
    writeFileSync(join(fx.leftover, "index.ts"), "export const retired = 2\n")

    const status = inspectRemovalStatus(fx.worktree)
    expect(status.records).toContain("?? vendor/retired/")
    const reason = status.offRemote?.find((entry) => entry.record === "?? vendor/retired/")?.reason ?? ""
    expect(reason).toContain("vendor/retired")
    expect(reason).toContain("index.ts")
  })

  test("refuses and names an unpushed commit on HEAD inside the leftover checkout", async () => {
    const fx = createRemovedSubmoduleFixture("unpushed-head")
    writeFileSync(join(fx.leftover, "local-only.ts"), "export const local = true\n")
    git(fx.leftover, "add", "local-only.ts")
    git(fx.leftover, "commit", "-q", "-m", "unpushed head work")
    const headShort = git(fx.leftover, "rev-parse", "--short", "HEAD")

    const status = inspectRemovalStatus(fx.worktree)
    expect(status.records).toContain("?? vendor/retired/")
    const reason = status.offRemote?.find((entry) => entry.record === "?? vendor/retired/")?.reason ?? ""
    expect(reason).toContain("vendor/retired")
    expect(reason).toContain(headShort)
    expect(reason).toContain("unpushed head work")
  })

  test("refuses and names an unpushed local branch while HEAD itself is on origin/main", async () => {
    const fx = createRemovedSubmoduleFixture("unpushed-branch")
    const base = git(fx.leftover, "rev-parse", "HEAD")
    git(fx.leftover, "checkout", "-q", "-b", "wip/local-branch")
    writeFileSync(join(fx.leftover, "branch-only.ts"), "export const branchOnly = 1\n")
    git(fx.leftover, "add", "branch-only.ts")
    git(fx.leftover, "commit", "-q", "-m", "unpushed branch commit")
    git(fx.leftover, "checkout", "-q", "--detach", base)

    const status = inspectRemovalStatus(fx.worktree)
    expect(status.records).toContain("?? vendor/retired/")
    const reason = status.offRemote?.find((entry) => entry.record === "?? vendor/retired/")?.reason ?? ""
    expect(reason).toContain("vendor/retired")
    expect(reason).toContain("wip/local-branch")
    expect(reason).toContain("unpushed branch commit")
  })

  test("refuses and names a stash inside the leftover checkout", async () => {
    const fx = createRemovedSubmoduleFixture("stash")
    writeFileSync(join(fx.leftover, "index.ts"), "export const stashed = true\n")
    git(fx.leftover, "stash", "push", "-q", "-m", "saved scratch edit")

    const status = inspectRemovalStatus(fx.worktree)
    expect(status.records).toContain("?? vendor/retired/")
    const reason = status.offRemote?.find((entry) => entry.record === "?? vendor/retired/")?.reason ?? ""
    expect(reason).toContain("vendor/retired")
    expect(reason).toContain("stash")
    expect(reason).toContain("saved scratch edit")
  })

  test("still refuses an unrelated untracked nested git repo that was never a superproject submodule", async () => {
    const fx = createRemovedSubmoduleFixture("never-submodule")
    const strayRemote = join(fx.root, "stray-remote.git")
    const strayDir = join(fx.worktree, "vendor/never-a-submodule")
    mkdirSync(strayDir, { recursive: true })
    git(fx.root, "init", "-q", "--bare", "-b", "main", strayRemote)
    git(strayDir, "init", "-q", "-b", "main")
    writeFileSync(join(strayDir, "file.txt"), "stray\n")
    git(strayDir, "add", "file.txt")
    git(strayDir, "commit", "-q", "-m", "stray initial")
    git(strayDir, "remote", "add", "origin", strayRemote)
    git(strayDir, "push", "-q", "-u", "origin", "main")

    const status = inspectRemovalStatus(fx.worktree)
    expect(status.records).toContain("?? vendor/never-a-submodule/")
    expect(status.records).not.toContain("?? vendor/retired/")
  })
})
