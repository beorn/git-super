import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, test, vi } from "vitest"

const lockProbe = vi.hoisted(() => ({ waiting: false }))
vi.mock("@bearly/flock", async () => {
  const actual = await vi.importActual<typeof import("@bearly/flock")>("@bearly/flock")
  return {
    ...actual,
    tryAcquireFlock: (...args: Parameters<typeof actual.tryAcquireFlock>) => {
      const lock = actual.tryAcquireFlock(...args)
      if (lock === null) lockProbe.waiting = true
      return lock
    },
  }
})

import { runCli } from "../src/cli.ts"
import { acquireExclusive, createExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type Exclusive } from "../src/exclusive.ts"
import { createLocalGitProcess, type GitProcess } from "../src/process.ts"
import { capturePushIntent, pushRefUpdates, remoteContainsCommit, superPush } from "../src/push.ts"
import { decodePushIntent, encodePushIntent, PUSH_INTENT_TRAILER } from "../src/push-intent.ts"
import type { RefUpdate } from "../src/result.ts"
import { advanceRepository, canonicalTmpdir as tmpdir, createRepository, git } from "./fixture.ts"

const roots: string[] = []
const gitSuperBin = fileURLToPath(new URL("../bin/git-super", import.meta.url))
const gitWorktreeModule = new URL("../src/worktree.ts", import.meta.url).href

/**
 * @failure Check blocks root-only preservation on an unchanged absent child, or publishes an unavailable historical pin.
 * @level l3
 * @consumer Ordinary recursive check push (AC1–AC3); existing tip-only cases cannot see removed intermediate pins.
 * @testonly none
 */
describe("ordinary check publication history", () => {
  // @failure Saved child archives cannot witness a parent publication, or a
  // local archive is mistaken for remote custody. Branch/pin cases cannot see
  // a containing archive descendant. @level l3 @consumer saved-copy writers
  test.each([
    "exact",
    "descendant",
    "local-only",
    "wrong-remote",
    "deleted-before-observation",
    "moved-before-observation",
    "unreadable-observation",
    "moved-after-witness",
  ] as const)("checks owning-remote archive custody: %s", async (shape) => {
    const fixture = recursivePushFixture(`archive-${shape}`)
    const archive = `refs/archive/2026-10-20/worktree/child/${fixture.childSource}`
    const tip =
      shape === "descendant"
        ? advanceRepository(fixture.child, "child.txt", "archived descendant\n")
        : fixture.childSource
    git(fixture.child, "update-ref", archive, tip)
    if (shape !== "local-only") {
      git(fixture.child, "push", "-q", "origin", `${shape === "wrong-remote" ? fixture.childBefore : tip}:${archive}`)
    }
    const destination = `refs/archive/2026-10-20/worktree/root/${fixture.rootSource}`
    const native = createLocalGitProcess()
    let exercised = false
    const process: GitProcess = {
      run: async (request) => {
        const observing =
          request.repo === fixture.child &&
          request.args[0] === "fetch" &&
          request.args.includes("--dry-run") &&
          request.args.some((arg) => arg.startsWith(`+${archive}:`))
        if (
          !exercised &&
          observing &&
          ["deleted-before-observation", "moved-before-observation", "unreadable-observation"].includes(shape)
        ) {
          exercised = true
          if (shape === "deleted-before-observation") git(fixture.childRemote, "update-ref", "-d", archive)
          else if (shape === "moved-before-observation") {
            git(fixture.childRemote, "update-ref", archive, fixture.childBefore)
          } else return { code: 74, stdout: "", stderr: "fixture cannot read exact archive destination" }
        }
        // Check mode observes a witness; it does not lock every child ref
        // until the parent write. Pin that precise limitation, not a claim
        // that a later movement is rejected by a nonexistent final reread.
        if (
          !exercised &&
          shape === "moved-after-witness" &&
          request.repo === fixture.root &&
          request.args[0] === "push" &&
          !request.args.includes("--dry-run")
        ) {
          exercised = true
          git(fixture.childRemote, "update-ref", archive, fixture.childBefore)
        }
        return native.run(request)
      },
    }
    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${fixture.rootSource}:${destination}`],
      recurseSubmodules: "check",
      git: process,
    })
    if (shape.includes("observation") || shape === "moved-after-witness") expect(exercised).toBe(true)
    if (shape === "exact" || shape === "descendant" || shape === "moved-after-witness") {
      expect(result, JSON.stringify(result)).toMatchObject({ state: "updated", partial: false })
      expect(git(fixture.rootRemote, "rev-parse", destination)).toBe(fixture.rootSource)
      expect(git(fixture.childRemote, "rev-parse", archive)).toBe(
        shape === "moved-after-witness" ? fixture.childBefore : tip,
      )
    } else {
      expect(result, JSON.stringify(result)).toMatchObject({
        state: "failed",
        partial: false,
        detail:
          shape === "unreadable-observation"
            ? { code: "submodule-availability-unknown", phase: "check-submodule-availability" }
            : { code: "submodule-commit-unavailable" },
      })
      expect(git(fixture.rootRemote, "for-each-ref", "--format=%(refname)", destination)).toBe("")
    }
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
  })

  test("inherits a published parent pin without discovering its absent child", async () => {
    const fixture = recursivePushFixture("publication-published-parent")
    git(fixture.child, "push", "-q", "origin", `${fixture.childSource}:refs/heads/main`)
    git(fixture.root, "push", "-q", "origin", `${fixture.rootSource}:refs/heads/main`)
    const baselineTree = git(fixture.root, "rev-parse", `${fixture.rootBefore}^{tree}`)
    const left = git(fixture.root, "commit-tree", baselineTree, "-p", fixture.rootBefore, "-m", "left")
    const source = git(
      fixture.root,
      "commit-tree",
      git(fixture.root, "rev-parse", `${fixture.rootSource}^{tree}`),
      "-p",
      left,
      "-p",
      fixture.rootSource,
      "-m",
      "inherit published parent pin",
    )
    renameSync(fixture.child, join(fixture.fixture, "child-retained"))

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${source}:refs/heads/preservation`],
      recurseSubmodules: "check",
    })

    expect(result, JSON.stringify(result)).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/preservation")).toBe(source)
  })

  // AC2/AC3 share a parent-publication boundary: parent reachability never substitutes for a changed nested pin.
  test.each([
    [false, false],
    [true, false],
    [true, true],
  ] as const)("a published moved parent with nested changed=%s archive=%s", async (changed, archived) => {
    const fixture = nestedRecursivePushFixture(`publication-nested-${changed}`)
    const baselineParent = git(fixture.child, "rev-parse", `${fixture.childSource}^`)
    const baselineRoot = git(fixture.root, "rev-parse", `${fixture.rootSource}^`)
    git(fixture.child, "push", "-q", "origin", `${baselineParent}:refs/heads/main`)
    git(fixture.root, "push", "-q", "origin", `${baselineRoot}:refs/heads/main`)
    const movedParent = changed
      ? fixture.childSource
      : git(
          fixture.child,
          "commit-tree",
          git(fixture.child, "rev-parse", `${baselineParent}^{tree}`),
          "-p",
          baselineParent,
          "-m",
          "move parent with same nested pin",
        )
    git(fixture.child, "push", "-q", "origin", `${movedParent}:refs/heads/main`)
    if (archived) {
      const archive = `refs/archive/2026-10-20/worktree/leaf/${fixture.leafSource}`
      git(fixture.leaf, "update-ref", archive, fixture.leafSource)
      git(fixture.leaf, "push", "-q", "origin", `${fixture.leafSource}:${archive}`)
    }
    git(fixture.root, "read-tree", baselineRoot)
    git(fixture.root, "update-index", "--cacheinfo", `160000,${movedParent},child`)
    const source = git(
      fixture.root,
      "commit-tree",
      git(fixture.root, "write-tree"),
      "-p",
      baselineRoot,
      "-m",
      "move parent",
    )
    if (!changed) renameSync(fixture.leaf, join(fixture.fixture, "leaf-retained"))

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${source}:refs/heads/preservation`],
      recurseSubmodules: "check",
    })

    if (changed && !archived) {
      expect(result, JSON.stringify(result)).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "submodule-commit-unavailable", paths: ["child/leaf"], objectIds: [fixture.leafSource] },
      })
      expect(result.repositories.find((row) => row.repository === fixture.root)?.state).toBe("not-run")
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(baselineRoot)
    } else {
      expect(result, JSON.stringify(result)).toMatchObject({ state: "updated", partial: false })
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/preservation")).toBe(source)
    }
    expect(git(fixture.leafRemote, "rev-parse", "refs/heads/main")).toBe(fixture.leafBefore)
  })

  test("preserves a root-only candidate with an unchanged absent child", async () => {
    const fixture = recursivePushFixture("publication-unchanged-absent")
    git(fixture.root, "update-index", "--cacheinfo", `160000,${fixture.childBefore},child`)
    git(fixture.root, "commit", "-q", "-m", "root-only candidate")
    const candidate = git(fixture.root, "rev-parse", "HEAD")
    // The unpublished intermediate revision must not itself move the child.
    const tree = git(fixture.root, "rev-parse", `${candidate}^{tree}`)
    const source = git(fixture.root, "commit-tree", tree, "-p", fixture.rootBefore, "-m", "root-only publication")
    renameSync(fixture.child, join(fixture.fixture, "child-retained"))

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${source}:refs/heads/preservation`],
      recurseSubmodules: "check",
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/preservation")).toBe(source)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
  })

  test.each([
    ["linear removal", false],
    ["second-parent removal", false],
    ["linear removal", true],
    ["second-parent removal", true],
  ] as const)("checks a historical child before %s with archive=%s", async (history, archived) => {
    const fixture = recursivePushFixture(`publication-${history.replaceAll(" ", "-")}`)
    let source: string
    if (history === "linear removal") {
      git(fixture.root, "update-index", "--force-remove", "child", ".gitmodules")
      git(fixture.root, "commit", "-q", "-m", "remove child from candidate tip")
      source = git(fixture.root, "rev-parse", "HEAD")
    } else {
      const baselineTree = git(fixture.root, "rev-parse", `${fixture.rootBefore}^{tree}`)
      const left = git(fixture.root, "commit-tree", baselineTree, "-p", fixture.rootBefore, "-m", "left")
      source = git(
        fixture.root,
        "commit-tree",
        baselineTree,
        "-p",
        left,
        "-p",
        fixture.rootSource,
        "-m",
        "merge removes second-parent introduced pin",
      )
    }
    if (archived) {
      const archive = `refs/archive/2026-10-20/worktree/historical/${fixture.childSource}`
      git(fixture.child, "update-ref", archive, fixture.childSource)
      git(fixture.child, "push", "-q", "origin", `${fixture.childSource}:${archive}`)
    }

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${source}:refs/heads/preservation`],
      recurseSubmodules: "check",
    })

    if (archived) {
      expect(result, JSON.stringify(result)).toMatchObject({ state: "updated", partial: false })
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/preservation")).toBe(source)
    } else {
      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "submodule-commit-unavailable", paths: ["child"], objectIds: [fixture.childSource] },
      })
      expect(result.repositories.find((row) => row.repository === fixture.root)?.state).toBe("not-run")
    }
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
  })
})

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function pushFixture(name: string): Readonly<{ fixture: string; repository: string; remote: string; source: string }> {
  const fixture = mkdtempSync(join(tmpdir(), `git-super-push-${name}-`))
  roots.push(fixture)
  const repository = join(fixture, "repository")
  const remote = join(fixture, "remote.git")
  const source = createRepository(repository, "README.md", "one\n")
  git(fixture, "init", "--bare", "-q", remote)
  return { fixture, repository, remote, source }
}

function update(
  repository: string,
  remote: string,
  source: string,
  expectedDestination?: { state: "missing" } | { state: "oid"; oid: string },
) {
  return {
    repository,
    remote,
    source,
    destination: "refs/heads/main",
    ...(expectedDestination === undefined ? {} : { expectedDestination }),
  }
}

function outputSink(): { output: string; write(value: string): void } {
  return {
    output: "",
    write(value) {
      this.output += value
    },
  }
}

/** A remote read of one destination: the retired whole-advertisement ls-remote, or its by-name dry-run fetch (25570). */
function isObservation(args: readonly string[]): boolean {
  return args[0] === "ls-remote" || (args[0] === "fetch" && args.includes("--dry-run"))
}

function recursivePushFixture(name: string): Readonly<{
  fixture: string
  root: string
  rootRemote: string
  rootBefore: string
  rootSource: string
  child: string
  childRemote: string
  childBefore: string
  childSource: string
}> {
  const fixture = mkdtempSync(join(tmpdir(), `git-super-push-recursive-${name}-`))
  roots.push(fixture)
  const childRemote = join(fixture, "child.git")
  const childSeed = join(fixture, "child-seed")
  git(fixture, "init", "--bare", "-q", "-b", "main", childRemote)
  const childBefore = createRepository(childSeed, "child.txt", "one\n")
  git(childSeed, "remote", "add", "origin", childRemote)
  git(childSeed, "push", "-q", "-u", "origin", "main")

  const rootRemote = join(fixture, "root.git")
  const root = join(fixture, "root")
  git(fixture, "init", "--bare", "-q", "-b", "main", rootRemote)
  mkdirSync(root, { recursive: true })
  git(root, "init", "-q", "-b", "main")
  git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", childRemote, "child")
  git(root, "commit", "-q", "-am", "root one")
  const rootBefore = git(root, "rev-parse", "HEAD")
  git(root, "remote", "add", "origin", rootRemote)
  git(root, "push", "-q", "-u", "origin", "main")

  const child = join(root, "child")
  const childSource = advanceRepository(child, "child.txt", "two\n")
  git(root, "add", "child")
  git(root, "commit", "-q", "-m", "root two")
  const rootSource = git(root, "rev-parse", "HEAD")
  return { fixture, root, rootRemote, rootBefore, rootSource, child, childRemote, childBefore, childSource }
}

function nestedRecursivePushFixture(name: string) {
  const fixture = recursivePushFixture(name)
  const leafRemote = join(fixture.fixture, "leaf.git")
  const leafSeed = join(fixture.fixture, "leaf-seed")
  git(fixture.fixture, "init", "--bare", "-q", "-b", "main", leafRemote)
  const leafBefore = createRepository(leafSeed, "leaf.txt", "one\n")
  git(leafSeed, "remote", "add", "origin", leafRemote)
  git(leafSeed, "push", "-q", "-u", "origin", "main")
  git(fixture.child, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leafRemote, "leaf")
  git(fixture.child, "commit", "-q", "-am", "add leaf")
  git(fixture.root, "add", "child")
  git(fixture.root, "commit", "-q", "-m", "record leaf")

  const leaf = join(fixture.child, "leaf")
  const leafSource = advanceRepository(leaf, "leaf.txt", "two\n")
  git(fixture.child, "add", "leaf")
  git(fixture.child, "commit", "-q", "-m", "bump leaf")
  const childSource = git(fixture.child, "rev-parse", "HEAD")
  git(fixture.root, "add", "child")
  git(fixture.root, "commit", "-q", "-m", "bump nested child")
  const rootSource = git(fixture.root, "rev-parse", "HEAD")
  return { ...fixture, rootSource, childSource, leaf, leafRemote, leafBefore, leafSource }
}

/**
 * A nested gitlink (child/leaf) whose pin never reaches the physical nested clone — the shape a
 * compose checkout takes when it records a submodule bump without ever fetching it. `leafSource`
 * is committed only in a throwaway seed clone, optionally published to `leafRemote` (the nested
 * clone's own `origin`), and pinned into child's tree via `update-index --cacheinfo` so the
 * nested checkout under child/leaf is never advanced past `leafBefore`.
 */
function unfetchedLeafFixture(name: string, publishLeafToOrigin: boolean) {
  const fixture = recursivePushFixture(name)
  const leafRemote = join(fixture.fixture, "leaf.git")
  const leafSeed = join(fixture.fixture, "leaf-seed")
  git(fixture.fixture, "init", "--bare", "-q", "-b", "main", leafRemote)
  const leafBefore = createRepository(leafSeed, "leaf.txt", "one\n")
  git(leafSeed, "remote", "add", "origin", leafRemote)
  git(leafSeed, "push", "-q", "-u", "origin", "main")
  git(fixture.child, "-c", "protocol.file.allow=always", "submodule", "add", "-q", leafRemote, "leaf")
  git(fixture.child, "commit", "-q", "-am", "add leaf")

  const leafSource = advanceRepository(leafSeed, "leaf.txt", "two\n")
  if (publishLeafToOrigin) git(leafSeed, "push", "-q", "origin", "main")

  git(fixture.child, "update-index", "--cacheinfo", "160000", leafSource, "leaf")
  git(fixture.child, "commit", "-q", "-m", "bump leaf without fetching it locally")
  const childSource = git(fixture.child, "rev-parse", "HEAD")
  git(fixture.root, "add", "child")
  git(fixture.root, "commit", "-q", "-m", "bump nested child")
  const rootSource = git(fixture.root, "rev-parse", "HEAD")
  return {
    ...fixture,
    rootSource,
    childSource,
    leaf: join(fixture.child, "leaf"),
    leafRemote,
    leafBefore,
    leafSource,
  }
}

describe("explicit recursive push mechanics", () => {
  test("documents every recursive mode and pushes an explicit root ref through the real CLI", async () => {
    const { repository, remote, source } = pushFixture("cli")
    git(repository, "remote", "add", "origin", remote)
    const help = outputSink()
    const helpErrors = outputSink()

    expect(await runCli(["push", "--help"], help, helpErrors)).toBe(0)
    expect(help.output).toContain("check|on-demand|only|no")
    expect(help.output).toContain("at least one submodule remote")
    expect(help.output).toContain(
      "to refs/git-super/pins/<sha> unless the root destination is main, which publishes to refs/heads/<branch> from .gitmodules",
    )
    expect(help.output).toContain("only publishes submodules the same way")
    expect(help.output).toContain("no updates only root refs")
    expect(helpErrors.output).toBe("")

    const stdout = outputSink()
    const stderr = outputSink()
    expect(
      await runCli(
        ["--repo", repository, "push", "--recurse-submodules=no", "origin", "HEAD:refs/heads/main", "--json"],
        stdout,
        stderr,
      ),
    ).toBe(0)
    expect(stderr.output).toBe("")
    expect(JSON.parse(stdout.output)).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  test.each([
    ["branch override", true, true, "origin"],
    ["push default", false, true, "alternate"],
    ["branch remote", false, false, "origin"],
  ] as const)(
    "uses configured %s and runs the push hook once",
    async (_name, branchOverride, pushDefault, selected) => {
      const { fixture, repository, remote, source: before } = pushFixture("cli-default")
      const alternate = join(fixture, "alternate.git")
      git(fixture, "init", "--bare", "-q", alternate)
      git(repository, "remote", "add", "origin", remote)
      git(repository, "remote", "add", "alternate", alternate)
      git(repository, "push", "-q", "origin", "main")
      git(repository, "push", "-q", "alternate", "main")
      git(repository, "config", "branch.main.remote", "origin")
      git(repository, "config", "branch.main.merge", "refs/heads/main")
      if (pushDefault) git(repository, "config", "remote.pushDefault", "alternate")
      if (branchOverride) git(repository, "config", "branch.main.pushRemote", "origin")
      const source = advanceRepository(repository, "README.md", "two\n")
      const hook = join(repository, ".git", "hooks", "pre-push")
      writeFileSync(`${hook}.calls`, "")
      writeFileSync(hook, '#!/bin/sh\nprintf "called\\n" >> "$0.calls"\n')
      chmodSync(hook, 0o755)
      const stdout = outputSink()
      const stderr = outputSink()

      expect(await runCli(["--repo", repository, "push", "--recurse-submodules=no", "--json"], stdout, stderr)).toBe(0)

      expect(stderr.output).toBe("")
      expect(JSON.parse(stdout.output)).toMatchObject({
        state: "updated",
        repositories: [{ refs: [{ source, destination: "refs/heads/main", state: "updated" }] }],
      })
      expect({
        origin: git(remote, "rev-parse", "refs/heads/main"),
        alternate: git(alternate, "rev-parse", "refs/heads/main"),
        hooks: readFileSync(`${hook}.calls`, "utf8"),
      }).toEqual({
        origin: selected === "origin" ? source : before,
        alternate: selected === "alternate" ? source : before,
        hooks: "called\n",
      })

      const next = advanceRepository(repository, "README.md", "three\n")
      expect(
        await runCli(
          ["--repo", repository, "push", "--recurse-submodules=no", "--no-verify", "--json"],
          outputSink(),
          outputSink(),
        ),
      ).toBe(0)
      expect(git(selected === "origin" ? remote : alternate, "rev-parse", "refs/heads/main")).toBe(next)
      expect(readFileSync(`${hook}.calls`, "utf8")).toBe("called\n")
    },
  )

  test("preserves a configured remote read failure before any push", async () => {
    const { repository, remote } = pushFixture("config-failure")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "config", "branch.main.remote", "origin")
    git(repository, "config", "branch.main.merge", "refs/heads/main")
    const local = createLocalGitProcess()
    let failures = 0
    const failing: GitProcess = {
      run(request) {
        if (request.args[0] === "config" && request.args[2] === "remote.pushDefault") {
          failures += 1
          return Promise.resolve({ code: 128, stdout: "", stderr: "cannot read push configuration" })
        }
        return local.run(request)
      },
    }

    const result = await superPush({ repo: repository, recurseSubmodules: "no", git: failing })

    expect(failures).toBe(1)
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: {
        code: "git-failed",
        phase: "resolve-push-remote",
        message: expect.stringContaining("cannot read push configuration"),
      },
    })
    expect(git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/main")).toBe("")
  })

  test("fails loudly when neither the CLI nor Git configuration names a push remote", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-push-no-remote-"))
    roots.push(fixture)
    const repository = join(fixture, "repository")
    createRepository(repository, "README.md", "one\n")
    const stdout = outputSink()

    expect(
      await runCli(["--repo", repository, "push", "--recurse-submodules=no", "--json"], stdout, outputSink()),
    ).toBe(2)
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "missing-push-remote", phase: "resolve-push-remote" },
    })
  })

  test("accepts only an explicit CLI lease and refuses when its expected old object is stale", async () => {
    const { repository, remote, source: before } = pushFixture("cli-lease")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "push", "-q", "origin", `${before}:refs/heads/main`)
    const source = advanceRepository(repository, "README.md", "two\n")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(
      await runCli(
        [
          "--repo",
          repository,
          "push",
          "--recurse-submodules=no",
          "--force-with-lease",
          `refs/heads/main:${"f".repeat(40)}`,
          "origin",
          "HEAD:refs/heads/main",
          "--json",
        ],
        stdout,
        stderr,
      ),
    ).toBe(2)

    expect(stderr.output).toBe("")
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "destination-changed", phase: "observe-destination" },
    })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(before)
    expect(git(repository, "rev-parse", "HEAD")).toBe(source)
  })

  test("check refuses an unpublished child but accepts that commit on any child remote", async () => {
    const fixture = recursivePushFixture("check")
    const stdout = outputSink()
    const stderr = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.root, "push", "--recurse-submodules=check", "origin", "HEAD:refs/heads/main", "--json"],
        stdout,
        stderr,
      ),
    ).toBe(2)
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "submodule-commit-unavailable" },
    })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)

    const backup = join(fixture.fixture, "child-backup.git")
    git(fixture.fixture, "init", "--bare", "-q", "-b", "main", backup)
    git(fixture.child, "remote", "add", "backup", backup)
    git(fixture.child, "push", "-q", "backup", `${fixture.childSource}:refs/heads/main`)
    const retriedOut = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.root, "push", "--recurse-submodules=check", "origin", "HEAD:refs/heads/main", "--json"],
        retriedOut,
        outputSink(),
      ),
    ).toBe(0)
    expect(JSON.parse(retriedOut.output)).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootSource)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
  })

  // 25570, @cto dc89c537: check proves REACHABILITY one exact ref at a time, never from the remote's whole
  // advertisement (8,584 heads on hh-dev's origin) and never from "the remote holds the object": a held commit no
  // ref reaches is pruned later, so it must refuse. Each row names the one ref that should answer.
  const checkWith = async (fixture: ReturnType<typeof recursivePushFixture>, unreadableRef?: string) => {
    // hh declares every submodule's branch, so the child's main is named, never asked of the remote's HEAD.
    git(fixture.root, "config", "submodule.child.branch", "main")
    const local = createLocalGitProcess()
    const requests: { repo: string; args: readonly string[] }[] = []
    const recording: GitProcess = {
      run(request) {
        requests.push({ repo: request.repo, args: request.args })
        if (
          unreadableRef !== undefined &&
          request.repo === fixture.child &&
          isObservation(request.args) &&
          request.args.at(-1)?.startsWith(`+${unreadableRef}:`)
        ) {
          return Promise.resolve({ code: 128, stdout: "", stderr: "descendant ref read failed" })
        }
        return local.run(request)
      },
    }
    const result = await superPush({
      repo: fixture.root,
      recurseSubmodules: "check",
      remote: "origin",
      refspecs: ["HEAD:refs/heads/main"],
      git: recording,
    })
    const childReads = requests.filter(({ repo, args }) => repo === fixture.child && isObservation(args))
    expect(requests.filter(({ repo, args }) => repo === fixture.child && args[0] === "ls-remote")).toEqual([])
    return { result, read: childReads.map(({ args }) => (args.at(-1) ?? "").replace(/^\+([^:]+):.*$/u, "$1")) }
  }
  const crowd = (fixture: ReturnType<typeof recursivePushFixture>) => {
    for (let index = 0; index < 20; index++) {
      git(fixture.childRemote, "update-ref", `refs/heads/task/crowd-${index}`, fixture.childBefore)
    }
  }

  // 29528 AC1: a later requirement's named remote witness also retains its historical ancestors.
  // Existing one-requirement checks cannot expose discarded observations between requirements.
  test.each([false, true])("check reuses an observed descendant pin with an earlier miss: %s", async (earlierMiss) => {
    const fixture = recursivePushFixture("check-observed-descendant")
    const intermediate = advanceRepository(fixture.child, "child.txt", "three\n")
    git(fixture.root, "add", "child")
    git(fixture.root, "commit", "-q", "-m", "root records intermediate")
    const descendant = advanceRepository(fixture.child, "child.txt", "four\n")
    git(fixture.root, "add", "child")
    git(fixture.root, "commit", "-q", "-m", "root records descendant")
    if (earlierMiss) {
      git(fixture.root, "update-index", "--cacheinfo", `160000,${intermediate},child`)
      git(fixture.root, "commit", "-q", "-m", "root returns to intermediate")
    }
    const rootSource = git(fixture.root, "rev-parse", "HEAD")
    const witnessRef = `refs/git-super/pins/${descendant}`
    git(fixture.child, "push", "-q", "origin", `${descendant}:${witnessRef}`)

    const { result, read } = await checkWith({ ...fixture, rootSource, childSource: descendant })

    expect(result, JSON.stringify(result)).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(rootSource)
    for (const ancestor of [fixture.childSource, intermediate]) {
      const retained = result.repositories.find((row) => row.detail?.message.includes(ancestor))
      expect(retained).toMatchObject({ repository: fixture.child, state: "unchanged" })
      expect(retained?.detail?.message).toContain(witnessRef)
      expect(retained?.detail?.message).toContain(descendant)
    }
    expect(read).toEqual([
      "refs/heads/main",
      earlierMiss ? `refs/git-super/pins/${intermediate}` : witnessRef,
      "refs/heads/main",
      earlierMiss ? witnessRef : `refs/git-super/pins/${intermediate}`,
      "refs/heads/main",
      `refs/git-super/pins/${fixture.childSource}`,
    ])
  })

  // AC2/3: neither a missing witness, a misleading pin name, nor a failed read can authorize root publication.
  // Single-requirement checks do not test which evidence survives between historical requirements.
  test.each(["absent", "misleading", "unreadable"] as const)(
    "check refuses historical requirements when the descendant witness is %s",
    async (caseName) => {
      const fixture = recursivePushFixture(`check-descendant-${caseName}`)
      const intermediate = advanceRepository(fixture.child, "child.txt", "three\n")
      git(fixture.root, "add", "child")
      git(fixture.root, "commit", "-q", "-m", "root records intermediate")
      const descendant = advanceRepository(fixture.child, "child.txt", "four\n")
      git(fixture.root, "add", "child")
      git(fixture.root, "commit", "-q", "-m", "root records descendant")
      const witnessRef = `refs/git-super/pins/${descendant}`
      if (caseName !== "absent") {
        const actualOid = caseName === "misleading" ? fixture.childBefore : descendant
        git(fixture.child, "push", "-q", "origin", `${actualOid}:${witnessRef}`)
      }

      const { result, read } = await checkWith(
        { ...fixture, childSource: descendant, rootSource: git(fixture.root, "rev-parse", "HEAD") },
        caseName === "unreadable" ? witnessRef : undefined,
      )

      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: {
          code: caseName === "unreadable" ? "submodule-availability-unknown" : "submodule-commit-unavailable",
        },
      })
      if (caseName === "unreadable") expect(result.detail?.message).toContain("descendant ref read failed")
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
      expect(read).toEqual([
        "refs/heads/main",
        witnessRef,
        "refs/heads/main",
        `refs/git-super/pins/${intermediate}`,
        "refs/heads/main",
        `refs/git-super/pins/${fixture.childSource}`,
      ])
    },
  )

  test("check passes a pin reached only by the seat's pushed child task branch, not its tip", async () => {
    const fixture = recursivePushFixture("check-task-branch")
    crowd(fixture)
    const beyond = advanceRepository(fixture.child, "child.txt", "three\n")
    git(fixture.child, "branch", "task/beyond", beyond)
    git(fixture.child, "push", "-q", "origin", "task/beyond")

    const { result, read } = await checkWith(fixture)

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootSource)
    // Local branches holding the pin, by name, in order: main (remote main is behind) then task/beyond.
    expect(read).toEqual(["refs/heads/main", "refs/heads/task/beyond"])
  })

  test("check refuses a commit the remote holds but no ref reaches, naming the refs it read", async () => {
    const fixture = recursivePushFixture("check-held")
    git(fixture.child, "push", "-q", "origin", `${fixture.childSource}:refs/heads/task/gone`)
    git(fixture.child, "push", "-q", "origin", ":refs/heads/task/gone")

    const { result, read } = await checkWith(fixture)

    expect(result).toMatchObject({ state: "failed", detail: { code: "submodule-commit-unavailable" } })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    expect(read).toEqual(["refs/heads/main", `refs/git-super/pins/${fixture.childSource}`])
    expect(result.detail?.message).toContain(`origin refs/git-super/pins/${fixture.childSource}`)
    expect(result.detail?.remedy).toContain("--recurse-submodules=on-demand")
  })

  test("check passes a pin held only by git-super's retention ref, read by name", async () => {
    const fixture = recursivePushFixture("check-pins")
    crowd(fixture)
    git(fixture.child, "push", "-q", "origin", `${fixture.childSource}:refs/git-super/pins/${fixture.childSource}`)

    const { result, read } = await checkWith(fixture)

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(read).toEqual(["refs/heads/main", `refs/git-super/pins/${fixture.childSource}`])
  })

  test("check passes a pin on the child's main with one read", async () => {
    const fixture = recursivePushFixture("check-main")
    crowd(fixture)
    git(fixture.child, "push", "-q", "origin", `${fixture.childSource}:refs/heads/main`)

    const { result, read } = await checkWith(fixture)

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(read).toEqual(["refs/heads/main"])
  })

  test("check fails loud when a child remote cannot answer, never reading it as unavailable", async () => {
    const fixture = recursivePushFixture("check-unreachable")
    git(fixture.child, "remote", "set-url", "origin", join(fixture.fixture, "no-such-remote.git"))

    const { result } = await checkWith(fixture)

    expect(result).toMatchObject({ state: "failed", detail: { code: "submodule-availability-unknown" } })
    expect(result.detail?.message).toContain("no-such-remote.git")
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
  })

  test("does not turn a missing initialized child checkout into an empty recursive graph", async () => {
    const fixture = recursivePushFixture("missing-child")
    rmSync(fixture.child, { recursive: true, force: true })
    const stdout = outputSink()

    expect(
      await runCli(
        ["--repo", fixture.root, "push", "--recurse-submodules=check", "origin", "HEAD:refs/heads/main", "--json"],
        stdout,
        outputSink(),
      ),
    ).toBe(2)
    expect(JSON.parse(stdout.output)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "git-failed", phase: "discover-submodule" },
    })
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
  })

  test.each([
    ["on-demand", true],
    ["only", false],
  ] as const)("%s publishes the missing child before deciding whether to update the root", async (mode, rootMoves) => {
    const fixture = recursivePushFixture(mode)
    const stdout = outputSink()
    const stderr = outputSink()

    expect(
      await runCli(
        ["--repo", fixture.root, "push", `--recurse-submodules=${mode}`, "origin", "HEAD:refs/heads/main", "--json"],
        stdout,
        stderr,
      ),
    ).toBe(0)

    expect(stderr.output).toBe("")
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(
      rootMoves ? fixture.rootSource : fixture.rootBefore,
    )
    const result = JSON.parse(stdout.output) as { repositories: Array<{ repository: string; state: string }> }
    expect(result.repositories[0]).toMatchObject({ repository: fixture.child, state: "updated" })
    if (rootMoves) expect(result.repositories.at(-1)).toMatchObject({ repository: fixture.root, state: "updated" })
  })

  /**
   * @failure Recursive push sends a local task tip to the wrong submodule branch.
   * @level l1
   * @consumer Configured submodule forwarding and child-first queue publication
   */
  test.each(["manifest", "override", "remote-head", "dot"] as const)(
    "on-demand publishes only the captured pin using %s branch selection",
    async (selection) => {
      const fixture = recursivePushFixture(`branch-${selection}`)
      const branch = selection === "dot" ? "release" : "stable"
      git(fixture.childRemote, "update-ref", `refs/heads/${branch}`, fixture.childBefore)
      if (selection === "remote-head") {
        git(fixture.childRemote, "symbolic-ref", "HEAD", `refs/heads/${branch}`)
      } else {
        git(
          fixture.root,
          "config",
          "--file",
          ".gitmodules",
          "submodule.child.branch",
          selection === "dot" ? "." : selection === "override" ? "wrong" : branch,
        )
        git(fixture.root, "add", ".gitmodules")
        git(fixture.root, "commit", "-q", "-m", "declare forwarding branch")
      }
      if (selection === "override") git(fixture.root, "config", "submodule.child.branch", branch)
      if (selection === "dot") git(fixture.root, "switch", "-q", "-c", branch)
      const rootSource = git(fixture.root, "rev-parse", "HEAD")
      git(fixture.child, "switch", "-q", "-c", "task/unrelated")
      const extra = advanceRepository(fixture.child, "child.txt", "unrecorded task work\n")
      git(fixture.child, "switch", "-q", "--detach", extra)
      git(fixture.root, "config", "--file", ".gitmodules", "submodule.child.branch", "uncommitted")

      const result = await superPush({
        repo: fixture.root,
        remote: "origin",
        refspecs: [`${rootSource}:refs/heads/main`],
        recurseSubmodules: "on-demand",
      })

      expect(result).toMatchObject({ state: "updated", partial: false })
      expect(git(fixture.childRemote, "rev-parse", `refs/heads/${branch}`)).toBe(fixture.childSource)
      expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(rootSource)
      expect(result.repositories[0]?.refs[0]).toMatchObject({
        source: fixture.childSource,
        destination: `refs/heads/${branch}`,
      })
    },
  )

  /**
   * @failure Missing branch authority silently publishes to an assumed main.
   * @level l1
   * @consumer Recursive push refusal before any remote mutation
   */
  test.each(["detached-dot", "missing-remote-head"] as const)("refuses %s before publishing", async (selection) => {
    const fixture = recursivePushFixture(selection)
    if (selection === "detached-dot") {
      git(fixture.root, "config", "submodule.child.branch", ".")
      git(fixture.root, "switch", "-q", "--detach", "HEAD")
    } else {
      git(fixture.childRemote, "symbolic-ref", "HEAD", "refs/heads/missing")
    }
    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: ["HEAD:refs/heads/main"],
      recurseSubmodules: "on-demand",
    })
    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: {
        code: selection === "detached-dot" ? "detached-superproject-branch" : "submodule-remote-head-unresolved",
      },
    })
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
  })

  /**
   * @failure Publishing an older root pin attempts to rewind its already-ahead submodule branch.
   * @level l1
   * @consumer Recursive publication of commits already contained at the configured destination
   */
  test.each(["on-demand", "only"] as const)("%s keeps an already-ahead child destination", async (mode) => {
    const fixture = recursivePushFixture(`already-ahead-${mode}`)
    const ahead = advanceRepository(fixture.child, "child.txt", "already published\n")
    git(fixture.child, "push", "-q", "origin", "HEAD:refs/heads/main")
    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: ["HEAD:refs/heads/main"],
      recurseSubmodules: mode,
    })
    expect(result.state).toBe(mode === "on-demand" ? "updated" : "unchanged")
    expect(result.repositories[0]).toMatchObject({ repository: fixture.child, state: "unchanged" })
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(ahead)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(
      mode === "on-demand" ? fixture.rootSource : fixture.rootBefore,
    )
  })

  test("on-demand preserves a published child when the later root hook rejects", async () => {
    const fixture = recursivePushFixture("on-demand-partial")
    const hook = join(fixture.root, ".git", "hooks", "pre-push")
    writeFileSync(hook, "#!/bin/sh\necho root-policy-refused >&2\nexit 23\n")
    chmodSync(hook, 0o755)
    const pushed = Bun.spawnSync([
      process.execPath,
      gitSuperBin,
      "--repo",
      fixture.root,
      "push",
      "--recurse-submodules=on-demand",
      "--atomic",
      "origin",
      "HEAD:refs/heads/main",
      "--json",
    ])

    expect(pushed.exitCode).toBe(2)
    expect(pushed.stderr.toString()).toBe("")
    expect(JSON.parse(pushed.stdout.toString())).toMatchObject({ state: "failed", partial: true })
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
  })

  test("publishes a nested graph leaf-first, parent-next, and root-last", async () => {
    const fixture = nestedRecursivePushFixture("nested-order")
    const stdout = outputSink()

    expect(
      await runCli(
        ["--repo", fixture.root, "push", "--recurse-submodules=on-demand", "origin", "HEAD:refs/heads/main", "--json"],
        stdout,
        outputSink(),
      ),
    ).toBe(0)

    const result = JSON.parse(stdout.output) as { repositories: Array<{ repository: string; state: string }> }
    expect(result.repositories.map(({ repository }) => repository)).toEqual([fixture.leaf, fixture.child, fixture.root])
    expect(git(fixture.leafRemote, "rev-parse", "refs/heads/main")).toBe(fixture.leafSource)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootSource)
  })

  test("recovers a nested gitlink commit by fetching it from the nested clone's origin", async () => {
    const fixture = unfetchedLeafFixture("nested-fetch-on-miss-present", true)
    expect(() => git(fixture.leaf, "cat-file", "-e", `${fixture.leafSource}^{commit}`)).toThrow()

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${fixture.rootSource}:refs/heads/main`],
      recurseSubmodules: "on-demand",
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.leafRemote, "rev-parse", "refs/heads/main")).toBe(fixture.leafSource)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootSource)
    expect(() => git(fixture.leaf, "cat-file", "-e", `${fixture.leafSource}^{commit}`)).not.toThrow()
  })

  // AC4: check must identify the revision introducing a cold pin, while on-demand keeps its recovery contract.
  test.each(["on-demand", "check"] as const)(
    "refuses a nested gitlink commit missing from both the nested clone and its origin (%s)",
    async (recurseSubmodules) => {
      const fixture = unfetchedLeafFixture("nested-fetch-on-miss-absent", false)
      expect(() => git(fixture.leaf, "cat-file", "-e", `${fixture.leafSource}^{commit}`)).toThrow()

      const result = await superPush({
        repo: fixture.root,
        remote: "origin",
        refspecs: [`${fixture.rootSource}:refs/heads/main`],
        recurseSubmodules,
      })

      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: {
          phase: "verify-submodule-commit",
          message: expect.stringContaining(fixture.leafSource),
        },
      })
      expect(result.detail?.paths).toContain("child/leaf")
      expect(result.detail?.objectIds).toContain(fixture.leafSource)
      if (recurseSubmodules === "check") {
        expect(result.detail?.message).toContain(`newly published revision ${fixture.childSource}`)
        expect(result.detail?.objectIds).toContain(fixture.childSource)
        expect(result.repositories.find((row) => row.repository === fixture.root)?.state).toBe("not-run")
      }
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
      expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
      expect(git(fixture.leafRemote, "rev-parse", "refs/heads/main")).toBe(fixture.leafBefore)
    },
  )

  test("creates a missing destination through an explicit create-only lease", async () => {
    const { repository, remote, source } = pushFixture("create-only")

    const result = await pushRefUpdates({
      root: repository,
      updates: [
        {
          repository,
          remote,
          source,
          destination: "refs/heads/main",
          expectedDestination: { state: "missing" },
        },
      ],
    })

    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
    expect(result).toMatchObject({
      state: "updated",
      partial: false,
      repositories: [
        {
          repository,
          state: "updated",
          refs: [{ source, destination: "refs/heads/main", state: "updated" }],
        },
      ],
    })
  })

  test("publishes from a bare object store without requiring a working tree", async () => {
    const fixture = pushFixture("bare-source")
    const bare = join(fixture.fixture, "staging.git")
    git(fixture.fixture, "init", "--bare", "-q", bare)
    git(bare, "fetch", "-q", fixture.repository, fixture.source)

    const result = await pushRefUpdates({
      root: bare,
      updates: [update(bare, fixture.remote, fixture.source, { state: "missing" })],
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.remote, "rev-parse", "refs/heads/main")).toBe(fixture.source)
  })

  test("treats an identical create-only retry as unchanged and refuses a different existing object", async () => {
    const identical = pushFixture("create-only-identical")
    git(identical.repository, "push", "-q", identical.remote, `${identical.source}:refs/heads/main`)

    const retried = await pushRefUpdates({
      root: identical.repository,
      updates: [update(identical.repository, identical.remote, identical.source, { state: "missing" })],
    })

    expect(retried).toMatchObject({ state: "unchanged", partial: false })

    const conflict = pushFixture("create-only-conflict")
    git(conflict.repository, "push", "-q", conflict.remote, `${conflict.source}:refs/heads/main`)
    const different = advanceRepository(conflict.repository, "README.md", "different\n")
    const refused = await pushRefUpdates({
      root: conflict.repository,
      updates: [update(conflict.repository, conflict.remote, different, { state: "missing" })],
    })

    expect(refused).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "destination-changed", phase: "observe-destination" },
    })
    expect(git(conflict.remote, "rev-parse", "refs/heads/main")).toBe(conflict.source)
  })

  /**
   * M8.5: a third destination OID must stop all writes and retain every ref outcome.
   * The single-ref lease test cannot detect lost sibling or root rows.
   */
  test("reports every planned ref when a later child has a stale destination", async () => {
    const root = pushFixture("preflight-root")
    const earlier = pushFixture("preflight-earlier-child")
    const stale = pushFixture("preflight-stale-child")
    git(stale.repository, "push", "-q", stale.remote, `${stale.source}:refs/heads/main`)
    const wanted = advanceRepository(stale.repository, "wanted.txt", "wanted\n")
    git(stale.repository, "switch", "-q", "-c", "competing", stale.source)
    const third = advanceRepository(stale.repository, "third.txt", "third\n")
    git(stale.repository, "push", "-q", stale.remote, `${third}:refs/heads/main`)

    const result = await pushRefUpdates({
      root: root.repository,
      updates: [
        update(root.repository, root.remote, root.source, { state: "missing" }),
        update(earlier.repository, earlier.remote, earlier.source, { state: "missing" }),
        update(stale.repository, stale.remote, wanted, { state: "oid", oid: stale.source }),
        {
          ...update(root.repository, root.remote, root.source, { state: "missing" }),
          destination: "refs/checks/frozen",
        },
      ],
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "destination-changed", phase: "observe-destination" },
      repositories: [
        {
          repository: earlier.repository,
          state: "not-run",
          refs: [{ source: earlier.source, destination: "refs/heads/main", state: "not-run" }],
        },
        {
          repository: stale.repository,
          state: "failed",
          refs: [
            {
              source: wanted,
              destination: "refs/heads/main",
              state: "failed",
              detail: { objectIds: [stale.source, third] },
            },
          ],
        },
        {
          repository: root.repository,
          state: "not-run",
          refs: [
            { source: root.source, destination: "refs/heads/main", state: "not-run" },
            { source: root.source, destination: "refs/checks/frozen", state: "not-run" },
          ],
        },
      ],
    })
    expect(git(earlier.remote, "for-each-ref", "--format=%(refname)")).toBe("")
    expect(git(root.remote, "for-each-ref", "--format=%(refname)")).toBe("")
    expect(git(stale.remote, "rev-parse", "refs/heads/main")).toBe(third)
  })

  test("updates only when the explicit expected old object still matches", async () => {
    const { repository, remote, source: before } = pushFixture("lease")
    git(repository, "push", "-q", remote, `${before}:refs/heads/main`)
    const source = advanceRepository(repository, "README.md", "two\n")

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "oid", oid: before })],
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  test("an explicit lease cannot bypass the branch fast-forward invariant without a separate authorization", async () => {
    const { repository, remote, source: base } = pushFixture("leased-non-fast-forward")
    git(repository, "push", "-q", remote, `${base}:refs/heads/main`)
    const wanted = advanceRepository(repository, "wanted.txt", "wanted\n")
    git(repository, "switch", "-q", "-c", "competing", base)
    const competing = advanceRepository(repository, "competing.txt", "competing\n")
    git(repository, "push", "-q", remote, `${competing}:refs/heads/main`)

    const refused = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, wanted, { state: "oid", oid: competing })],
    })

    expect(refused).toMatchObject({
      state: "failed",
      partial: false,
      detail: {
        code: "non-fast-forward-refused",
        phase: "verify-fast-forward",
        remedy:
          "git super push only fast-forwards refs/heads/*; --force-with-lease pins the expected old commit but never authorizes a rewrite. Publish a descendant commit instead.",
      },
    })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(competing)

    const authorized = await pushRefUpdates({
      root: repository,
      updates: [
        {
          ...update(repository, remote, wanted, { state: "oid", oid: competing }),
          allowNonFastForward: true,
        },
      ],
    })

    expect(authorized).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(wanted)
  })

  test("preserves native non-fast-forward refusal when no explicit lease is supplied", async () => {
    const { repository, remote, source: base } = pushFixture("native-non-fast-forward")
    git(repository, "push", "-q", remote, `${base}:refs/heads/main`)
    const wanted = advanceRepository(repository, "wanted.txt", "wanted\n")
    git(repository, "switch", "-q", "-c", "competing", base)
    const competing = advanceRepository(repository, "competing.txt", "competing\n")
    git(repository, "push", "-q", remote, `${competing}:refs/heads/main`)

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, wanted)],
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "non-fast-forward-refused", phase: "verify-fast-forward" },
    })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(competing)
  })

  test("rechecks the frozen remote value under the mutation lock", async () => {
    const { repository, remote, source: before } = pushFixture("remote-race")
    git(repository, "push", "-q", remote, `${before}:refs/heads/main`)
    const source = advanceRepository(repository, "README.md", "source\n")
    git(repository, "checkout", "-q", "-b", "race", before)
    const other = advanceRepository(repository, "README.md", "other\n")
    git(repository, "push", "-q", remote, `${other}:refs/heads/race`)
    git(repository, "checkout", "-q", "main")
    const racing: Exclusive = {
      async run(operation) {
        git(remote, "update-ref", "refs/heads/main", other)
        return operation()
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source)],
      exclusive: racing,
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "destination-changed", phase: "recheck-destination" },
    })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(other)
  })

  test("accepts an identical create-only publication that wins the recheck race", async () => {
    const { repository, remote, source } = pushFixture("create-only-race")
    const racing: Exclusive = {
      async run(operation) {
        git(repository, "push", "-q", remote, `${source}:refs/heads/main`)
        return operation()
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      exclusive: racing,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  test("reports mutation-lock contention before pushing", async () => {
    const { repository, remote, source } = pushFixture("lock")
    const lockDirectory = join(repository, ".git", "yrd-worktree-mutations")
    const held = await acquireExclusive(lockDirectory, { timeoutMs: 0 }, "test holder")
    try {
      const result = await pushRefUpdates({
        root: repository,
        updates: [update(repository, remote, source, { state: "missing" })],
        exclusive: createExclusive(lockDirectory, { timeoutMs: 0 }),
      })

      expect(result).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "mutation-lock-busy", phase: "acquire-mutation-lock" },
      })
      expect(git(remote, "for-each-ref", "--format=%(refname)", "refs/heads/main")).toBe("")
    } finally {
      held.release()
    }
  })

  test("lets a receiver hook initialize the same repository when worktree config healing is a no-op", async () => {
    const { repository, remote, source } = pushFixture("receiver-worktree-ready")
    git(repository, "config", "extensions.worktreeConfig", "true")
    const hook = join(remote, "hooks", "pre-receive")
    writeFileSync(
      hook,
      [
        "#!/usr/bin/env bun",
        `import { createLocalGitWorktreeStore } from ${JSON.stringify(gitWorktreeModule)}`,
        `await createLocalGitWorktreeStore({ repo: ${JSON.stringify(repository)}, timeouts: { mutationLock: 25 } }).ready()`,
        "",
      ].join("\n"),
    )
    chmodSync(hook, 0o755)

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
    })

    expect(result, JSON.stringify(result, null, 2)).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  test("deduplicates identical rows and rejects conflicting destinations before any write", async () => {
    const identical = pushFixture("deduplicate")
    const row = update(identical.repository, identical.remote, identical.source, { state: "missing" })
    const deduplicated = await pushRefUpdates({ root: identical.repository, updates: [row, row] })

    expect(deduplicated.repositories).toHaveLength(1)
    expect(deduplicated.repositories[0]?.refs).toHaveLength(1)

    const conflict = pushFixture("conflict")
    const other = advanceRepository(conflict.repository, "README.md", "two\n")
    const refused = await pushRefUpdates({
      root: conflict.repository,
      updates: [
        update(conflict.repository, conflict.remote, conflict.source, { state: "missing" }),
        update(conflict.repository, conflict.remote, other, { state: "missing" }),
      ],
    })

    expect(refused).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "conflicting-destination-updates", phase: "normalize-updates" },
    })
    expect(git(conflict.remote, "for-each-ref", "--format=%(refname)", "refs/heads/main")).toBe("")
  })

  test("runs the ordinary pre-push hook and preserves its rejection", async () => {
    const { repository, remote, source } = pushFixture("hook")
    const hook = join(repository, ".git", "hooks", "pre-push")
    writeFileSync(hook, "#!/bin/sh\necho policy-refused >&2\nexit 17\n")
    chmodSync(hook, 0o755)

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "push-rejected", phase: "push-refs", message: expect.stringContaining("policy-refused") },
    })
  })

  test("passes atomic, hook, signed-push, push-option, and receive-pack choices to ordinary Git per repository", async () => {
    const { repository, remote, source } = pushFixture("native-options")
    git(remote, "config", "receive.advertisePushOptions", "true")
    const hook = join(repository, ".git", "hooks", "pre-push")
    writeFileSync(hook, "#!/bin/sh\nexit 99\n")
    chmodSync(hook, 0o755)
    const local = createLocalGitProcess()
    const pushArgs: string[][] = []
    const recording: GitProcess = {
      run(request) {
        if (request.args[0] === "push") pushArgs.push([...request.args])
        return local.run(request)
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      atomic: true,
      verify: false,
      signed: "false",
      pushOptions: ["ci.skip=true"],
      receivePack: "git receive-pack",
      git: recording,
    })

    expect(result.state).toBe("updated")
    expect(pushArgs).toHaveLength(1)
    expect(pushArgs[0]).toEqual(
      expect.arrayContaining([
        "--atomic",
        "--no-verify",
        "--signed=false",
        "--push-option=ci.skip=true",
        "--receive-pack=git receive-pack",
      ]),
    )
  })

  test("emits stable unknown JSON when a rejected CLI push finds a different remote result", async () => {
    const { repository, remote, source: before } = pushFixture("cli-unknown")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "push", "-q", "origin", `${before}:refs/heads/main`)
    const source = advanceRepository(repository, "README.md", "source\n")
    git(repository, "checkout", "-q", "-b", "race", before)
    const other = advanceRepository(repository, "README.md", "other\n")
    git(repository, "push", "-q", "origin", `${other}:refs/heads/race`)
    git(repository, "checkout", "-q", "main")
    const hook = join(repository, ".git", "hooks", "pre-push")
    writeFileSync(
      hook,
      `#!/bin/sh\ngit --git-dir=${JSON.stringify(remote)} update-ref refs/heads/main ${other}\necho raced >&2\nexit 31\n`,
    )
    chmodSync(hook, 0o755)
    const pushed = Bun.spawnSync([
      process.execPath,
      gitSuperBin,
      "--repo",
      repository,
      "push",
      "--recurse-submodules=no",
      "origin",
      "HEAD:refs/heads/main",
      "--json",
    ])

    expect(pushed.exitCode).toBe(2)
    expect(pushed.stderr.toString()).toBe("")
    expect(JSON.parse(pushed.stdout.toString())).toMatchObject({
      state: "unknown",
      partial: false,
      repositories: [
        {
          repository,
          state: "unknown",
          refs: [{ source, destination: "refs/heads/main", state: "unknown" }],
        },
      ],
    })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(other)
  })

  test.each([
    ["authentication", "Authentication failed for remote", "authentication-failed"],
    ["atomic", "the receiving end does not support --atomic push", "atomic-unsupported"],
  ] as const)("classifies %s failures without hiding the remote error", async (name, stderr, code) => {
    const { repository, remote, source } = pushFixture(name)
    const local = createLocalGitProcess()
    const failing: GitProcess = {
      run: (request) =>
        request.args[0] === "push" ? Promise.resolve({ code: 1, stdout: "", stderr }) : local.run(request),
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      ...(name === "atomic" ? { atomic: true } : {}),
      git: failing,
    })

    expect(result).toMatchObject({ state: "failed", partial: false, detail: { code, phase: "push-refs" } })
  })

  test("keeps the remote's own rejection line from the push's porcelain report", async () => {
    const { repository, remote, source } = pushFixture("remote-rejected")
    const local = createLocalGitProcess()
    const reason =
      "refusing to allow a GitHub App to create or update workflow `.github/workflows/release.yml` without `workflows` permission"
    const failing: GitProcess = {
      run: (request) =>
        request.args[0] === "push"
          ? Promise.resolve({
              code: 1,
              stdout: `To ${remote}\n!\t${source}:refs/heads/main\t[remote rejected] (${reason})\nDone\n`,
              stderr: `error: failed to push some refs to '${remote}'`,
            })
          : local.run(request),
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      git: failing,
    })

    expect(result, JSON.stringify(result)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "push-rejected", phase: "push-refs" },
    })
    expect(result.detail?.message).toContain(`[remote rejected] (${reason})`)
    expect(result.repositories[0]?.refs[0]?.detail?.message).toContain(`[remote rejected] (${reason})`)
  })

  test("reports a bounded push timeout", async () => {
    const { repository, remote, source } = pushFixture("timeout")
    const local = createLocalGitProcess()
    const timingOut: GitProcess = {
      run: (request) =>
        request.args[0] === "push"
          ? Promise.resolve({ code: 143, stdout: "", stderr: "transport timed out", timedOut: true })
          : local.run(request),
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      timeoutMs: 25,
      git: timingOut,
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "git-timeout", phase: "push-refs" },
    })
  })

  test("applies the caller timeout to exact destination commit verification", async () => {
    const { repository, remote, source: before } = pushFixture("destination-timeout")
    git(repository, "push", "-q", remote, `${before}:refs/heads/main`)
    const source = advanceRepository(repository, "README.md", "two\n")
    const local = createLocalGitProcess()
    const requests: Array<Readonly<{ args: readonly string[]; timeoutMs?: number }>> = []
    const traced: GitProcess = {
      run(request) {
        requests.push(request)
        return local.run(request)
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "oid", oid: before })],
      timeoutMs: 123_456,
      git: traced,
    })

    expect(result.state).toBe("updated")
    expect(requests.filter(({ args }) => args.includes("cat-file")).map(({ timeoutMs }) => timeoutMs)).toEqual([
      123_456, 123_456, 123_456,
    ])
  })

  test("rejects an invalid timeout before inspecting the repository or remotes", async () => {
    let calls = 0
    const unreachable: GitProcess = {
      run() {
        calls += 1
        throw new Error("Git must not run for invalid input")
      },
    }

    const result = await superPush({
      repo: "/not-inspected",
      recurseSubmodules: "check",
      timeoutMs: 0,
      git: unreachable,
    })

    expect(result).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "invalid-timeout", phase: "validate" },
    })
    expect(calls).toBe(0)
  })

  test("recovers an exact success after the transport response is lost", async () => {
    const { repository, remote, source } = pushFixture("lost-response")
    const local = createLocalGitProcess()
    const lost: GitProcess = {
      async run(request) {
        const result = await local.run(request)
        return request.args[0] === "push" ? { code: 1, stdout: "", stderr: "connection lost after send" } : result
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      git: lost,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  // 25570: `ls-remote <remote> <ref>` filters on the client, so each observation carried the remote's whole
  // advertisement. Observed by name, a destination advertises itself and nothing else, and writes no local ref.
  test("observes a destination by name: only that ref is advertised, and no local ref is written", async () => {
    const { fixture, repository, remote, source: before } = pushFixture("observe-by-name")
    git(repository, "push", "-q", remote, `${before}:refs/heads/main`)
    git(repository, "push", "-q", remote, `${before}:refs/heads/task/seed`)
    for (let index = 0; index < 30; index++) git(remote, "update-ref", `refs/heads/task/crowd-${index}`, before)
    const source = advanceRepository(repository, "README.md", "advanced\n")
    const packets = join(fixture, "observe-packets.log")
    writeFileSync(packets, "")
    const local = createLocalGitProcess()
    const observations: string[][] = []
    const traced: GitProcess = {
      run(request) {
        if (request.args[0] === "ls-remote") throw new Error(`observed with ls-remote: ${request.args.join(" ")}`)
        if (!isObservation(request.args)) return local.run(request)
        observations.push([...request.args])
        return local.run({ ...request, env: { ...request.env, GIT_TRACE_PACKET: packets } })
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "oid", oid: before })],
      git: traced,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
    // 28867: the plan's read is the only one; the lease and the push's porcelain row answer the rest.
    expect(observations).toHaveLength(1)
    for (const args of observations) expect(args.at(-1)).toMatch(/^\+refs\/heads\/main:refs\/git-super\/observed\//u)
    const advertised = readFileSync(packets, "utf8")
      .split("\n")
      .filter((line) => /packet:.*< [0-9a-f]{40} refs\//u.test(line))
    // Present when the plan reads it (main alone advertised), never a crowd branch.
    expect(advertised.length).toBeGreaterThanOrEqual(1)
    expect(advertised.every((line) => line.endsWith(" refs/heads/main"))).toBe(true)
    expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/git-super/observed")).toBe("")
  })

  test("preserves a successful write as unknown when post-push observation fails", async () => {
    const { repository, remote, source } = pushFixture("post-write-observation")
    const local = createLocalGitProcess()
    let pushed = false
    const unreadableAfterWrite: GitProcess = {
      async run(request) {
        if (pushed && isObservation(request.args)) {
          return { code: 128, stdout: "", stderr: "remote disappeared after write" }
        }
        const result = await local.run(request)
        if (request.args[0] !== "push") return result
        pushed = true
        // 28867: a clean push's porcelain rows decide without a read. Without them the remote is read after the write.
        return { ...result, stdout: "" }
      },
    }

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      git: unreadableAfterWrite,
    })

    expect(result).toMatchObject({
      state: "unknown",
      partial: false,
      detail: { code: "git-failed", phase: "observe-push-result" },
      repositories: [
        {
          repository,
          state: "unknown",
          refs: [{ source, destination: "refs/heads/main", state: "unknown" }],
        },
      ],
    })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  test("checks exact commit availability on one selected remote", async () => {
    const { repository, remote, source } = pushFixture("remote-availability")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "push", "-q", "origin", `${source}:refs/heads/main`)

    await expect(remoteContainsCommit({ repository, remote: "origin", commit: source })).resolves.toBe(true)

    const unpublished = advanceRepository(repository, "README.md", "two\n")
    await expect(remoteContainsCommit({ repository, remote: "origin", commit: unpublished })).resolves.toBe(false)
  })

  /**
   * M8.5 frozen recovery must reuse captured destinations after child config changes.
   * Ordinary recursive push tests resolve current config and cannot prove this seam.
   * Empty-tree records must retain reachable merge sources without advancing mains;
   * published history must not replay frozen destinations on a later record push.
   * Recovery must fetch retained child sources with the author checkout gone and
   * preserve the checked merge without materializing a replacement worktree.
   * Root landing atomically advances main and the ended record and deletes a leased
   * pause ref; a stale pause lease must refuse before any child main advances.
   * This native-Git workflow includes conflict, fetch failure, retry and cold clone;
   * macOS CI exceeded the default 5s budget, so this one workflow is bounded at 30s.
   */
  test("pushes a frozen merge to its original child destination and resumes an identical result", async () => {
    const fixture = recursivePushFixture("frozen-destination")
    const rootUrl = "https://git-super.test/owned/root.git"
    const childUrl = "https://git-super.test/owned/child.git"
    git(fixture.root, "config", `url.${fixture.rootRemote}.insteadOf`, rootUrl)
    git(fixture.child, "config", `url.${fixture.childRemote}.insteadOf`, childUrl)
    git(fixture.root, "remote", "set-url", "origin", rootUrl)
    git(fixture.root, "config", "--file", ".gitmodules", "submodule.child.url", childUrl)
    git(fixture.root, "commit", "-q", "-am", "declare hosted child identity")
    const candidate = git(fixture.root, "rev-parse", "HEAD")
    const encoded = encodePushIntent({
      version: 1,
      rootRemote: rootUrl,
      children: [
        {
          path: "child",
          remote: childUrl,
          pin: fixture.childSource,
          publication: {
            destination: "refs/heads/main",
            source: fixture.childSource,
            expectedDestination: { state: "oid", oid: fixture.childBefore },
          },
        },
      ],
    })
    const merge = git(
      fixture.root,
      "commit-tree",
      `${candidate}^{tree}`,
      "-p",
      fixture.rootBefore,
      "-p",
      candidate,
      "-m",
      `checked merge\n\n${PUSH_INTENT_TRAILER}: ${encoded}`,
    )
    git(fixture.root, "config", "submodule.child.branch", "changed-after-checks")
    git(fixture.child, "remote", "set-url", "origin", "https://elsewhere.test/external/changed.git")
    const options = {
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${merge}:refs/heads/main`],
      recurseSubmodules: "on-demand" as const,
    }

    const emptyTree = git(fixture.root, "hash-object", "-w", "-t", "tree", "--stdin")
    const record = git(fixture.root, "commit-tree", emptyTree, "-p", merge, "-m", "retain checked merge")
    const recordRef = "refs/checks/frozen"
    const pinRef = `refs/git-super/pins/${fixture.childSource}`
    const recordOptions = { ...options, refspecs: [`${record}:${recordRef}`] }
    git(fixture.childRemote, "update-ref", pinRef, fixture.childBefore)
    expect(await superPush(recordOptions)).toMatchObject({ state: "failed", partial: false })
    expect(git(fixture.rootRemote, "for-each-ref", "--format=%(refname)", recordRef)).toBe("")
    expect(git(fixture.childRemote, "rev-parse", pinRef)).toBe(fixture.childBefore)
    git(fixture.childRemote, "update-ref", "-d", pinRef, fixture.childBefore)

    const process = createLocalGitProcess()
    const calls: string[][] = []
    let rejectFetch = true
    const injected: GitProcess = {
      run: async (request) => {
        calls.push([...request.args])
        if (rejectFetch && request.args[0] === "fetch" && request.args.includes(pinRef)) {
          return { code: 73, stdout: "", stderr: "retained source fetch refused" }
        }
        return process.run(request)
      },
    }
    expect(await superPush({ ...recordOptions, git: injected })).toMatchObject({
      state: "failed",
      partial: true,
      detail: {
        phase: "verify-retained-source-fetch",
        message: expect.stringContaining("retained source fetch refused"),
      },
    })
    expect(git(fixture.childRemote, "rev-parse", pinRef)).toBe(fixture.childSource)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    expect(git(fixture.rootRemote, "for-each-ref", "--format=%(refname)", recordRef)).toBe("")
    rejectFetch = false
    expect(await superPush({ ...recordOptions, git: injected })).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", recordRef)).toBe(record)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    const retentionPush = calls.findIndex(
      (args) => args[0] === "push" && args.includes(`${fixture.childSource}:${pinRef}`),
    )
    const retentionFetch = calls.findIndex((args) => args[0] === "fetch" && args.includes(pinRef))
    const recordPush = calls.findIndex((args) => args[0] === "push" && args.includes(`${record}:${recordRef}`))
    expect(retentionPush).toBeGreaterThanOrEqual(0)
    expect(retentionFetch).toBeGreaterThan(retentionPush)
    expect(recordPush).toBeGreaterThan(retentionFetch)

    const cold = join(fixture.fixture, "cold")
    git(fixture.fixture, "clone", "-q", "--no-checkout", "--no-local", fixture.rootRemote, cold)
    git(cold, "fetch", "-q", "origin", `${recordRef}:${recordRef}`)
    git(cold, "remote", "set-url", "origin", rootUrl)
    git(cold, "config", "submodule.child.branch", "changed-after-restart")
    expect(existsSync(join(cold, ".git", "objects", "info", "alternates"))).toBe(false)
    expect(existsSync(join(cold, ".git", "modules", "child"))).toBe(false)
    rmSync(fixture.root, { recursive: true, force: true })
    expect(existsSync(fixture.root)).toBe(false)
    const coldProcess = createLocalGitProcess({
      ...globalThis.process.env,
      GIT_CONFIG_COUNT: "2",
      GIT_CONFIG_KEY_0: `url.${fixture.rootRemote}.insteadOf`,
      GIT_CONFIG_VALUE_0: rootUrl,
      GIT_CONFIG_KEY_1: `url.${fixture.childRemote}.insteadOf`,
      GIT_CONFIG_VALUE_1: childUrl,
    })
    const recoveryCalls: string[][] = []
    const recoveryGit: GitProcess = {
      run: (request) => {
        recoveryCalls.push([...request.args])
        return coldProcess.run(request)
      },
    }
    const pauseRef = "refs/holds/check"
    git(fixture.rootRemote, "update-ref", pauseRef, candidate)
    const ended = git(cold, "commit-tree", emptyTree, "-p", record, "-m", "ended record")
    const recoveryOptions = {
      ...options,
      repo: cold,
      git: recoveryGit,
      atomic: true,
      refspecs: [`${merge}:refs/heads/main`, `${ended}:${recordRef}`, `:${pauseRef}`],
      forceWithLease: [
        `refs/heads/main:${fixture.rootBefore}`,
        `${recordRef}:${record}`,
        `${pauseRef}:${fixture.rootBefore}`,
      ],
    }
    expect(
      await superPush({ ...recoveryOptions, forceWithLease: recoveryOptions.forceWithLease.slice(0, 2) }),
    ).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "missing-delete-lease" },
    })
    expect(await superPush(recoveryOptions)).toMatchObject({
      state: "failed",
      partial: false,
      detail: { code: "destination-changed" },
    })
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    expect(git(fixture.rootRemote, "rev-parse", recordRef)).toBe(record)
    expect(git(fixture.rootRemote, "rev-parse", pauseRef)).toBe(candidate)
    git(fixture.rootRemote, "update-ref", pauseRef, fixture.rootBefore, candidate)
    expect(await superPush(recoveryOptions)).toMatchObject({ state: "updated", partial: false })
    expect(git(fixture.rootRemote, "rev-parse", recordRef)).toBe(ended)
    expect(git(fixture.rootRemote, "for-each-ref", "--format=%(refname)", pauseRef)).toBe("")
    expect(recoveryCalls.filter((args) => args[0] === "push" && args.includes(`${merge}:refs/heads/main`))).toEqual([
      expect.arrayContaining([
        "--atomic",
        `${ended}:${recordRef}`,
        `:${pauseRef}`,
        `--force-with-lease=${pauseRef}:${fixture.rootBefore}`,
      ]),
    ])
    expect(recoveryCalls.some((args) => args[0] === "fetch" && args.includes(pinRef))).toBe(true)
    expect(recoveryCalls.some((args) => ["merge", "commit-tree", "worktree"].includes(args[0] ?? ""))).toBe(false)
    expect(existsSync(join(cold, "child"))).toBe(false)
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(merge)
    expect(git(fixture.childRemote, "for-each-ref", "--format=%(refname)", "refs/heads/changed-after-checks")).toBe("")
    expect(await superPush(recoveryOptions)).toMatchObject({ state: "unchanged", partial: false })

    const third = git(
      fixture.childRemote,
      "commit-tree",
      `${fixture.childSource}^{tree}`,
      "-p",
      fixture.childSource,
      "-m",
      "later independent main",
    )
    git(fixture.childRemote, "update-ref", "refs/heads/main", third, fixture.childSource)
    const laterRecord = git(cold, "commit-tree", emptyTree, "-p", ended, "-m", "later record")
    expect(
      await superPush({ ...recordOptions, repo: cold, git: recoveryGit, refspecs: [`${laterRecord}:${recordRef}`] }),
    ).toMatchObject({
      state: "updated",
      partial: false,
    })
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(third)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(merge)
  }, 30_000)

  /** M8.5: malformed or externally targeted saved intent must refuse before any ref write. */
  test.each(["duplicate-field", "external-remote", "invalid-base64"] as const)(
    "refuses %s frozen intent without publishing",
    async (condition) => {
      const fixture = recursivePushFixture(`frozen-${condition}`)
      const rootUrl = "https://git-super.test/owned/root.git"
      git(fixture.root, "config", `url.${fixture.rootRemote}.insteadOf`, rootUrl)
      git(fixture.root, "remote", "set-url", "origin", rootUrl)
      let json = JSON.stringify({
        version: 1,
        rootRemote: rootUrl,
        children: [
          {
            path: "child",
            remote:
              condition === "external-remote"
                ? "https://git-super.test/external/child.git"
                : "https://git-super.test/owned/child.git",
            pin: fixture.childSource,
            publication: {
              destination: "refs/heads/main",
              source: fixture.childSource,
              expectedDestination: { state: "oid", oid: fixture.childBefore },
            },
          },
        ],
      })
      if (condition === "duplicate-field") json = json.replace('{"version":1,', '{"version":0,"version":1,')
      const encoded = condition === "invalid-base64" ? "%%%" : Buffer.from(json).toString("base64")
      const merge = git(
        fixture.root,
        "commit-tree",
        `${fixture.rootSource}^{tree}`,
        "-p",
        fixture.rootBefore,
        "-p",
        fixture.rootSource,
        "-m",
        `invalid merge\n\n${PUSH_INTENT_TRAILER}: ${encoded}`,
      )

      expect(
        await superPush({
          repo: fixture.root,
          remote: "origin",
          refspecs: [`${merge}:refs/heads/main`],
          recurseSubmodules: "on-demand",
        }),
      ).toMatchObject({
        state: "failed",
        partial: false,
        detail: { code: "invalid-frozen-push-intent" },
      })
      expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)
      expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    },
  )

  test("reports child success followed by root rejection as partial without rollback", async () => {
    const root = pushFixture("partial-root")
    const child = pushFixture("partial-child")
    const hookDirectory = join(root.repository, ".git", "hooks")
    mkdirSync(hookDirectory, { recursive: true })
    const hook = join(hookDirectory, "pre-push")
    writeFileSync(hook, "#!/bin/sh\necho root-refused >&2\nexit 19\n")
    chmodSync(hook, 0o755)

    const result = await pushRefUpdates({
      root: root.repository,
      updates: [
        update(root.repository, root.remote, root.source, { state: "missing" }),
        update(child.repository, child.remote, child.source, { state: "missing" }),
      ],
    })

    expect(result).toMatchObject({ state: "failed", partial: true })
    expect(result.repositories.map(({ repository, state }) => ({ repository, state }))).toEqual([
      { repository: child.repository, state: "updated" },
      { repository: root.repository, state: "failed" },
    ])
    expect(git(child.remote, "rev-parse", "refs/heads/main")).toBe(child.source)
    expect(git(root.remote, "for-each-ref", "--format=%(refname)", "refs/heads/main")).toBe("")
  })

  /**
   * 24901: a root push to refs/heads/task/x while a child tracks origin/main
   * must leave that child's origin main unchanged. Before the fix, childUpdate
   * read .gitmodules branch=main and sent the child commit to refs/heads/main
   * regardless of the root destination.
   *
   * @failure A task-branch push silently advances every child's main.
   * @level l1
   * @consumer 24901 regression — git-super push to a non-main root destination
   */
  test.each(["on-demand", "only"] as const)(
    "%s to a task branch leaves the child's main unchanged (24901)",
    async (mode) => {
      const fixture = recursivePushFixture(`task-branch-child-main-${mode}`)

      const result = await superPush({
        repo: fixture.root,
        remote: "origin",
        refspecs: [`${fixture.rootSource}:refs/heads/task/feature-x`],
        recurseSubmodules: mode,
      })

      // The child's main must not have moved.
      expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)

      // The child commit must be reachable somewhere (pins ref or the task branch itself).
      const childPinRef = `refs/git-super/pins/${fixture.childSource}`
      const childReachable =
        git(fixture.childRemote, "for-each-ref", "--format=%(refname)", childPinRef) === childPinRef
      expect(childReachable).toBe(true)

      // The root task branch was created (on-demand pushes root too; only does not).
      if (mode === "on-demand") {
        expect(git(fixture.rootRemote, "rev-parse", "refs/heads/task/feature-x")).toBe(fixture.rootSource)
      }
      expect(result.state).not.toBe("failed")
    },
  )

  /**
   * @failure A frozen task push advances child main or demands its stale no-op lease.
   * @level l2
   * @consumer superPush on-demand task preservation with a frozen merge capsule
   */
  test.each([
    { moveOther: false, includeMain: false, publishOther: false },
    { moveOther: true, includeMain: false, publishOther: false },
    { moveOther: false, includeMain: true, publishOther: false },
    { moveOther: false, includeMain: true, publishOther: true },
  ])(
    "frozen task child stays isolated, moved=$moveOther mixed=$includeMain ordinary=$publishOther (30071)",
    async ({ moveOther, includeMain, publishOther }) => {
      const shape = twoChildFrozenMerge(`task-preserve-${moveOther}-${includeMain}-${publishOther}`)
      let otherMain = shape.before.other
      let rootMain = shape.rootBefore
      if (publishOther) {
        // A distinct main source must still publish its own child. Parent it at
        // rootBefore so the task-only child never enters main's history.
        otherMain = advanceRepository(join(shape.root, "other"), "other.txt", "ordinary main work\n")
        git(shape.root, "update-index", "--cacheinfo", `160000,${shape.before.child},child`)
        git(shape.root, "add", "other")
        rootMain = git(
          shape.root,
          "commit-tree",
          git(shape.root, "write-tree"),
          "-p",
          shape.rootBefore,
          "-m",
          "ordinary main",
        )
      }
      const taskRef = "refs/heads/task/preservation"
      const local = createLocalGitProcess()
      let observedRoot = false
      const racing: GitProcess = {
        async run(request) {
          const result = await local.run(request)
          if (moveOther && !observedRoot && request.repo === shape.root && request.args[0] === "ls-remote") {
            observedRoot = true
            otherMain = shape.moveMain("other")
          }
          return result
        },
      }

      const result = await superPush({
        repo: shape.root,
        remote: "origin",
        refspecs: [`${shape.merge}:${taskRef}`, ...(includeMain ? [`${rootMain}:refs/heads/main`] : [])],
        recurseSubmodules: "on-demand",
        git: racing,
      })

      expect(result, JSON.stringify(result)).toMatchObject({ state: "updated", partial: false })
      if (moveOther) expect(observedRoot).toBe(true)
      expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.before.child)
      expect(git(shape.remotes.other, "rev-parse", "refs/heads/main")).toBe(otherMain)
      expect(git(shape.remotes.child, "rev-parse", `refs/git-super/pins/${shape.childSource}`)).toBe(shape.childSource)
      expect(git(shape.remotes.root, "rev-parse", "refs/heads/main")).toBe(rootMain)
      expect(git(shape.remotes.root, "rev-parse", taskRef)).toBe(shape.merge)
    },
  )

  /**
   * 26853: preservation is a task-branch on-demand push. An unrelated
   * refs/yrd/main/runner that advances between advertisement and fetch must
   * not fail plan-push; the missing-object refusal stays in the sibling test.
   * @failure A task-branch push is refused at plan-push because the queue runner moved
   * @level l2
   * @consumer Yrd preservation push via git-super superPush on-demand
   */
  test("on-demand task-branch push survives a moving refs/yrd/main/runner (26853)", async () => {
    const fixture = recursivePushFixture("moving-runner-task-push")
    const runnerSeed = join(fixture.fixture, "runner-seed")
    const advertisedRunner = createRepository(runnerSeed, "runner.txt", "advertised\n")
    git(runnerSeed, "push", "-q", fixture.rootRemote, `${advertisedRunner}:refs/yrd/main/runner`)
    const movedSeed = join(fixture.fixture, "runner-moved")
    const movedRunner = createRepository(movedSeed, "runner.txt", "moved\n")
    git(movedSeed, "push", "-q", fixture.rootRemote, `${movedRunner}:refs/yrd/main/runner-next`)
    expect(() => git(fixture.root, "cat-file", "-e", `${advertisedRunner}^{commit}`)).toThrow()

    const local = createLocalGitProcess()
    let advanced = false
    const racing: GitProcess = {
      async run(request) {
        const result = await local.run(request)
        // Move during planning even when the planner correctly never fetches
        // the auxiliary ref; fetching that ref is not part of this contract.
        if (!advanced && request.repo === fixture.root && request.args[0] === "ls-remote") {
          advanced = true
          git(fixture.rootRemote, "update-ref", "refs/yrd/main/runner", movedRunner)
        }
        return result
      },
    }

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${fixture.rootSource}:refs/heads/task/26853-preserve`],
      recurseSubmodules: "on-demand",
      git: racing,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(advanced).toBe(true)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/task/26853-preserve")).toBe(fixture.rootSource)
    expect(() => git(fixture.root, "cat-file", "-e", `${advertisedRunner}^{commit}`)).toThrow()
  })

  /**
   * Control for 24901: the queue's publication to main still moves each child's
   * main to the merged commit — the non-main guard does not break the happy path.
   *
   * @level l1
   * @consumer Queue publication to main with recursive child forwarding
   */
  test.each(["on-demand", "only"] as const)(
    "%s to main still forwards the child's main (24901 control)",
    async (mode) => {
      const fixture = recursivePushFixture(`main-child-forward-${mode}`)

      const result = await superPush({
        repo: fixture.root,
        remote: "origin",
        refspecs: [`${fixture.rootSource}:refs/heads/main`],
        recurseSubmodules: mode,
      })

      // The child's main must have advanced.
      expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
      expect(result.state).toBe("updated")
    },
  )

  /**
   * 24901 row 4: push reports every ref it moved, by repository and ref name.
   *
   * @level l1
   * @consumer 24901 row 4 — reporting of moved refs
   */
  test("push reports every ref it moved by repository and ref name (24901)", async () => {
    const fixture = recursivePushFixture("report-moved-refs")

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      refspecs: [`${fixture.rootSource}:refs/heads/task/feature-x`],
      recurseSubmodules: "on-demand",
    })

    expect(result.state).toBe("updated")
    const movedRefs = result.repositories.flatMap((repo) =>
      repo.refs
        .filter((ref) => ref.state === "updated")
        .map((ref) => ({ repository: repo.repository, destination: ref.destination })),
    )
    expect(movedRefs).toEqual([
      { repository: fixture.child, destination: `refs/git-super/pins/${fixture.childSource}` },
      { repository: fixture.root, destination: "refs/heads/task/feature-x" },
    ])
  })

  test("CLI push reports every ref it moved by repository and ref name (24901)", async () => {
    const fixture = recursivePushFixture("cli-report-moved-refs")
    const stdout = outputSink()
    const stderr = outputSink()

    expect(
      await runCli(
        [
          "--repo",
          fixture.root,
          "push",
          "--recurse-submodules=on-demand",
          "origin",
          `${fixture.rootSource}:refs/heads/task/feature-x`,
        ],
        stdout,
        stderr,
      ),
    ).toBe(0)

    expect(stdout.output).toContain(fixture.child)
    expect(stdout.output).toContain(`refs/git-super/pins/${fixture.childSource}`)
    expect(stdout.output).toContain(fixture.root)
    expect(stdout.output).toContain("refs/heads/task/feature-x")
    expect(stderr.output).toBe("")
  })

  test("CLI push uses the pull progress switch and writes phase/count only when enabled", async () => {
    const { repository, remote, source } = pushFixture("cli-progress")
    const stdout = outputSink()
    const stderr = outputSink()
    vi.stubEnv("GIT_SUPER_PROGRESS", "1")
    try {
      expect(
        await runCli(
          ["--repo", repository, "push", "--recurse-submodules=no", remote, `${source}:refs/heads/main`],
          stdout,
          stderr,
        ),
      ).toBe(0)
    } finally {
      vi.unstubAllEnvs()
    }
    expect(stderr.output).toMatch(/git-super push: select-root 0\/1 \+\d+ms/u)
    expect(stderr.output).toMatch(/git-super push: write-remote 0\/1 \+\d+ms/u)
  })

  /**
   * 24901 R9: a mixed root push containing both an unchanged root main and a task
   * branch that introduces or updates a child must leave that child's remote main
   * unchanged. Before the fix, rootTargetsMain checked whether ANY root destination
   * was refs/heads/main, which advanced child main to the task-only commit.
   *
   * @failure Mixed-ref push advances child main to task-only commit.
   * @level l1
   * @consumer 24901 R9 regression — mixed-ref root push child isolation
   */
  test("mixed root push leaves child main unchanged and publishes task pin (24901 R9)", async () => {
    const fixture = recursivePushFixture("mixed-root-push-r9")

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      recurseSubmodules: "on-demand",
      refspecs: [`${fixture.rootBefore}:refs/heads/main`, `${fixture.rootSource}:refs/heads/task/new-feature`],
    })

    // Child remote main must not move to childSource
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childBefore)

    // Child remote pin must be created for the task's child commit
    const childPinRef = `refs/git-super/pins/${fixture.childSource}`
    expect(git(fixture.childRemote, "for-each-ref", "--format=%(refname)", childPinRef)).toBe(childPinRef)

    // Root remote main remains at rootBefore, root remote task branch points to rootSource
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootBefore)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/task/new-feature")).toBe(fixture.rootSource)
    expect(result.state).not.toBe("failed")
  })

  /**
   * 24901 R9 control: mixed root push with shared child forwards child main when
   * the updated child commit is required by root main as well as task refs.
   *
   * @level l1
   * @consumer 24901 R9 shared-child control — identical child commit
   */
  test("mixed root push with shared child forwards child main when required by main (24901 control)", async () => {
    const fixture = recursivePushFixture("mixed-root-shared-child")

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      recurseSubmodules: "on-demand",
      refspecs: [`${fixture.rootSource}:refs/heads/main`, `${fixture.rootSource}:refs/heads/task/feature-shared`],
    })

    // Because root main requires childSource, child main forwards to childSource
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/task/feature-shared")).toBe(fixture.rootSource)
    expect(result.state).toBe("updated")
  })

  /**
   * 24901 R9 control: mixed root push with divergent child commits forwards child
   * main to the commit required by root main and publishes a pin for the task-only commit.
   *
   * @level l1
   * @consumer 24901 R9 shared-child control — divergent child commits
   */
  test("mixed root push with divergent child commits forwards main commit and pins task commit (24901 control)", async () => {
    const fixture = recursivePushFixture("mixed-root-divergent-child")

    const childTaskCommit = advanceRepository(fixture.child, "child.txt", "three-task\n")
    git(fixture.root, "add", "child")
    git(fixture.root, "commit", "-q", "-m", "root task with child three")
    const rootTaskSource = git(fixture.root, "rev-parse", "HEAD")

    const result = await superPush({
      repo: fixture.root,
      remote: "origin",
      recurseSubmodules: "on-demand",
      refspecs: [`${fixture.rootSource}:refs/heads/main`, `${rootTaskSource}:refs/heads/task/feature-divergent`],
    })

    // Child remote main must advance to childSource (required by root main), NOT childTaskCommit
    expect(git(fixture.childRemote, "rev-parse", "refs/heads/main")).toBe(fixture.childSource)

    // Child remote pin must exist for childTaskCommit (required only by root task)
    const taskPinRef = `refs/git-super/pins/${childTaskCommit}`
    expect(git(fixture.childRemote, "for-each-ref", "--format=%(refname)", taskPinRef)).toBe(taskPinRef)

    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/main")).toBe(fixture.rootSource)
    expect(git(fixture.rootRemote, "rev-parse", "refs/heads/task/feature-divergent")).toBe(rootTaskSource)
    expect(result.state).toBe("updated")
  })
})

/**
 * @i/10-yrd/25303. A queue merge that moves ONE of a root's children froze a
 * publication row for every child, and `git super push` worked through all of
 * them: 16 retentions, 16 child mains observed twice, a fetch-back per pin and
 * two spawns per advertised root ref. These fixtures give a root two owned
 * children and a frozen merge that moves only `child`; `other` keeps its pin.
 * `childMain` shapes the moved child's remote main at capture: at its pin
 * (`pinned`), run ahead by a direct push that the new pin contains (`ahead`),
 * or diverged from the pinned history (`diverged`).
 */
function twoChildFrozenMerge(
  name: string,
  childMain: "pinned" | "ahead" | "diverged" = "pinned",
  process?: GitProcess,
) {
  const fixture = mkdtempSync(join(tmpdir(), `git-super-push-25303-${name}-`))
  roots.push(fixture)
  const hosted = (repo: string) => `https://git-super.test/owned/${repo}.git`
  const remotes = {
    root: join(fixture, "root.git"),
    child: join(fixture, "child.git"),
    other: join(fixture, "other.git"),
  }
  const before: Record<"child" | "other", string> = { child: "", other: "" }
  for (const name of ["child", "other"] as const) {
    const seed = join(fixture, `${name}-seed`)
    git(fixture, "init", "--bare", "-q", "-b", "main", remotes[name])
    before[name] = createRepository(seed, `${name}.txt`, "one\n")
    git(seed, "remote", "add", "origin", remotes[name])
    git(seed, "push", "-q", "-u", "origin", "main")
  }
  const root = join(fixture, "root")
  git(fixture, "init", "--bare", "-q", "-b", "main", remotes.root)
  mkdirSync(root, { recursive: true })
  git(root, "init", "-q", "-b", "main")
  for (const name of ["child", "other"] as const) {
    git(root, "-c", "protocol.file.allow=always", "submodule", "add", "-q", remotes[name], name)
  }
  git(root, "commit", "-q", "-am", "root one")
  const rootBefore = git(root, "rev-parse", "HEAD")
  git(root, "remote", "add", "origin", remotes.root)
  git(root, "push", "-q", "-u", "origin", "main")

  const child = join(root, "child")
  let expected = before.child
  if (childMain === "ahead") {
    expected = advanceRepository(child, "child.txt", "ahead\n")
    git(child, "push", "-q", remotes.child, `${expected}:refs/heads/main`)
  }
  const childSource = advanceRepository(child, "child.txt", "two\n")
  if (childMain === "diverged") {
    const elsewhere = join(fixture, "child-elsewhere")
    git(fixture, "clone", "-q", remotes.child, elsewhere)
    expected = advanceRepository(elsewhere, "child.txt", "diverged\n")
    git(elsewhere, "push", "-q", "origin", `${expected}:refs/heads/main`)
    // Make the remote's diverged commit readable locally so merge-base answers 1.
    git(child, "fetch", "-q", remotes.child, "main")
  }
  git(root, "add", "child")
  git(root, "commit", "-q", "-m", "move child only")
  for (const name of ["root", "child", "other"] as const) {
    const repo = name === "root" ? root : join(root, name)
    for (const target of ["root", "child", "other"] as const) {
      git(repo, "config", `url.${remotes[target]}.insteadOf`, hosted(target))
    }
  }
  git(root, "remote", "set-url", "origin", hosted("root"))
  for (const name of ["child", "other"] as const) git(join(root, name), "remote", "set-url", "origin", hosted(name))
  git(root, "config", "--file", ".gitmodules", "submodule.child.url", hosted("child"))
  git(root, "config", "--file", ".gitmodules", "submodule.other.url", hosted("other"))
  git(root, "commit", "-q", "-am", "declare hosted identities")
  const candidate = git(root, "rev-parse", "HEAD")
  // The intent exactly as capture froze it before 25303: a publication row for
  // EVERY owned child, the unchanged one a no-op at its own main.
  const encoded = encodePushIntent({
    version: 1,
    rootRemote: hosted("root"),
    children: [
      {
        path: "child",
        remote: hosted("child"),
        pin: childSource,
        publication: {
          destination: "refs/heads/main",
          source: childSource,
          expectedDestination: { state: "oid", oid: expected },
        },
      },
      {
        path: "other",
        remote: hosted("other"),
        pin: before.other,
        publication: {
          destination: "refs/heads/main",
          source: before.other,
          expectedDestination: { state: "oid", oid: before.other },
        },
      },
    ],
  })
  const merge = git(
    root,
    "commit-tree",
    `${candidate}^{tree}`,
    "-p",
    rootBefore,
    "-p",
    candidate,
    "-m",
    `checked merge\n\n${PUSH_INTENT_TRAILER}: ${encoded}`,
  )
  const emptyTree = git(root, "hash-object", "-w", "-t", "tree", "--stdin")
  // A record retaining the merge: its push takes the OBSERVED path, because
  // its direct source carries no intent.
  const record = git(root, "commit-tree", emptyTree, "-p", merge, "-m", "retain checked merge")
  const calls: { args: string[]; repo: string }[] = []
  let inFlight = 0
  let maxObserveInFlight = 0
  const local = createLocalGitProcess()
  const recording: GitProcess = {
    run: async (request) => {
      calls.push({ args: [...request.args], repo: request.repo })
      const observe = isObservation(request.args)
      if (observe) maxObserveInFlight = Math.max(maxObserveInFlight, ++inFlight)
      try {
        return await (process ?? local).run(request)
      } finally {
        if (observe) inFlight -= 1
      }
    },
  }
  const moveMain = (repo: "child" | "other"): string => {
    const tree = git(remotes[repo], "hash-object", "-w", "-t", "tree", "--stdin")
    const moved = git(remotes[repo], "commit-tree", tree, "-m", "moved outside the queue")
    git(remotes[repo], "update-ref", "refs/heads/main", moved)
    return moved
  }
  const cold = (name: string, retainMoved = true) => {
    // Submit retains the moved child, but an unchanged pre-Yrd pin has no ref.
    if (retainMoved) git(child, "push", "-q", remotes.child, `${childSource}:refs/git-super/pins/${childSource}`)
    git(root, "push", "-q", remotes.root, `${merge}:refs/checks/frozen`)
    const repo = join(fixture, name)
    git(fixture, "clone", "-q", "--no-checkout", "--no-local", remotes.root, repo)
    git(repo, "fetch", "-q", "origin", "refs/checks/frozen")
    git(repo, "fetch", "-q", root, record)
    git(repo, "remote", "set-url", "origin", hosted("root"))
    expect(existsSync(join(repo, ".git", "modules", "other"))).toBe(false)
    const local = createLocalGitProcess({
      ...globalThis.process.env,
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: `url.${remotes.root}.insteadOf`,
      GIT_CONFIG_VALUE_0: hosted("root"),
      GIT_CONFIG_KEY_1: `url.${remotes.child}.insteadOf`,
      GIT_CONFIG_VALUE_1: hosted("child"),
      GIT_CONFIG_KEY_2: `url.${remotes.other}.insteadOf`,
      GIT_CONFIG_VALUE_2: hosted("other"),
    })
    const calls: { args: string[]; repo: string }[] = []
    const recording: GitProcess = {
      run: (request) => {
        calls.push({ args: [...request.args], repo: request.repo })
        return local.run(request)
      },
    }
    return {
      repo,
      git: recording,
      calls,
      push: (route: "leased" | "observed", process: GitProcess = recording) =>
        superPush({
          repo,
          remote: "origin",
          refspecs:
            route === "leased"
              ? [`${merge}:refs/heads/main`]
              : [`${merge}:refs/heads/main`, `${record}:refs/checks/retained`],
          recurseSubmodules: "only",
          git: process,
        }),
    }
  }
  return {
    fixture,
    root,
    remotes,
    hosted,
    before,
    expected,
    rootBefore,
    childSource,
    merge,
    record,
    calls,
    moveMain,
    cold,
    maxObserveInFlight: () => maxObserveInFlight,
    /** One frozen merge to main: the leased path, yrd's publish command. */
    push: () =>
      superPush({
        repo: root,
        remote: "origin",
        refspecs: [`${merge}:refs/heads/main`],
        recurseSubmodules: "only",
        git: recording,
      }),
    /** The merge to main plus its record: the observed path. */
    pushWithRecord: () =>
      superPush({
        repo: root,
        remote: "origin",
        refspecs: [`${merge}:refs/heads/main`, `${record}:refs/checks/retained`],
        recurseSubmodules: "only",
        git: recording,
      }),
  }
}

/**
 * @failure Cold adopted pins have no immutable ref; local presence after a
 * fetch is not remote ancestry, and retention effects must survive later errors.
 * @level l3
 * @consumer Yrd's ordinary frozen superPush publication, including its observed fallback.
 */
describe("cold first publication retains an existing child pin (26421)", () => {
  const routes = ["leased", "observed"] as const
  test.each(routes.flatMap((route) => (["branch", "tag"] as const).map((anchor) => ({ route, anchor }))))(
    "$route adopts an unchanged pin reachable through an advertised $anchor",
    async ({ route, anchor }) => {
      const shape = twoChildFrozenMerge(`adopt-${route}-${anchor}`)
      const pin = shape.before.other
      if (anchor === "tag") {
        git(shape.remotes.other, "tag", "-a", "adopted", pin, "-m", "existing project pin")
        shape.moveMain("other")
      }
      const otherMain = git(shape.remotes.other, "rev-parse", "refs/heads/main")
      const cold = shape.cold("cold")

      const result = await cold.push(route)
      expect(result, JSON.stringify(result.detail)).toMatchObject({ state: "updated", partial: false })

      expect(git(shape.remotes.other, "rev-parse", `refs/git-super/pins/${pin}`)).toBe(pin)
      expect(git(shape.remotes.other, "rev-parse", "refs/heads/main")).toBe(otherMain)
      expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.childSource)
      expect(git(shape.remotes.root, "rev-parse", "refs/heads/main")).toBe(shape.rootBefore)
    },
  )

  test.each(
    routes.flatMap((route) =>
      (
        [
          "orphan",
          "conflict",
          "raced-conflict",
          "transport",
          "unreadable",
          "ancestry-failure",
          "advertisement-failure",
        ] as const
      ).map((fault) => ({ route, fault })),
    ),
  )("$route refuses $fault before publishing any branch", async ({ route, fault }) => {
    const shape = twoChildFrozenMerge(`refuse-${route}-${fault}`)
    const pin = shape.before.other
    const ref = `refs/git-super/pins/${pin}`
    if (fault === "orphan" || fault === "conflict") shape.moveMain("other")
    const otherMain = git(shape.remotes.other, "rev-parse", "refs/heads/main")
    const wrongSource =
      fault === "raced-conflict"
        ? git(
            shape.remotes.other,
            "commit-tree",
            git(shape.remotes.other, "rev-parse", `${pin}^{tree}`),
            "-m",
            "conflicting immutable winner",
          )
        : otherMain
    if (fault === "conflict") git(shape.remotes.other, "update-ref", ref, otherMain)
    const cold = shape.cold("cold")
    let injected = false
    const process: GitProcess = {
      run: async (request) => {
        if (
          (fault === "ancestry-failure" && request.args[0] === "merge-base" && request.args.includes(pin)) ||
          (fault === "advertisement-failure" &&
            request.args[0] === "ls-remote" &&
            request.args.includes(shape.hosted("other")))
        ) {
          const result = await cold.git.run(request)
          injected = true
          return { ...result, code: 0, failure: "remote proof unavailable" }
        }
        if (
          fault === "raced-conflict" &&
          request.args[0] === "push" &&
          !request.args.includes("--dry-run") &&
          request.args.includes(`${pin}:${ref}`)
        ) {
          // Another writer wins after this publisher's missing observation.
          git(shape.remotes.other, "update-ref", ref, wrongSource)
          injected = true
        }
        if (request.args[0] === "fetch" && request.args.some((arg) => arg === ref || arg.startsWith(`+${ref}:`))) {
          if (fault === "transport") return { code: 73, stdout: "", stderr: "declared child transport refused" }
          if (fault === "unreadable") {
            return {
              code: 128,
              stdout: "",
              stderr: `fatal: couldn't find remote ref ${ref}`,
              failure: "declared child transport unavailable",
            }
          }
          if (fault === "orphan" && !injected) {
            // Supply the held object AFTER the initial cold decision. It is
            // still unreachable from every advertised ref on the frozen remote.
            git(request.repo, "fetch", "-q", join(shape.fixture, "other-seed"), pin)
            injected = true
          }
        }
        return cold.git.run(request)
      },
    }
    const result = await cold.push(route, process)
    expect(result).toMatchObject({ state: "failed", partial: false })
    if (fault === "raced-conflict") {
      // 28867 (@cto 0d28de34): the lease the server refused is the moved destination the recheck used to name.
      expect(result.repositories.flatMap((repository) => repository.refs)).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            destination: ref,
            state: "failed",
            detail: expect.objectContaining({ code: "destination-changed" }),
          }),
        ]),
      )
    }
    expect(JSON.stringify(fault === "raced-conflict" ? result.repositories : result.detail)).toContain(
      fault === "transport"
        ? "declared child transport refused"
        : fault === "ancestry-failure" || fault === "advertisement-failure"
          ? "remote proof unavailable"
          : fault === "unreadable"
            ? "declared child transport unavailable"
            : pin,
    )
    if (
      fault === "orphan" ||
      fault === "raced-conflict" ||
      fault === "ancestry-failure" ||
      fault === "advertisement-failure"
    ) {
      expect(injected).toBe(true)
    }
    expect(git(shape.remotes.other, "rev-parse", "refs/heads/main")).toBe(otherMain)
    expect(git(shape.remotes.other, "for-each-ref", "--format=%(objectname)", ref)).toBe(
      fault === "conflict" || fault === "raced-conflict" ? wrongSource : "",
    )
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.before.child)
    expect(git(shape.remotes.root, "rev-parse", "refs/heads/main")).toBe(shape.rootBefore)
  })

  test.each(routes)("%s accepts the immutable winner from independent first publishers", async (route) => {
    const shape = twoChildFrozenMerge(`race-${route}`)
    const pin = shape.before.other
    const ref = `refs/git-super/pins/${pin}`
    const first = shape.cold("first")
    const second = shape.cold("second")
    // Race the immutable adoption ref independently of an unrelated concurrent
    // child-main update: the moved child's source is already published.
    git(shape.remotes.child, "update-ref", "refs/heads/main", shape.childSource)
    let observed = 0
    let release!: () => void
    const bothMissing = new Promise<void>((resolve) => {
      release = resolve
    })
    const racing = (cold: typeof first): GitProcess => ({
      run: async (request) => {
        const result = await cold.git.run(request)
        if (
          isObservation(request.args) &&
          request.args.some((arg) => arg.startsWith(`+${ref}:`)) &&
          result.code !== 0 &&
          observed < 2
        ) {
          observed += 1
          if (observed === 2) release()
          await bothMissing
        }
        return result
      },
    })
    const results = await Promise.all([first.push(route, racing(first)), second.push(route, racing(second))])
    expect(observed).toBe(2)
    for (const result of results) {
      expect(["updated", "unchanged"], JSON.stringify(result)).toContain(result.state)
      expect(result.partial).toBe(false)
    }
    expect(git(shape.remotes.other, "rev-parse", ref)).toBe(pin)
  })

  test.each(routes)("%s reports successful cold retention when later child publication fails", async (route) => {
    const shape = twoChildFrozenMerge(`partial-${route}`)
    const ref = `refs/git-super/pins/${shape.before.other}`
    const cold = shape.cold("cold")
    const process: GitProcess = {
      run: (request) =>
        request.args[0] === "push" &&
        !request.args.includes("--dry-run") &&
        request.args.includes(`${shape.childSource}:refs/heads/main`)
          ? Promise.resolve({ code: 73, stdout: "", stderr: "child publication refused after retention" })
          : cold.git.run(request),
    }
    const result = await cold.push(route, process)
    expect(result).toMatchObject({ state: "failed", partial: true })
    expect(result.repositories.flatMap((repository) => repository.refs)).toEqual(
      expect.arrayContaining([expect.objectContaining({ destination: ref, state: "updated" })]),
    )
    expect(git(shape.remotes.other, "rev-parse", ref)).toBe(shape.before.other)
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.before.child)
    expect(git(shape.remotes.root, "rev-parse", "refs/heads/main")).toBe(shape.rootBefore)
  })

  test.each(routes)("%s preserves prior retention when a later retention read fails", async (route) => {
    const shape = twoChildFrozenMerge(`partial-read-${route}`)
    // Both sources are advertised, but neither immutable retention ref exists.
    git(join(shape.root, "child"), "push", "-q", shape.remotes.child, `${shape.childSource}:refs/heads/main`)
    const cold = shape.cold("cold", false)
    const firstRef = `refs/git-super/pins/${shape.childSource}`
    const laterRef = `refs/git-super/pins/${shape.before.other}`
    let retained = false
    let refused = false
    const process: GitProcess = {
      run: async (request) => {
        if (retained && request.args[0] === "fetch" && request.args.some((arg) => arg.startsWith(`+${laterRef}:`))) {
          refused = true
          return { code: 73, stdout: "", stderr: "later retention read refused" }
        }
        const result = await cold.git.run(request)
        if (
          request.args[0] === "push" &&
          !request.args.includes("--dry-run") &&
          request.args.includes(`${shape.childSource}:${firstRef}`) &&
          result.code === 0
        ) {
          retained = true
        }
        return result
      },
    }
    const result = await cold.push(route, process)
    expect(retained && refused).toBe(true)
    expect(result, JSON.stringify(result)).toMatchObject({ state: "failed", partial: true })
    expect(result.repositories.flatMap((repository) => repository.refs)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ destination: firstRef, state: "updated" }),
        // 28867 (@cto 50bb54be): the later ref its leased push wrote before the failing read is in the receipt too.
        expect.objectContaining({ destination: laterRef, state: "updated" }),
      ]),
    )
    expect(git(shape.remotes.child, "rev-parse", firstRef)).toBe(shape.childSource)
    // 28867: no recheck reads the later ref under the lock, so its leased create-only push runs before the read that
    // fails (the retained-source check). The immutable ref names its own object; the publication still fails, partial.
    expect(git(shape.remotes.other, "for-each-ref", "--format=%(objectname)", laterRef)).toBe(shape.before.other)
    expect(git(shape.remotes.other, "rev-parse", "refs/heads/main")).toBe(shape.before.other)
    expect(git(shape.remotes.root, "rev-parse", "refs/heads/main")).toBe(shape.rootBefore)
  })
})

describe("a frozen push works only on the children its merge moved (25303, observed path)", () => {
  test("publishes and retains the moved child and never asks the unchanged one's remote", async () => {
    const shape = twoChildFrozenMerge("moved-only")
    const elsewhere = shape.moveMain("other")

    expect(await shape.pushWithRecord()).toMatchObject({ state: "updated", partial: false })

    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.childSource)
    expect(git(shape.remotes.child, "rev-parse", `refs/git-super/pins/${shape.childSource}`)).toBe(shape.childSource)
    expect(git(shape.remotes.other, "rev-parse", "refs/heads/main")).toBe(elsewhere)
    expect(git(shape.remotes.other, "for-each-ref", "--format=%(refname)", "refs/git-super/pins")).toBe("")
    const touchingOther = shape.calls.filter(({ args }) => args.some((arg) => arg.includes(shape.hosted("other"))))
    expect(touchingOther).toEqual([])
    // The moved child's main is read once per plan, never twice in one plan; its lease and the push's porcelain row
    // answer the recheck and the read after the push (28867).
    const childMainReads = shape.calls.filter(
      ({ args }) =>
        isObservation(args) &&
        args.includes(shape.hosted("child")) &&
        args.some((arg) => arg.startsWith("+refs/heads/main:")),
    )
    expect(childMainReads.length).toBe(2)
  })

  test("does not fetch back a pin the retention push found already at its source", async () => {
    const shape = twoChildFrozenMerge("retained")
    const pinRef = `refs/git-super/pins/${shape.childSource}`
    git(join(shape.root, "child"), "push", "-q", shape.remotes.child, `${shape.childSource}:${pinRef}`)

    expect(await shape.pushWithRecord()).toMatchObject({ state: "updated", partial: false })

    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.childSource)
    const fetchBack = shape.calls.filter(({ args }) => args[0] === "fetch" && args.includes(pinRef))
    expect(fetchBack).toEqual([])
  })

  test("reads the root's advertisement in a fixed number of processes, however many refs it has", async () => {
    const shape = twoChildFrozenMerge("advertisement")
    for (let index = 0; index < 40; index += 1) {
      git(shape.remotes.root, "update-ref", `refs/heads/extra-${index}`, shape.rootBefore)
    }
    // Three advertised refs whose commits this clone has never seen.
    const foreign = join(shape.fixture, "foreign")
    git(shape.fixture, "clone", "-q", shape.remotes.root, foreign)
    const unseen = [0, 1, 2].map((index) => {
      const commit = advanceRepository(foreign, "foreign.txt", `foreign ${index}\n`)
      git(foreign, "push", "-q", "origin", `${commit}:refs/heads/foreign-${index}`)
      return commit
    })
    expect(() => git(shape.root, "cat-file", "-e", `${unseen[0]}^{commit}`)).toThrow()

    expect(await shape.pushWithRecord()).toMatchObject({ state: "updated", partial: false })

    const inRoot = shape.calls.filter(({ repo }) => repo === shape.root)
    const perRef = inRoot.filter(
      ({ args }) =>
        (args[0] === "cat-file" && args[1] === "-e" && args[2]?.endsWith("^{object}")) ||
        (args[0] === "rev-parse" && args[1]?.endsWith("^{commit}")),
    )
    // The plan still checks each pushed source once; what may not appear is a spawn per advertised ref
    // (45 refs here, two spawns each before 25303).
    expect(perRef.length).toBeLessThan(5)
    const foreignFetches = inRoot.filter(
      ({ args }) => args[0] === "fetch" && args.some((arg) => arg.startsWith("refs/heads/foreign-")),
    )
    expect(foreignFetches).toHaveLength(1)
    expect(foreignFetches[0]?.args.filter((arg) => arg.startsWith("refs/heads/foreign-")).sort()).toEqual([
      "refs/heads/foreign-0",
      "refs/heads/foreign-1",
      "refs/heads/foreign-2",
    ])
    for (const commit of unseen) expect(git(shape.root, "cat-file", "-t", commit)).toBe("commit")
  })

  test("uses one object batch when every advertised ref is present", async () => {
    const shape = twoChildFrozenMerge("present-batch")
    expect(await shape.pushWithRecord()).toMatchObject({ state: "updated" })
    const batches = shape.calls.filter(
      ({ repo, args }) => repo === shape.root && args[0] === "cat-file" && args[1]?.startsWith("--batch-check"),
    )
    expect(batches).toHaveLength(1)
  })

  test("refuses an advertised object still missing after a successful fetch", async () => {
    const { fixture, repository, remote, source } = pushFixture("missing-after-fetch")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "push", "-q", "origin", `${source}:refs/heads/main`)
    const foreign = join(fixture, "foreign")
    git(fixture, "clone", "-q", remote, foreign)
    const missing = advanceRepository(foreign, "foreign.txt", "unseen\n")
    git(foreign, "push", "-q", "origin", `${missing}:refs/heads/foreign`)
    const local = createLocalGitProcess()
    const withoutFetch: GitProcess = {
      run(request) {
        if (request.args[0] === "fetch" && !request.args.includes("--dry-run")) {
          return Promise.resolve({ code: 0, stdout: "", stderr: "" })
        }
        return local.run(request)
      },
    }
    await expect(
      remoteContainsCommit({ repository, remote: "origin", commit: source, git: withoutFetch }),
    ).rejects.toThrow(new RegExp(`${missing}.*refs/heads/foreign.*origin.*remains missing`, "u"))
    // Ordinary check must use this same strict advertised-object boundary before selecting history.
    const checked = await superPush({
      repo: repository,
      remote: "origin",
      refspecs: [`${source}:refs/heads/preservation`],
      recurseSubmodules: "check",
      git: withoutFetch,
    })
    expect(checked).toMatchObject({ state: "failed", partial: false })
    expect(checked.detail?.message).toMatch(new RegExp(`${missing}.*refs/heads/foreign.*origin.*remains missing`, "u"))
    expect(checked.repositories.find((row) => row.repository === repository)?.state).toBe("not-run")
  })

  /**
   * 26853: a real remote fetch of an advertised ref can land a newer tip than
   * ls-remote froze. The original object is then absent; that is a moved
   * unrelated ref, not a missing required object.
   * @failure git-super refuses a task-branch push because refs/yrd/main/runner moved
   * @level l2
   * @consumer vendor/git-super/src/push.ts advertisedTips — preservation push
   */
  test("survives an advertised ref advancing between advertisement and a real fetch (26853)", async () => {
    const { fixture, repository, remote, source } = pushFixture("moving-advertised-ref")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "push", "-q", "origin", `${source}:refs/heads/main`)
    const foreign = join(fixture, "foreign")
    git(fixture, "clone", "-q", remote, foreign)
    const advertised = advanceRepository(foreign, "foreign.txt", "advertised\n")
    git(foreign, "push", "-q", "origin", `${advertised}:refs/heads/foreign`)
    const movedSeed = join(fixture, "moved")
    const moved = createRepository(movedSeed, "moved.txt", "moved\n")
    git(movedSeed, "remote", "add", "origin", remote)
    git(movedSeed, "push", "-q", "origin", `${moved}:refs/heads/foreign-next`)
    expect(() => git(repository, "cat-file", "-e", `${advertised}^{commit}`)).toThrow()

    const local = createLocalGitProcess()
    let advanced = false
    const racing: GitProcess = {
      run(request) {
        if (!advanced && request.args[0] === "fetch" && request.args.includes("refs/heads/foreign")) {
          advanced = true
          git(remote, "update-ref", "refs/heads/foreign", moved)
        }
        return local.run(request)
      },
    }
    await expect(remoteContainsCommit({ repository, remote: "origin", commit: source, git: racing })).resolves.toBe(
      true,
    )
    expect(advanced).toBe(true)
  })

  /**
   * 29688: the race @dev/2 met. An unrelated, parentless ref advances once between the advertisement and
   * the batch fetch — which reads a ref BY NAME, so it lands a tip the advertisement never named — and
   * again before the re-read that decides whether the advertised object is still the tip. `ref` names the
   * namespace under test: the check path's baselines are scoped to branch refs, so a ref outside
   * refs/heads/ must never be acquired, while one inside it keeps the loud refusal.
   */
  async function doublyMovingRef(
    name: string,
    ref: string,
    mode: "check" | "on-demand" = "check",
  ): Promise<
    Readonly<{ checked: Awaited<ReturnType<typeof superPush>>; fetched: readonly string[]; advanced: boolean }>
  > {
    const { fixture, repository, remote, source } = pushFixture(name)
    // A file:// URL, so the fetch is the precise smart transport a real remote gives: fetching one ref
    // does not sweep in objects reachable from no requested ref, which a plain local path may do.
    git(repository, "remote", "add", "origin", `file://${remote}`)
    git(repository, "push", "-q", "origin", `${source}:refs/heads/main`)
    const foreign = join(fixture, "foreign")
    git(fixture, "clone", "-q", remote, foreign)
    const advertised = advanceRepository(foreign, "foreign.txt", "advertised\n")
    git(foreign, "push", "-q", "origin", `${advertised}:${ref}`)
    expect(() => git(repository, "cat-file", "-e", `${advertised}^{commit}`)).toThrow()

    // Both later tips are UNRELATED to the advertised object, so fetching the ref never drags the
    // advertised object in. The registry runner ref is parentless in exactly this way.
    const movedSeed = join(fixture, "moved")
    const fetched = createRepository(movedSeed, "moved.txt", "fetched\n")
    git(movedSeed, "remote", "add", "origin", remote)
    const thirdSeed = join(fixture, "third")
    const third = createRepository(thirdSeed, "third.txt", "third\n")
    git(thirdSeed, "remote", "add", "origin", remote)

    const local = createLocalGitProcess()
    const fetches: string[] = []
    let moved = false
    let advanced = false
    const racing: GitProcess = {
      async run(request) {
        if (mode === "on-demand" && !advanced && request.args[0] === "ls-remote" && request.args.includes("--refs")) {
          const result = await local.run(request)
          git(movedSeed, "push", "-q", "--force", "origin", `${fetched}:${ref}`)
          advanced = true
          return result
        }
        const forRef = request.args[0] === "fetch" && request.args.includes(ref)
        if (forRef) fetches.push(ref)
        if (forRef && !moved) {
          // The ref advances between the ADVERTISEMENT and this fetch, which reads it by NAME: the fetch
          // therefore lands a tip the advertisement never named, and the advertised object stays absent.
          git(movedSeed, "push", "-q", "--force", "origin", `${fetched}:${ref}`)
        }
        const result = await local.run(request)
        if (forRef && !moved) {
          // …and it advances once more before the re-read that decides whether the advertised object is
          // still the tip, so the re-read names a value this clone has never fetched.
          moved = true
          git(thirdSeed, "push", "-q", "--force", "origin", `${third}:${ref}`)
        }
        return result
      },
    }
    const checked = await superPush({
      repo: repository,
      remote: "origin",
      refspecs: [`${source}:refs/heads/preservation`],
      recurseSubmodules: mode,
      git: racing,
    })
    return { checked, fetched: fetches, advanced }
  }

  /**
   * @failure a task-branch push is refused because the unrelated refs/yrd/main/runner moved twice while
   *          the check path acquired every advertised ref
   * @level l2
   * @consumer vendor/git-super/src/push.ts superPush recurseSubmodules=check — preservation push
   */
  test("does not acquire a moving ref outside the branch namespace, so a queue ref cannot stop a task push (29688)", async () => {
    // The SPECIMEN's namespace: refs/yrd/main/runner is queue machinery, not history a task push builds on.
    const { checked, fetched } = await doublyMovingRef("moving-runner-ref", "refs/yrd/main/runner")
    expect(fetched, "the check path scopes its baselines to refs/heads/, so it never acquires this ref").toEqual([])
    expect(checked).toMatchObject({ state: "updated", partial: false })
  })

  /**
   * 29688 control: the same double move inside the branch namespace still refuses, with the existing
   * message naming both objects. A branch ref's history CAN bound what the pushed source builds on, so it
   * must still be acquired and a genuine failure must still be loud.
   * @failure the scoping fix silently weakens acquisition for branch refs
   * @level l2
   * @consumer vendor/git-super/src/push.ts advertisedTips — preservation push
   */
  test("still refuses the same double move on a branch ref, with the existing message (29688 control)", async () => {
    const { checked, fetched } = await doublyMovingRef("moving-branch-ref-twice", "refs/heads/foreign")
    expect(fetched, "a branch ref IS acquired: its history can bound what this push builds on").not.toEqual([])
    expect(checked).toMatchObject({ state: "failed", partial: false })
    expect(checked.detail?.message).toMatch(/Advertised object .* at refs\/heads\/foreign from origin remains missing/u)
  })

  /**
   * @failure On-demand task preservation fails when an unrelated queue runner moves twice.
   * @level l2
   * @consumer superPush on-demand preservation, unlike the existing check-mode case
   */
  test("on-demand task preservation survives a doubly moving queue runner (30071)", async () => {
    const { checked, advanced } = await doublyMovingRef("on-demand-runner-twice", "refs/yrd/main/runner", "on-demand")
    expect(advanced).toBe(true)
    expect(checked, JSON.stringify(checked)).toMatchObject({ state: "updated", partial: false })
  })

  test("peels a fetched annotated tag in the second batch without rereading present refs", async () => {
    const { fixture, repository, remote, source } = pushFixture("fetched-tag")
    git(repository, "remote", "add", "origin", remote)
    git(repository, "push", "-q", "origin", `${source}:refs/heads/main`)
    const foreign = join(fixture, "tag-author")
    git(fixture, "clone", "-q", remote, foreign)
    git(foreign, "tag", "-a", "release", source, "-m", "release")
    git(foreign, "push", "-q", "origin", "refs/tags/release")
    const local = createLocalGitProcess()
    const batches: string[] = []
    const counting: GitProcess = {
      run(request) {
        if (request.args[0] === "cat-file" && request.args[1]?.startsWith("--batch-check")) {
          batches.push(request.stdin ?? "")
        }
        return local.run(request)
      },
    }
    expect(await remoteContainsCommit({ repository, remote: "origin", commit: source, git: counting })).toBe(true)
    expect(batches).toHaveLength(2)
    expect(batches[1]?.trim().split("\n")).toHaveLength(2)
    expect(batches[1]).toContain(`${git(foreign, "rev-parse", "refs/tags/release")}^{commit}`)
  })

  test("keeps Git process count bounded as advertised refs grow", async () => {
    const countFor = async (count: number): Promise<{ calls: number; batches: number }> => {
      const { repository, remote, source } = pushFixture(`ref-count-${count}`)
      git(repository, "remote", "add", "origin", remote)
      git(repository, "push", "-q", "origin", `${source}:refs/heads/main`)
      for (let index = 1; index < count; index++) git(remote, "update-ref", `refs/heads/tip-${index}`, source)
      const local = createLocalGitProcess()
      let calls = 0
      let batches = 0
      const counting: GitProcess = {
        run(request) {
          calls++
          if (request.args[0] === "cat-file" && request.args[1]?.startsWith("--batch-check")) batches++
          return local.run(request)
        },
      }
      expect(await remoteContainsCommit({ repository, remote: "origin", commit: source, git: counting })).toBe(true)
      return { calls, batches }
    }
    const one = await countFor(1)
    const many = await countFor(64)
    expect(many.calls - one.calls).toBeLessThan(5)
    expect(many.batches).toBe(1)
  }, 30_000)

  test("keeps Git process count bounded as newly reachable merges grow", async () => {
    const countFor = async (count: number): Promise<number> => {
      const { repository, remote, source } = pushFixture(`merge-count-${count}`)
      git(repository, "push", "-q", remote, `${source}:refs/heads/main`)
      const tree = git(repository, "rev-parse", `${source}^{tree}`)
      const side = git(repository, "commit-tree", tree, "-p", source, "-m", "side")
      let head = source
      for (let index = 0; index < count; index++) {
        head = git(repository, "commit-tree", tree, "-p", head, "-p", side, "-m", `merge ${index}`)
      }
      const local = createLocalGitProcess()
      let calls = 0
      const counting: GitProcess = {
        run(request) {
          calls++
          return local.run(request)
        },
      }
      expect(
        (
          await superPush({
            repo: repository,
            remote,
            refspecs: [`${head}:refs/heads/main`],
            recurseSubmodules: "on-demand",
            git: counting,
          })
        ).state,
      ).toBe("updated")
      return calls
    }
    expect((await countFor(16)) - (await countFor(1))).toBeLessThan(5)
  }, 30_000)

  test.each(["plan", "recheck"] as const)(
    "reports phase and count within 10 seconds through %s until first write",
    async (stage) => {
      const { repository, remote, source } = pushFixture(`progress-${stage}`)
      const local = createLocalGitProcess()
      let release: (() => void) | undefined
      let reached!: () => void
      const held = new Promise<void>((resolve) => {
        reached = resolve
      })
      let observations = 0
      let writes = 0
      const stalled: GitProcess = {
        run(request) {
          if (isObservation(request.args)) {
            observations++
            if ((stage === "plan" && observations === 1) || (stage === "recheck" && observations === 2)) {
              reached()
              return new Promise((resolve) => {
                release = () => void local.run(request).then(resolve)
              })
            }
          }
          if (request.args[0] === "push") writes++
          return local.run(request)
        },
      }
      const reports: string[] = []
      const reportTimes: number[] = []
      vi.useFakeTimers()
      try {
        const operation = superPush({
          repo: repository,
          remote,
          refspecs: [`${source}:refs/heads/main`],
          recurseSubmodules: "no",
          git: stalled,
          report: (line) => {
            reports.push(line)
            reportTimes.push(Date.now())
          },
        })
        await held
        const heldAt = Date.now()
        const firstHeldReport = reports.length
        await vi.advanceTimersByTimeAsync(stage === "plan" ? 25_000 : 10_000)
        expect(writes).toBe(0)
        const heldReports = reports.slice(firstHeldReport)
        expect(heldReports.length).toBeGreaterThan(0)
        expect(heldReports.every((line) => /^git-super push: [^\n]* \d+\/\d+ \+\d+ms\n$/u.test(line))).toBe(true)
        // Include the tail so one early pulse followed by a stopped heartbeat fails.
        const edges = [heldAt, ...reportTimes.slice(firstHeldReport), Date.now()]
        for (let index = 1; index < edges.length; index++) {
          expect(edges[index]! - edges[index - 1]!).toBeLessThanOrEqual(10_000)
        }
        release?.()
        await expect(operation).resolves.toMatchObject({ state: "updated" })
        const count = reports.length
        await vi.advanceTimersByTimeAsync(20_000)
        expect(reports).toHaveLength(count)
      } finally {
        release?.()
        vi.useRealTimers()
      }
    },
    30_000,
  )

  test("reports a held writer lock within ten seconds despite timer jitter", async () => {
    const { repository, remote, source } = pushFixture("progress-lock")
    let release: (() => void) | undefined
    let reached!: () => void
    const held = new Promise<void>((resolve) => {
      reached = resolve
    })
    const exclusive: Exclusive = {
      run(operation) {
        reached()
        return new Promise((resolve, reject) => {
          release = () => void operation().then(resolve, reject)
        })
      },
    }
    const reports: string[] = []
    const reportTimes: number[] = []
    vi.useFakeTimers()
    // A nominal 10s interval fires late under load; the heartbeat needs room for that delay.
    const originalSetInterval = globalThis.setInterval
    const jitteredInterval = vi
      .spyOn(globalThis, "setInterval")
      .mockImplementation((callback, delay, ...args) => originalSetInterval(callback, Number(delay) + 500, ...args))
    try {
      const operation = superPush({
        repo: repository,
        remote,
        refspecs: [`${source}:refs/heads/main`],
        recurseSubmodules: "no",
        exclusive,
        report: (line) => {
          reports.push(line)
          reportTimes.push(Date.now())
        },
      })
      await held
      const heldAt = Date.now()
      const firstHeldReport = reports.length
      await vi.advanceTimersByTimeAsync(10_000)
      const heldReports = reports.slice(firstHeldReport)
      expect(heldReports.length).toBeGreaterThan(0)
      expect(heldReports.every((line) => /^git-super push: wait-writer-lock 0\/1 \+\d+ms\n$/u.test(line))).toBe(true)
      const edges = [heldAt, ...reportTimes.slice(firstHeldReport), Date.now()]
      for (let index = 1; index < edges.length; index++) {
        expect(edges[index]! - edges[index - 1]!).toBeLessThanOrEqual(10_000)
      }
      release?.()
      await expect(operation).resolves.toMatchObject({ state: "updated" })
    } finally {
      release?.()
      jitteredInterval.mockRestore()
      vi.useRealTimers()
    }
  }, 30_000)

  test("a push still waits after 30 seconds when the writer lock is held", async () => {
    const { repository, remote, source } = pushFixture("lock-past-30s")
    const common = git(repository, "rev-parse", "--path-format=absolute", "--git-common-dir").trim()
    const holder = await acquireExclusive(join(common, "yrd-worktree-mutations"), { timeoutMs: 0 }, "worktree remove")
    vi.useFakeTimers({ toFake: ["Date"] })
    lockProbe.waiting = false
    const startedAt = Date.now()
    let settled = false
    const operation = superPush({
      repo: repository,
      remote,
      refspecs: [`${source}:refs/heads/main`],
      recurseSubmodules: "no",
    }).finally(() => {
      settled = true
    })
    try {
      for (let poll = 0; poll < 100 && !lockProbe.waiting; poll += 1) {
        await new Promise((resolve) => setTimeout(resolve, 20))
      }
      expect(lockProbe.waiting, "acquireExclusive has failed a flock after recording startedAt").toBe(true)
      vi.setSystemTime(startedAt + 31_000)
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(settled).toBe(false)
      expect(31_000).toBeLessThan(DEFAULT_MUTATION_LOCK_WAIT_MS)
      holder.release()
      await expect(operation).resolves.toMatchObject({ state: "updated" })
    } finally {
      holder.release()
      vi.useRealTimers()
    }
  }, 30_000)

  test("capture asks the one changed-set rule: an unchanged child whose main diverged freezes no publication", async () => {
    const shape = twoChildFrozenMerge("capture")
    shape.moveMain("other")
    const tree = git(shape.root, "rev-parse", `${shape.merge}^{tree}`)

    const encoded = await capturePushIntent(
      createLocalGitProcess(),
      shape.root,
      shape.rootBefore,
      tree,
      new Map(),
      30_000,
    )

    const intent = decodePushIntent(encoded ?? "")
    expect(intent.children.find((row) => row.path === "other")).toEqual({
      path: "other",
      remote: shape.hosted("other"),
      pin: shape.before.other,
    })
    expect(intent.children.find((row) => row.path === "child")?.publication).toMatchObject({
      destination: "refs/heads/main",
      source: shape.childSource,
    })
  })

  test("capture reuses a main the merge already read: no child main is observed again, and the lease is that read (25570)", async () => {
    const shape = twoChildFrozenMerge("capture-reuses")
    const tree = git(shape.root, "rev-parse", `${shape.merge}^{tree}`)
    // The remote moves after the merge read it; the freeze must lease what the merge was composed against.
    shape.moveMain("child")
    const calls: string[][] = []
    const local = createLocalGitProcess()
    const recording: GitProcess = {
      run: (request) => {
        calls.push([...request.args])
        return local.run(request)
      },
    }
    const read = (path: "child" | "other") => ({
      remote: "origin",
      sourceUrl: shape.hosted(path),
      destination: "refs/heads/main",
      oid: shape.before[path],
    })

    const encoded = await capturePushIntent(
      recording,
      shape.root,
      shape.rootBefore,
      tree,
      new Map(),
      30_000,
      undefined,
      new Map([
        ["child", read("child")],
        ["other", read("other")],
      ]),
    )

    expect(calls.filter(isObservation)).toEqual([])
    expect(decodePushIntent(encoded ?? "").children.find((row) => row.path === "child")?.publication).toEqual({
      destination: "refs/heads/main",
      source: shape.childSource,
      expectedDestination: { state: "oid", oid: shape.before.child },
    })
  })

  // @failure: an old or differently sourced observation freezes a lease for the wrong repository.
  // @level: l1 — real Git capture consumer with hosted URLs routed to local bare repositories.
  // @consumer: capturePushIntent must independently observe an unproven publication destination.
  // @testonly: none; existing GitProcess recording and recursive fixture.
  test.each(["another source", "old producer", "origin changed"])(
    "capture independently observes an unproven child main: %s",
    async (scenario) => {
      const shape = twoChildFrozenMerge("capture-other-branch")
      const tree = git(shape.root, "rev-parse", `${shape.merge}^{tree}`)
      const moved = shape.moveMain("child")
      if (scenario === "origin changed") {
        const replacement = shape.hosted("replacement")
        const child = join(shape.root, "child")
        // The source was already observed. Change only the logical origin identity before freezing.
        // Its new destination has the moved main, so it must be observed independently.
        const physicalRemote = git(child, "remote", "get-url", "origin")
        git(child, "config", `url.${physicalRemote}.insteadOf`, replacement)
        git(child, "remote", "set-url", "origin", replacement)
      }
      const calls: string[][] = []
      const local = createLocalGitProcess()
      const recording: GitProcess = {
        run: (request) => {
          calls.push([...request.args])
          return local.run(request)
        },
      }

      const capture = capturePushIntent(
        recording,
        shape.root,
        shape.rootBefore,
        tree,
        new Map(),
        30_000,
        undefined,
        new Map([
          [
            "child",
            {
              remote: scenario === "another source" ? "upstream" : "origin",
              ...(scenario === "old producer"
                ? {}
                : { sourceUrl: scenario === "another source" ? shape.hosted("upstream") : shape.hosted("child") }),
              destination: "refs/heads/main",
              oid: shape.before.child,
            },
          ],
        ]),
      )

      // Observed, not reused: the freeze sees the moved main and refuses the child that no longer fast-forwards, as a
      // refusal with a cure rather than a git failure (25591).
      await expect(capture).rejects.toMatchObject({
        message: expect.stringContaining(`does not contain required commit ${moved}`),
        resultDetail: { code: "gitlink-publication-non-fast-forward" },
      })
      await expect(capture).rejects.toHaveProperty(
        "resultDetail.remedy",
        expect.stringContaining("at the moment you act"),
      )
      await expect(capture).rejects.toHaveProperty(
        "resultDetail.remedy",
        expect.stringContaining("needs no separate approval"),
      )
      await expect(capture).rejects.toHaveProperty(
        "resultDetail.remedy",
        expect.stringContaining("no force, no rebase, no write to"),
      )
      await expect(capture).rejects.toHaveProperty("resultDetail.remedy", expect.stringContaining("nothing deleted"))
      await expect(capture).rejects.toHaveProperty(
        "resultDetail.remedy",
        expect.stringContaining("If any of those properties does not hold, ask for approval before you act"),
      )
      expect(calls.filter(isObservation).length).toBeGreaterThan(0)
    },
  )

  test("observes a plan's destinations concurrently, at most four at a time", async () => {
    const shape = twoChildFrozenMerge("concurrent")

    expect(await shape.pushWithRecord()).toMatchObject({ state: "updated", partial: false })

    expect(shape.maxObserveInFlight()).toBeGreaterThan(1)
    expect(shape.maxObserveInFlight()).toBeLessThanOrEqual(4)
  })
})

describe("one frozen merge to main is published by leased pushes alone (25303 item 9)", () => {
  const pushesIn = (shape: ReturnType<typeof twoChildFrozenMerge>) =>
    shape.calls.filter(({ args }) => args[0] === "push")

  test("(a) a one-gitlink merge makes no ls-remote and exactly one push, to the moved child", async () => {
    const shape = twoChildFrozenMerge("leased")
    const elsewhere = shape.moveMain("other")

    expect(await shape.push()).toMatchObject({ state: "updated", partial: false })

    expect(shape.calls.filter(({ args }) => isObservation(args))).toEqual([])
    const pushes = pushesIn(shape)
    expect(pushes).toHaveLength(1)
    expect(pushes[0]?.args).toEqual(
      expect.arrayContaining([
        "--atomic",
        `--force-with-lease=refs/heads/main:${shape.before.child}`,
        shape.hosted("child"),
        `${shape.childSource}:refs/git-super/pins/${shape.childSource}`,
        `${shape.childSource}:refs/heads/main`,
      ]),
    )
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.childSource)
    expect(git(shape.remotes.child, "rev-parse", `refs/git-super/pins/${shape.childSource}`)).toBe(shape.childSource)
    expect(git(shape.remotes.other, "rev-parse", "refs/heads/main")).toBe(elsewhere)
    expect(git(shape.remotes.root, "rev-parse", "refs/heads/main")).toBe(shape.rootBefore)
  })

  test("(b) a child main moved after capture is refused at the push, naming the ref and its holder", async () => {
    const shape = twoChildFrozenMerge("moved-after-capture")
    const holder = shape.moveMain("child")

    const result = await shape.push()

    expect(result).toMatchObject({
      state: "failed",
      detail: { code: "destination-changed", phase: "leased-child-push" },
    })
    expect(result.detail?.message).toContain("refs/heads/main")
    expect(result.detail?.message).toContain(`the remote holds oid:${holder}`)
    expect(result.detail?.message).toContain(`expected oid:${shape.before.child}`)
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(holder)
    // Atomic: the pin in the same push was not written either.
    expect(git(shape.remotes.child, "for-each-ref", "--format=%(refname)", "refs/git-super/pins")).toBe("")
    expect(pushesIn(shape)).toHaveLength(1)
  })

  test("(c) a child main that ran ahead but lies in the new pin's history lands through the lease", async () => {
    const shape = twoChildFrozenMerge("ran-ahead", "ahead")
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.expected)
    expect(shape.expected).not.toBe(shape.before.child)

    expect(await shape.push()).toMatchObject({ state: "updated", partial: false })

    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.childSource)
    expect(shape.calls.filter(({ args }) => isObservation(args))).toEqual([])
  })

  test("(d) a diverged child main is refused BEFORE any push, naming the three commits", async () => {
    const shape = twoChildFrozenMerge("diverged", "diverged")

    const result = await shape.push()

    expect(result).toMatchObject({
      state: "failed",
      detail: { code: "diverged-pin", phase: "leased-child-fast-forward" },
    })
    for (const oid of [shape.expected, shape.childSource]) expect(result.detail?.message).toContain(oid)
    expect(result.detail?.objectIds).toEqual([shape.expected, shape.childSource, shape.childSource])
    expect(pushesIn(shape)).toEqual([])
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.expected)
  })

  test("a failed child ancestry command is reported as a Git failure before any push", async () => {
    const local = createLocalGitProcess()
    const failing: GitProcess = {
      run: (request) => {
        if (
          request.args[0] === "merge-base" &&
          request.args[1] === "--is-ancestor" &&
          request.args[2] !== request.args[3]
        ) {
          return Promise.resolve({ code: 128, stdout: "", stderr: "fatal: cannot read commit" })
        }
        return local.run(request)
      },
    }
    const shape = twoChildFrozenMerge("ancestry-git-failure", "diverged", failing)

    const result = await shape.push()

    expect(result).toMatchObject({
      state: "failed",
      detail: { code: "git-failed", phase: "leased-child-fast-forward" },
    })
    expect(result.detail?.message).toContain("exit 128")
    expect(pushesIn(shape)).toEqual([])
  })

  test("re-running a landed publication is an identical no-op through the same leased push", async () => {
    const shape = twoChildFrozenMerge("resume")
    expect(await shape.push()).toMatchObject({ state: "updated", partial: false })
    shape.calls.length = 0

    // Git reports a ref that already holds the pushed value as up to date, lease
    // or not, so the retry settles as unchanged with no read and no write.
    const again = await shape.push()

    expect(again).toMatchObject({ state: "unchanged", partial: false })
    expect(shape.calls.filter(({ args }) => isObservation(args))).toEqual([])
    expect(git(shape.remotes.child, "rev-parse", "refs/heads/main")).toBe(shape.childSource)
  })
})

describe("a nested gitlink counts as moved only when its own pin moved (25303, review of P1)", () => {
  /** @failure A prepared parent may discover as a checkout, and frozen preparation remains authoritative.
   * @level l3 @consumer merge intent capture and Yrd's frozen component publication
   * Preserve an unchanged nested pin behind its main through both entry paths (26996).
   */
  test.each(["capture prepared parent", "publish frozen parent"] as const)(
    "%s keeps an unchanged nested pin when the prepared store has a physical checkout",
    async (route) => {
      const fixture = mkdtempSync(join(tmpdir(), "git-super-push-25303-nested-"))
      roots.push(fixture)
      const hosted = (repo: string) => `https://git-super.test/owned/${repo}.git`
      const remotes = {
        root: join(fixture, "root.git"),
        child: join(fixture, "child.git"),
        leaf: join(fixture, "leaf.git"),
      }
      const allow = ["-c", "protocol.file.allow=always"]

      git(fixture, "init", "--bare", "-q", "-b", "main", remotes.leaf)
      const leafSeed = join(fixture, "leaf-seed")
      const leafFirst = createRepository(leafSeed, "leaf.txt", "zero\n")
      const leafPin = advanceRepository(leafSeed, "leaf.txt", "one\n")
      git(leafSeed, "push", "-q", remotes.leaf, "main")

      git(fixture, "init", "--bare", "-q", "-b", "main", remotes.child)
      const childSeed = join(fixture, "child-seed")
      createRepository(childSeed, "child.txt", "one\n")
      git(childSeed, ...allow, "submodule", "add", "-q", remotes.leaf, "leaf")
      git(childSeed, "commit", "-q", "-am", "add leaf")
      git(childSeed, "push", "-q", remotes.child, "main")

      git(fixture, "init", "--bare", "-q", "-b", "main", remotes.root)
      const root = join(fixture, "root")
      mkdirSync(root, { recursive: true })
      git(root, "init", "-q", "-b", "main")
      git(root, ...allow, "submodule", "add", "-q", remotes.child, "child")
      git(root, ...allow, "submodule", "update", "-q", "--init", "--recursive")
      git(root, "commit", "-q", "-am", "root one")
      const rootBefore = git(root, "rev-parse", "HEAD")
      git(root, "remote", "add", "origin", remotes.root)
      git(root, "push", "-q", "-u", "origin", "main")

      const child = join(root, "child")
      const leaf = join(child, "leaf")
      for (const repo of [root, child, leaf]) {
        for (const target of ["root", "child", "leaf"] as const) {
          git(repo, "config", `url.${remotes[target]}.insteadOf`, hosted(target))
        }
      }
      git(root, "remote", "set-url", "origin", hosted("root"))
      git(child, "remote", "set-url", "origin", hosted("child"))
      git(leaf, "remote", "set-url", "origin", hosted("leaf"))
      // The child moves (a file and its declared leaf identity); the leaf's own pin does not.
      git(child, "config", "--file", ".gitmodules", "submodule.leaf.url", hosted("leaf"))
      advanceRepository(child, "child.txt", "two\n")
      git(child, "commit", "-q", "-am", "declare the hosted leaf")
      git(root, "config", "--file", ".gitmodules", "submodule.child.url", hosted("child"))
      git(root, "add", "child", ".gitmodules")
      git(root, "commit", "-q", "-m", "move child only")
      expect(git(root, "rev-parse", "HEAD:child")).not.toBe(git(root, "rev-parse", `${rootBefore}:child`))
      expect(git(child, "rev-parse", "HEAD:leaf")).toBe(leafPin)

      // The leaf's main diverged from its pin: a sibling of the pin, not in its history.
      const elsewhere = join(fixture, "leaf-elsewhere")
      git(fixture, "clone", "-q", remotes.leaf, elsewhere)
      git(elsewhere, "checkout", "-q", "-b", "sibling", leafFirst)
      const diverged = advanceRepository(elsewhere, "leaf.txt", "sibling\n")
      git(elsewhere, "push", "-q", "--force", "origin", `${diverged}:refs/heads/main`)

      const tree = git(root, "rev-parse", "HEAD^{tree}")
      const encoded = await capturePushIntent(
        createLocalGitProcess(),
        root,
        rootBefore,
        tree,
        new Map(),
        30_000,
        route === "capture prepared parent"
          ? new Map([["child", git(child, "rev-parse", "--path-format=absolute", "--git-common-dir")]])
          : undefined,
      )

      const intent = decodePushIntent(encoded ?? "")
      expect(intent.children.find((row) => row.path === "child/leaf")).toEqual({
        path: "child/leaf",
        remote: hosted("leaf"),
        pin: leafPin,
      })
      expect(intent.children.find((row) => row.path === "child")?.publication).toBeDefined()
      if (route === "capture prepared parent") {
        const parentStore = git(child, "rev-parse", "--path-format=absolute", "--git-common-dir")
        const leafStore = git(leaf, "rev-parse", "--path-format=absolute", "--git-common-dir")
        renameSync(leafStore, `${leafStore}-held`)
        try {
          await expect(
            capturePushIntent(
              createLocalGitProcess(),
              root,
              rootBefore,
              tree,
              new Map(),
              30_000,
              new Map([["child", parentStore]]),
            ),
          ).rejects.toMatchObject({
            resultDetail: {
              code: "nested-store-missing",
              paths: ["child/leaf"],
              remedy: expect.stringContaining(parentStore),
            },
          })
        } finally {
          renameSync(`${leafStore}-held`, leafStore)
        }
      }
      if (route === "publish frozen parent") {
        const merge = git(
          root,
          "commit-tree",
          tree,
          "-p",
          rootBefore,
          "-p",
          "HEAD",
          "-m",
          `checked nested merge\n\n${PUSH_INTENT_TRAILER}: ${encoded}`,
        )
        const result = await superPush({
          repo: root,
          remote: "origin",
          refspecs: [`${merge}:refs/heads/main`],
          recurseSubmodules: "only",
        })
        expect(result).toMatchObject({ state: "updated", partial: false })
        expect(git(remotes.child, "rev-parse", "refs/heads/main")).toBe(git(child, "rev-parse", "HEAD"))
        expect(git(remotes.leaf, "rev-parse", "refs/heads/main")).toBe(diverged)
        expect(git(remotes.root, "rev-parse", "refs/heads/main")).toBe(rootBefore)
      }
    },
  )
})

/**
 * @failure A leased push reads its destination again under the lock and again after a clean push, although its lease
 * and its porcelain row already answer: two SSH round trips per pushed component in every yrd submit (28867). Or the
 * shortcut misreports: a moved destination is not named `destination-changed`, or a clean push classifies differently
 * from what reading the remote would have said.
 * @level l3
 * @consumer yrd submit's retention-ref publication (publishMovedGitlinks reads `destination-changed` per ref) and every
 * git super push; @cto ruling 0d28de34 on 28867. Yrd pins these remote reads too, in vendor/yrd's
 * packages/yrd-queue-core/tests/exact-remote-reads.test.ts ("submit publishes, then retains, a moved gitlink…"): a
 * change to them re-pins that test in the same root submit.
 * @testonly none
 */
describe("a leased push trusts its lease and its porcelain rows (28867)", () => {
  type Calls = { observes: number; observesAfterPush: number; pushes: number }

  /** Count remote destination reads and pushes; `stripRows` hides the push's porcelain rows (the push still ran). */
  function counting(stripRows = false): Readonly<{ git: GitProcess; calls: Calls }> {
    const local = createLocalGitProcess()
    const calls: Calls = { observes: 0, observesAfterPush: 0, pushes: 0 }
    return {
      calls,
      git: {
        async run(request) {
          if (request.args[0] === "fetch" && request.args.includes("--dry-run")) {
            calls.observes++
            if (calls.pushes > 0) calls.observesAfterPush++
          }
          const result = await local.run(request)
          if (request.args[0] !== "push") return result
          calls.pushes++
          return stripRows ? { ...result, stdout: "" } : result
        },
      },
    }
  }

  test("one leased ref costs one read and one push", async () => {
    const { repository, remote, source } = pushFixture("leased-one")
    const counted = counting()

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "missing" })],
      git: counted.git,
    })

    expect(result).toMatchObject({ state: "updated", partial: false })
    expect(counted.calls).toEqual({ observes: 1, observesAfterPush: 0, pushes: 1 })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(source)
  })

  test("a lease the remote refuses names the moved destination on its ref", async () => {
    const { repository, remote, source: before } = pushFixture("leased-race")
    git(repository, "push", "-q", remote, `${before}:refs/heads/main`)
    const source = advanceRepository(repository, "README.md", "source\n")
    git(repository, "checkout", "-q", "-b", "race", before)
    const other = advanceRepository(repository, "README.md", "other\n")
    git(repository, "push", "-q", remote, `${other}:refs/heads/race`)
    git(repository, "checkout", "-q", "main")
    const racing: Exclusive = {
      async run(operation) {
        git(remote, "update-ref", "refs/heads/main", other)
        return operation()
      },
    }
    const counted = counting()

    const result = await pushRefUpdates({
      root: repository,
      updates: [update(repository, remote, source, { state: "oid", oid: before })],
      exclusive: racing,
      git: counted.git,
    })

    expect(result).toMatchObject({ state: "failed", partial: false })
    expect(result.repositories[0]?.refs[0]).toMatchObject({
      destination: "refs/heads/main",
      state: "failed",
      detail: { code: "destination-changed" },
    })
    // The plan's read, the refused push, and one read naming what the remote now holds; no recheck under the lock.
    expect(counted.calls).toEqual({ observes: 2, observesAfterPush: 1, pushes: 1 })
    expect(git(remote, "rev-parse", "refs/heads/main")).toBe(other)
  })

  test.each([
    { atomic: false, observes: 4 },
    { atomic: true, observes: 2 },
  ])(
    "a group of two leased refs rechecks under the lock unless atomic (atomic $atomic)",
    async ({ atomic, observes }) => {
      const { repository, remote, source } = pushFixture(`leased-two-${atomic}`)
      const counted = counting()

      const result = await pushRefUpdates({
        root: repository,
        updates: [
          update(repository, remote, source, { state: "missing" }),
          { repository, remote, source, destination: "refs/heads/second", expectedDestination: { state: "missing" } },
        ],
        atomic,
        git: counted.git,
      })

      expect(result).toMatchObject({ state: "updated", partial: false })
      expect(counted.calls).toEqual({ observes, observesAfterPush: 0, pushes: 1 })
    },
  )

  type Fixture = ReturnType<typeof pushFixture>
  type Scenario = Readonly<{
    name: string
    atomic?: boolean
    prepare(fixture: Fixture): Readonly<{ updates: RefUpdate[]; exclusive?: Exclusive }>
  }>
  const scenarios: readonly Scenario[] = [
    {
      name: "new ref (*)",
      prepare: ({ repository, remote, source }) => ({
        updates: [update(repository, remote, source, { state: "missing" })],
      }),
    },
    {
      name: "fast-forward ( )",
      prepare: ({ repository, remote, source }) => {
        git(repository, "push", "-q", remote, `${source}:refs/heads/main`)
        const wanted = advanceRepository(repository, "README.md", "wanted\n")
        return { updates: [update(repository, remote, wanted, { state: "oid", oid: source })] }
      },
    },
    {
      name: "forced (+)",
      prepare: ({ repository, remote, source }) => {
        git(repository, "checkout", "-q", "-b", "side", source)
        const competing = advanceRepository(repository, "README.md", "competing\n")
        git(repository, "push", "-q", remote, `${competing}:refs/heads/main`)
        git(repository, "checkout", "-q", "main")
        const wanted = advanceRepository(repository, "README.md", "wanted\n")
        return {
          updates: [
            {
              ...update(repository, remote, wanted, { state: "oid", oid: competing }),
              allowNonFastForward: true,
            },
          ],
        }
      },
    },
    {
      name: "deleted (-)",
      prepare: ({ repository, remote, source }) => {
        git(repository, "push", "-q", remote, `${source}:refs/heads/gone`)
        return {
          updates: [
            {
              repository,
              remote,
              source: "",
              destination: "refs/heads/gone",
              expectedDestination: { state: "oid", oid: source },
            },
          ],
        }
      },
    },
    {
      name: "a concurrent identical push (=)",
      prepare: ({ repository, remote, source }) => ({
        updates: [update(repository, remote, source, { state: "missing" })],
        exclusive: {
          async run(operation) {
            git(repository, "push", "-q", remote, `${source}:refs/heads/main`)
            return operation()
          },
        },
      }),
    },
    {
      name: "an identical member of an atomic group (= and *)",
      atomic: true,
      prepare: ({ repository, remote, source }) => {
        git(repository, "push", "-q", remote, `${source}:refs/heads/main`)
        return {
          updates: [
            update(repository, remote, source, { state: "oid", oid: source }),
            { repository, remote, source, destination: "refs/heads/second", expectedDestination: { state: "missing" } },
          ],
        }
      },
    },
  ]

  test.each(scenarios)(
    "a clean push's porcelain rows classify as reading the remote would: $name",
    async (scenario) => {
      const verdicts = []
      for (const stripRows of [false, true]) {
        const fixture = pushFixture(`porcelain-${scenarios.indexOf(scenario)}-${String(stripRows)}`)
        const { updates, exclusive } = scenario.prepare(fixture)
        const counted = counting(stripRows)
        const result = await pushRefUpdates({
          root: fixture.repository,
          updates,
          ...(scenario.atomic === undefined ? {} : { atomic: scenario.atomic }),
          ...(exclusive === undefined ? {} : { exclusive }),
          git: counted.git,
        })
        // The rows decide without a read; with the rows hidden the old path reads every destination after the push.
        expect(counted.calls.pushes).toBe(1)
        expect(counted.calls.observesAfterPush).toBe(stripRows ? updates.length : 0)
        verdicts.push({
          state: result.state,
          refs: result.repositories.flatMap((repository) =>
            repository.refs.map((ref) => ({ destination: ref.destination, state: ref.state })),
          ),
        })
      }
      expect(verdicts[0]).toEqual(verdicts[1])
      expect(verdicts[0]?.state).not.toBe("unknown")
    },
  )
})
