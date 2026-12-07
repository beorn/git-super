/**
 * @failure A worktree is created without its submodules, or left half-materialized after a failed pin.
 * @level l1
 * @consumer Yrd worktree provisioning
 * @reach fs-walk <fixture-only: lists the temp fixture worktree's excluded submodule directory (27147)>
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it, type TestContext } from "vitest"
import { runCli } from "../src/cli.ts"
import { acquireExclusive } from "../src/exclusive.ts"
import { acquireRemovalWriterLeases, retainedManifestOf, type WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { shellQuote } from "../src/shell-command.ts"
import { createLocalGitWorktreeStore } from "../src/worktree.ts"
import { tryAcquireFlock } from "@bearly/flock"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Git Super Test",
  GIT_AUTHOR_EMAIL: "git-super@example.test",
  GIT_COMMITTER_NAME: "Git Super Test",
  GIT_COMMITTER_EMAIL: "git-super@example.test",
  GIT_TERMINAL_PROMPT: "0",
}

function git(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: environment })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed in ${repo}`)
  return result.stdout.trim()
}

function outputSink(): { output: string; write(value: string): void } {
  return {
    output: "",
    write(value) {
      this.output += value
    },
  }
}

function initRepository(root: string, file: string, content: string): string {
  mkdirSync(root, { recursive: true })
  git(root, ["init", "-q", "-b", "main"])
  writeFileSync(join(root, file), content)
  git(root, ["add", file])
  git(root, ["commit", "-q", "-m", `add ${file}`])
  return git(root, ["rev-parse", "HEAD"])
}

describe("existing-only removal writer leases", () => {
  // #31146: certified retained metadata must not gain lock files or new bodies.
  // These use native flock and real Git metadata, never a FlockIo lifecycle fake.
  it("does not accept an existing writer path as an external Git owner's identity", () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-existing-lease-owner-"))
    roots.push(root)
    initRepository(root, "keep", "retained")
    const gitDir = join(root, ".git")
    const owner = join(root, "not-a-git-directory")
    const own = tryAcquireFlock(join(gitDir, "yrd-worktree-mutations", "writer.lock"))
    own?.release()
    const misleading = tryAcquireFlock(join(owner, "yrd-worktree-mutations", "writer.lock"))
    misleading?.release()
    expect(() => {
      const leases = acquireRemovalWriterLeases(gitDir, undefined, { existingOnly: true, additionalGitDirs: [owner] })
      leases.release()
    }).toThrow(/external writer lease owner is not a Git directory/)
  })

  it.each(["file", "parent"])("preserves an absent lease %s as a typed missing-path error", (missing) => {
    const root = mkdtempSync(join(tmpdir(), "git-super-existing-lease-"))
    roots.push(root)
    initRepository(root, "keep", "retained")
    const gitDir = join(root, ".git")
    const parent = join(gitDir, "yrd-worktree-mutations")
    const path = join(parent, "writer.lock")
    if (missing === "file") mkdirSync(parent)
    expect(() => {
      const leases = acquireRemovalWriterLeases(gitDir, undefined, { existingOnly: true })
      leases.release()
    }).toThrowError(expect.objectContaining({ code: "ENOENT", path }))
    expect(() => lstatSync(path)).toThrowError(expect.objectContaining({ code: "ENOENT" }))
    expect(existsSync(parent)).toBe(missing === "file")
  })

  it.each(["Git directory", "retained collection"])(
    "holds native leases in a %s without changing bytes or inode",
    (shape) => {
      const root = mkdtempSync(join(tmpdir(), "git-super-existing-lease-"))
      roots.push(root)
      initRepository(root, "keep", "retained")
      const gitDir = shape === "Git directory" ? join(root, ".git") : join(root, "modules")
      const owner = shape === "Git directory" ? gitDir : join(gitDir, "nested")
      if (shape === "retained collection") {
        mkdirSync(gitDir)
        renameSync(join(root, ".git"), owner)
      }
      const path = join(owner, "yrd-worktree-mutations", "writer.lock")
      const original = tryAcquireFlock(path, { body: "retained owner\n" })
      expect(original).not.toBeNull()
      original?.release()
      const before = lstatSync(path)
      const leases = acquireRemovalWriterLeases(gitDir, undefined, { existingOnly: true })
      try {
        expect(leases.created).toEqual([])
        expect(leases.proof).toContainEqual({ path, body: "retained owner\n", lease: "free" })
        expect(tryAcquireFlock(path, { create: false, noFollow: true })).toBeNull()
        expect(readFileSync(path, "utf8")).toBe("retained owner\n")
        expect(lstatSync(path).ino).toBe(before.ino)
        expect(lstatSync(path).dev).toBe(before.dev)
        if (shape === "retained collection") expect(existsSync(join(gitDir, "yrd-worktree-mutations"))).toBe(false)
      } finally {
        leases.release()
      }
      using successor = tryAcquireFlock(path, { create: false, noFollow: true })
      expect(successor?.held).toBe(true)
    },
  )
})

type SuperFixture = Readonly<{ dependency: string; product: string; pin: string; product_head: string }>

/** One superproject with one submodule, pinned at the dependency's only commit. */
function createSuperproject(fixtureRoot: string): SuperFixture {
  const dependency = join(fixtureRoot, "dependency")
  const product = join(fixtureRoot, "product")
  const pin = initRepository(dependency, "dep.ts", "export const dep = 1\n")
  mkdirSync(product, { recursive: true })
  git(product, ["init", "-q", "-b", "main"])
  git(product, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep"])
  git(product, ["commit", "-q", "-m", "add vendor/dep"])
  return { dependency, product, pin, product_head: git(product, ["rev-parse", "HEAD"]) }
}

/**
 * Move the gitlink to an exact commit with plumbing alone, and nothing else.
 *
 * The plumbing is the point: `git submodule update` would fetch the commit into
 * the superproject's store as a side effect, and the reference would then
 * already hold the pin the test needs it to lack. `update-index --cacheinfo`
 * into a scratch index followed by `commit-tree` moves the gitlink without any
 * repository ever asking for the object, and leaves the product's own index and
 * branches untouched.
 */
function pinByPlumbing(fixture: SuperFixture, fixtureRoot: string, pin: string): string {
  const index = join(fixtureRoot, "scratch-index")
  const plumbing = (args: readonly string[]): string => {
    const result = spawnSync("git", ["-C", fixture.product, ...args], {
      encoding: "utf8",
      env: { ...environment, GIT_INDEX_FILE: index },
    })
    if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed`)
    return result.stdout.trim()
  }
  plumbing(["read-tree", "HEAD"])
  plumbing(["update-index", "--add", "--cacheinfo", `160000,${pin},vendor/dep`])
  const tree = plumbing(["write-tree"])
  return plumbing(["commit-tree", tree, "-p", fixture.product_head, "-m", "pin the unfetched dep"])
}

/** Advance the dependency in its OWN clone, publish it there, and pin it here. */
function publishUnfetchedPin(fixture: SuperFixture, fixtureRoot: string): Readonly<{ pin: string; commit: string }> {
  const clone = join(fixtureRoot, "dependency-clone")
  const cloned = spawnSync("git", ["clone", "-q", fixture.dependency, clone], { encoding: "utf8", env: environment })
  if (cloned.status !== 0) throw new Error(cloned.stderr || "could not clone the dependency")
  writeFileSync(join(clone, "dep.ts"), "export const dep = 2\n")
  git(clone, ["add", "dep.ts"])
  git(clone, ["commit", "-q", "-m", "advance dep"])
  const pin = git(clone, ["rev-parse", "HEAD"])
  git(clone, ["push", "-q", "origin", "HEAD:refs/heads/feature"])
  return { pin, commit: pinByPlumbing(fixture, fixtureRoot, pin) }
}

function referenceStoreHas(fixture: SuperFixture, pin: string): boolean {
  const result = spawnSync("git", ["-C", join(fixture.product, "vendor/dep"), "cat-file", "-e", `${pin}^{commit}`], {
    encoding: "utf8",
    env: environment,
  })
  return result.status === 0
}

describe("git super worktree add", () => {
  it.each([
    "outside",
    "through a symlink",
    "from a detached scratch",
    "without a primary checkout",
    "with a redirected primary store",
  ])("refuses a private component add %s (#40874)", async (scenario) => {
    const root = mkdtempSync(join(tmpdir(), "git-super-private-component-add-"))
    roots.push(root)
    const { product, pin, product_head } = createSuperproject(root)
    const author = join(root, "author")
    git(product, ["worktree", "add", "-q", "--detach", author, product_head])
    git(author, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
    const component = join(author, "vendor/dep")
    const source = scenario === "from a detached scratch" ? join(root, "private-source") : component
    if (source !== component) git(component, ["worktree", "add", "-q", "--detach", source, pin])
    if (scenario === "through a symlink") symlinkSync(root, join(author, "outside"))
    const path =
      scenario === "through a symlink" ? join(author, "outside", "scratch") : join(root, "scratch with spaces")
    const primaryAbsent = scenario === "without a primary checkout"
    if (primaryAbsent) git(product, ["submodule", "deinit", "--", "vendor/dep"])
    const redirected = scenario === "with a redirected primary store"
    if (redirected) {
      const store = git(join(product, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
      renameSync(store, `${store}-moved`)
      symlinkSync(`${store}-moved`, store)
    }
    const canonical =
      primaryAbsent || redirected
        ? "<canonical-component-checkout>"
        : shellQuote(realpathSync(join(product, "vendor/dep")))
    const hint = primaryAbsent || redirected ? " (the component's checkout under the shared dev repo)" : ""
    const registrations = git(component, ["worktree", "list", "--porcelain"])
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", source, "--json", "worktree", "add", path, "HEAD"], stdout, stderr)).toBe(2)
    const detail = (JSON.parse(stdout.output) as { detail: { message: string } }).detail
    expect(detail).toMatchObject({
      code: "private-component-worktree-outside-author-root",
      message: expect.stringContaining(author),
      remedy: `Use git super --repo ${canonical} worktree add ${shellQuote(path)} ${shellQuote(pin)}${hint}`,
    })
    expect(detail.message).toContain("whose private component store would be retired with it, losing this checkout.")
    expect(existsSync(path)).toBe(false)
    expect(git(component, ["worktree", "list", "--porcelain"])).toBe(registrations)
  })

  it("uses the checked inside destination if an alias changes while registration waits (#40874)", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-private-component-alias-"))
    roots.push(root)
    const { product, pin, product_head } = createSuperproject(root)
    const author = join(root, "author")
    git(product, ["worktree", "add", "-q", "--detach", author, product_head])
    git(author, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
    const component = join(author, "vendor/dep")
    const alias = join(author, "alias")
    const inside = join(author, "inside")
    mkdirSync(inside)
    symlinkSync(inside, alias)
    const common = git(component, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    const held = await acquireExclusive(join(common, "yrd-worktree-mutations"), { timeoutMs: 0 }, "alias fixture")
    const stdout = outputSink()
    const stderr = outputSink()
    const requestedPath = join(alias, "scratch")
    const invocation = runCli(["--repo", component, "--json", "worktree", "add", requestedPath, pin], stdout, stderr)
    try {
      for (let poll = 0; poll < 250 && stderr.output === ""; poll += 1) await Bun.sleep(20)
      expect(stderr.output).toContain("waiting for writer lock")
      unlinkSync(alias)
      symlinkSync(root, alias)
    } finally {
      held.release()
      await invocation
    }
    expect(await invocation).toBe(0)
    expect((JSON.parse(stdout.output) as { path: unknown }).path).toBe(requestedPath)
    expect(git(join(inside, "scratch"), ["rev-parse", "HEAD"])).toBe(pin)
    expect(existsSync(join(root, "scratch"))).toBe(false)
  })

  it("finds a nested primary checkout through an unmaterialized intermediate store (#40874)", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-nested-canonical-add-"))
    roots.push(root)
    const { product: middle } = createSuperproject(root)
    const product = join(root, "outer-product")
    initRepository(product, "readme", "outer fixture")
    git(product, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", middle, "vendor/middle"])
    git(product, ["commit", "-qm", "add middle"])
    git(product, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive", "-q"])

    const author = join(root, "author")
    git(product, ["worktree", "add", "-q", "--detach", author, "HEAD"])
    git(author, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
    const authorMiddle = join(author, "vendor/middle")
    const middleStore = git(authorMiddle, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
    const nestedAuthor = join(author, "nested-author")
    git(authorMiddle, ["worktree", "add", "-q", "--detach", nestedAuthor, "HEAD"])
    git(nestedAuthor, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
    expect(existsSync(join(middleStore, "modules/vendor/dep"))).toBe(false)

    const source = join(nestedAuthor, "vendor/dep")
    const pin = git(source, ["rev-parse", "HEAD"])
    const path = join(root, "scratch")
    const canonical = realpathSync(join(product, "vendor/middle/vendor/dep"))
    const stdout = outputSink()
    expect(await runCli(["--repo", source, "--json", "worktree", "add", path, "HEAD"], stdout, outputSink())).toBe(2)
    expect((JSON.parse(stdout.output) as { detail: unknown }).detail).toMatchObject({
      code: "private-component-worktree-outside-author-root",
      remedy: `Use git super --repo ${shellQuote(canonical)} worktree add ${shellQuote(path)} ${shellQuote(pin)}`,
    })
    expect(existsSync(path)).toBe(false)
  })

  it("admits inside and canonical component adds and keeps canonical scratch after author retirement (#40874)", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-canonical-component-add-"))
    roots.push(root)
    const { product, pin, product_head } = createSuperproject(root)
    const author = join(root, "author")
    git(product, ["worktree", "add", "-q", "--detach", author, product_head])
    git(author, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
    const component = join(author, "vendor/dep")
    const inside = join(author, "inside-scratch")
    expect(await runCli(["--repo", component, "worktree", "add", inside, pin], outputSink(), outputSink())).toBe(0)
    expect(git(inside, ["rev-parse", "HEAD"])).toBe(pin)
    git(component, ["worktree", "remove", inside])

    const canonical = join(product, "vendor/dep")
    const scratch = join(root, "canonical-scratch")
    expect(await runCli(["--repo", canonical, "worktree", "add", scratch, pin], outputSink(), outputSink())).toBe(0)
    expect(existsSync(scratch)).toBe(true)
    expect(
      await runCli(
        ["--repo", product, "worktree", "remove", author, "--retain", join(root, "retained")],
        outputSink(),
        outputSink(),
      ),
    ).toBe(0)
    expect(existsSync(author)).toBe(false)
    expect(git(scratch, ["rev-parse", "HEAD"])).toBe(pin)
    expect(git(scratch, ["rev-parse", "--git-common-dir"])).toBe(git(canonical, ["rev-parse", "--git-common-dir"]))
  })

  /**
   * @failure The CLI hides the writer-lock holder while Yrd waits to materialize a tree (25274).
   * @level l1
   * @consumer Yrd post-merge tree materialization log
   */
  it("reports the lock holder through CLI stderr while worktree add waits", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-worktree-cli-wait-"))
    roots.push(root)
    const repo = join(root, "owner")
    const linked = join(root, "linked")
    initRepository(repo, "seed.txt", "seed\n")
    const held = await acquireExclusive(
      join(repo, ".git", "yrd-worktree-mutations"),
      { timeoutMs: 0 },
      "git super merge",
    )
    const stdout = outputSink()
    const stderr = outputSink()
    let released = false
    const release = () => {
      if (released) return
      released = true
      held.release()
    }
    try {
      const invocation = runCli(["--repo", repo, "--json", "worktree", "add", linked, "HEAD"], stdout, stderr)
      for (let poll = 0; poll < 500 && stderr.output === ""; poll += 1) await Bun.sleep(20)
      release()
      expect(await invocation).toBe(0)
      expect(JSON.parse(stdout.output)).toMatchObject({ state: "updated" })
      expect(stderr.output).toMatch(
        /^git-super worktree: waiting for writer lock held by live holder: locks: writer\.lock \d+\(self\) FLOCK WRITE 0-EOF; recorded note, not authority: git super merge \(pid:\d+, age \d+ms\)\n$/u,
      )
    } finally {
      release()
    }
  }, 30_000)

  /**
   * @failure A released git-super flock leaves its diagnostic pathname, and blanket .lock refusal strands clean worktrees (25714).
   * @level l1
   * @consumer Yrd environment close through git super worktree remove --retain
   */
  it.each([
    ["dead", 2 ** 22 + 1],
    ["live", process.pid],
  ])(
    "removes a clean tree with a free child writer lease despite a %s pid note",
    async (_label, recordedPid) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-free-child-lock-"))
      roots.push(fixtureRoot)
      const fixture = createSuperproject(fixtureRoot)
      const worktree = join(fixtureRoot, "candidate")
      const retained = join(fixtureRoot, "retained")
      expect(
        await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
      ).toBe(0)
      const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
      const lock = await acquireExclusive(
        join(childGitDir, "yrd-worktree-mutations"),
        { timeoutMs: 0 },
        "finished push",
      )
      lock.release()
      const lockPath = join(childGitDir, "yrd-worktree-mutations", "writer.lock")
      const body = JSON.stringify({ pid: recordedPid, holder: "finished push", startedAt: "2026-09-01T00:00:00.000Z" })
      writeFileSync(lockPath, body)

      const stdout = outputSink()
      expect(
        await runCli(
          ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
          stdout,
          outputSink(),
        ),
      ).toBe(0)
      const result = JSON.parse(stdout.output) as {
        proof: { writerLocks: Array<{ path: string; body: string; lease: string }> }
      }
      expect(result.proof.writerLocks).toContainEqual({ path: lockPath, body, lease: "free" })
      expect(existsSync(worktree)).toBe(false)
    },
    30_000,
  )

  /**
   * @failure A live child writer can lose its module store, or a later held lease leaves an earlier one held (25714).
   * @level l1
   * @consumer Yrd environment close
   */
  it.each(["child", "second"])(
    "refuses a %s held writer lease without changing the worktree",
    async (heldAt) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-held-child-lock-"))
      roots.push(fixtureRoot)
      const fixture = createSuperproject(fixtureRoot)
      const worktree = join(fixtureRoot, "candidate")
      const retained = join(fixtureRoot, "retained")
      expect(
        await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
      ).toBe(0)
      const adminGitDir = git(worktree, ["rev-parse", "--absolute-git-dir"])
      const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
      const childLock = join(childGitDir, "yrd-worktree-mutations", "writer.lock")
      const rootLock = join(adminGitDir, "yrd-worktree-mutations", "writer.lock")
      const free = await acquireExclusive(
        join(childGitDir, "yrd-worktree-mutations"),
        { timeoutMs: 0 },
        "finished child",
      )
      free.release()
      const heldPath = heldAt === "child" ? childLock : rootLock
      const ready = join(fixtureRoot, "holder-ready")
      const holder = Bun.spawn(
        [
          process.execPath,
          "-e",
          `
        import { tryAcquireFlock } from "@bearly/flock";
        import { writeFileSync } from "node:fs";
        const lock = tryAcquireFlock(process.argv[1], { body: "live child note" });
        if (!lock) throw new Error("could not take test lease");
        writeFileSync(process.argv[2], String(process.pid));
        setInterval(() => {}, 1000);
      `,
          heldPath,
          ready,
        ],
        { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
      )
      try {
        for (let poll = 0; poll < 200 && !existsSync(ready) && holder.exitCode === null; poll += 1) await Bun.sleep(10)
        expect(existsSync(ready)).toBe(true)
        const out = outputSink()
        expect(
          await runCli(
            ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
            out,
            outputSink(),
          ),
        ).toBe(2)
        expect(out.output).toContain(heldPath)
        expect(out.output).toContain(String(holder.pid))
        expect(out.output).toContain("body note (not authority): live child note")
        expect(existsSync(worktree)).toBe(true)
        expect(existsSync(retained)).toBe(false)
        if (heldAt === "second") {
          const reclaimed = tryAcquireFlock(childLock)
          expect(reclaimed).not.toBeNull()
          reclaimed?.release()
        }
      } finally {
        holder.kill()
        await holder.exited
      }
    },
    30_000,
  )

  /**
   * @failure A writer starts during retention and acquires a lease before its store is removed (25714).
   * @level l1
   * @consumer Yrd environment close
   */
  it("holds the writer lease through the native remove", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-contender-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const retained = join(fixtureRoot, "retained")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
    const lockPath = join(childGitDir, "yrd-worktree-mutations", "writer.lock")
    expect(existsSync(lockPath)).toBe(false)
    let contender: string | undefined
    const output = outputSink()
    const diagnostic = {
      write(value: string) {
        if (!value.startsWith("worktree removal proof ")) return
        const result = spawnSync(
          process.execPath,
          [
            "-e",
            `import {tryAcquireFlock} from "@bearly/flock"; const lock=tryAcquireFlock(process.argv[1]); if(lock){lock.release();process.stdout.write("acquired")}else{process.stdout.write("busy")}`,
            lockPath,
          ],
          { cwd: process.cwd(), encoding: "utf8" },
        )
        expect(result.status).toBe(0)
        contender = result.stdout
      },
    }
    expect(
      await runCli(
        ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
        output,
        diagnostic,
      ),
    ).toBe(0)
    expect(contender).toBe("busy")
    const result = JSON.parse(output.output) as {
      proof: {
        writerLocks: Array<{ path: string }>
        createdWriterLocks: Array<{ path: string; body: string; lease: string }>
      }
    }
    expect(result.proof.createdWriterLocks).toContainEqual({ path: lockPath, body: "", lease: "free" })
    expect(result.proof.writerLocks).not.toContainEqual(expect.objectContaining({ path: lockPath }))
    expect(existsSync(worktree)).toBe(false)
  }, 30_000)

  /**
   * @failure A later absent writer path races into a held lease after removal created an earlier path (25714).
   * @level l1
   * @consumer Yrd environment close
   */
  it("keeps and names created lock paths when a later absent path becomes held", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-absent-race-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const retained = join(fixtureRoot, "retained")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const adminGitDir = git(worktree, ["rev-parse", "--absolute-git-dir"])
    const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
    const firstPath = join(childGitDir, "yrd-worktree-mutations", "writer.lock")
    const laterPath = join(adminGitDir, "yrd-worktree-mutations", "writer.lock")
    expect(existsSync(firstPath)).toBe(false)
    expect(existsSync(laterPath)).toBe(false)
    const ready = join(fixtureRoot, "later-holder-ready")
    let holder: ReturnType<typeof Bun.spawn> | undefined
    const sleeper = new Int32Array(new SharedArrayBuffer(4))
    try {
      let refusal: unknown
      try {
        const unexpectedlyAcquired = acquireRemovalWriterLeases(adminGitDir, (path) => {
          if (path !== firstPath) return
          holder = Bun.spawn(
            [
              process.execPath,
              "-e",
              `
              import {tryAcquireFlock} from "@bearly/flock";
              import {writeFileSync} from "node:fs";
              const lock=tryAcquireFlock(process.argv[1], {body:"racing child"});
              if(!lock) throw new Error("child could not acquire later lease");
              writeFileSync(process.argv[2], String(process.pid));
              setInterval(() => {}, 1000);
            `,
              laterPath,
              ready,
            ],
            { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
          )
          for (let poll = 0; poll < 300 && !existsSync(ready) && holder.exitCode === null; poll += 1) {
            Atomics.wait(sleeper, 0, 0, 10)
          }
          if (!existsSync(ready)) throw new Error("racing child did not acquire the later lease")
        })
        unexpectedlyAcquired.release()
      } catch (error) {
        refusal = error
      }
      expect(refusal).toBeInstanceOf(Error)
      expect((refusal as Error).message).toContain("writer lock paths created by this removal (kept):")
      expect((refusal as Error).message).toContain(firstPath)
      expect((refusal as Error).message).toContain(laterPath)
      expect(existsSync(firstPath)).toBe(true)
      const released = tryAcquireFlock(firstPath)
      expect(released).not.toBeNull()
      released?.release()
      expect(existsSync(worktree)).toBe(true)
      expect(existsSync(retained)).toBe(false)
      expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(worktree)
    } finally {
      holder?.kill()
      if (holder !== undefined) await holder.exited
    }
    const output = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
        output,
        outputSink(),
      ),
    ).toBe(0)
    const result = JSON.parse(output.output) as {
      proof: { writerLocks: Array<{ path: string; body: string; lease: string }>; createdWriterLocks: unknown[] }
    }
    expect(result.proof.writerLocks).toContainEqual({ path: firstPath, body: "", lease: "free" })
    expect(result.proof.writerLocks).toContainEqual({ path: laterPath, body: "racing child", lease: "free" })
    expect(result.proof.createdWriterLocks).toEqual([])
    expect(existsSync(worktree)).toBe(false)
  }, 30_000)

  /**
   * @failure A diagnostic failure after creating a lock path omits that path from the refusal (25714).
   * @level l1
   * @consumer Yrd environment close
   */
  it("names a created path even when diagnosis fails before its body is read", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-lock-diagnostic-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const adminGitDir = git(worktree, ["rev-parse", "--absolute-git-dir"])
    const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
    const lockPath = join(childGitDir, "yrd-worktree-mutations", "writer.lock")
    expect(existsSync(lockPath)).toBe(false)
    let refusal: unknown
    try {
      const unexpectedlyAcquired = acquireRemovalWriterLeases(adminGitDir, (path) => {
        if (path === lockPath) throw new Error("diagnostic read failed")
      })
      unexpectedlyAcquired.release()
    } catch (error) {
      refusal = error
    }
    expect(refusal).toBeInstanceOf(Error)
    expect((refusal as Error).message).toContain("diagnostic read failed")
    expect((refusal as Error).message).toContain(`writer lock paths created by this removal (kept): ${lockPath}`)
    expect(existsSync(lockPath)).toBe(true)
    const free = tryAcquireFlock(lockPath)
    expect(free).not.toBeNull()
    free?.release()
    expect(existsSync(worktree)).toBe(true)
  }, 30_000)

  /**
   * @failure A generic Git lock or same-named file outside a Git directory is mistaken for a free writer lease (25714).
   * @level l1
   * @consumer Yrd environment close
   */
  it.each(["index.lock", "other/writer.lock", "modules-root/writer.lock"])(
    "keeps %s as a removal barrier",
    async (relativeLock) => {
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-other-lock-"))
      roots.push(fixtureRoot)
      const fixture = createSuperproject(fixtureRoot)
      const worktree = join(fixtureRoot, "candidate")
      const retained = join(fixtureRoot, "retained")
      expect(
        await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
      ).toBe(0)
      const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
      const barrier =
        relativeLock === "modules-root/writer.lock"
          ? join(git(worktree, ["rev-parse", "--absolute-git-dir"]), "modules/yrd-worktree-mutations/writer.lock")
          : join(childGitDir, relativeLock)
      mkdirSync(join(barrier, ".."), { recursive: true })
      writeFileSync(barrier, "do not remove")
      const out = outputSink()
      expect(
        await runCli(
          ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
          out,
          outputSink(),
        ),
      ).toBe(2)
      expect(out.output).toContain(`Git lock ${barrier}`)
      expect(existsSync(worktree)).toBe(true)
    },
    30_000,
  )

  /**
   * @failure A killed push leaves its diagnostic pathname and a later removal treats that pathname as a live lock (25714).
   * @level l1
   * @consumer Yrd environment close after an interrupted push
   */
  it("removes a worktree after a push writer is killed and its lock file remains", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-killed-writer-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const retained = join(fixtureRoot, "retained")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
    const lockDir = join(childGitDir, "yrd-worktree-mutations")
    const lockPath = join(lockDir, "writer.lock")
    const ready = join(fixtureRoot, "push-ready")
    const holder = Bun.spawn(
      [
        process.execPath,
        "-e",
        `
        import { writeFileSync } from "node:fs";
        const { acquireExclusive } = await import(process.argv[3]);
        await acquireExclusive(process.argv[1], { timeoutMs: 0 }, "git super push");
        writeFileSync(process.argv[2], String(process.pid));
        setInterval(() => {}, 1000);
      `,
        lockDir,
        ready,
        fileURLToPath(new URL("../src/exclusive.ts", import.meta.url)),
      ],
      { cwd: process.cwd(), stdout: "pipe", stderr: "pipe" },
    )
    try {
      for (let poll = 0; poll < 200 && !existsSync(ready) && holder.exitCode === null; poll += 1) await Bun.sleep(10)
      if (!existsSync(ready)) {
        holder.kill()
        await holder.exited
        throw new Error(`push writer did not start: ${await new Response(holder.stderr).text()}`)
      }
      expect(existsSync(ready)).toBe(true)
      expect(existsSync(lockPath)).toBe(true)
    } finally {
      holder.kill("SIGKILL")
      await holder.exited
    }
    expect(existsSync(lockPath)).toBe(true)
    const free = tryAcquireFlock(lockPath)
    expect(free).not.toBeNull()
    free?.release()
    const out = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
        out,
        outputSink(),
      ),
    ).toBe(0)
    const result = JSON.parse(out.output) as {
      proof: { writerLocks: Array<{ path: string; body: string; lease: string }> }
    }
    expect(result.proof.writerLocks).toContainEqual({
      path: lockPath,
      body: expect.stringContaining("git super push"),
      lease: "free",
    })
    expect(existsSync(worktree)).toBe(false)
  }, 30_000)

  // Retention must preserve physical payload from removable alternate donors,
  // not merely refs whose objects remain readable while those donors exist.
  // The cross-device case needs /dev/shm on another device than tmpdir. Without one it reports a named skip
  // instead of silently leaving the table (26497, @cto finding 4).
  const crossDevice = existsSync("/dev/shm") && statSync("/dev/shm").dev !== statSync(tmpdir()).dev
  it.for([
    "local",
    "alternate",
    "objects-link",
    "self-link",
    "two-hops",
    "packed",
    "orphan-index",
    "invalid-graph",
    // A real cache whose checksum is wrong: `git commit-graph verify` exits 2, not 1 (26497, @cto finding 2).
    "checksum-graph",
    "cross-device",
  ])(
    "retains complete module stores before removing a clean unlocked populated worktree; removable donor=%s",
    { timeout: 30_000 },
    async (donorKind: string, { skip }: TestContext) => {
      if (donorKind === "cross-device" && !crossDevice) {
        skip("no second device: /dev/shm is absent or shares tmpdir's device, so retention cannot cross devices")
      }
      const removableDonor = !["local", "orphan-index", "invalid-graph", "checksum-graph"].includes(donorKind)
      const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-remove-"))
      roots.push(fixtureRoot)
      const fixture = createSuperproject(fixtureRoot)
      const worktree = join(fixtureRoot, "candidate")
      const retained =
        donorKind === "cross-device"
          ? mkdtempSync(join("/dev/shm", "git-super-retained-"))
          : join(fixtureRoot, "retained")
      if (donorKind === "cross-device") roots.push(retained)
      const out = outputSink()
      const err = outputSink()
      expect(await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], out, err)).toBe(0)
      const child = join(worktree, "vendor/dep")
      let author = child
      let donorObjects: string | undefined
      if (donorKind === "self-link") {
        // An orphan store inside the same removable modules tree owns the payload.
        // The regular alternate case never exercises an objects symlink or self custody.
        const metadata = git(child, ["rev-parse", "--absolute-git-dir"])
        const orphan = join(metadata, "..", "orphan")
        cpSync(metadata, orphan, { recursive: true })
        rmSync(join(metadata, "objects"), { recursive: true })
        symlinkSync(join(orphan, "objects"), join(metadata, "objects"))
        donorObjects = join(orphan, "objects")
      } else if (removableDonor) {
        const lender = join(fixtureRoot, "lender")
        expect(
          await runCli(["--repo", fixture.product, "worktree", "add", lender, "HEAD"], outputSink(), outputSink()),
        ).toBe(0)
        author = join(lender, "vendor/dep")
        donorObjects = join(git(author, ["rev-parse", "--absolute-git-dir"]), "objects")
        const objects = join(git(child, ["rev-parse", "--absolute-git-dir"]), "objects")
        if (donorKind === "objects-link") {
          rmSync(objects, { recursive: true })
          symlinkSync(donorObjects, objects)
        } else if (donorKind === "two-hops") {
          const intermediate = join(fixtureRoot, "intermediate")
          expect(
            await runCli(
              ["--repo", fixture.product, "worktree", "add", intermediate, "HEAD"],
              outputSink(),
              outputSink(),
            ),
          ).toBe(0)
          const intermediateObjects = join(
            git(join(intermediate, "vendor/dep"), ["rev-parse", "--absolute-git-dir"]),
            "objects",
          )
          writeFileSync(join(intermediateObjects, "info/alternates"), `${donorObjects}\n`)
          writeFileSync(join(objects, "info/alternates"), `${intermediateObjects}\n`)
        } else {
          writeFileSync(join(objects, "info/alternates"), `${donorObjects}\n`)
        }
      }
      // This object is in no remote or author store. A clean detached HEAD alone
      // cannot prove that removing the child Git directory loses no work.
      git(author, ["checkout", "-q", "-b", "spare"])
      writeFileSync(join(author, "dep.ts"), "export const dep = 42\n")
      git(author, ["add", "dep.ts"])
      git(author, ["commit", "-q", "-m", "private spare object"])
      const spare = git(author, ["rev-parse", "HEAD"])
      git(author, ["checkout", "-q", "--detach", fixture.pin])
      if (removableDonor) git(child, ["update-ref", "refs/heads/spare", spare])
      const source = git(child, ["rev-parse", "--absolute-git-dir"])
      const invalidGraph =
        donorKind === "invalid-graph" || donorKind === "checksum-graph"
          ? join(source, "objects/info/commit-graph")
          : undefined
      if (donorKind === "invalid-graph") writeFileSync(invalidGraph!, "invalid copied derived cache\n")
      if (donorKind === "checksum-graph") {
        git(child, ["commit-graph", "write", "--reachable"])
        const bytes = readFileSync(invalidGraph!)
        bytes[bytes.length - 3]! ^= 0xff
        chmodSync(invalidGraph!, 0o644)
        writeFileSync(invalidGraph!, bytes)
      }
      const invalidGraphBytes = invalidGraph === undefined ? undefined : readFileSync(invalidGraph)
      // Reflogs and unreferenced local payload are distinct preservation roots.
      // A branch-only fixture can pass after accidentally dropping either one.
      const reflogOnly = git(author, ["commit-tree", `${fixture.pin}^{tree}`, "-m", "reflog-only work"])
      git(child, ["update-ref", "--create-reflog", "refs/heads/log-only", reflogOnly])
      git(child, ["update-ref", "refs/heads/log-only", fixture.pin])
      const unreachable = git(author, ["commit-tree", `${fixture.pin}^{tree}`, "-m", "unreachable local work"])
      let indexOnly: string | undefined
      if (donorKind === "orphan-index") {
        const orphan = join(source, "..", "orphan")
        cpSync(source, orphan, { recursive: true })
        const blob = join(fixtureRoot, "index-only.txt")
        writeFileSync(blob, "only the orphan index names this blob\n")
        indexOnly = git(fixtureRoot, ["--git-dir", orphan, "hash-object", "-w", blob])
        git(fixtureRoot, [
          "--git-dir",
          orphan,
          "update-index",
          "--add",
          "--cacheinfo",
          `100644,${indexOnly},index-only.txt`,
        ])
      }
      if (donorKind === "packed") {
        git(author, ["repack", "-a", "-d"])
        const pack = readdirSync(join(donorObjects!, "pack")).find((name) => name.endsWith(".pack"))
        expect(pack).toBeDefined()
        writeFileSync(join(donorObjects!, "pack", pack!.replace(/\.pack$/u, ".keep")), "donor-only lease marker\n")
      }
      const beforeLog = readFileSync(join(source, "logs/HEAD"), "utf8")

      for (const dirty of [join(worktree, "untracked.txt"), join(child, "untracked.txt")]) {
        writeFileSync(dirty, "preserve me")
        const failure = outputSink()
        expect(
          await runCli(
            ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
            failure,
            outputSink(),
          ),
        ).toBe(2)
        expect(failure.output).toContain("dirty")
        expect(existsSync(worktree)).toBe(true)
        unlinkSync(dirty)
      }
      git(fixture.product, ["worktree", "lock", "--reason", "held by test", worktree])
      const locked = outputSink()
      expect(
        await runCli(
          ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
          locked,
          outputSink(),
        ),
      ).toBe(2)
      expect(locked.output).toContain("held by test")
      git(fixture.product, ["worktree", "unlock", worktree])

      for (const unsafe of [join(worktree, "backup"), join(source, "backup")]) {
        const failure = outputSink()
        expect(
          await runCli(
            ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", unsafe],
            failure,
            outputSink(),
          ),
        ).toBe(2)
        expect(failure.output).toContain("inside worktree removal paths")
        expect(existsSync(worktree)).toBe(true)
      }
      const output = outputSink()
      let proofBeforeRemoval = false
      const diagnostic = {
        write(value: string) {
          if (value.startsWith("worktree removal proof ")) {
            proofBeforeRemoval = existsSync(worktree)
            if (invalidGraph !== undefined) {
              expect(readFileSync(invalidGraph).equals(invalidGraphBytes!)).toBe(true)
            }
          }
        },
      }
      expect(
        await runCli(
          ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
          output,
          diagnostic,
        ),
      ).toBe(0)
      // #38198: the proof is the union shape, so the manifest is read through the shared reader rather than assumed.
      const result = JSON.parse(output.output) as { state: string; proof: WorktreeRemovalProof }
      expect(result.state).toBe("updated")
      expect(proofBeforeRemoval).toBe(true)
      expect(existsSync(worktree)).toBe(false)
      expect(existsSync(source)).toBe(false)
      expect(git(fixture.product, ["worktree", "list", "--porcelain"])).not.toContain(worktree)
      const retainedCopy = result.proof.retained
      if (retainedCopy === null) throw new Error(`--retain kept no copy: ${JSON.stringify(result.proof)}`)
      const store = join(retainedCopy, "vendor/dep")
      if (invalidGraph !== undefined) expect(existsSync(join(store, "objects/info/commit-graph"))).toBe(false)
      expect(readFileSync(join(store, "logs/HEAD"), "utf8")).toBe(beforeLog)
      expect(readFileSync(retainedManifestOf(result.proof), "utf8")).toContain("vendor/dep/packed-refs")
      // The self-linked donor was removed together with the source modules tree.
      const removableObjects = donorKind === "self-link" ? undefined : donorObjects
      const disconnected = removableObjects === undefined ? undefined : `${removableObjects}.disconnected`
      if (removableObjects !== undefined && disconnected !== undefined) renameSync(removableObjects, disconnected)
      try {
        const integrity = spawnSync("git", ["--git-dir", store, "fsck", "--full"], {
          encoding: "utf8",
          env: environment,
        })
        expect(integrity.status, integrity.stderr).toBe(0)
        expect(git(fixtureRoot, ["--git-dir", store, "cat-file", "-t", spare])).toBe("commit")
        expect(git(fixtureRoot, ["--git-dir", store, "cat-file", "-t", reflogOnly])).toBe("commit")
        expect(git(fixtureRoot, ["--git-dir", store, "cat-file", "-t", unreachable])).toBe("commit")
        if (indexOnly !== undefined) {
          const orphan = join(store, "..", "orphan")
          expect(git(fixtureRoot, ["--git-dir", orphan, "cat-file", "-t", indexOnly])).toBe("blob")
          expect(git(fixtureRoot, ["--git-dir", orphan, "fsck", "--full"])).not.toContain("missing")
        }
        if (donorKind === "packed") {
          expect(readdirSync(join(store, "objects/pack")).filter((name) => name.endsWith(".keep"))).toEqual([])
        }
      } finally {
        if (removableObjects !== undefined && disconnected !== undefined) renameSync(disconnected, removableObjects)
      }
      const rescued = join(fixtureRoot, "rescued.git")
      git(fixtureRoot, ["clone", "--quiet", "--bare", "--no-hardlinks", store, rescued])
      expect(git(rescued, ["rev-parse", "refs/heads/spare"])).toBe(spare)
      expect(git(rescued, ["show", `${spare}:dep.ts`])).toBe("export const dep = 42")
    },
  )

  // The same object stored under different zlib levels has one name and different bytes. Retention compares
  // payload bytes, so it refuses rather than pick one copy (26497, @cto finding 4: a named refusal path).
  it("refuses retention when a donor's loose object differs in bytes from the copy's own", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-retain-differs-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const lender = join(fixtureRoot, "lender")
    for (const path of [worktree, lender]) {
      expect(
        await runCli(["--repo", fixture.product, "worktree", "add", path, "HEAD"], outputSink(), outputSink()),
      ).toBe(0)
    }
    const child = join(worktree, "vendor/dep")
    const objects = join(git(child, ["rev-parse", "--absolute-git-dir"]), "objects")
    const donorObjects = join(git(join(lender, "vendor/dep"), ["rev-parse", "--absolute-git-dir"]), "objects")
    const blob = join(fixtureRoot, "shared.txt")
    writeFileSync(blob, "one object, two encodings\n")
    // Write the copy's own object before it borrows, or hash-object finds the donor's and writes nothing.
    const id = git(child, ["-c", "core.loosecompression=0", "hash-object", "-w", blob])
    expect(git(join(lender, "vendor/dep"), ["-c", "core.loosecompression=9", "hash-object", "-w", blob])).toBe(id)
    writeFileSync(join(objects, "info/alternates"), `${donorObjects}\n`)
    const loose = (store: string): string => join(store, id.slice(0, 2), id.slice(2))
    const own = readFileSync(loose(objects))
    expect(own.equals(readFileSync(loose(donorObjects)))).toBe(false)

    const retained = join(fixtureRoot, "retained")
    const out = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", retained],
        out,
        outputSink(),
      ),
    ).toBe(2)
    expect(out.output).toContain(`differs from donor ${loose(donorObjects)}; worktree preserved`)
    expect(existsSync(worktree)).toBe(true)
    expect(readFileSync(loose(objects)).equals(own)).toBe(true)
    expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(worktree)
  })

  // A writer that lands in the source store after the copy was compared, while donor payload is being retained,
  // is caught by the final source manifest (26497, @cto finding 4: 9c4f86a1:2033). The removal's own time-budget
  // callback is the seam: it fires on every metadata step, and writes once the copy holds the donor's object.
  it("refuses retention when the source store changes after donor payload is retained", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-retain-late-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const lender = join(fixtureRoot, "lender")
    for (const path of [worktree, lender]) {
      expect(
        await runCli(["--repo", fixture.product, "worktree", "add", path, "HEAD"], outputSink(), outputSink()),
      ).toBe(0)
    }
    const child = join(worktree, "vendor/dep")
    const source = git(child, ["rev-parse", "--absolute-git-dir"])
    const donorObjects = join(git(join(lender, "vendor/dep"), ["rev-parse", "--absolute-git-dir"]), "objects")
    writeFileSync(join(source, "objects/info/alternates"), `${donorObjects}\n`)
    const blob = join(fixtureRoot, "donor-only.txt")
    writeFileSync(blob, "only the donor holds this object\n")
    const id = git(join(lender, "vendor/dep"), ["hash-object", "-w", blob])
    const donorObject = `${id.slice(0, 2)}/${id.slice(2)}`
    const retained = join(fixtureRoot, "retained")
    const late = join(source, "refs/heads/late-writer")
    let wrote = false
    const store = createLocalGitWorktreeStore({
      repo: fixture.product,
      remainingMs: () => {
        if (
          !wrote &&
          existsSync(retained) &&
          readdirSync(retained, { recursive: true }).some((entry) => String(entry).endsWith(donorObject))
        ) {
          wrote = true
          writeFileSync(late, `${fixture.pin}\n`)
        }
        return 60_000
      },
    })
    await expect(store.remove(worktree, { retention: { root: retained, report: () => {} } })).rejects.toThrow(
      `Git store ${join(source, "../..")} changed during retention; worktree preserved`,
    )
    expect(wrote).toBe(true)
    expect(existsSync(worktree)).toBe(true)
    expect(readFileSync(late, "utf8")).toBe(`${fixture.pin}\n`)
    expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(worktree)
  })

  // A copy that fails `git fsck` is refused before anything is removed (26497, @cto finding 4: 9c4f86a1:1505).
  it("refuses retention when the copied store fails fsck", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-retain-fsck-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const child = join(worktree, "vendor/dep")
    const source = git(child, ["rev-parse", "--absolute-git-dir"])
    const blobFile = join(fixtureRoot, "lost.txt")
    writeFileSync(blobFile, "this blob goes missing\n")
    const blob = git(child, ["hash-object", "-w", blobFile])
    const mktree = spawnSync("git", ["-C", child, "mktree"], {
      input: `100644 blob ${blob}\tlost.txt\n`,
      encoding: "utf8",
      env: environment,
    })
    expect(mktree.status, mktree.stderr).toBe(0)
    const lost = git(child, ["commit-tree", mktree.stdout.trim(), "-m", "names a lost blob"])
    git(child, ["update-ref", "refs/heads/lost", lost])
    unlinkSync(join(source, "objects", blob.slice(0, 2), blob.slice(2)))

    const out = outputSink()
    expect(
      await runCli(
        [
          "--repo",
          fixture.product,
          "--json",
          "worktree",
          "remove",
          worktree,
          "--retain",
          join(fixtureRoot, "retained"),
        ],
        out,
        outputSink(),
      ),
    ).toBe(2)
    // The copy's own fsck names the lost blob; the source-side custody scan would say "witness store".
    expect(out.output).toContain(`missing blob ${blob}`)
    expect(out.output).not.toContain("witness store")
    expect(existsSync(worktree)).toBe(true)
    expect(git(child, ["rev-parse", "refs/heads/lost"])).toBe(lost)
    expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(worktree)
  })

  it("refuses removal when the retention destination cannot be written", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-retain-fail-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const blocker = join(fixtureRoot, "not-a-directory")
    writeFileSync(blocker, "blocked")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const childGitDir = git(join(worktree, "vendor/dep"), ["rev-parse", "--absolute-git-dir"])
    const lockPath = join(childGitDir, "yrd-worktree-mutations", "writer.lock")
    expect(existsSync(lockPath)).toBe(false)
    const out = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "--json", "worktree", "remove", worktree, "--retain", blocker],
        out,
        outputSink(),
      ),
    ).toBe(2)
    expect(out.output).toContain(blocker)
    expect(out.output).toContain(`writer lock paths created by this removal (kept):`)
    expect(out.output).toContain(lockPath)
    expect(existsSync(lockPath)).toBe(true)
    expect(existsSync(worktree)).toBe(true)
    expect(git(fixture.product, ["worktree", "list", "--porcelain"])).toContain(worktree)
    const retry = outputSink()
    expect(
      await runCli(
        [
          "--repo",
          fixture.product,
          "--json",
          "worktree",
          "remove",
          worktree,
          "--retain",
          join(fixtureRoot, "retained"),
        ],
        retry,
        outputSink(),
      ),
    ).toBe(0)
    const result = JSON.parse(retry.output) as {
      proof: { writerLocks: Array<{ path: string; body: string; lease: string }>; createdWriterLocks: unknown[] }
    }
    expect(result.proof.writerLocks).toContainEqual({ path: lockPath, body: "", lease: "free" })
    expect(result.proof.createdWriterLocks).toEqual([])
    expect(existsSync(worktree)).toBe(false)
  })

  it("materializes a submodule at the pin the reference already holds", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-add-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], stdout, stderr)

    expect(stderr.output).toContain("1 gitlink (1 borrowed, 0 fetched, 0 absent)")
    expect(code).toBe(0)
    expect(stdout.output).toBe("updated\n")
    expect(stderr.output).toContain(`worktree add ${worktree} at ${fixture.product_head}`)
    expect(git(worktree, ["rev-parse", "HEAD"])).toBe(fixture.product_head)
    expect(git(join(worktree, "vendor/dep"), ["rev-parse", "HEAD"])).toBe(fixture.pin)
    expect(existsSync(join(worktree, "vendor/dep/dep.ts"))).toBe(true)
  })

  it("omits only the requested checkout directories and keeps the pinned component", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-worktree-sparse-"))
    roots.push(root)
    const { product } = createSuperproject(root)
    const child = join(product, "vendor/dep")
    mkdirSync(join(child, "corpus/artifacts"), { recursive: true })
    writeFileSync(join(child, "corpus/artifacts/data.txt"), "omit\n")
    writeFileSync(join(child, "corpus/keep.txt"), "keep\n")
    git(child, ["add", "corpus"])
    git(child, ["commit", "-qm", "add corpus"])
    const pin = git(child, ["rev-parse", "HEAD"])
    mkdirSync(join(product, "generated"))
    writeFileSync(join(product, "generated/data.txt"), "omit at root\n")
    git(product, ["add", "vendor/dep", "generated"])
    git(product, ["commit", "-qm", "pin corpus"])
    const tree = join(root, "projected")
    const out = outputSink()
    const err = outputSink()
    const omissions = ["generated", "vendor/dep/corpus/artifacts"]

    const code = await runCli(
      [
        "--repo",
        product,
        "--json",
        "worktree",
        "add",
        tree,
        "HEAD",
        ...omissions.flatMap((path) => ["--omit-checkout-directory", path]),
      ],
      out,
      err,
    )

    expect({ code, stderr: code === 0 ? "" : err.output }).toEqual({ code: 0, stderr: "" })
    expect(JSON.parse(out.output)).toMatchObject({ omittedTrackedFiles: 2 })
    expect(existsSync(join(tree, "generated"))).toBe(false)
    expect(existsSync(join(tree, "vendor/dep/corpus/artifacts"))).toBe(false)
    expect(readFileSync(join(tree, "vendor/dep/corpus/keep.txt"), "utf8")).toBe("keep\n")
    expect(git(join(tree, "vendor/dep"), ["rev-parse", "HEAD"])).toBe(pin)
    expect(git(tree, ["status", "--porcelain"])).toBe("")
  })

  /**
   * @failure An excluded submodule is initialized, gets a module store or gitfile, or goes unreported (27147).
   * @level l2
   * @consumer Yrd env open for a repository that declares a private child
   */
  it("leaves an excluded submodule empty and uninitialized, with no store or gitfile, and reports it", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-exclude-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const secret = join(fixtureRoot, "secret")
    initRepository(secret, "secret.ts", "export const secret = 1\n")
    git(fixture.product, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", secret, "vendor/secret"])
    git(fixture.product, ["commit", "-q", "-m", "add vendor/secret"])
    const head = git(fixture.product, ["rev-parse", "HEAD"])
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(
      ["--repo", fixture.product, "--json", "worktree", "add", worktree, head, "--exclude-submodule", "vendor/secret"],
      stdout,
      stderr,
    )

    expect(code).toBe(0)
    const result = JSON.parse(stdout.output) as { notCompared: { path: string; reason: string }[] }
    expect(result.notCompared.map(({ path, reason }) => [path, reason])).toEqual([["vendor/secret", "excluded"]])
    expect(git(join(worktree, "vendor/dep"), ["rev-parse", "HEAD"])).toBe(fixture.pin)
    expect(readdirSync(join(worktree, "vendor/secret"))).toEqual([])
    expect(git(worktree, ["submodule", "status", "--", "vendor/secret"])).toMatch(/^-/u)
    const gitDir = git(worktree, ["rev-parse", "--absolute-git-dir"])
    expect(existsSync(join(gitDir, "modules", "vendor/secret"))).toBe(false)
    expect(existsSync(join(gitDir, "modules", "vendor/dep"))).toBe(true)
  })

  it("refuses an exclusion that is not a literal normalized path before the worktree exists", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-exclude-invalid-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(
      ["--repo", fixture.product, "worktree", "add", worktree, "HEAD", "--exclude-submodule", "vendor/../dep"],
      stdout,
      stderr,
    )

    expect(code).not.toBe(0)
    expect(stderr.output).toContain("excluded submodule must be a literal normalized root-relative path")
    expect(existsSync(worktree)).toBe(false)
  })
  it("fetches a pin the reference lacks instead of refusing it", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-fetch-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const { pin, commit } = publishUnfetchedPin(fixture, fixtureRoot)
    expect(referenceStoreHas(fixture, pin)).toBe(false)
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(["--repo", fixture.product, "worktree", "add", worktree, commit], stdout, stderr)

    expect(stderr.output).toContain("1 gitlink (0 borrowed, 1 fetched, 0 absent)")
    expect(code).toBe(0)
    expect(stdout.output).toBe("updated\n")
    expect(git(join(worktree, "vendor/dep"), ["rev-parse", "HEAD"])).toBe(pin)
    // The object came over the wire rather than out of thin air: the reference
    // store that provably lacked it above now holds it.
    expect(referenceStoreHas(fixture, pin)).toBe(true)
  })

  it("adds a plain worktree and says so when the commit records no .gitmodules", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-plain-"))
    roots.push(fixtureRoot)
    const solo = join(fixtureRoot, "solo")
    const head = initRepository(solo, "solo.ts", "export const solo = 1\n")
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(["--repo", solo, "worktree", "add", worktree, "HEAD"], stdout, stderr)

    expect(code).toBe(0)
    expect(stdout.output).toBe("updated\n")
    // The requested ref is kept beside the object ID it resolved to; reporting
    // only "HEAD" would name a moving target, and reporting only the SHA would
    // lose what the caller actually asked for.
    expect(stderr.output).toBe(
      `worktree add ${worktree} at ${head} (HEAD): no .gitmodules at this commit; plain worktree add\n`,
    )
    expect(git(worktree, ["rev-parse", "HEAD"])).toBe(head)
  })

  it("removes the worktree and names the submodule when its remote is unreachable", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-unreachable-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const { pin, commit } = publishUnfetchedPin(fixture, fixtureRoot)
    // Allowed, so the refusal below can only be unreachability: without this the
    // clone would be blocked by protocol policy and the test would pass while
    // proving something else entirely.
    git(fixture.product, ["config", "--local", "protocol.file.allow", "always"])
    rmSync(fixture.dependency, { recursive: true, force: true })
    expect(referenceStoreHas(fixture, pin)).toBe(false)
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(["--repo", fixture.product, "worktree", "add", worktree, commit], stdout, stderr)

    expect(code).toBe(2)
    expect(stdout.output).toBe("failed\n")
    expect(stderr.output).toContain("vendor/dep")
    expect(stderr.output).toContain(fixture.dependency)
    expect(stderr.output).toContain("Could not read from remote repository")
    expect(stderr.output).toContain("the worktree was removed")
    expect(existsSync(worktree)).toBe(false)
    expect(git(fixture.product, ["worktree", "list", "--porcelain"])).not.toContain(worktree)
  })
  it("borrows from the repository --reference names rather than the one it stands in", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-reference-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    // A second superproject, and a pin that exists ONLY inside its submodule
    // store: never pushed to the dependency, never fetched by the product. The
    // named reference is the one place the object can come from, so a dropped
    // --reference cannot produce a passing run.
    const mirror = join(fixtureRoot, "mirror")
    const cloned = spawnSync("git", ["clone", "-q", fixture.product, mirror], { encoding: "utf8", env: environment })
    if (cloned.status !== 0) throw new Error(cloned.stderr || "could not clone the product")
    git(mirror, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q"])
    const mirrored = join(mirror, "vendor/dep")
    git(mirrored, ["checkout", "-q", "-b", "advanced"])
    writeFileSync(join(mirrored, "dep.ts"), "export const dep = 3\n")
    git(mirrored, ["add", "dep.ts"])
    git(mirrored, ["commit", "-q", "-m", "advance dep in the mirror only"])
    const pin = git(mirrored, ["rev-parse", "HEAD"])
    const commit = pinByPlumbing(fixture, fixtureRoot, pin)
    expect(referenceStoreHas(fixture, pin)).toBe(false)
    const worktree = join(fixtureRoot, "candidate")
    const stdout = outputSink()
    const stderr = outputSink()

    const code = await runCli(
      ["--repo", fixture.product, "worktree", "add", worktree, commit, "--reference", mirror],
      stdout,
      stderr,
    )

    expect(stderr.output).toContain("1 gitlink (1 borrowed, 0 fetched, 0 absent)")
    expect(code).toBe(0)
    expect(git(join(worktree, "vendor/dep"), ["rev-parse", "HEAD"])).toBe(pin)
    expect(git(join(worktree, "vendor/dep"), ["show", "-s", "--format=%s", "HEAD"])).toBe(
      "advance dep in the mirror only",
    )
  })

  /**
   * @failure A --reference with no store for a gitlink network-clones it instead of refusing.
   *
   * The dependency is deliberately left REACHABLE and `protocol.file.allow` is
   * set to `always`, so the network fallback would succeed if it were taken. A
   * refusal here can therefore only mean the fallback was never reached — which
   * is the whole claim, since `worktree add` passes an unbounded fetch budget.
   */
  it("refuses a reference that holds no store for a gitlink, and borrows once it does", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-unpopulated-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    git(fixture.product, ["config", "--local", "protocol.file.allow", "always"])
    const worktree = join(fixtureRoot, "candidate")

    // The queue's own shape: cloned --no-checkout, so nothing was ever
    // materialized under it and the gitlink path does not exist at all.
    const bare = join(fixtureRoot, "reference-no-checkout")
    const cloneBare = spawnSync("git", ["clone", "-q", "--no-checkout", fixture.product, bare], {
      encoding: "utf8",
      env: environment,
    })
    if (cloneBare.status !== 0) throw new Error(cloneBare.stderr || "could not clone the product")
    expect(existsSync(join(bare, "vendor/dep"))).toBe(false)

    const bareErr = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "worktree", "add", worktree, "HEAD", "--reference", bare],
        outputSink(),
        bareErr,
      ),
    ).toBe(2)
    expect(bareErr.output).toContain("holds no object store for 1 of 1 gitlink(s)")
    expect(bareErr.output).toContain("vendor/dep — no store at")
    expect(bareErr.output).toContain(`git -C ${bare} submodule update --init -- vendor/dep`)
    expect(bareErr.output).toContain("--max-remote-fallbacks does not reach this")
    // Nothing was cloned and nothing was left standing.
    expect(existsSync(worktree)).toBe(false)
    expect(existsSync(join(bare, "vendor/dep"))).toBe(false)
    expect(git(fixture.product, ["worktree", "list", "--porcelain"])).not.toContain(worktree)

    // The harder shape, and the one a naive existsSync probe passes: a checked
    // out clone whose submodule was never initialized leaves vendor/dep as an
    // EMPTY DIRECTORY, and every git command run there discovers the
    // superproject by walking up rather than failing.
    const empty = join(fixtureRoot, "reference-uninitialized")
    const cloneEmpty = spawnSync("git", ["clone", "-q", fixture.product, empty], {
      encoding: "utf8",
      env: environment,
    })
    if (cloneEmpty.status !== 0) throw new Error(cloneEmpty.stderr || "could not clone the product")
    expect(existsSync(join(empty, "vendor/dep"))).toBe(true)
    expect(existsSync(join(empty, "vendor/dep/dep.ts"))).toBe(false)

    const emptyErr = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "worktree", "add", worktree, "HEAD", "--reference", empty],
        outputSink(),
        emptyErr,
      ),
    ).toBe(2)
    expect(emptyErr.output).toContain("holds no object store for 1 of 1 gitlink(s)")
    expect(emptyErr.output).toContain(`git -C ${empty} submodule update --init -- vendor/dep`)
    expect(existsSync(worktree)).toBe(false)

    // POSITIVE CONTROL. The one command the refusal named, and nothing else,
    // turns the same reference into one that borrows.
    git(empty, ["-c", "protocol.file.allow=always", "submodule", "update", "--init", "-q", "--", "vendor/dep"])
    const stdout = outputSink()
    const stderr = outputSink()
    expect(
      await runCli(
        ["--repo", fixture.product, "worktree", "add", worktree, "HEAD", "--reference", empty],
        stdout,
        stderr,
      ),
    ).toBe(0)
    expect(stderr.output).toContain("1 gitlink (1 borrowed, 0 fetched, 0 absent)")
    expect(git(join(worktree, "vendor/dep"), ["rev-parse", "HEAD"])).toBe(fixture.pin)
  }, 30_000)

  it("exits 2 with usage for an unknown worktree subcommand", async () => {
    const stdout = outputSink()
    const stderr = outputSink()

    expect(await runCli(["--repo", ".", "worktree", "unknown-command"], stdout, stderr)).toBe(2)
    expect(stderr.output).toContain("unknown worktree subcommand 'unknown-command'")
    expect(stderr.output).toContain("Usage: git super worktree")
    expect(stdout.output).toBe("")
  })
})

describe("git super worktree remove routing (24622)", () => {
  it("reaches git-super through runCli without --repo, not native Git", async () => {
    const fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-worktree-remove-route-"))
    roots.push(fixtureRoot)
    const fixture = createSuperproject(fixtureRoot)
    const worktree = join(fixtureRoot, "candidate")
    const retained = join(fixtureRoot, "retained")
    expect(
      await runCli(["--repo", fixture.product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink()),
    ).toBe(0)
    const stdout = outputSink()
    const stderr = outputSink()
    const previous = process.cwd()
    process.chdir(fixture.product)
    let code: number
    try {
      code = await runCli(["worktree", "remove", "--retain", retained, worktree], stdout, stderr)
    } finally {
      process.chdir(previous)
    }
    expect(stderr.output).not.toMatch(/unknown option [`']retain[`']/)
    expect(stderr.output).not.toContain("working trees containing submodules cannot be moved or removed")
    expect(stderr.output).not.toMatch(/^usage: git worktree/m)
    expect(code).toBe(0)
    expect(existsSync(worktree)).toBe(false)
  }, 30_000)
})
