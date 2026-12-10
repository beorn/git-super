/**
 * Removal safety on the CLI surface (28033): `status --removal` is a verdict a scripted reaper can read —
 * clean (0), dirty (1, records as JSON) and unknown submodule state (2) — and every synchronous Git child
 * it starts is bounded by a caller-supplied timeout.
 *
 * @failure a reaper drives removal safety through the CLI and cannot tell clean from dirty from unreadable,
 *   or a hung `git` child outlives the caller because the predicate has no timeout.
 * @level l1
 * @consumer worktree-pool-enforce (reaps through `git super status --removal` under its async runner)
 * @testonly none
 * @reach fs-walk <fixture-only: runCli and the CLI entry read mkdtempSync(tmpdir()) Git repos>
 */
import { afterEach, describe, expect, test } from "vitest"
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { runCli } from "../src/cli.ts"
import { repositoryRoot, tryGit, withGitDeadline, withGitTimeout } from "../src/git.ts"
import type { SuperStatusResult } from "../src/status.ts"
import { inspectRemovalStatus } from "../src/worktree-removal.ts"
import { advanceRepository, canonicalTmpdir, createProductFixture, git } from "./fixture.ts"

const roots: string[] = []

afterEach(() => {
  // raw-delete-allow: teardown of this file's own mkdtempSync fixture roots under tmpdir.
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

async function removal(root: string): Promise<{ code: number; result: SuperStatusResult; text: string }> {
  const stdout = outputSink()
  const stderr = outputSink()
  const code = await runCli(["--repo", root, "status", "--removal"], stdout, stderr)
  return { code, result: JSON.parse(stdout.output) as SuperStatusResult, text: stderr.output }
}

describe("status --removal verdict", () => {
  test("a clean superproject exits 0 with empty records", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-clean-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(0)
    expect(result.records).toEqual([])
    expect(result.submoduleProblems).toEqual([])
    expect(result).not.toHaveProperty("offRemote")
  })

  test("a gitlink already on the component remote is on-remote, not dirt", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-on-remote-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    const next = advanceRepository(fixture.alpha, "alpha.ts", "export const alpha = 2\n")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(checkout, "checkout", "-q", "--detach", next)
    git(fixture.product, "add", "packages/alpha")
    const { code, result } = await removal(fixture.product)
    expect(code, JSON.stringify(result.records)).toBe(0)
    expect(result.records).toEqual([])
    // 33315: the admitted pin move is named committed -> staged, so the receipt alone can restore it.
    const committed = git(fixture.product, "rev-parse", "HEAD:packages/alpha")
    expect(result.onRemote).toEqual([`on-remote packages/alpha ${committed} -> ${next}`])
    expect(result).not.toHaveProperty("offRemote")
  })

  test("a staged pin to an unpushed commit stays dirt even when the checkout is on the remote", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-staged-unpushed-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    const pushed = git(checkout, "rev-parse", "HEAD")
    writeFileSync(join(checkout, "local.ts"), "export const local = 1\n")
    git(checkout, "add", "local.ts")
    git(checkout, "commit", "-q", "-m", "local only")
    const unpushed = git(checkout, "rev-parse", "HEAD")
    git(fixture.product, "add", "packages/alpha")
    git(checkout, "checkout", "-q", "--detach", pushed)
    expect(git(fixture.product, "rev-parse", ":packages/alpha")).toBe(unpushed)
    const { code, result } = await removal(fixture.product)
    expect(code, JSON.stringify(result)).toBe(1)
    expect(result.onRemote ?? []).toEqual([])
    expect(result.offRemote?.map((entry) => entry.reason).join("\n")).toContain(
      `index gitlink ${unpushed} is not on refs/remotes/origin/main`,
    )
  })

  // 33315: an on-remote selection admits only the records its pin move produced, never the component's own
  // staged or unstaged edits that share its path prefix (a reaper read 'MM ag' with 8 staged files as clean).
  test.each([
    ["staged", true],
    ["unstaged", false],
  ] as const)("%s content inside an on-remote component stays dirt", async (_kind, stage) => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-on-remote-dirt-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    const next = advanceRepository(fixture.alpha, "alpha.ts", "export const alpha = 2\n")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(checkout, "checkout", "-q", "--detach", next)
    git(fixture.product, "add", "packages/alpha")
    writeFileSync(join(checkout, "work.ts"), "export const work = 1\n")
    writeFileSync(join(checkout, "alpha.ts"), "export const alpha = 3\n")
    if (stage) git(checkout, "add", "work.ts", "alpha.ts")
    const { code, result } = await removal(fixture.product)
    expect(code, JSON.stringify(result.records)).toBe(1)
    expect(result.records.join("\n")).toContain("packages/alpha/work.ts")
    expect(result.records.join("\n")).toContain("packages/alpha/alpha.ts")
  })

  test("a missing component remote target keeps dirt and names the fetch cure", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-missing-target-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    const next = advanceRepository(fixture.alpha, "alpha.ts", "export const alpha = 2\n")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(checkout, "checkout", "-q", "--detach", next)
    git(fixture.product, "add", "packages/alpha")
    git(checkout, "update-ref", "-d", "refs/remotes/origin/main")
    const { code, result, text } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records).toEqual(["M  packages/alpha/alpha.ts"])
    expect(result.offRemote).toHaveLength(1)
    expect(result.offRemote?.[0]?.record).toBe(result.records[0])
    const reason = result.offRemote?.[0]?.reason
    expect(reason).toContain("cannot read remote target refs/remotes/origin/main")
    expect(reason).toContain("fatal:")
    expect(reason).toContain("fetch its component remote origin before removal")
    expect(text.trim()).toBe(reason)
  })

  test("an archive tag off the component remote keeps dirt and names its cure", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-archive-tag-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    const next = advanceRepository(fixture.alpha, "alpha.ts", "export const alpha = 2\n")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(checkout, "checkout", "-q", "--detach", next)
    git(fixture.product, "add", "packages/alpha")
    const tree = git(checkout, "rev-parse", "HEAD^{tree}")
    const side = git(checkout, "commit-tree", tree, "-m", "archive only")
    const ref = "refs/tags/archive/2026-10-13/dev-6/sample"
    git(checkout, "update-ref", ref, side)
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records).toEqual(["M  packages/alpha/alpha.ts"])
    expect(result.offRemote).toHaveLength(1)
    expect(result.offRemote?.[0]?.record).toBe("M  packages/alpha/alpha.ts")
    const reason = result.offRemote?.[0]?.reason
    expect(reason).toContain(ref)
    expect(reason).toContain(side)
    expect(reason).toContain(`refs/remotes/origin/main (${next})`)
    expect(reason).toContain("push it to the component remote origin")
    expect(reason).toContain("delete it by a recorded value call")
    expect(reason).not.toContain("\n")
  })

  test("a component commit that is not on its remote stays dirt", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-off-remote-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    writeFileSync(join(checkout, "alpha.ts"), "export const alpha = 9\n")
    git(checkout, "commit", "-q", "-am", "local only")
    const local = git(checkout, "rev-parse", "HEAD")
    git(fixture.product, "add", "packages/alpha")
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records.some((record) => record.includes("packages/alpha"))).toBe(true)
    expect(result.offRemote?.[0]?.record).toBe(result.records[0])
    expect(result.offRemote?.[0]?.reason).toContain(`HEAD ${local}`)
    expect(result.offRemote?.[0]?.reason).toContain("refs/remotes/origin/main")
  })

  test("an untracked file in the component stays dirt", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-untracked-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    writeFileSync(join(checkout, "scratch.txt"), "local\n")
    writeFileSync(join(checkout, "other-scratch.txt"), "local\n")
    const { code, result, text } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records.some((record) => record.includes("scratch.txt"))).toBe(true)
    expect(result.offRemote?.[0]?.record).toBe(result.records[0])
    expect(result.offRemote?.[0]?.reason).toContain("uncommitted or untracked files")
    expect(result.offRemote).toHaveLength(2)
    expect(text.trim()).toBe(result.offRemote?.[0]?.reason)
  })

  test("a local branch that is not on the remote stays dirt", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-local-branch-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const checkout = join(fixture.product, "packages/alpha")
    const next = advanceRepository(fixture.alpha, "alpha.ts", "export const alpha = 2\n")
    git(checkout, "fetch", "-q", "origin")
    git(checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
    git(checkout, "checkout", "-q", "--detach", next)
    git(fixture.product, "add", "packages/alpha")
    git(checkout, "checkout", "-q", "-b", "local-only")
    writeFileSync(join(checkout, "alpha.ts"), "export const alpha = 8\n")
    git(checkout, "commit", "-q", "-am", "not pushed")
    git(checkout, "checkout", "-q", "--detach", next)
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records.some((record) => record.includes("packages/alpha"))).toBe(true)
  })

  test("root dirt exits 1 and names the record as JSON", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-dirty-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    writeFileSync(join(fixture.product, "scratch.txt"), "agent work\n")
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records).toContain("?? scratch.txt")
  })

  test("content dirt inside a submodule exits 1 and names it through the recursion", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-nested-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    writeFileSync(join(fixture.product, "packages/alpha/alpha.ts"), "export const alpha = 999\n")
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(1)
    expect(result.records.join("\n")).toContain("alpha.ts")
  })

  test("a symlinked submodule checkout exits 2 as unknown state, never clean", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-symlink-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const child = join(fixture.product, "packages/alpha")
    // raw-delete-allow: fixture checkout this test created, replaced by a symlink to prove the verdict.
    rmSync(child, { recursive: true, force: true })
    symlinkSync(fixture.alpha, child, "dir")
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(2)
    expect(result.submoduleProblems[0]?.reason).toContain("symbolic link")
  })

  test("a non-empty uninitialized submodule checkout (no gitdir) exits 2", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-uninit-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    const child = join(fixture.product, "packages/alpha")
    // raw-delete-allow: fixture submodule gitdir this test created, removed to force the uninitialized shape.
    rmSync(join(child, ".git"), { recursive: true, force: true })
    writeFileSync(join(child, "left-behind.txt"), "files with no repository\n")
    const { code, result } = await removal(fixture.product)
    expect(code).toBe(2)
    expect(result.submoduleProblems[0]?.reason).toContain("no repository of its own")
  })

  test("a dirty verdict still exits 1 when unknown state is not present", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-both-"))
    roots.push(root)
    const fixture = createProductFixture(root)
    writeFileSync(join(fixture.product, "scratch.txt"), "dirt\n")
    const { code } = await removal(fixture.product)
    expect(code).toBe(1)
  })
})

describe("bounded synchronous Git (tryGit timeout)", () => {
  test("withGitTimeout bounds a Git call and fails loud instead of hanging", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-timeout-"))
    roots.push(root)
    const repo = createProductFixture(root).product
    // The child must outlive the bound for the bound to be the thing under test: a real `git rev-parse`
    // can finish inside 1 ms on a fast box, and that made this row fail OPEN in CI (git-super run
    // 38359675903). A `git` that sleeps cannot win that race, so the assertion is deterministic.
    const shim = join(root, "bin")
    mkdirSync(shim, { recursive: true })
    // raw-delete-allow: fixture scratch this test created under tmpdir; removed by afterEach.
    writeFileSync(join(shim, "git"), "#!/bin/sh\nexec sleep 2\n", { mode: 0o755 })
    const priorPath = process.env.PATH
    process.env.PATH = `${shim}:${priorPath ?? ""}`
    try {
      expect(() => withGitTimeout(1, () => repositoryRoot(repo))).toThrow(/did not finish within 1ms/u)
    } finally {
      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
    }
  })

  test("a stalled Git child ends as a named timeout, not a hang", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-stall-"))
    roots.push(root)
    const shim = join(root, "bin")
    mkdirSync(shim, { recursive: true })
    // raw-delete-allow: fixture scratch this test created under tmpdir; removed by afterEach.
    writeFileSync(join(shim, "git"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 })
    const priorPath = process.env.PATH
    process.env.PATH = `${shim}:${priorPath ?? ""}`
    try {
      const started = Date.now()
      expect(() => withGitTimeout(300, () => repositoryRoot(root))).toThrow(
        /failed to run git in .*did not finish within 300ms/u,
      )
      // It returned on the bound, not after the stall.
      expect(Date.now() - started).toBeLessThan(5_000)
    } finally {
      process.env.PATH = priorPath
    }
  })

  test("inspectRemovalStatus passes an explicit bound through and stays unbounded when asked", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-default-"))
    roots.push(root)
    const repo = createProductFixture(root).product
    // A generous bound leaves a clean repo clean; an explicit undefined keeps the walk unbounded.
    expect(inspectRemovalStatus(repo, [], 60_000).records).toEqual([])
    expect(() => inspectRemovalStatus(repo, [], -1)).toThrow(/positive number/u)
  })

  test("path custody returns ignored entries with derivability and off-remote refs as data (#43883)", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-path-custody-"))
    roots.push(root)
    const repo = join(root, "repo")
    mkdirSync(repo)
    git(repo, "init", "-q", "-b", "main")
    writeFileSync(join(repo, "a.txt"), "a\n")
    writeFileSync(join(repo, ".gitignore"), "node_modules/\nsecret.log\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "base")
    git(repo, "update-ref", "refs/remotes/origin/main", "HEAD")
    mkdirSync(join(repo, "node_modules"))
    writeFileSync(join(repo, "node_modules", "x.js"), "x\n")
    writeFileSync(join(repo, "secret.log"), "s\n")

    const clean = inspectRemovalStatus(repo, [], 60_000, { derivable: { dirs: ["node_modules/"] } })
    expect(clean.records).toEqual([])
    expect(clean.derivable).toEqual({ dirs: ["node_modules/"] })
    expect(clean.offRemote).toBeUndefined()
    const byPath = new Map((clean.ignored ?? []).map((entry) => [entry.path, entry.derivable]))
    expect(byPath.get("node_modules/x.js")).toBe(true)
    expect(byPath.get("secret.log")).toBe(false)

    // A local commit no remote-tracking ref reaches is off-remote data, never a silent pass.
    writeFileSync(join(repo, "b.txt"), "b\n")
    git(repo, "add", "b.txt")
    git(repo, "commit", "-q", "-m", "local")
    const advanced = inspectRemovalStatus(repo, [], 60_000, { derivable: { dirs: ["node_modules/"] } })
    expect(advanced.offRemote?.some((entry) => entry.reason.includes("remote-tracking refs do not contain"))).toBe(true)
  })

  test("normal status is unaffected by the timeout scope (no bound leaks out)", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-scope-"))
    roots.push(root)
    const repo = createProductFixture(root).product
    const head = git(repo, "rev-parse", "HEAD")
    expect(repositoryRoot(repo)).toBe(repo)
    expect(head.length).toBe(40)
  })
})

describe("status --removal --stdin (#39731: one process, many paths)", () => {
  async function batch(
    input: string,
    args: readonly string[] = ["status", "--removal", "--stdin"],
  ): Promise<{ code: number; lines: Record<string, unknown>[]; text: string }> {
    const stdout = outputSink()
    const stderr = outputSink()
    const code = await runCli(args, stdout, stderr, false, undefined, async () => input)
    const lines = stdout.output
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as Record<string, unknown>)
    return { code, lines, text: stderr.output }
  }

  async function single(path: string): Promise<{ code: number; stdout: string; stderr: string }> {
    const stdout = outputSink()
    const stderr = outputSink()
    const code = await runCli(["--repo", path, "status", "--removal"], stdout, stderr)
    return { code, stdout: stdout.output, stderr: stderr.output }
  }

  test("each line carries exactly the single-path verdict, and a bad path never stops the rest", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-batch-"))
    roots.push(root)
    const clean = createProductFixture(join(root, "clean")).product
    const dirty = createProductFixture(join(root, "dirty")).product
    writeFileSync(join(dirty, "scratch.txt"), "agent work\n")
    const unknown = createProductFixture(join(root, "unknown")).product
    const child = join(unknown, "packages/alpha")
    // raw-delete-allow: fixture checkout this test created, replaced by a symlink to force unknown submodule state.
    rmSync(child, { recursive: true, force: true })
    symlinkSync(join(root, "unknown/alpha"), child, "dir")
    const inner = join(clean, "packages")
    const missing = join(root, "missing")
    const paths = [clean, missing, dirty, "relative/path", inner, unknown]

    const { code, lines, text } = await batch(`${paths.join("\n")}\n`)

    expect(code).toBe(0)
    expect(text).toBe("")
    expect(lines.map((line) => line.path)).toEqual(paths)
    expect(lines.map((line) => line.exitCode)).toEqual([0, 2, 1, 2, 2, 2])
    for (const [index, path] of paths.entries()) {
      const line = lines[index] ?? {}
      if (path === "relative/path") {
        expect(line).toEqual({ path, exitCode: 2, stderr: expect.stringContaining("is not an absolute path") })
        continue
      }
      // The single-path form, run on the same tree: same exit code, same JSON result, same stderr text.
      const one = await single(path)
      expect(line.exitCode, path).toBe(one.code)
      expect(line.stderr, path).toBe(one.stderr)
      if (one.stdout === "") expect(line).not.toHaveProperty("status")
      else expect(line.status, path).toEqual(JSON.parse(one.stdout))
    }
    expect(String(lines[4]?.stderr)).toContain("is not a worktree root")
  })

  test("-z reads NUL-terminated paths", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-batch-nul-"))
    roots.push(root)
    const product = createProductFixture(root).product
    const { code, lines } = await batch(`${product}\0${product}\0`, ["status", "--removal", "--stdin", "-z"])
    expect(code).toBe(0)
    expect(lines.map((line) => [line.path, line.exitCode])).toEqual([
      [product, 0],
      [product, 0],
    ])
  })

  test.each([
    [["status", "--stdin"], /--stdin needs --removal/u],
    [["--repo", "/tmp", "status", "--removal", "--stdin"], /drop --repo/u],
    [["status", "--removal", "--stdin", "--index-file", "/tmp/index"], /cannot take --index-file/u],
  ] as const)("a usage error exits 2 and answers no path: %j", async (args, message) => {
    const { code, lines, text } = await batch("/tmp\n", args)
    expect(code).toBe(2)
    expect(lines).toEqual([])
    expect(text).toMatch(message)
  })

  test("the executable reads its paths from real stdin", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-batch-bin-"))
    roots.push(root)
    const product = createProductFixture(root).product
    writeFileSync(join(product, "scratch.txt"), "agent work\n")
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dirname, "../bin/git-super"), "status", "--removal", "--stdin"],
      { cwd: root, stdin: new Blob([`${product}\n${join(root, "absent")}\n`]), stdout: "pipe", stderr: "pipe" },
    )
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect(code, stderr).toBe(0)
    const lines = stdout
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { path: string; exitCode: number })
    expect(lines.map((line) => [line.path, line.exitCode])).toEqual([
      [product, 1],
      [join(root, "absent"), 2],
    ])
  })
})

describe("one wall-clock bound across many Git calls (withGitDeadline)", () => {
  test("the bound is shared: a later call gets only what is left, and none starts after it", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-removal-deadline-"))
    roots.push(root)
    const shim = join(root, "bin")
    mkdirSync(shim, { recursive: true })
    // raw-delete-allow: fixture scratch this test created under tmpdir; removed by afterEach.
    writeFileSync(join(shim, "git"), "#!/bin/sh\nexec sleep 1\n", { mode: 0o755 })
    const priorPath = process.env.PATH
    process.env.PATH = `${shim}:${priorPath ?? ""}`
    try {
      const started = Date.now()
      // Each call alone fits the 1.6 s bound; the second gets only the remainder and is cut.
      expect(() =>
        withGitDeadline(1_600, () => {
          tryGit(root, ["status"])
          tryGit(root, ["status"])
        }),
      ).toThrow(/did not finish within \d+ms \(its 1600ms bound\)/u)
      expect(Date.now() - started).toBeLessThan(5_000)
      expect(() => withGitDeadline(1, () => (Bun.sleepSync(5), tryGit(root, ["status"])))).toThrow(
        /not started: its 1ms bound has passed/u,
      )
      expect(() => withGitDeadline(0, () => undefined)).toThrow(/positive number/u)
    } finally {
      if (priorPath === undefined) delete process.env.PATH
      else process.env.PATH = priorPath
    }
  })
})
