/**
 * @reach fs-walk <fixture-only: superPull and git-super CLI use mkdtempSync(canonicalTmpdir()) repos>
 */
import { afterEach, describe, expect, onTestFinished, test, vi } from "vitest"
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import { spawn } from "node:child_process"
import { runCli } from "../src/cli.ts"
import { acquireExclusive, createExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type Exclusive } from "../src/exclusive.ts"
import {
  adaptProcessGit,
  createLocalGitProcess,
  type GitProcess,
  type GitProcessRequest,
  type GitProcessResult,
} from "../src/process.ts"
import { superPull } from "../src/pull.ts"
import { materializeSubmodulesWithProcess } from "../src/submodules.ts"
import { superSubmodulePrepare } from "../src/submodule-prepare.ts"
import type { GitSuperResult } from "../src/result.ts"
import {
  addNestedAlphaSubmodule,
  advanceRepository,
  bumpNestedAlphaSubmodule,
  bumpProductSubmodules,
  canonicalTmpdir as tmpdir,
  createProductFixture,
  createRepository,
  git,
} from "./fixture.ts"

const roots: string[] = []
const gitSuperBin = fileURLToPath(new URL("../bin/git-super", import.meta.url))

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function outputSink(): { output: string; write(value: string): void } {
  return {
    output: "",
    write(value) {
      this.output += value
    },
  }
}

describe("git super pull --ff-only", () => {
  /**
   * @failure A submodule parent mistakes its own module directory for a separate reference and cannot initialize an added child (26996).
   * @level l1
   * @consumer git-super pull from an initialized submodule
   * @testonly none
   */
  test("pulls an added child when the pulling parent is itself a submodule", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-submodule-parent-"))
    roots.push(root)
    const fixture = addNestedAlphaSubmodule(createProductFixture(root))
    const checkout = join(root, "checkout")
    vi.stubEnv("GIT_CONFIG_COUNT", "1")
    vi.stubEnv("GIT_CONFIG_KEY_0", "protocol.file.allow")
    vi.stubEnv("GIT_CONFIG_VALUE_0", "always")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    git(root, "clone", "-q", "--recurse-submodules", fixture.product, checkout)
    const parent = join(checkout, "packages/alpha")
    expect(git(parent, "rev-parse", "--show-superproject-working-tree")).toBe(checkout)
    const leaf = join(root, "new-leaf")
    const leafPin = createRepository(leaf, "new-leaf.txt", "selected new leaf\n")
    git(fixture.alpha, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "apps/new-leaf")
    git(fixture.alpha, "commit", "-q", "-am", "add nested child")
    const target = git(fixture.alpha, "rev-parse", "HEAD")
    const rootBefore = git(checkout, "rev-parse", "HEAD")
    const warnings = outputSink()
    const result = await superPull({
      repo: parent,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      warn: (message) => warnings.write(message),
    })
    expect(result.state, JSON.stringify(result.detail)).toBe("updated")
    expect(result.partial).toBe(false)
    expect(git(parent, "rev-parse", "HEAD")).toBe(target)
    expect(git(join(parent, "apps/new-leaf"), "rev-parse", "HEAD")).toBe(leafPin)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(rootBefore)
    expect(warnings.output).toContain("used no reference store for 1 of 1 gitlinks: apps/new-leaf")
  })

  /**
   * @failure Pull follows a selected checkout's symlink ancestor while checking private directory emptiness (27058 AC3/AC5).
   * @level l1
   * @consumer git-super pull
   * @testonly none
   */
  test("refuses an excluded symlink ancestor before fetching", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-private-ancestor-"))
    roots.push(root)
    const owner = join(root, "owner")
    createRepository(owner, "README.md", "parent\n")
    const outside = join(root, "outside")
    mkdirSync(join(outside, "item"), { recursive: true })
    symlinkSync(outside, join(owner, "private"), "dir")
    git(owner, "remote", "add", "origin", owner)
    const before = git(owner, "rev-parse", "HEAD")
    const requests: GitProcessRequest[] = []
    const local = createLocalGitProcess()
    const result = await superPull({
      repo: owner,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      excludedSubmodules: ["private/item"],
      git: {
        run(request) {
          requests.push(request)
          return local.run(request)
        },
      },
    })
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "excluded-submodule-unsafe", paths: ["private/item"] },
    })
    expect(result.detail?.message).toContain("unsafe-ancestor")
    expect(requests.some((request) => request.args[0] === "fetch")).toBe(false)
    expect(requests.every((request) => request.repo === owner)).toBe(true)
    expect(git(owner, "rev-parse", "HEAD")).toBe(before)
  })

  /**
   * @failure Pull loses private selection beneath an included addition, or scans private content there before refusing (27058 AC3/AC5).
   * @level l1
   * @consumer git-super pull
   * @testonly none
   */
  test.each(["absent", "nonempty", "changed-under-lock"])(
    "applies private selection beneath an added included parent with %s checkout",
    async (condition) => {
      const root = mkdtempSync(join(tmpdir(), "git-super-pull-private-added-parent-"))
      roots.push(root)
      const fixture = createProductFixture(root)
      const checkout = join(root, "checkout")
      git(root, "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", fixture.product, checkout)
      const gamma = join(root, "gamma")
      const leaf = join(root, "leaf")
      createRepository(gamma, "gamma.ts", "export const gamma = 1\n")
      createRepository(leaf, "private.txt", "fixture private content\n")
      git(gamma, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leaf, "private/leaf")
      git(gamma, "commit", "-q", "-m", "add private leaf")
      git(fixture.product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", gamma, "vendor/gamma")
      git(fixture.product, "commit", "-q", "-m", "add included gamma")
      const excluded = "vendor/gamma/private/leaf"
      const privateCheckout = join(checkout, excluded)
      const before = git(checkout, "rev-parse", "HEAD")
      const target = git(fixture.product, "rev-parse", "HEAD")
      const addPrivateContent = () => {
        mkdirSync(privateCheckout, { recursive: true })
        writeFileSync(join(privateCheckout, "private.txt"), "preserve me\n")
      }
      if (condition === "nonempty") addPrivateContent()
      vi.stubEnv("GIT_CONFIG_COUNT", "1")
      vi.stubEnv("GIT_CONFIG_KEY_0", "protocol.file.allow")
      vi.stubEnv("GIT_CONFIG_VALUE_0", "always")
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
      const local = createLocalGitProcess()
      const privateRequests: GitProcessRequest[] = []
      const process: GitProcess = {
        run(request) {
          if (
            request.repo === privateCheckout ||
            request.repo.startsWith(`${privateCheckout}/`) ||
            (request.args.includes("--others") &&
              request.args.includes("vendor/gamma") &&
              existsSync(join(privateCheckout, "private.txt")))
          ) {
            privateRequests.push(request)
            throw new Error(`private checkout content was probed through ${request.repo}: ${request.args.join(" ")}`)
          }
          return local.run(request)
        },
      }
      const warnings = outputSink()
      const exclusive: Exclusive = {
        async run(operation) {
          if (condition === "changed-under-lock") addPrivateContent()
          return operation()
        },
      }
      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        excludedSubmodules: [excluded],
        git: process,
        exclusive,
        warn: (message) => warnings.write(message),
      })
      expect(privateRequests).toEqual([])
      if (condition === "absent") {
        expect(result).toMatchObject({
          state: "updated",
          partial: false,
          notCompared: [{ path: excluded, reason: "excluded" }],
        })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
        expect(existsSync(join(privateCheckout, ".git"))).toBe(false)
        expect(readdirSync(privateCheckout)).toEqual([])
        expect(warnings.output).toContain(`${excluded}: component excluded, not compared`)
      } else {
        expect(result).toMatchObject({
          state: "failed",
          partial: false,
          detail: { code: "excluded-submodule-unsafe", paths: [excluded] },
        })
        expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
        expect(readFileSync(join(privateCheckout, "private.txt"), "utf8")).toBe("preserve me\n")
      }
    },
  )

  /**
   * @failure Pull drops known private skips on a later plan refusal or materializes an excluded target addition (27058 AC3/AC5).
   * @level l1
   * @consumer git-super pull and CLI
   * @testonly none
   */
  test.each(["cli", "added", "later-plan-refusal"])("preserves private pull observations for %s", async (mode) => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-private-observations-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(root, "checkout")
    git(root, "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", fixture.product, checkout)
    const excluded = mode === "added" ? "vendor/gamma" : "packages/alpha"
    const privateCheckout = join(checkout, excluded)
    if (mode === "added") {
      const gamma = join(root, "gamma")
      createRepository(gamma, "gamma.ts", "export const gamma = 1\n")
      git(fixture.product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", gamma, excluded)
      git(fixture.product, "commit", "-q", "-m", "add private gamma")
    } else {
      git(checkout, "submodule", "deinit", "-f", "--", excluded)
      advanceRepository(fixture.product, "README.md", "next\n")
    }
    if (mode === "later-plan-refusal") git(checkout, "submodule", "deinit", "-f", "--", "vendor/beta")
    const before = git(checkout, "rev-parse", "HEAD")
    const target = git(fixture.product, "rev-parse", "HEAD")
    const stderr = outputSink()
    if (mode === "cli") {
      const stdout = outputSink()
      const code = await runCli(
        ["--repo", checkout, "pull", "--ff-only", "--exclude-submodule", excluded, "origin", "main", "--json"],
        stdout,
        stderr,
      )
      expect(code).toBe(0)
      expect(JSON.parse(stdout.output)).toMatchObject({
        state: "updated",
        notCompared: [{ path: excluded, reason: "excluded" }],
      })
    } else {
      const local = createLocalGitProcess()
      const privateRequests: GitProcessRequest[] = []
      const process: GitProcess = {
        run(request) {
          if (request.repo === privateCheckout || request.repo.startsWith(`${privateCheckout}/`)) {
            privateRequests.push(request)
            throw new Error(`private checkout was probed: ${request.repo}`)
          }
          return local.run(request)
        },
      }
      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        excludedSubmodules: [excluded],
        git: process,
        warn: (message) => stderr.write(message),
      })
      expect(privateRequests).toEqual([])
      expect(result).toMatchObject({
        state: mode === "added" ? "updated" : "failed",
        partial: false,
        notCompared: [{ path: excluded, reason: "excluded" }],
      })
      if (mode === "later-plan-refusal") {
        expect(result.detail).toMatchObject({ code: "submodule-not-initialized", paths: ["vendor/beta"] })
      } else {
        expect(existsSync(join(privateCheckout, ".git"))).toBe(false)
        if (existsSync(privateCheckout)) expect(readdirSync(privateCheckout)).toEqual([])
      }
    }
    expect(stderr.output).toContain(`${excluded}: component excluded, not compared`)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(mode === "later-plan-refusal" ? before : target)
  })

  /**
   * @failure A declared private empty checkout is probed as a repository or blocks included updates (27058 AC3/AC5).
   * @level l1
   * @consumer git-super pull
   * @testonly none
   */
  test("excludes an empty private checkout without probing or consuming its retained store", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-excluded-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(root, "checkout")
    git(root, "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", fixture.product, checkout)
    const excluded = "packages/alpha"
    const privateCheckout = join(checkout, excluded)
    const store = git(checkout, "rev-parse", "--path-format=absolute", "--git-path", `modules/${excluded}`)
    git(checkout, "submodule", "deinit", "-f", "--", excluded)
    expect(readdirSync(privateCheckout)).toEqual([])
    expect(existsSync(store)).toBe(true)
    const target = bumpProductSubmodules(fixture)
    const includedTarget = git(fixture.product, "rev-parse", `${target}:vendor/beta`)
    const local = createLocalGitProcess()
    const privateRequests: GitProcessRequest[] = []
    const process: GitProcess = {
      run(request) {
        if (request.args.includes("--others") && request.args.includes(excluded)) {
          throw new Error(`parent attempted to enumerate excluded private content: ${excluded}`)
        }
        if (
          request.repo === privateCheckout ||
          request.repo.startsWith(`${privateCheckout}/`) ||
          request.repo === store ||
          request.repo.startsWith(`${store}/`)
        ) {
          privateRequests.push(request)
          throw new Error(`excluded private repository was probed: ${request.repo}`)
        }
        return local.run(request)
      },
    }
    const warnings = outputSink()
    const options = {
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      excludedSubmodules: [excluded],
      git: process,
      warn: (message: string) => warnings.write(message),
    }
    const result = await superPull(options)
    expect(privateRequests).toEqual([])
    expect(result).toMatchObject({
      state: "updated",
      partial: false,
      notCompared: [{ path: excluded, reason: "excluded" }],
    })
    expect(warnings.output).toContain(excluded)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(git(join(checkout, "vendor/beta"), "rev-parse", "HEAD")).toBe(includedTarget)
    expect(readdirSync(privateCheckout)).toEqual([])
    expect(git(checkout, "rev-parse", "--path-format=absolute", "--git-path", `modules/${excluded}`)).toBe(store)
    expect(existsSync(store)).toBe(true)
  })

  /**
   * @failure Exclusion must not let pull move the root over a checkout with private content (27058 AC5).
   * @level l1
   * @consumer git-super pull
   * @testonly none
   */
  test.each(["initialized", "nonempty", "symlink", "changed-under-lock"])(
    "refuses an excluded private checkout that is %s before moving the root",
    async (condition) => {
      const root = mkdtempSync(join(tmpdir(), "git-super-pull-private-unsafe-"))
      roots.push(root)
      const fixture = createProductFixture(root)
      const checkout = join(root, "checkout")
      git(root, "-c", "protocol.file.allow=always", "clone", "-q", "--recurse-submodules", fixture.product, checkout)
      const excluded = "packages/alpha"
      const privateCheckout = join(checkout, excluded)
      if (condition !== "initialized") git(checkout, "submodule", "deinit", "-f", "--", excluded)
      if (condition === "nonempty") writeFileSync(join(privateCheckout, "private.txt"), "preserve me\n")
      if (condition === "symlink") {
        rmSync(privateCheckout, { recursive: true })
        symlinkSync(fixture.alpha, privateCheckout, "dir")
      }
      advanceRepository(fixture.product, "README.md", "next\n")
      const before = git(checkout, "rev-parse", "HEAD")
      const local = createLocalGitProcess()
      const privateRequests: GitProcessRequest[] = []
      const process: GitProcess = {
        run(request) {
          if (request.repo === privateCheckout || request.repo.startsWith(`${privateCheckout}/`)) {
            privateRequests.push(request)
            throw new Error(`private checkout was probed: ${request.repo}`)
          }
          return local.run(request)
        },
      }
      let lockEntered = false
      const exclusive: Exclusive = {
        async run(operation) {
          lockEntered = true
          if (condition === "changed-under-lock") writeFileSync(join(privateCheckout, "private.txt"), "preserve me\n")
          return operation()
        },
      }
      const warnings = outputSink()
      const options = {
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        excludedSubmodules: [excluded],
        git: process,
        exclusive,
        warn: (message: string) => warnings.write(message),
      }
      const result = await superPull(options)
      expect(privateRequests).toEqual([])
      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "excluded-submodule-unsafe", paths: [excluded] },
      })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
      expect(lockEntered).toBe(condition === "changed-under-lock")
    },
  )

  /**
   * @failure Pull discovers the parent as an uninitialized child and reads or fetches child commits in the wrong repository (26264).
   * @level l1
   * @consumer git-super pull
   * @testonly none
   */
  test("refuses an empty child directory by name before reading its parent as the child", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-uninitialized-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(root, "checkout")
    git(root, "clone", "-q", fixture.product, checkout)
    advanceRepository(fixture.product, "README.md", "next\n")
    const before = git(checkout, "rev-parse", "HEAD")
    const result = await superPull({ repo: checkout, repository: "origin", refspecs: ["main"], ffOnly: true })
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "submodule-not-initialized", paths: ["packages/alpha"] },
    })
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
  })

  /**
   * @failure A target that ADDS a submodule is refused as not initialized, and the printed remedy cannot work because
   * the new path is not in the index until the pull moves HEAD: shared main froze on vendor/brain8, whose module store
   * a git-super merge had already prepared (26972).
   * @level l1
   * @consumer git-super pull
   * @testonly none
   */
  test.each([
    { store: "no module store", prepare: false, failure: "none", linked: false, cold: false },
    { store: "a module store a git-super merge prepared", prepare: true, failure: "none", linked: false, cold: false },
    { store: "a linked worktree canonical prepared owner", prepare: true, failure: "none", linked: true, cold: false },
    {
      store: "a primary module store missing the incoming pin",
      prepare: true,
      failure: "none",
      linked: false,
      cold: true,
    },
    { store: "a throwing materializer after root update", prepare: true, failure: "throw" },
    { store: "a timed-out materializer", prepare: true, failure: "timeout" },
    { store: "an unreadable HEAD", prepare: true, failure: "head" },
    { store: "a mismatched HEAD", prepare: true, failure: "mismatch" },
  ])(
    "initializes a submodule the target adds, from $store, at its gitlink (26972)",
    async ({ prepare, failure, linked, cold }) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-added-"))
      roots.push(fixtureRoot)
      const fixture = createProductFixture(fixtureRoot)
      const checkout = join(fixtureRoot, "checkout")
      const primary = linked ? join(fixtureRoot, "primary") : checkout
      git(
        fixtureRoot,
        "-c",
        "protocol.file.allow=always",
        "clone",
        "-q",
        "--recurse-submodules",
        fixture.product,
        primary,
      )
      if (linked) {
        git(primary, "worktree", "add", "-q", "-b", "task/pull-added", checkout, "HEAD")
      }
      const gamma = join(fixtureRoot, "gamma")
      createRepository(gamma, "gamma.ts", "export const gamma = 1\n")
      git(fixture.product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", gamma, "vendor/gamma")
      git(fixture.product, "commit", "-q", "-m", "add gamma")
      let target = git(fixture.product, "rev-parse", "HEAD")
      let gammaTarget = git(fixture.product, "rev-parse", `${target}:vendor/gamma`)
      // The fixture's remotes are local paths, which git refuses to clone for a submodule unless asked; real ones are ssh.
      vi.stubEnv("GIT_CONFIG_COUNT", "1")
      vi.stubEnv("GIT_CONFIG_KEY_0", "protocol.file.allow")
      vi.stubEnv("GIT_CONFIG_VALUE_0", "always")
      onTestFinished(() => {
        vi.unstubAllEnvs()
      })
      if (linked) {
        const initialized = await materializeSubmodulesWithProcess(createLocalGitProcess(), {
          worktree: checkout,
          referenceWorktree: primary,
        })
        expect(initialized).toMatchObject({ code: 0, borrowed: 2, unreferenced: 0 })
      }
      if (prepare) {
        git(checkout, "fetch", "-q", "origin")
        const prepared = await superSubmodulePrepare({ repo: checkout, commit: target, remote: "origin" })
        expect(prepared.detail).toBeUndefined()
        expect(prepared.submodules.map(({ path }) => path)).toContain("vendor/gamma")
      }

      if (cold) {
        gammaTarget = advanceRepository(gamma, "gamma.ts", "export const gamma = 2\n")
        git(join(fixture.product, "vendor/gamma"), "fetch", "-q", "origin")
        git(join(fixture.product, "vendor/gamma"), "checkout", "-q", "--detach", gammaTarget)
        git(fixture.product, "commit", "-q", "-am", "move added gamma pin after preparation")
        target = git(fixture.product, "rev-parse", "HEAD")
        expect(git(join(primary, ".git/modules/vendor/gamma"), "rev-parse", "HEAD")).not.toBe(gammaTarget)
      }
      const warnings = outputSink()
      const local = createLocalGitProcess()
      const requests: GitProcessRequest[] = []
      const process: GitProcess = {
        run: (request) => {
          requests.push(request)
          if (
            (failure === "throw" || failure === "timeout") &&
            request.repo === join(checkout, "vendor/gamma") &&
            request.args[0] === "checkout"
          ) {
            if (failure === "throw") throw new Error("injected thrown pull initialization failure")
            return Promise.resolve({
              code: 1,
              stdout: "",
              stderr: "injected initialization timeout",
              timedOut: true,
              failure: "SIGTERM",
            })
          }
          if (
            (failure === "head" || failure === "mismatch") &&
            request.repo === join(checkout, "vendor/gamma") &&
            request.args.join(" ") === "rev-parse HEAD^{commit}"
          ) {
            return Promise.resolve(
              failure === "head"
                ? { code: 1, stdout: "", stderr: "injected unreadable HEAD" }
                : { code: 0, stdout: target, stderr: "" },
            )
          }
          return local.run(request)
        },
      }
      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        git: process,
        warn: (message) => warnings.write(message),
      })
      const checkoutRequest = requests.find(
        (request) => request.repo === join(checkout, "vendor/gamma") && request.args[0] === "checkout",
      )
      expect(checkoutRequest?.detached).toBe(true)
      if (failure !== "none") {
        expect(result).toMatchObject({
          state: "failed",
          partial: true,
          detail: {
            code:
              failure === "head"
                ? "added-submodule-head-unreadable"
                : failure === "mismatch"
                  ? "added-submodule-not-at-gitlink"
                  : "added-submodule-initialization-failed",
            paths: ["vendor/gamma"],
          },
        })
        if (failure === "throw") expect(result.detail?.message).toContain("injected thrown pull initialization failure")
        if (failure === "timeout") {
          expect(result.detail?.message).toContain("timed out")
          expect(result.detail?.message).toContain("SIGTERM")
          const addition = result.repositories.find(({ repository }) => repository === join(checkout, "vendor/gamma"))
          expect(addition?.materialization).toMatchObject({ timedOut: true, failure: "SIGTERM" })
        }
        expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
        expect(git(checkout, "rev-parse", ":vendor/gamma")).toBe(gammaTarget)
        return
      }

      if (linked) {
        const addition = result.repositories.find(({ repository }) => repository === join(checkout, "vendor/gamma"))
        expect(addition?.materialization).toEqual({ considered: 1, borrowed: 1, remoteFallbacks: 0, unreferenced: 0 })
        // HEAD is now the incoming root; admission must use its declaration and the primary's durable store.
        expect(existsSync(join(primary, "vendor/gamma/.git"))).toBe(false)
        const alternates = git(join(checkout, "vendor/gamma"), "rev-parse", "--git-path", "objects/info/alternates")
        expect(readFileSync(alternates, "utf8").trim().split("\n")).toContain(
          join(primary, ".git/modules/vendor/gamma/objects"),
        )
        expect(
          requests.some((request) => request.repo === join(checkout, "vendor/gamma") && request.args[0] === "fetch"),
        ).toBe(false)
        // The shared materializer reads the captured incoming commit, avoiding a later mutable HEAD read.
        expect(
          requests.some((request) => request.repo === checkout && request.args.includes(`${target}:.gitmodules`)),
        ).toBe(true)
        expect(warnings.output).toBe("")
      } else {
        expect(warnings.output).toContain("used no reference store for 1 of 1 gitlinks: vendor/gamma")
      }
      expect(result.detail).toBeUndefined()
      expect(result.state).toBe("updated")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
      expect(git(join(checkout, "vendor/gamma"), "rev-parse", "HEAD")).toBe(gammaTarget)
      expect(readFileSync(join(checkout, "vendor/gamma/gamma.ts"), "utf8")).toBe(
        `export const gamma = ${cold ? 2 : 1}\n`,
      )
      expect(git(checkout, "status", "--porcelain")).toBe("")
      expect(git(join(checkout, "vendor/gamma"), "rev-parse", "--path-format=absolute", "--git-dir")).toBe(
        linked
          ? join(primary, ".git/worktrees/checkout/modules/vendor/gamma")
          : join(checkout, ".git/modules/vendor/gamma"),
      )
      expect(result.repositories).toContainEqual(
        expect.objectContaining({ repository: join(checkout, "vendor/gamma"), state: "updated" }),
      )

      const again = await superPull({ repo: checkout, repository: "origin", refspecs: ["main"], ffOnly: true })
      expect(again.state).toBe("unchanged")
    },
  )

  test("uses the configured upstream when repository and refspec are omitted", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-upstream-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(upstream, "branch", "-m", "trunk")
    git(fixture, "clone", "-q", upstream, checkout)
    git(checkout, "remote", "rename", "origin", "source")
    git(checkout, "branch", "-m", "work")
    const target = advanceRepository(upstream, "README.md", "two\n")
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "--json"], stdout, stderr)

    expect(exitCode).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "updated", partial: false })
  })

  test("fails loudly when an omitted refspec has no configured upstream", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-no-upstream-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    git(checkout, "branch", "--unset-upstream")
    const before = git(checkout, "rev-parse", "HEAD")
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "--json"], stdout, stderr)

    expect(exitCode).toBe(2)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "configured-upstream-required", phase: "resolve-default-target" },
    })
  })

  test("fast-forwards a SHA-256 repository", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-sha256-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    git(fixture, "init", "-q", "--object-format=sha256", "-b", "main", upstream)
    writeFileSync(join(upstream, "README.md"), "one\n")
    git(upstream, "add", "README.md")
    git(upstream, "commit", "-q", "-m", "add README")
    git(fixture, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)

    expect(exitCode).toBe(0)
    expect(stderr.output).toBe("")
    expect(target).toHaveLength(64)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "updated", partial: false })
  })

  test("fast-forwards a clean standalone clone with a structured result", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")
    const before = git(checkout, "rev-parse", "HEAD")
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)

    expect(exitCode).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(JSON.parse(stdout.output)).toEqual({
      notCompared: [],
      partial: false,
      repositories: [
        {
          refs: [{ destination: "HEAD", observed: before, source: target, state: "updated" }],
          repository: checkout,
          state: "updated",
          transitionObjects: 0,
        },
      ],
      state: "updated",
    })
    expect(before).not.toBe(target)
  })

  // @failure ls-remote tail-matches a short name, so an archive ref ending in /heads/main beside the real branch read
  //          as two objects for "main" and the shared-main pull refused ambiguous-remote-target 11 times (#30615).
  test("a short branch name resolves by git's ref rules, not every ref ending in that name (#30615)", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-archive-main-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const archived = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")
    git(upstream, "update-ref", "refs/archive/2026-10-21/chief/bundle/new/heads/main", archived)
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)

    expect(stderr.output).toBe("")
    expect(exitCode).toBe(0)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "updated", partial: false })
  })

  test("a short name that git itself could read two ways still refuses (#30615)", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-tag-branch-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const tagged = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    advanceRepository(upstream, "README.md", "two\n")
    git(upstream, "tag", "main", tagged)
    const before = git(checkout, "rev-parse", "HEAD")
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)

    expect(exitCode).toBe(2)
    expect(stdout.output).toContain("ambiguous-remote-target")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
  })

  test("peels an annotated tag target to its commit without FETCH_HEAD", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-annotated-tag-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")
    git(upstream, "tag", "-a", "release", "-m", "release", target)

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["refs/tags/release"],
      ffOnly: true,
    })

    expect(result).toMatchObject({
      state: "updated",
      partial: false,
      repositories: [{ refs: [{ source: target, destination: "HEAD", state: "updated" }] }],
    })
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
  })

  test("freezes and applies every exact gitlink in the target root", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-product-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const target = bumpProductSubmodules(fixture)
    const alphaTarget = git(fixture.product, "rev-parse", `${target}:packages/alpha`)
    const betaTarget = git(fixture.product, "rev-parse", `${target}:vendor/beta`)
    // The heads the report must name as OBSERVED: what this checkout was at
    // before the pull, not what it ends up at (24243).
    const priorRoot = git(checkout, "rev-parse", "HEAD")
    const priorAlpha = git(join(checkout, "packages/alpha"), "rev-parse", "HEAD")
    const priorBeta = git(join(checkout, "vendor/beta"), "rev-parse", "HEAD")
    const stdout = outputSink()
    const stderr = outputSink()

    const exitCode = await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)

    expect(exitCode).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(git(join(checkout, "packages/alpha"), "rev-parse", "HEAD")).toBe(alphaTarget)
    expect(git(join(checkout, "vendor/beta"), "rev-parse", "HEAD")).toBe(betaTarget)
    const result = JSON.parse(stdout.output) as {
      state: string
      repositories: Array<{ repository: string; state: string }>
    }
    expect(result.state).toBe("updated")
    expect(result.repositories).toEqual([
      {
        repository: checkout,
        state: "updated",
        refs: [{ destination: "HEAD", observed: priorRoot, source: target, state: "updated" }],
        transitionObjects: 0,
      },
      {
        repository: join(checkout, "packages/alpha"),
        state: "updated",
        refs: [{ destination: "HEAD", observed: priorAlpha, source: alphaTarget, state: "updated" }],
        transitionObjects: 0,
      },
      {
        repository: join(checkout, "vendor/beta"),
        state: "updated",
        refs: [{ destination: "HEAD", observed: priorBeta, source: betaTarget, state: "updated" }],
        transitionObjects: 0,
      },
    ])
  })

  // 24907: a caller that kills a slow pull at its bound must still hold the phase the pull was in, so
  // GIT_SUPER_PROGRESS=1 reports each phase as it starts, with the milliseconds since the pull began.
  test("GIT_SUPER_PROGRESS=1 reports every phase to stderr as it starts, root before submodules", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-progress-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const target = bumpProductSubmodules(fixture)
    const stdout = outputSink()
    const stderr = outputSink()

    vi.stubEnv("GIT_SUPER_PROGRESS", "1")
    const exitCode = await runCli(
      ["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"],
      stdout,
      stderr,
    ).finally(() => vi.unstubAllEnvs())

    expect(exitCode, stderr.output).toBe(0)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    const lines = stderr.output.trimEnd().split("\n")
    for (const line of lines) expect(line).toMatch(/^git-super pull: \S.* \+\d+ms$/u)
    expect(lines.map((line) => line.replace(/^git-super pull: /u, "").replace(/ \+\d+ms$/u, ""))).toEqual([
      "fetch-root-target",
      "observe-root-target",
      "verify-root-target",
      "freeze-target-graph",
      "freeze-submodule packages/alpha",
      "freeze-submodule vendor/beta",
      "fetch-transition-objects",
      "preflight-tree-transitions",
      "lock-wait",
      "lock-acquired",
      "apply-preflight",
      "apply-root",
      "apply-submodule packages/alpha",
      "apply-submodule vendor/beta",
      // The root's post-merge hook runs once, after the last checkout (24907).
      "post-merge-hook",
      "applied",
    ])
    const elapsed = lines.map((line) => Number(/\+(\d+)ms$/u.exec(line)?.[1]))
    expect(elapsed).toEqual([...elapsed].sort((left, right) => left - right))
  })

  test("progress names the holder while the pull waits for another writer's lock", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-progress-lock-"))
    roots.push(fixtureRoot)
    const upstream = join(fixtureRoot, "upstream")
    const checkout = join(fixtureRoot, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixtureRoot, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")
    const common = git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")
    const other = await acquireExclusive(join(common, "yrd-worktree-mutations"), { timeoutMs: 0 }, "other writer")
    const lines: string[] = []

    const pulled = superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      report: (message) => lines.push(message),
    })
    const deadline = Date.now() + 3_000
    while (!lines.some((line) => line.includes("lock-wait held by")) && Date.now() < deadline) {
      await new Promise((settle) => setTimeout(settle, 10))
    }
    other.release()
    const result = await pulled

    expect(result.state, JSON.stringify(result)).toBe("updated")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(lines.find((line) => line.includes("lock-wait held by"))).toMatch(
      new RegExp(
        `^git-super pull: lock-wait held by live holder.*; recorded note, not authority: other writer \\(pid:${process.pid}, age \\d+ms\\) \\+\\d+ms\n$`,
        "u",
      ),
    )
    expect(lines.findIndex((line) => line.includes("lock-wait held by"))).toBeLessThan(
      lines.findIndex((line) => line.includes("lock-acquired")),
    )
  })

  test("a fast-forward pull still waits after 30 seconds when the writer lock is held", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-lock-past-30s-"))
    roots.push(fixtureRoot)
    const upstream = join(fixtureRoot, "upstream")
    const checkout = join(fixtureRoot, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixtureRoot, "clone", "-q", upstream, checkout)
    advanceRepository(upstream, "README.md", "two\n")
    const common = git(checkout, "rev-parse", "--path-format=absolute", "--git-common-dir")
    const holder = await acquireExclusive(join(common, "yrd-worktree-mutations"), { timeoutMs: 0 }, "worktree remove")
    const lines: string[] = []
    let settled = false
    const pulled = superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      report: (message) => lines.push(message),
    }).finally(() => {
      settled = true
    })
    try {
      const deadline = Date.now() + 5_000
      while (!lines.some((line) => line.includes("lock-wait held by")) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(lines.some((line) => line.includes("lock-wait held by"))).toBe(true)
      vi.useFakeTimers({ toFake: ["Date"] })
      vi.setSystemTime(Date.now() + 31_000)
      // ≥ 4 polls at pollIntervalMs 10; raise this wait with the default.
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(settled).toBe(false)
      expect(31_000).toBeLessThan(DEFAULT_MUTATION_LOCK_WAIT_MS)
      holder.release()
      await expect(pulled).resolves.toMatchObject({ state: "updated" })
    } finally {
      holder.release()
      vi.useRealTimers()
    }
  })

  test("reports an unchanged root without touching it", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-unchanged-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const head = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "unchanged", partial: false })
    // Equality must return before applying, not ask Git to merge the same SHA.
    expect(
      await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        exclusive: {
          async run() {
            throw new Error("equal root entered the apply phase")
          },
        },
      }),
    ).toMatchObject({ state: "unchanged", partial: false })
  })

  test("preserves an ahead root and its newer submodule pins in dry-run and actual pull", async () => {
    // A feature branch already contains the remote target. The equal-root and
    // forward-pull cases do not catch rejecting it or restoring the older pins.
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-ahead-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const alpha = join(checkout, "packages/alpha")
    const ahead = advanceRepository(fixture.alpha, "alpha.ts", "export const alpha = 2\n")
    git(alpha, "fetch", "-q", "origin")
    git(alpha, "checkout", "-q", ahead)
    git(checkout, "add", "packages/alpha")
    git(checkout, "commit", "-q", "-m", "pin newer alpha on feature branch")
    const head = git(checkout, "rev-parse", "HEAD")
    const index = git(checkout, "write-tree")

    for (const dryRun of [true, false]) {
      const result = await superPull({ repo: checkout, repository: "origin", refspecs: ["main"], ffOnly: true, dryRun })

      expect(result.state).toBe("unchanged")
      expect(result.partial).toBe(false)
      expect(result.repositories.map((repository) => repository.state)).toEqual(["unchanged", "unchanged", "unchanged"])
      expect(result.repositories[0]?.refs).toEqual([
        { destination: "HEAD", observed: head, source: head, state: "unchanged" },
      ])
      expect(result.detail).toMatchObject({ code: "already-up-to-date", objectIds: [head, fixture.productBase] })
      expect(result.detail?.message).toContain("kept the current root tree and its recorded submodule pins")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
      expect(git(checkout, "write-tree")).toBe(index)
      expect(git(checkout, "status", "--short")).toBe("")
      expect(git(alpha, "rev-parse", "HEAD")).toBe(ahead)
      expect(git(checkout, "rev-parse", "HEAD:packages/alpha")).toBe(ahead)
    }
  })

  test.each(["forward", "reverse"])("preserves a Git failure in the %s ancestry proof", async (direction) => {
    // A failed ancestry command is unknown, not proof of divergence or of an
    // already-contained target. Exercise both reads on an ahead checkout.
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-ancestry-error-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const target = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const head = advanceRepository(checkout, "local.txt", "local\n")
    const process = createLocalGitProcess()
    const stderr = "fatal: ancestry object is unavailable\noriginal Git evidence\n"
    let injected = 0
    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      dryRun: true,
      git: {
        run(request) {
          if (request.args[0] === "merge-base" && request.args[2] === (direction === "forward" ? head : target)) {
            injected++
            return Promise.resolve({ code: 128, stdout: "", stderr })
          }
          return process.run(request)
        },
      },
    })

    expect(injected).toBe(1)
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "git-failed", phase: "prove-root-ancestry" },
    })
    expect(result.detail?.message).toContain(stderr)
    expect(result.detail?.message).not.toContain("not an ancestor")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
  })

  test("preserves an unrelated tracked root edit", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-dirty-root-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    writeFileSync(join(upstream, "local.txt"), "base\n")
    git(upstream, "add", "local.txt")
    git(upstream, "commit", "-q", "-m", "add local file")
    git(fixture, "clone", "-q", upstream, checkout)
    writeFileSync(join(checkout, "local.txt"), "kept locally\n")
    const target = advanceRepository(upstream, "README.md", "two\n")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(readFileSync(join(checkout, "local.txt"), "utf8")).toBe("kept locally\n")
    expect(git(checkout, "status", "--short")).toBe("M local.txt")
  })

  test.each([
    ["tracked", false],
    ["staged", true],
  ] as const)("refuses an overlapping %s edit before moving HEAD", async (_kind, staged) => {
    const fixture = mkdtempSync(join(tmpdir(), `git-super-pull-overlap-${staged ? "staged" : "tracked"}-`))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    writeFileSync(join(checkout, "README.md"), "local\n")
    if (staged) git(checkout, "add", "README.md")
    advanceRepository(upstream, "README.md", "remote\n")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(readFileSync(join(checkout, "README.md"), "utf8")).toBe("local\n")
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "failed", partial: false })
  })

  test("refuses an overlapping untracked path before moving HEAD", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-overlap-untracked-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    writeFileSync(join(checkout, "new.txt"), "local\n")
    advanceRepository(upstream, "new.txt", "remote\n")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(readFileSync(join(checkout, "new.txt"), "utf8")).toBe("local\n")
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "failed", partial: false })
  })

  test("refuses ignored operator bytes that an incoming tracked path would overwrite", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-overlap-ignored-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, ".gitignore", "ignored.txt\n")
    const before = git(upstream, "rev-parse", "HEAD")
    git(fixture, "clone", "-q", upstream, checkout)
    writeFileSync(join(checkout, "ignored.txt"), "operator bytes\n")
    writeFileSync(join(upstream, "ignored.txt"), "remote bytes\n")
    git(upstream, "add", "-f", "ignored.txt")
    git(upstream, "commit", "-q", "-m", "track formerly ignored file")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(readFileSync(join(checkout, "ignored.txt"), "utf8")).toBe("operator bytes\n")
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "ignored-path-collision", phase: "preflight-tree-transition" },
      // 31074: a root collision still names the root as the repository that refused.
      repositories: [{ repository: git(checkout, "rev-parse", "--show-toplevel"), state: "failed", refs: [] }],
    })
  })

  /**
   * A product whose vendor/beta first ignores `ignored.txt`, is cloned with that pin, and is then advanced to a beta
   * commit that tracks the formerly ignored path — so the incoming tracked path collides inside the CHILD (31074).
   */
  function allowFileProtocol(): void {
    vi.stubEnv("GIT_CONFIG_COUNT", "1")
    vi.stubEnv("GIT_CONFIG_KEY_0", "protocol.file.allow")
    vi.stubEnv("GIT_CONFIG_VALUE_0", "always")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
  }

  function childCollisionFixture(root: string) {
    allowFileProtocol()
    const fixture = createProductFixture(root)
    const pinBeta = (commit: string, subject: string): string => {
      const productBeta = join(fixture.product, "vendor/beta")
      git(productBeta, "fetch", "-q", "origin")
      git(productBeta, "checkout", "-q", commit)
      git(fixture.product, "add", "vendor/beta")
      git(fixture.product, "commit", "-q", "-m", subject)
      return git(fixture.product, "rev-parse", "HEAD")
    }
    const betaCurrent = advanceRepository(fixture.beta, ".gitignore", "ignored.txt\n")
    const productBefore = pinBeta(betaCurrent, "beta ignores ignored.txt")
    const checkout = join(root, "checkout")
    git(root, "clone", "-q", "--recurse-submodules", fixture.product, checkout)
    writeFileSync(join(fixture.beta, "ignored.txt"), "remote bytes\n")
    git(fixture.beta, "add", "-f", "ignored.txt")
    git(fixture.beta, "commit", "-q", "-m", "track formerly ignored file")
    const betaTarget = git(fixture.beta, "rev-parse", "HEAD")
    pinBeta(betaTarget, "pin beta tracking ignored.txt")
    const top = git(checkout, "rev-parse", "--show-toplevel")
    return { checkout, top, child: join(top, "vendor/beta"), betaCurrent, betaTarget, productBefore }
  }

  /**
   * @failure An ignored-path collision inside a component names only the root as the repository that refused, so
   * every reader resolves the child-relative paths from nowhere; the shared-main updater stalled Yrd on it (31068, 31074).
   * @level l2
   * @consumer git super pull --json readers: the shared-main updater and author environments
   */
  test("a collision inside a child names the child as the repository that refused (31074)", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-child-ignored-"))
    roots.push(root)
    const f = childCollisionFixture(root)
    writeFileSync(join(f.child, "ignored.txt"), "operator bytes\n")

    const result = await superPull({ repo: f.checkout, repository: "origin", refspecs: ["main"], ffOnly: true })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: {
        code: "ignored-path-collision",
        phase: "preflight-tree-transition",
        paths: ["ignored.txt"],
        objectIds: [f.betaCurrent, f.betaTarget],
      },
      repositories: [{ repository: f.child, state: "failed", refs: [] }],
    })
    expect(result.repositories).toHaveLength(1)
    expect(git(f.checkout, "rev-parse", "HEAD")).toBe(f.productBefore)
    expect(readFileSync(join(f.child, "ignored.txt"), "utf8")).toBe("operator bytes\n")
  })

  /**
   * @failure Ignored bytes that appear between the plan and the apply are refused at apply-preflight, and that
   * refusal also marked the root as the repository that failed (31074).
   * @level l2
   * @consumer git super pull --json readers: the shared-main updater and author environments
   */
  test("a child collision found at apply-preflight marks the child failed and the rest not-run (31074)", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-child-ignored-apply-"))
    roots.push(root)
    const f = childCollisionFixture(root)

    const result = await superPull({
      repo: f.checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      // The plan proved the transition clean; the operator's bytes land before the apply re-proves it.
      report: (message) => {
        if (message.startsWith("git-super pull: apply-preflight ")) {
          writeFileSync(join(f.child, "ignored.txt"), "operator bytes\n")
        }
      },
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "ignored-path-collision", objectIds: [f.betaCurrent, f.betaTarget] },
    })
    expect(Object.fromEntries(result.repositories.map(({ repository, state }) => [repository, state]))).toEqual({
      [f.top]: "not-run",
      [join(f.top, "packages/alpha")]: "not-run",
      [f.child]: "failed",
    })
    expect(git(f.checkout, "rev-parse", "HEAD")).toBe(f.productBefore)
    expect(readFileSync(join(f.child, "ignored.txt"), "utf8")).toBe("operator bytes\n")
  })

  /**
   * One site per command a child's planning proof runs through operationError: the failure is injected into that
   * command in vendor/beta only, every other command runs for real (31077).
   */
  const childFailureSites = [
    {
      site: "merge-base --is-ancestor of a detached local HEAD",
      phase: "prove-submodule-ancestry",
      detached: true,
      fails: (args: readonly string[]) => args[0] === "merge-base" && args[1] === "--is-ancestor",
    },
    {
      site: "read-tree of the transition",
      phase: "preflight-tree-transition",
      detached: false,
      fails: (args: readonly string[]) => args.includes("read-tree"),
    },
    {
      site: "diff of the incoming paths",
      phase: "preflight-ignored-paths",
      detached: false,
      fails: (args: readonly string[]) => args[0] === "diff" && args.includes("--name-only"),
    },
    {
      site: "ls-files of the ignored paths",
      phase: "preflight-ignored-paths",
      detached: false,
      fails: (args: readonly string[]) => args[0] === "ls-files" && args.includes("--ignored"),
    },
  ] as const

  /**
   * @failure A git failure inside a component raised through operationError names only the root as the repository
   * that failed, so a reader looks for the failure in the wrong checkout (31077, the general case of 31074).
   * @level l2
   * @consumer git super pull --json readers: the shared-main updater and author environments
   */
  test.each(childFailureSites)(
    "a git failure in a child at $site names the child as the repository that failed (31077)",
    async ({ phase, detached, fails }) => {
      const root = mkdtempSync(join(tmpdir(), "git-super-pull-child-failure-"))
      roots.push(root)
      allowFileProtocol()
      const fixture = createProductFixture(root)
      const checkout = join(root, "checkout")
      git(root, "clone", "-q", "--recurse-submodules", fixture.product, checkout)
      const before = git(checkout, "rev-parse", "HEAD")
      bumpProductSubmodules(fixture)
      const child = join(git(checkout, "rev-parse", "--show-toplevel"), "vendor/beta")
      if (detached) git(child, "commit", "-q", "--allow-empty", "-m", "local detached work")
      const local = createLocalGitProcess()
      const failing: GitProcess = {
        async run(request) {
          if (request.repo === child && fails(request.args)) {
            return { code: 128, stdout: "", stderr: "fatal: injected child failure" }
          }
          return local.run(request)
        },
      }

      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        git: failing,
      })

      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "git-failed", phase },
        repositories: [{ repository: child, state: "failed", refs: [] }],
      })
      expect(result.repositories).toHaveLength(1)
      expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    },
  )

  /**
   * @failure The apply catch silently re-named the root when a failure carried a repository that is not in the
   * pull's plan (a realpath difference would do it), hiding the mismatch (31077, @dev/brain on 31074).
   * @level l2
   * @consumer git super pull --json readers and the operator reading its warnings
   */
  test("a carried repository that matches no repository in the plan is said, and the root keeps the row (31077)", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-unmatched-repository-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    advanceRepository(upstream, "README.md", "two\n")
    const elsewhere = join(fixture, "not-in-the-plan")
    // The exclusive seam runs the apply; this one fails it with a repository the plan never named.
    const exclusive: Exclusive = {
      async run() {
        throw Object.assign(new Error("injected apply failure"), {
          repository: elsewhere,
          resultDetail: { code: "git-failed", phase: "apply-root", message: "injected apply failure" },
        })
      },
    }
    const warnings = outputSink()

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      exclusive,
      warn: (message) => warnings.write(message),
    })

    expect(result).toMatchObject({
      state: "failed",
      detail: { code: "git-failed", phase: "apply-root" },
      repositories: [{ repository: git(checkout, "rev-parse", "--show-toplevel"), state: "failed" }],
    })
    expect(warnings.output).toContain(`${elsewhere}, which matches no repository in this pull's plan`)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
  })

  test("refuses divergent root history without merging or rebasing", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-divergent-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const local = advanceRepository(checkout, "local.txt", "local\n")
    advanceRepository(upstream, "remote.txt", "remote\n")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(local)
    expect(git(checkout, "log", "-1", "--format=%s")).toBe("update local.txt")
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      detail: { code: "non-fast-forward", phase: "prove-root-ancestry" },
    })
  })

  test("preserves an unrelated edit inside a changed submodule", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-dirty-submodule-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const localPath = join(checkout, "packages/alpha", "local-only.ts")
    writeFileSync(localPath, "export const local = true\n")
    const target = bumpProductSubmodules(fixture)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(readFileSync(localPath, "utf8")).toBe("export const local = true\n")
    expect(git(join(checkout, "packages/alpha"), "status", "--short")).toBe("?? local-only.ts")
  })

  test("freezes and applies nested target gitlinks before mutating the root", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-nested-"))
    roots.push(fixtureRoot)
    const fixture = addNestedAlphaSubmodule(createProductFixture(fixtureRoot))
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const target = bumpNestedAlphaSubmodule(fixture)
    const alphaTarget = git(fixture.product, "rev-parse", `${target}:packages/alpha`)
    git(fixture.alpha, "fetch", "-q", join(fixture.product, "packages/alpha"), alphaTarget)
    git(fixture.alpha, "tag", "nested-target", alphaTarget)
    const leafTarget = git(join(fixture.product, "packages/alpha"), "rev-parse", `${alphaTarget}:apps/maddoc`)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(git(join(checkout, "packages/alpha"), "rev-parse", "HEAD")).toBe(alphaTarget)
    expect(git(join(checkout, "packages/alpha/apps/maddoc"), "rev-parse", "HEAD")).toBe(leafTarget)
    expect((JSON.parse(stdout.output) as { repositories: unknown[] }).repositories).toHaveLength(4)
  })

  /**
   * @failure An incoming pin can preserve a detached commit even when local refs are stale; Git read failures must still refuse.
   * @level l2 (pull and real Git commit-graph boundary)
   * @consumer Automated superproject updaters following exact incoming gitlinks.
   */
  test("accepts a detached commit contained in the incoming pin despite stale local refs", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-stale-refs-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const alphaCheckout = join(checkout, "packages/alpha")
    const intermediate = advanceRepository(fixture.alpha, "intermediate.ts", "export const intermediate = true\n")
    git(alphaCheckout, "fetch", "--no-tags", "origin", intermediate)
    git(alphaCheckout, "checkout", "--detach", intermediate)
    const target = bumpProductSubmodules(fixture)
    const alphaTarget = git(fixture.alpha, "rev-parse", "HEAD")
    expect(git(alphaCheckout, "for-each-ref", "--format=%(refname)", "--contains", intermediate)).toBe("")
    expect(git(alphaCheckout, "rev-parse", "origin/main")).toBe(fixture.alphaBase)
    const local = createLocalGitProcess()
    for (const injectedFailure of [
      { code: 128, stdout: "", stderr: "cannot read commit graph" },
      { code: 1, stdout: "", stderr: "cannot start git", failure: "cannot start git" },
    ]) {
      let ancestryFailureInjected = false
      const failed = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        git: {
          run(request) {
            if (request.repo === alphaCheckout && request.args[0] === "merge-base") {
              ancestryFailureInjected = true
              return Promise.resolve(injectedFailure)
            }
            return local.run(request)
          },
        },
      })
      expect(ancestryFailureInjected).toBe(true)
      expect(failed).toMatchObject({
        state: "failed",
        detail: { code: "git-failed", phase: "prove-submodule-ancestry" },
      })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(fixture.productBase)
      expect(git(alphaCheckout, "rev-parse", "HEAD")).toBe(intermediate)
    }
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(0)
    expect(stderr.output).toBe("")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(git(alphaCheckout, "rev-parse", "HEAD")).toBe(alphaTarget)
    expect(git(alphaCheckout, "merge-base", "--is-ancestor", intermediate, "HEAD")).toBe("")
    expect(git(alphaCheckout, "rev-parse", "origin/main")).toBe(fixture.alphaBase)
  })

  /**
   * @failure Stale refs stop a published detached commit; failed ref refreshes must stop before checkout movement, including exit-0 process failures.
   * @level l2 (CLI and real Git remote/ref boundary)
   * @consumer Automated superproject updaters following component publication.
   */
  test.each(["success", "nonzero", "sweep-failure", "timeout", "stall"])(
    "refreshes stale refs before rejecting a remotely published detached submodule commit (%s)",
    async (mode) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-stale-refs-"))
      roots.push(fixtureRoot)
      const fixture = createProductFixture(fixtureRoot)
      const checkout = join(fixtureRoot, "checkout")
      git(
        fixtureRoot,
        "-c",
        "protocol.file.allow=always",
        "clone",
        "-q",
        "--recurse-submodules",
        fixture.product,
        checkout,
      )
      const target = bumpProductSubmodules(fixture)
      const alphaTarget = git(fixture.alpha, "rev-parse", "HEAD")
      const published = advanceRepository(fixture.alpha, "future.ts", "export const future = true\n")
      const alphaCheckout = join(checkout, "packages/alpha")
      // Fetching an exact object does not refresh origin/main, as in component-store preparation.
      git(alphaCheckout, "fetch", "-q", "--no-write-fetch-head", "origin", published)
      git(alphaCheckout, "checkout", "-q", "--detach", published)
      expect(git(alphaCheckout, "rev-parse", "origin/main")).toBe(fixture.alphaBase)
      expect(git(alphaCheckout, "for-each-ref", "--format=%(refname)", "--contains", published)).toBe("")
      if (mode !== "success") {
        const local = createLocalGitProcess()
        let injected = 0
        const failed = await superPull({
          repo: checkout,
          repository: "origin",
          refspecs: ["main"],
          ffOnly: true,
          git: {
            async run(request) {
              if (
                request.repo !== alphaCheckout ||
                request.args.join(" ") !== "fetch --no-recurse-submodules --no-write-fetch-head origin"
              ) {
                return local.run(request)
              }
              injected++
              const result = await local.run(request)
              expect(result.code).toBe(0)
              // A successful Git exit can still fail supervised process settlement.
              return adaptProcessGit({
                run: async () => ({
                  exitCode: mode === "nonzero" ? 128 : 0,
                  stdout: result.stdout,
                  stderr: mode === "nonzero" ? "injected refresh transport failure" : result.stderr,
                  signal: null,
                  timedOut: mode === "timeout",
                  stalled: mode === "stall",
                  verdict: "EXITED",
                  ...(mode === "sweep-failure" ? { sweepFailure: "injected descendant cleanup failure" } : {}),
                }),
              }).run(request)
            },
          },
        })
        expect(injected).toBe(1)
        expect(failed).toMatchObject({
          state: "failed",
          partial: false,
          detail: { code: mode === "timeout" ? "git-timeout" : "git-failed", phase: "refresh-submodule-refs" },
        })
        const reason =
          mode === "nonzero"
            ? "injected refresh transport failure"
            : mode === "sweep-failure"
              ? "injected descendant cleanup failure"
              : mode === "timeout"
                ? "timed out"
                : "stalled"
        expect(failed.detail?.message).toContain(reason)
        expect(git(checkout, "rev-parse", "HEAD")).toBe(fixture.productBase)
        expect(git(alphaCheckout, "rev-parse", "HEAD")).toBe(published)
        expect(git(join(checkout, "vendor/beta"), "rev-parse", "HEAD")).toBe(fixture.betaBase)
        return
      }
      const stdout = outputSink()
      const stderr = outputSink()

      const exitCode = await runCli(
        ["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"],
        stdout,
        stderr,
      )
      expect(exitCode, stdout.output).toBe(0)
      expect(stderr.output).toBe("")
      expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
      expect(git(alphaCheckout, "rev-parse", "HEAD")).toBe(alphaTarget)
      expect(git(alphaCheckout, "rev-parse", "origin/main")).toBe(published)
      expect(JSON.parse(stdout.output)).toMatchObject({ state: "updated", partial: false })
    },
  )

  test("protects an unpublished detached submodule commit before moving the root", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-detached-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const alphaCheckout = join(checkout, "packages/alpha")
    const unpublished = advanceRepository(alphaCheckout, "unpublished.ts", "export const unpublished = true\n")
    const before = git(checkout, "rev-parse", "HEAD")
    bumpProductSubmodules(fixture)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(git(alphaCheckout, "rev-parse", "HEAD")).toBe(unpublished)
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: {
        code: "unpublished-detached-submodule",
        phase: "protect-submodule-head",
        paths: ["packages/alpha"],
        message: expect.stringContaining("packages/alpha"),
        remedy: `In ${alphaCheckout}, run: git branch preserve/detached-${unpublished} ${unpublished}. Then rerun git super pull.`,
      },
    })
  })

  test("reports a missing recorded submodule commit before moving the root", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-missing-submodule-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const before = git(checkout, "rev-parse", "HEAD")
    bumpProductSubmodules(fixture)
    git(join(checkout, "packages/alpha"), "remote", "set-url", "origin", join(fixtureRoot, "missing-alpha"))
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "git-failed", phase: "fetch-exact-commit" },
    })
  })

  test("refuses when the requested remote target changes after planning", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-target-race-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const alternate = join(fixture, "alternate")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, alternate)
    git(fixture, "clone", "-q", "--shared", alternate, checkout)
    git(checkout, "remote", "set-url", "origin", pathToFileURL(upstream).href)
    git(checkout, "pack-refs", "--all")
    const gitDir = join(checkout, ".git")
    writeFileSync(join(gitDir, "FETCH_HEAD"), "existing fetch-head marker\n")
    git(upstream, "update-ref", "refs/archive/old/heads/main", before)
    git(upstream, "update-ref", "refs/heads/unrelated", before)
    advanceRepository(upstream, "README.md", "two\n")

    function files(directory: string) {
      return readdirSync(directory, { recursive: true, withFileTypes: true })
        .filter((entry) => entry.isFile())
        .map((entry) => join(entry.parentPath, entry.name))
        .sort()
        .map((path) => [path, readFileSync(path)] as const)
    }

    const alternateObjects = join(alternate, ".git", "objects")
    const ownObjects = join(gitDir, "objects")
    const ownState = () => ({
      refs: files(join(gitDir, "refs")),
      head: readFileSync(join(gitDir, "HEAD")),
      packedRefs: readFileSync(join(gitDir, "packed-refs")),
      fetchHead: readFileSync(join(gitDir, "FETCH_HEAD")),
      alternates: readFileSync(join(ownObjects, "info", "alternates")),
    })
    const protectedAlternate = files(alternateObjects)
    const observations: {
      packet: string
      before: ReturnType<typeof ownState>
      after: ReturnType<typeof ownState>
      beforeObjects: ReturnType<typeof files>
      afterObjects: ReturnType<typeof files>
    }[] = []
    const local = createLocalGitProcess()
    let moved: string | undefined
    const racing: GitProcess = {
      async run(request) {
        const [verb] = request.args
        if (verb === "ls-remote" || (verb === "fetch" && request.args.includes("--dry-run"))) {
          const packet = join(fixture, `observation-${observations.length}.packet`)
          const before = ownState()
          const beforeObjects = files(ownObjects)
          const result = await local.run({ ...request, env: { ...request.env, GIT_TRACE_PACKET: packet } })
          observations.push({
            packet,
            before,
            beforeObjects,
            after: ownState(),
            afterObjects: files(ownObjects),
          })
          return result
        }
        const result = await local.run(request)
        if (moved === undefined && request.args.join(" ") === "rev-parse --git-common-dir") {
          moved = advanceRepository(upstream, "README.md", "three\n")
        }
        return result
      },
    }

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      git: racing,
    })

    expect(moved).toBeDefined()
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "target-changed", phase: "recheck-root-target" },
    })
    expect(observations).toHaveLength(2)
    for (const observation of observations) {
      const packets = readFileSync(observation.packet, "utf8")
      expect(packets).toContain("ref-prefix refs/heads/main\n")
      expect(packets).not.toContain("refs/archive/old/heads/main")
      expect(packets).not.toContain("refs/heads/unrelated")
      expect(observation.after).toEqual(observation.before)
    }
    const recheck = observations[1]!
    expect(recheck.afterObjects.length).toBeGreaterThan(recheck.beforeObjects.length)
    expect(git(checkout, "cat-file", "-t", moved!)).toBe("commit")
    expect(files(alternateObjects)).toEqual(protectedAlternate)
  })

  test("does not rely on process-global FETCH_HEAD after fetching the root target", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-fetch-head-race-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")
    const local = createLocalGitProcess()
    let disrupted = false
    const racing: GitProcess = {
      async run(request) {
        const result = await local.run(request)
        // FETCH_HEAD is shared mutable repository state; another fetch may replace or remove it between Git calls.
        if (!disrupted && request.repo === checkout && request.args[0] === "fetch") {
          rmSync(join(checkout, ".git", "FETCH_HEAD"), { force: true })
          disrupted = true
        }
        return result
      },
    }

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      git: racing,
    })

    expect(disrupted).toBe(true)
    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
  })

  test("does not turn a target-manifest read failure into an empty submodule graph", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-manifest-failure-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    advanceRepository(upstream, "README.md", "two\n")
    const local = createLocalGitProcess()
    const failing: GitProcess = {
      async run(request) {
        if (request.args[0] === "ls-tree" && request.args.at(-1) === ".gitmodules") {
          return { code: 77, stdout: "", stderr: "injected target manifest read failure" }
        }
        return local.run(request)
      },
    }

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      git: failing,
    })

    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "git-failed", phase: "read-target-manifest" },
    })
  })

  // The shared-main latency repair (37214) raises the default; explicit caller budgets must still win.
  test.each([undefined, 1234])(
    "bounds every Git subprocess through the shared process port (%s)",
    async (timeoutMs) => {
      const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-timeout-"))
      roots.push(fixture)
      const upstream = join(fixture, "upstream")
      const checkout = join(fixture, "checkout")
      createRepository(upstream, "README.md", "one\n")
      git(fixture, "clone", "-q", upstream, checkout)
      advanceRepository(upstream, "README.md", "two\n")
      const local = createLocalGitProcess()
      const timeouts: Array<number | undefined> = []
      const recording: GitProcess = {
        async run(request) {
          timeouts.push(request.timeoutMs)
          return local.run(request)
        },
      }

      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        ...(timeoutMs === undefined ? {} : { timeoutMs }),
        git: recording,
      })

      expect(result.state).toBe("updated")
      expect(timeouts.length).toBeGreaterThan(0)
      expect(new Set(timeouts)).toEqual(new Set([timeoutMs ?? 90_000]))
    },
  )

  test("reports mutation lock contention without moving HEAD", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-lock-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    advanceRepository(upstream, "README.md", "two\n")
    const lockDirectory = join(checkout, ".git", "yrd-worktree-mutations")
    const held = await acquireExclusive(lockDirectory, { timeoutMs: 0 }, "test holder")
    try {
      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        exclusive: createExclusive(lockDirectory, { timeoutMs: 0 }),
      })

      expect(git(checkout, "rev-parse", "HEAD")).toBe(before)
      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "mutation-lock-busy", phase: "acquire-mutation-lock" },
      })
    } finally {
      held.release()
    }
  })

  /**
   * @failure A brief native index.lock aborts a frozen pull, leaving child pins behind and losing the original hook (27246).
   * @level l1
   * @consumer git-super pull and the shared-main updater
   * @testonly none
   * Existing injected nonlock failure coverage cannot observe native contention or same-invocation hook completion.
   */
  test.each(["root", "child", "persistent-child"] as const)(
    "retries a held native index lock in the same frozen pull: %s",
    async (where) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-index-lock-"))
      roots.push(fixtureRoot)
      const fixture = createProductFixture(fixtureRoot)
      const checkout = join(fixtureRoot, "checkout")
      git(
        fixtureRoot,
        "-c",
        "protocol.file.allow=always",
        "clone",
        "-q",
        "--recurse-submodules",
        fixture.product,
        checkout,
      )
      const target = bumpProductSubmodules(fixture)
      const alpha = join(checkout, "packages/alpha")
      const beta = join(checkout, "vendor/beta")
      const alphaTarget = git(join(fixture.product, "packages/alpha"), "rev-parse", "HEAD")
      const betaTarget = git(join(fixture.product, "vendor/beta"), "rev-parse", "HEAD")
      const marker = join(fixtureRoot, "post-merge-count")
      const hook = git(checkout, "rev-parse", "--path-format=absolute", "--git-path", "hooks/post-merge")
      writeFileSync(hook, `#!/bin/sh\nprintf 'ran\\n' >> '${marker}'\n`)
      chmodSync(hook, 0o755)
      const lock = git(
        where === "root" ? checkout : alpha,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        "index.lock",
      )
      // The child creates/removes only this private fixture lock. Readiness prevents a scheduling race with the pull.
      const holder = spawn(
        process.execPath,
        [
          "-e",
          `
      const fs = require('node:fs');
      const path = process.argv[1];
      const fd = fs.openSync(path, 'wx');
      ${where === "persistent-child" ? `const rootPath = process.argv[2]; const rootFd = fs.openSync(rootPath, 'wx'); setTimeout(() => { fs.closeSync(rootFd); fs.unlinkSync(rootPath); }, 3000);` : ""}
      process.stdout.write('held\\n');
      setTimeout(() => { fs.closeSync(fd); fs.unlinkSync(path); }, ${where === "persistent-child" ? 10_000 : 3_000});
    `,
          lock,
          ...(where === "persistent-child"
            ? [git(checkout, "rev-parse", "--path-format=absolute", "--git-path", "index.lock")]
            : []),
        ],
        { stdio: ["ignore", "pipe", "pipe"] },
      )
      const exited = new Promise<number | null>((resolve, reject) => {
        holder.once("error", reject)
        holder.once("exit", resolve)
      })
      onTestFinished(async () => {
        await exited
      })
      await new Promise<void>((resolve, reject) => {
        let output = ""
        holder.stdout.on("data", (chunk) => {
          output += chunk.toString()
          if (output.includes("held\n")) resolve()
        })
        holder.once("error", reject)
        holder.once("exit", (code) => {
          if (!output.includes("held\n")) reject(Error(`Lock holder exited ${code}`))
        })
      })
      const progress = outputSink()
      const local = createLocalGitProcess()
      let childApplyAttempts = 0
      const result = await superPull({
        repo: checkout,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        report: (message) => progress.write(message),
        warn: (message) => progress.write(message),
        git: {
          async run(request) {
            if (request.repo === alpha && request.args.includes("checkout")) childApplyAttempts++
            return local.run(request)
          },
        },
      })
      if (where === "persistent-child") {
        expect(result).toMatchObject({
          state: "failed",
          partial: true,
          detail: { subject: lock, message: expect.stringContaining("8000ms contention allowance exhausted") },
          repositories: [{ state: "updated" }, { state: "failed" }, { state: "not-run" }],
        })
        expect(result.detail?.message).toContain("File exists")
        expect(result.detail?.message).toMatch(/lock age=\d+ms/u)
        expect(progress.output).toContain(
          `index-lock-exhausted packages/alpha attempts=${childApplyAttempts} remaining=0ms`,
        )
        expect(existsSync(marker)).toBe(false)
        expect(await exited).toBe(0)
        return
      }
      expect(result, JSON.stringify(result.detail)).toMatchObject({ state: "updated", partial: false })
      expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
      expect(git(alpha, "rev-parse", "HEAD")).toBe(alphaTarget)
      expect(git(beta, "rev-parse", "HEAD")).toBe(betaTarget)
      expect(readFileSync(marker, "utf8")).toBe("ran\n")
      expect(await exited).toBe(0)
    },
    30_000,
  )

  test.each([
    { code: 55, stderr: "injected child checkout failure", timedOut: false },
    { code: 55, stderr: "fatal: Unable to create '/private/index.lock': File exists", timedOut: true },
    { code: 55, stderr: "fatal: Unable to create '/private/index.lock': File exists", stalled: true },
    {
      code: 55,
      stderr: "fatal: Unable to create '/private/index.lock': File exists",
      failure: "transport unavailable",
    },
    { code: 55, stderr: "fatal: Unable to create '/private/index.lock': File exists", signal: "SIGTERM" as const },
  ])("returns a loud partial result without retrying a nonlock or transport failure: %j", async (injected) => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-pull-partial-"))
    roots.push(fixtureRoot)
    const fixture = createProductFixture(fixtureRoot)
    const checkout = join(fixtureRoot, "checkout")
    git(
      fixtureRoot,
      "-c",
      "protocol.file.allow=always",
      "clone",
      "-q",
      "--recurse-submodules",
      fixture.product,
      checkout,
    )
    const alphaCheckout = join(checkout, "packages/alpha")
    const betaCheckout = join(checkout, "vendor/beta")
    const alphaBefore = git(alphaCheckout, "rev-parse", "HEAD")
    const betaBefore = git(betaCheckout, "rev-parse", "HEAD")
    const target = bumpProductSubmodules(fixture)
    const local = createLocalGitProcess()
    const writeCommands: string[][] = []
    const failing: GitProcess = {
      async run(request) {
        if (request.args.includes("merge") || request.args.includes("checkout")) writeCommands.push([...request.args])
        if (request.repo === alphaCheckout && request.args.includes("checkout")) {
          return { stdout: "", ...injected }
        }
        return local.run(request)
      },
    }

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      git: failing,
    })

    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(git(alphaCheckout, "rev-parse", "HEAD")).toBe(alphaBefore)
    expect(git(betaCheckout, "rev-parse", "HEAD")).toBe(betaBefore)
    expect(writeCommands).toEqual([
      [
        "-c",
        // The root merge runs every hook but post-merge (24907).
        expect.stringMatching(/^core\.hooksPath=.*git-super-hooks-/u),
        "-c",
        "submodule.recurse=false",
        "merge",
        "--ff-only",
        "--no-edit",
        target,
      ],
      ["-c", "submodule.recurse=false", "checkout", "--detach", expect.any(String)],
    ])
    expect(result).toMatchObject({
      state: "failed",
      partial: true,
      repositories: [
        { repository: checkout, state: "updated" },
        { repository: alphaCheckout, state: "failed", detail: { phase: "apply-submodule" } },
        { repository: betaCheckout, state: "not-run" },
      ],
    })
  })

  test("dry-run freezes and preflights without changing HEAD, index, or working tree", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-dry-run-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    writeFileSync(join(upstream, "local.txt"), "base\n")
    git(upstream, "add", "local.txt")
    git(upstream, "commit", "-q", "-m", "add local file")
    git(fixture, "clone", "-q", upstream, checkout)
    writeFileSync(join(checkout, "local.txt"), "kept locally\n")
    const beforeHead = git(checkout, "rev-parse", "HEAD")
    const beforeIndex = git(checkout, "write-tree")
    const beforeStatus = git(checkout, "status", "--short")
    advanceRepository(upstream, "README.md", "two\n")

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      dryRun: true,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(checkout, "rev-parse", "HEAD")).toBe(beforeHead)
    expect(git(checkout, "write-tree")).toBe(beforeIndex)
    expect(git(checkout, "status", "--short")).toBe(beforeStatus)
    expect(readFileSync(join(checkout, "local.txt"), "utf8")).toBe("kept locally\n")
  })

  test.each(["tracked", "staged", "untracked"] as const)(
    "the dry-run tree oracle refuses the same %s collision as real Git without changing it",
    async (kind) => {
      const fixture = mkdtempSync(join(tmpdir(), `git-super-pull-oracle-${kind}-`))
      roots.push(fixture)
      const upstream = join(fixture, "upstream")
      const planned = join(fixture, "planned")
      const control = join(fixture, "control")
      const before = createRepository(upstream, "README.md", "one\n")
      git(fixture, "clone", "-q", upstream, planned)
      git(fixture, "clone", "-q", upstream, control)
      const path = kind === "untracked" ? "new.txt" : "README.md"
      writeFileSync(join(planned, path), "local\n")
      writeFileSync(join(control, path), "local\n")
      if (kind === "staged") {
        git(planned, "add", path)
        git(control, "add", path)
      }
      const beforeIndex = git(planned, "write-tree")
      advanceRepository(upstream, path, "remote\n")

      const result = await superPull({
        repo: planned,
        repository: "origin",
        refspecs: ["main"],
        ffOnly: true,
        dryRun: true,
      })
      git(control, "fetch", "-q", "origin", "main")
      const actual = await createLocalGitProcess().run({
        repo: control,
        args: ["merge", "--ff-only", "--no-edit", "FETCH_HEAD"],
      })

      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: { phase: "preflight-tree-transition" },
      })
      expect(actual.code).not.toBe(0)
      expect(git(planned, "rev-parse", "HEAD")).toBe(before)
      expect(git(planned, "write-tree")).toBe(beforeIndex)
      expect(readFileSync(join(planned, path), "utf8")).toBe("local\n")
    },
  )

  /**
   * @failure A file rewritten with identical bytes leaves a stale index stat, and the transition preflight refuses a pull whose working tree is clean (27246).
   * @level l1
   * @consumer git-super pull --ff-only from the shared-main updater
   * @testonly none
   */
  test("a stale index stat does not stop the transition preflight", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-stale-stat-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "bin.ts", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    // Bun writes and chmods its bin symlink targets after the index is written, so the entry stat goes stale while
    // the bytes stay identical - the shape that stopped ff-main four times on 2026-10-03.
    const bin = join(checkout, "bin.ts")
    writeFileSync(bin, "one\n")
    utimesSync(bin, new Date(978_307_200_000), new Date(978_307_200_000))
    expect(readFileSync(bin, "utf8")).toBe("one\n")
    const target = advanceRepository(upstream, "bin.ts", "two\n")

    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(readFileSync(bin, "utf8")).toBe("two\n")
  })

  /**
   * @failure A preflight refresh that failed, timed out, stalled or took a signal is not the allowed needs-update exit and must not publish the pull (27246).
   * @level l1
   * @consumer git-super pull --ff-only from the shared-main updater
   * @testonly none
   */
  const refreshFailures: readonly (readonly [string, GitProcessResult])[] = [
    [
      "settlement failure on exit 0",
      { code: 0, stdout: "", stderr: "", failure: "injected refresh settlement failure" },
    ],
    ["supervised timeout on exit 1", { code: 1, stdout: "", stderr: "", timedOut: true }],
    ["stalled refresh on exit 1", { code: 1, stdout: "", stderr: "", stalled: true }],
    [
      "signalled refresh on exit 1",
      { code: 1, stdout: "", stderr: "", signal: "SIGKILL", failure: "native Git terminated by signal SIGKILL" },
    ],
  ]
  test.each(refreshFailures)("refuses a refresh supervision failure: %s", async (_label, injected) => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-refresh-failure-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "bin.ts", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const head = git(checkout, "rev-parse", "HEAD")
    advanceRepository(upstream, "bin.ts", "two\n")

    const local = createLocalGitProcess()
    let injectedCount = 0
    const result = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      git: {
        run(request) {
          if (request.args[0] === "update-index" && request.args.includes("--refresh")) {
            injectedCount++
            return Promise.resolve(injected)
          }
          return local.run(request)
        },
      },
    })

    expect(injectedCount).toBe(1)
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { phase: "preflight-tree-transition" },
    })
    expect(git(checkout, "rev-parse", "HEAD")).toBe(head)
    expect(readFileSync(join(checkout, "bin.ts"), "utf8")).toBe("one\n")
  })

  test("the real executable emits stable JSON for success and operational failure", () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-bin-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const target = advanceRepository(upstream, "README.md", "two\n")

    const success = Bun.spawnSync([
      process.execPath,
      gitSuperBin,
      "--repo",
      checkout,
      "pull",
      "--ff-only",
      "origin",
      "main",
      "--json",
    ])
    expect(success.exitCode).toBe(0)
    expect(success.stderr.toString()).toBe("")
    expect(JSON.parse(success.stdout.toString())).toMatchObject({
      state: "updated",
      partial: false,
      repositories: [{ repository: checkout, state: "updated", refs: [{ source: target }] }],
    })

    advanceRepository(checkout, "local.txt", "local\n")
    advanceRepository(upstream, "remote.txt", "remote\n")
    const failure = Bun.spawnSync([
      process.execPath,
      gitSuperBin,
      "--repo",
      checkout,
      "pull",
      "--ff-only",
      "origin",
      "main",
      "--json",
    ])
    expect(failure.exitCode).toBe(2)
    expect(failure.stderr.toString()).toBe("")
    expect(JSON.parse(failure.stdout.toString())).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "non-fast-forward" },
    })
  })

  test("requires --ff-only as a structured operational refusal", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-mode-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "origin", "main", "--json"], stdout, stderr)).toBe(2)
    expect(stderr.output).toBe("")
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "ff-only-required", phase: "validate" },
    })
  })

  test("runs the ordinary post-merge hook on a successful root fast-forward", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-hook-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    advanceRepository(upstream, "README.md", "two\n")
    const marker = join(fixture, "post-merge-ran")
    const hook = join(checkout, ".git", "hooks", "post-merge")
    writeFileSync(hook, `#!/bin/sh\nprintf invoked > ${JSON.stringify(marker)}\n`)
    chmodSync(hook, 0o755)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", checkout, "pull", "--ff-only", "origin", "main", "--json"], stdout, stderr)).toBe(0)
    expect(stderr.output).toBe("")
    expect(readFileSync(marker, "utf8")).toBe("invoked")
  })
})

/**
 * @failure `state=unchanged` answers "your head equals the target" while being
 *          read as "there was nothing to do, so you are where you were". Those
 *          coincide right up until something else moved the checkout — which is
 *          precisely when someone is reading the report to find out.
 * @level   l1 — real repositories on disk, through the same CLI the reporter ran
 * @bead    @i/10-yrd/24243-unchanged-is-ambiguous
 */
describe("the pull report names the head it decided against", () => {
  // The specimen, replayed in the reporter's own shape rather than a shape I
  // invented: a checkout is fast-forwarded by SOMETHING ELSE, and only then does
  // its owner run the dry-run. The old report said `unchanged` with the target
  // as `source` and nothing else — indistinguishable, from the owner's side,
  // from a dry-run that had moved them itself. That misreading cost two agents
  // and a chief two hours and produced a bead against an innocent tool.
  test("a dry-run after someone else moved the checkout reports the head it actually saw", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-observed-moved-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const after = advanceRepository(upstream, "README.md", "two\n")

    // Somebody else's sweep: the checkout is already at the target before its
    // owner ever asks.
    git(checkout, "fetch", "-q", "origin", "main")
    git(checkout, "merge", "-q", "--ff-only", after)
    expect(git(checkout, "rev-parse", "HEAD")).toBe(after)
    expect(after).not.toBe(before)

    const stdout = outputSink()
    const stderr = outputSink()
    expect(
      await runCli(["--repo", checkout, "pull", "--ff-only", "--dry-run", "origin", "main", "--json"], stdout, stderr),
    ).toBe(0)

    // Typed at the parse: the component's own vitest does not typecheck, but the
    // ROOT compiler does, and an untyped JSON.parse is an unknown there.
    const report = JSON.parse(stdout.output) as GitSuperResult
    expect(report).toMatchObject({ state: "unchanged" })
    const ref = report.repositories[0]!.refs[0]!
    // The whole fix: the owner can now see WHICH head produced `unchanged`, so
    // comparing it against the head they recorded shows the move instead of
    // hiding it.
    expect(ref.observed).toBe(after)
    expect(ref.observed).not.toBe(before)
    expect(ref.source).toBe(after)
  })

  // Both states must render differently, per the bead's acceptance — otherwise
  // the field is decoration. Behind: observed is the PRE-pull head and differs
  // from the target. Already there: observed equals it.
  test("behind and already-at-target render differently, not just as different words", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-pull-observed-behind-"))
    roots.push(fixture)
    const upstream = join(fixture, "upstream")
    const checkout = join(fixture, "checkout")
    const before = createRepository(upstream, "README.md", "one\n")
    git(fixture, "clone", "-q", upstream, checkout)
    const after = advanceRepository(upstream, "README.md", "two\n")

    const behind = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      dryRun: true,
    })
    const behindRef = behind.repositories[0]!.refs[0]!
    expect(behindRef.state).toBe("updated")
    expect(behindRef.observed).toBe(before)
    expect(behindRef.source).toBe(after)
    // A dry-run must not be readable as a completed move. It is not the word
    // that carries that now — it is that observed still names the OLD head.
    expect(git(checkout, "rev-parse", "HEAD")).toBe(before)

    const applied = await superPull({ repo: checkout, repository: "origin", refspecs: ["main"], ffOnly: true })
    expect(applied.repositories[0]!.refs[0]!.observed).toBe(before)

    const settled = await superPull({
      repo: checkout,
      repository: "origin",
      refspecs: ["main"],
      ffOnly: true,
      dryRun: true,
    })
    const settledRef = settled.repositories[0]!.refs[0]!
    expect(settledRef.state).toBe("unchanged")
    expect(settledRef.observed).toBe(after)
    expect(settledRef.observed).toBe(settledRef.source)
    // The two reports differ in the field a reader can act on, not only in the
    // state word they were already misreading.
    expect(settledRef.observed).not.toBe(behindRef.observed)
  })
})

describe("a blob:none checkout with lazy fetch off", () => {
  /**
   * @failure Pull's tree transition needs the target's changed blobs; a blob:none checkout does not hold them, and with lazy fetch off (an auth policy forces it) read-tree refuses, so the shared-main updater stalls behind the first file-changing merge (hh 41033).
   * @level l1
   * @consumer git super pull --ff-only on a partial clone under an auth policy (the shared-main updater)
   * @testonly none
   */
  test("fetches the target's missing blobs before its tree transition", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-promisor-"))
    roots.push(root)
    const seed = join(root, "seed")
    const remote = join(root, "remote.git")
    const checkout = join(root, "checkout")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    // Setup fetches lazily (a filtered clone backfills its own checkout); only the pull runs under the policy.
    vi.stubEnv("GIT_NO_LAZY_FETCH", "0")
    git(root, "init", "-q", "-b", "main", seed)
    writeFileSync(join(seed, "declared.yml"), "v1\n")
    git(seed, "add", "declared.yml")
    git(seed, "commit", "-qm", "declare")
    git(root, "clone", "-q", "--bare", seed, remote)
    git(remote, "config", "uploadpack.allowfilter", "true")
    git(remote, "config", "uploadpack.allowanysha1inwant", "true")
    git(root, "clone", "-q", "--filter=blob:none", pathToFileURL(remote).href, checkout)
    // An intermediate commit whose blob the target overwrites: read-tree never reads it, so it is not fetched (41035).
    writeFileSync(join(seed, "declared.yml"), "v2\n")
    git(seed, "commit", "-qam", "an intermediate declaration")
    writeFileSync(join(seed, "declared.yml"), "v3\n")
    git(seed, "commit", "-qam", "change the declaration")
    git(seed, "push", "-q", remote, "main")
    const target = git(seed, "rev-parse", "HEAD")
    const intermediate = git(seed, "rev-parse", "HEAD~1:declared.yml")

    // The production condition: an auth policy (the shared-main updater's App read path) forces lazy fetch off for
    // every native call, over the caller's explicit "0".
    vi.stubEnv("GIT_SUPER_AUTH_POLICY", JSON.stringify({ version: 1, helper: "!exit 99", mode: "refuse" }))
    const result = await superPull({ repo: checkout, repository: "origin", refspecs: ["main"], ffOnly: true })

    expect(result.state, JSON.stringify(result.detail)).toBe("updated")
    expect(git(checkout, "rev-parse", "HEAD")).toBe(target)
    expect(readFileSync(join(checkout, "declared.yml"), "utf8")).toBe("v3\n")
    // Only the blob the transition writes was fetched, never the intermediate v2 (41035)...
    vi.stubEnv("GIT_NO_LAZY_FETCH", "1")
    expect(git(checkout, "rev-list", "--objects", "--no-walk", "--missing=print", intermediate)).toBe(
      `?${intermediate}`,
    )
    // ...and the count the updater persists says so.
    expect(result.repositories[0]).toMatchObject({ repository: checkout, transitionObjects: 1 })
  })

  /**
   * @failure A full clone holds every blob, so the phase fetches nothing; the count must say 0 rather than be absent, or a reader cannot tell "ran, fetched none" from "never ran" (hh 41035).
   * @level l1
   * @consumer the shared-main updater's persisted pull JSON
   * @testonly none
   */
  test("counts 0 on a full clone", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-pull-full-"))
    roots.push(root)
    const seed = join(root, "seed")
    const remote = join(root, "remote.git")
    const checkout = join(root, "checkout")
    onTestFinished(() => {
      vi.unstubAllEnvs()
    })
    git(root, "init", "-q", "-b", "main", seed)
    writeFileSync(join(seed, "declared.yml"), "v1\n")
    git(seed, "add", "declared.yml")
    git(seed, "commit", "-qm", "declare")
    git(root, "clone", "-q", "--bare", seed, remote)
    git(root, "clone", "-q", remote, checkout)
    writeFileSync(join(seed, "declared.yml"), "v2\n")
    git(seed, "commit", "-qam", "change the declaration")
    git(seed, "push", "-q", remote, "main")

    vi.stubEnv("GIT_SUPER_AUTH_POLICY", JSON.stringify({ version: 1, helper: "!exit 99", mode: "refuse" }))
    const result = await superPull({ repo: checkout, repository: "origin", refspecs: ["main"], ffOnly: true })

    expect(result.state, JSON.stringify(result.detail)).toBe("updated")
    expect(result.repositories[0]).toMatchObject({ repository: checkout, transitionObjects: 0 })
  })
})
