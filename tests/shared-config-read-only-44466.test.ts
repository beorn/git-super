/**
 * A linked worktree's submodule configuration lands in that worktree's own `config.worktree`, never in the
 * config every worktree of the repository shares, and git reads it back there (hh#44466). Shared main's
 * `.git/config` and its `modules/<name>/config` stores are read-only to a sandboxed seat, so a slot's open that
 * wrote either was refused outright — and unsandboxed it left `submodule.<name>.url` pointing at a deleted slot
 * (hh 43911) and moved ag's `core.worktree` (2a-measure writer a).
 *
 * @failure yrd env open rewrites the shared `.git/config` (submodule.alternateLocation, `submodule init` urls) or
 *   migrates a superproject main worktree's module store config, and fails under the read-only grant.
 * @level l2 (real temporary Git repositories, submodules and linked worktrees)
 * @consumer yrd env open (yrd-bay provision: prepareRoot and materializeSubmodules)
 * @reach fs-walk <fixture-only: temporary native Git repositories under tmpdir>
 * @testonly none
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"
import { afterEach, describe, expect, test } from "vitest"
import { cleanGitRepositoryEnvironment } from "../src/git.ts"
import { createLocalGitProcess } from "../src/process.ts"
import {
  configureSubmoduleAlternatePolicy,
  initializeSubmodulesInWorktreeConfig,
  materializeSubmodulesWithProcess,
  type SubmoduleGit,
} from "../src/submodules.ts"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import { canonicalTmpdir, createProductFixture, git, type ProductFixture } from "./fixture.ts"

const roots: string[] = []

afterEach(() => {
  // raw-delete-allow: teardown of this file's own mkdtempSync fixture roots under tmpdir.
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const env = {
  ...cleanGitRepositoryEnvironment(process.env),
  GIT_ALLOW_PROTOCOL: "file",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
}
const native = createLocalGitProcess(env)
const submoduleGit: SubmoduleGit = { run: (repo, args) => native.run({ repo, args }) }

/** git with a non-zero exit as data, for the native commands whose stderr is the evidence. */
function gitResult(cwd: string, ...args: string[]): Readonly<{ code: number; stdout: string; stderr: string }> {
  const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" })
  return { code: result.status ?? 1, stdout: result.stdout.trim(), stderr: result.stderr.trim() }
}

function fixture(label: string): ProductFixture & Readonly<{ root: string; shared: string }> {
  const root = mkdtempSync(join(canonicalTmpdir(), `git-super-44466-${label}-`))
  roots.push(root)
  const product = createProductFixture(root)
  git(product.product, "config", "extensions.worktreeConfig", "true")
  return { ...product, root, shared: join(product.product, ".git", "config") }
}

function linked(product: string, root: string, name: string): string {
  const path = join(root, name)
  git(product, "worktree", "add", "-q", "--detach", path, "HEAD")
  return path
}

describe("a linked worktree's submodule config stays in that worktree (hh#44466)", () => {
  test.each(["present", "absent"])(
    "materialization leaves the shared config byte-identical when its submodule urls are %s",
    async (urls) => {
      const f = fixture(`materialize-${urls}`)
      if (urls === "absent") {
        git(f.product, "config", "--remove-section", "submodule.packages/alpha")
        git(f.product, "config", "--remove-section", "submodule.vendor/beta")
      }
      const candidate = linked(f.product, f.root, "candidate")
      const before = readFileSync(f.shared, "utf8")

      const result = await materializeSubmodulesWithProcess(native, {
        worktree: candidate,
        referenceWorktree: f.product,
      })

      expect(result.code, result.stderr).toBe(0)
      expect(readFileSync(f.shared, "utf8")).toBe(before)
      expect(git(candidate, "config", "--worktree", "--get", "submodule.alternateLocation")).toBe("superproject")
      expect(git(candidate, "config", "--worktree", "--get", "submodule.alternateErrorStrategy")).toBe("info")
      if (urls === "absent") {
        expect(git(candidate, "config", "--worktree", "--get", "submodule.packages/alpha.url")).toBe(f.alpha)
        expect(gitResult(f.product, "config", "--get", "submodule.packages/alpha.url").code).toBe(1)
      }
      // Native git reads the per-worktree registration: initialized ("-" would mean uninitialized), at its pin.
      const status = spawnSync("git", ["-C", candidate, "submodule", "status", "packages/alpha"], {
        env,
        encoding: "utf8",
      })
      expect(status.stdout.startsWith(` ${f.alphaBase} packages/alpha`), status.stdout + status.stderr).toBe(true)
    },
  )

  test.each(["", "vendor"])(
    "per-worktree init writes what native `git submodule init` writes, to the worktree's own file (submodule.active=%j)",
    async (pathspec) => {
      const f = fixture("parity")
      git(f.product, "config", "-f", ".gitmodules", "submodule.packages/alpha.url", "../alpha")
      git(f.product, "config", "-f", ".gitmodules", "submodule.packages/alpha.update", "merge")
      git(f.product, "config", "-f", ".gitmodules", "submodule.vendor/beta.update", "none")
      git(f.product, "commit", "-q", "-am", "relative url and update policies")
      const nativeClone = join(f.root, "native")
      const scopedClone = join(f.root, "scoped")
      git(f.root, "clone", "-q", f.product, nativeClone)
      git(f.root, "clone", "-q", f.product, scopedClone)
      git(scopedClone, "config", "extensions.worktreeConfig", "true")
      if (pathspec !== "") {
        git(nativeClone, "config", "submodule.active", pathspec)
        git(scopedClone, "config", "submodule.active", pathspec)
      }
      const slot = linked(scopedClone, f.root, "slot")
      const before = readFileSync(join(scopedClone, ".git", "config"), "utf8")

      const nativeInit = gitResult(nativeClone, "submodule", "init", "--", "packages/alpha", "vendor/beta")
      expect(nativeInit.code, nativeInit.stderr).toBe(0)
      const result = await initializeSubmodulesInWorktreeConfig(
        submoduleGit,
        slot,
        [
          { name: "packages/alpha", path: "packages/alpha" },
          { name: "vendor/beta", path: "vendor/beta" },
        ],
        "HEAD:.gitmodules",
      )

      expect(result.code, result.stderr).toBe(0)
      expect(readFileSync(join(scopedClone, ".git", "config"), "utf8")).toBe(before)
      const submoduleKeys = (cwd: string, ...scope: string[]) =>
        git(cwd, "config", ...scope, "--get-regexp", "^submodule\\.")
          .split("\n")
          .toSorted()
      expect(submoduleKeys(slot, "--worktree")).toEqual(
        submoduleKeys(nativeClone, "--local").filter((row) => !row.startsWith("submodule.active ")),
      )
      expect(submoduleKeys(slot, "--worktree")).toContain(`submodule.packages/alpha.url ${f.alpha}`)
      expect(submoduleKeys(slot, "--worktree")).toContain("submodule.vendor/beta.update none")
      if (pathspec !== "") expect(submoduleKeys(slot, "--worktree")).not.toContain("submodule.vendor/beta.active true")
    },
  )

  test("native clone honours the per-worktree url and alternateLocation", async () => {
    const f = fixture("native-clone")
    git(f.product, "config", "--remove-section", "submodule.packages/alpha")
    git(f.product, "config", "--remove-section", "submodule.vendor/beta")
    // A superproject alternate in the standard layout: with alternateLocation=superproject, a submodule clone
    // borrows from <alternate>/modules/<name>. Without it, nothing is borrowed.
    const mirror = join(f.root, "mirror")
    git(f.root, "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", f.product, mirror)
    git(f.product, "repack", "-adq")
    const alternates = join(f.product, ".git", "objects", "info", "alternates")
    spawnSync("sh", ["-c", `printf '%s\\n' "$1" >> "$2"`, "sh", join(mirror, ".git", "objects"), alternates])
    const slot = linked(f.product, f.root, "slot")
    const before = readFileSync(f.shared, "utf8")

    expect((await configureSubmoduleAlternatePolicy(submoduleGit, slot, "--worktree")).code).toBe(0)
    const initialized = await initializeSubmodulesInWorktreeConfig(
      submoduleGit,
      slot,
      [
        { name: "packages/alpha", path: "packages/alpha" },
        { name: "vendor/beta", path: "vendor/beta" },
      ],
      "HEAD:.gitmodules",
    )
    expect(initialized.code, initialized.stderr).toBe(0)
    // No shared url exists, so a clone that succeeds read the per-worktree one.
    const borrowed = gitResult(slot, "-c", "protocol.file.allow=always", "submodule", "update", "--", "packages/alpha")
    const control = gitResult(
      slot,
      "-c",
      "protocol.file.allow=always",
      "-c",
      "submodule.alternateLocation=no",
      "submodule",
      "update",
      "--",
      "vendor/beta",
    )

    expect(borrowed.code, borrowed.stderr).toBe(0)
    expect(control.code, control.stderr).toBe(0)
    expect(readFileSync(f.shared, "utf8")).toBe(before)
    expect(git(join(slot, "packages/alpha"), "rev-parse", "HEAD")).toBe(f.alphaBase)
    const alphaAlternates = git(join(slot, "packages/alpha"), "rev-parse", "--git-path", "objects/info/alternates")
    expect(readFileSync(alphaAlternates, "utf8")).toContain(join(mirror, ".git", "modules", "packages", "alpha"))
    const betaAlternates = git(join(slot, "vendor/beta"), "rev-parse", "--git-path", "objects/info/alternates")
    expect(existsSync(betaAlternates)).toBe(false)
  })
})

describe("prepareRoot never migrates a superproject main worktree's module store (hh#44466)", () => {
  test("refuses by name with the owner's migration, and writes nothing", async () => {
    const f = fixture("module-store")
    const submodule = join(f.product, "packages", "alpha")
    const store = join(f.product, ".git", "modules", "packages", "alpha")
    const config = join(store, "config")
    const coreWorktree = git(submodule, "config", "--local", "--get", "core.worktree")
    const before = readFileSync(config, "utf8")

    await expect(
      createLocalGitWorktreeStore({ repo: submodule, env }).prepareRoot(join(f.root, "bays"), false),
    ).rejects.toThrow(
      `${submodule} is a submodule of ${f.product}'s main worktree, so its config is the superproject's shared ` +
        `module store`,
    )
    await expect(
      createLocalGitWorktreeStore({ repo: submodule, env }).prepareRoot(join(f.root, "bays"), false),
    ).rejects.toThrow(`git -C ${submodule} config --worktree core.worktree ${coreWorktree}`)
    expect(readFileSync(config, "utf8")).toBe(before)
    expect(existsSync(join(store, "config.worktree"))).toBe(false)
  })
})
