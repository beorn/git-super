/**
 * Removal destroys a slot's own `<git-dir>/modules/` tree. A module repository no gitlink in the slot's HEAD
 * names — a submodule dropped in a later commit, or an undeclared gitlink whose store uses another name — was
 * destroyed with its local branches, unpushed commits and stashes. The operator's value test (2026-10-21) says
 * work outside the compared remote refs is value; ADR0018 requires keeping it without a new archive.
 *
 * @failure A slot's module repository holding work nothing durable names is deleted with the slot; a store
 *          that is fully reproducible is destroyed without being named; value is judged from the store's own
 *          stale copies instead of its remote; or a failed archive or remote read does not stop it.
 * @level   l1
 * @consumer git-super worktree removal, bearly worktree remove, yrd environment close
 * @testonly none
 * @reach fs-walk <fixture-only: linked worktrees and module stores under mkdtempSync(canonicalTmpdir())>
 */
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { join, relative } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
import {
  describeModuleStores,
  inspectModuleStores as inspectModuleStoresTraversal,
  moduleStoreValue as moduleStoreValueTraversal,
} from "../src/module-store-custody.ts"
import { driveSync } from "../src/status-traversal.ts"
import { pinRef } from "../src/objects.ts"
import { superStatus } from "../src/status.ts"
import { createGitWorktreeStore, createLocalGitWorktreeStore } from "../src/worktree.ts"
import { createLocalGitProcess } from "../src/process.ts"
import { advanceRepository, canonicalTmpdir, createProductFixture, git } from "./fixture.ts"

const roots: string[] = []
const DATE = "2026-10-21"
const inspectModuleStores = (...args: Parameters<typeof inspectModuleStoresTraversal>) =>
  driveSync(inspectModuleStoresTraversal(...args))
const moduleStoreValue = (...args: Parameters<typeof moduleStoreValueTraversal>) =>
  driveSync(moduleStoreValueTraversal(...args))

afterEach(() => {
  // raw-delete-allow: teardown of this file's own mkdtempSync fixture roots under tmpdir.
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function fixtureRoot(label: string): string {
  const root = mkdtempSync(join(canonicalTmpdir(), `git-super-${label}-`))
  roots.push(root)
  return root
}

/** A linked slot with its own `modules/packages/alpha` store, exactly as a pool slot carries one. */
async function linkedSlot(root: string, linkedChild = false) {
  const fixture = createProductFixture(root)
  const store = createLocalGitWorktreeStore({ repo: fixture.product })
  const linked = join(root, "slot")
  await store.add({ kind: "detached", path: linked, ref: "HEAD" })
  const gitDir = git(linked, "rev-parse", "--absolute-git-dir").trim()
  const modules = join(gitDir, "modules")
  if (linkedChild) {
    const child = join(linked, "packages/alpha")
    git(linked, "submodule", "init", "packages/alpha")
    git(fixture.alpha, "worktree", "add", "--detach", child, "HEAD")
    const admin = git(child, "rev-parse", "--absolute-git-dir")
    const common = git(child, "rev-parse", "--path-format=absolute", "--git-common-dir")
    const module = join(modules, "packages/alpha")
    mkdirSync(join(modules, "packages"), { recursive: true })
    // Reproduce the slot-local administration layout; objects and config stay in the independent common store.
    renameSync(admin, module)
    writeFileSync(join(module, "commondir"), `${relative(module, common)}\n`)
    writeFileSync(join(child, ".git"), `gitdir: ${module}\n`)
    git(child, "fetch", "-q", fixture.alpha, "HEAD")
  } else {
    git(linked, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "packages/alpha")
  }
  return { fixture, store, linked, gitDir, modules, child: join(linked, "packages/alpha") }
}

/** A commit inside the slot's alpha checkout that nothing but this store holds. */
function localCommit(child: string): string {
  writeFileSync(join(child, "local.txt"), "bytes that exist only here\n")
  git(child, "add", "-A")
  git(child, "commit", "-q", "-m", "local work")
  return git(child, "rev-parse", "HEAD").trim()
}

/** Make alpha a store nothing in the slot's HEAD declares, as dropping the submodule in a later commit does. */
function dropAlphaFromHead(linked: string): void {
  git(linked, "submodule", "deinit", "-f", "--", "packages/alpha")
  git(linked, "rm", "-fq", "packages/alpha")
  git(linked, "commit", "-q", "-m", "drop alpha")
}

/** Land the child's HEAD on its remote's checked-out branch, as merging it upstream does; the store never fetches back. */
function landOnRemote(remote: string, child: string): void {
  git(remote, "fetch", "-q", child, "HEAD")
  git(remote, "merge", "-q", "--ff-only", "FETCH_HEAD")
}

/** Read a surviving store even on Git versions that follow core.worktree under --bare. */
function storeGitOutput(cwd: string, store: string, ...args: string[]): string {
  return git(cwd, "--git-dir", store, "--work-tree", store, ...args)
}

function refusal(run: () => unknown): string {
  try {
    run()
  } catch (error) {
    return error instanceof Error ? error.message : String(error)
  }
  throw new Error("expected the removal to stop, and it proceeded")
}

describe("slot module store custody", () => {
  // CTO ad6c3c1e/f959e597: custody must yield Git to its caller's driver. The
  // runtime cases cover known paths; this assertion also rejects an unexercised native bypass.
  test("module-store custody has no native synchronous Git driver", () => {
    const source = readFileSync(new URL("../src/module-store-custody.ts", import.meta.url), "utf8")
    expect(source).not.toMatch(/["'](?:node:)?child_process["']|\b(?:execFileSync|execSync|spawnSync|tryGit)\b/u)
  })

  // The selected runner owns transport admission. Environment-only coverage cannot
  // catch a custody reader bypassing the caller's runner for its remote observation.
  test.each(["orphan", "declared-empty", "recover", "hydrate"] as const)(
    "%s custody obeys the supplied GitProcess before contacting a store remote",
    async (operation) => {
      const slot = await linkedSlot(fixtureRoot("module-supplied-process"))
      if (operation === "declared-empty") git(slot.linked, "submodule", "deinit", "-f", "packages/alpha")
      else dropAlphaFromHead(slot.linked)
      if (operation === "recover") renameSync(slot.linked, `${slot.linked}-moved`)
      if (operation === "hydrate") advanceRepository(slot.fixture.alpha, "alpha.ts", "export const alpha = 8\n")
      const local = createLocalGitProcess()
      let denied = 0
      const guarded = createGitWorktreeStore({
        repo: slot.fixture.product,
        gitProcess: {
          async run(request) {
            if (request.args.includes(operation === "hydrate" ? "fetch" : "ls-remote")) {
              denied += 1
              throw new Error("caller refuses module remote observation")
            }
            return local.run(request)
          },
        },
      })
      const read = operation === "recover" ? guarded.recoverDestroyed(slot.linked) : guarded.inspectRemoval(slot.linked)
      await expect(read).rejects.toThrow("caller refuses module remote observation")
      expect(denied).toBeGreaterThan(0)
      expect(existsSync(join(slot.modules, "packages/alpha"))).toBe(true)
      expect(await slot.store.inspect(slot.linked)).toMatchObject({ registered: true })
    },
  )

  // Remote custody reads must use the worktree caller's transport policy, including
  // synchronous module-store reads that do not pass through its GitProcess.
  test.each(["inspect", "recover"] as const)(
    "%s keeps the selected transport policy in synchronous module-store reads",
    async (operation) => {
      const slot = await linkedSlot(fixtureRoot("module-transport-policy"))
      dropAlphaFromHead(slot.linked)
      if (operation === "recover") renameSync(slot.linked, `${slot.linked}-moved`)
      const guarded = createLocalGitWorktreeStore({
        repo: slot.fixture.product,
        env: {
          ...process.env,
          GIT_ALLOW_PROTOCOL: undefined,
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: "protocol.file.allow",
          GIT_CONFIG_VALUE_0: "never",
        },
      })
      const read = operation === "inspect" ? guarded.inspectRemoval(slot.linked) : guarded.recoverDestroyed(slot.linked)
      await expect(read).rejects.toThrow("transport 'file' not allowed")
      expect(existsSync(join(slot.modules, "packages/alpha"))).toBe(true)
      expect(await slot.store.inspect(slot.linked)).toMatchObject({ registered: true })
      // The selected policy is scoped to that call, not installed in global state.
      // Without an explicit context the same local remote remains readable.
      expect(moduleStoreValue(join(slot.modules, "packages/alpha")).valueCommits).toBe(0)
    },
  )

  test("an unreferenced store holding local work is measured", async () => {
    const slot = await linkedSlot(fixtureRoot("module-archive"))
    const tip = localCommit(slot.child)
    dropAlphaFromHead(slot.linked)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([
      expect.objectContaining({ name: "packages/alpha", valueCommits: 1, remote: "origin", head: tip.slice(0, 12) }),
    ])
    expect(describeModuleStores(inventory.stores)).toEqual([
      `module store packages/alpha at ${join(slot.modules, "packages/alpha")} holds 1 commit(s) outside compared refs (origin default main, existing archive refs, available tags and matching GitSuper pins), HEAD ${tip.slice(0, 12)}`,
    ])
  })

  test("a store whose HEAD or branch can't be read is never counted as empty", async () => {
    const slot = await linkedSlot(fixtureRoot("module-unreadable-head"))
    const store = join(slot.modules, "packages/alpha")
    const tip = localCommit(slot.child)
    git(slot.child, "checkout", "-q", "-B", "side", tip)
    git(slot.child, "checkout", "-q", "--detach", tip)
    git(slot.child, "branch", "-q", "-D", "side")
    dropAlphaFromHead(slot.linked)
    const local = createLocalGitProcess()
    const languages = new Set<string | undefined>()
    const guarded = createGitWorktreeStore({
      repo: slot.fixture.product,
      gitProcess: {
        async run(request) {
          if (request.args.includes(store)) languages.add(request.env?.LC_ALL)
          const asksHead =
            request.args.includes(store) && request.args.at(-2) === "--quiet" && request.args.at(-1) === "HEAD"
          return asksHead ? { code: 128, stdout: "", stderr: "fatal: no answer" } : local.run(request)
        },
      },
    })
    await expect(guarded.remove(slot.linked)).rejects.toThrow("has an unreadable HEAD (fatal: no answer)")
    expect([...languages]).toEqual(["C"])
    git(slot.linked, "--git-dir", store, "symbolic-ref", "HEAD", "refs/heads/nothing-yet")
    expect(moduleStoreValue(store).valueCommits).toBe(0)
    writeFileSync(join(store, "refs/heads/nothing-yet"), "")
    expect(refusal(() => moduleStoreValue(store))).toContain("has unreadable refs")
    expect(existsSync(slot.linked)).toBe(true)
  })

  test("a store whose work is all on its remote main is released and named", async () => {
    const slot = await linkedSlot(fixtureRoot("module-released"))
    const tip = git(slot.child, "rev-parse", "HEAD").trim()
    dropAlphaFromHead(slot.linked)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([
      expect.objectContaining({ name: "packages/alpha", valueCommits: 0, remote: "origin" }),
    ])
    expect(describeModuleStores(inventory.stores)).toEqual([
      `module store packages/alpha released: origin default main, existing archive refs, available tags and matching GitSuper pins, 0 commits outside compared refs, HEAD ${tip.slice(0, 12)}`,
    ])
    await slot.store.remove(slot.linked)
    expect(existsSync(slot.linked)).toBe(false)
  })

  test("a commit only on another remote branch is value, not reproducible (operator value test)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-other-branch"))
    const tip = localCommit(slot.child)
    git(slot.child, "push", "-q", "origin", "HEAD:refs/heads/side-work")
    git(slot.child, "fetch", "-q", "origin")
    dropAlphaFromHead(slot.linked)
    const value = moduleStoreValue(join(slot.modules, "packages/alpha"))
    expect(value.valueCommits).toBe(1)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([
      expect.objectContaining({
        valueCommits: 1,
        refs: expect.arrayContaining([expect.objectContaining({ source: tip })]),
      }),
    ])
  })

  test("work the remote's main took after the store last fetched is released, read from the remote (row 1)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-remote-ahead"))
    const store = join(slot.modules, "packages/alpha")
    const stale = git(slot.child, "rev-parse", "refs/remotes/origin/main")
    const tip = localCommit(slot.child)
    landOnRemote(slot.fixture.alpha, slot.child)
    const beyond = advanceRepository(slot.fixture.alpha, "alpha.ts", "export const alpha = 7\n")
    dropAlphaFromHead(slot.linked)
    expect(storeGitOutput(slot.fixture.product, store, "rev-parse", "refs/remotes/origin/main")).toBe(stale)
    expect(() => storeGitOutput(slot.fixture.product, store, "cat-file", "-e", beyond)).toThrow()
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([
      expect.objectContaining({ name: "packages/alpha", valueCommits: 0, defaultBranch: "main" }),
    ])
    // The read fetched the missing tip's objects only; the store's own tracking ref is left as it was.
    expect(storeGitOutput(slot.fixture.product, store, "cat-file", "-t", beyond)).toBe("commit")
    expect(storeGitOutput(slot.fixture.product, store, "rev-parse", "refs/remotes/origin/main")).toBe(stale)
    expect(describeModuleStores(inventory.stores)).toEqual([
      `module store packages/alpha released: origin default main, existing archive refs, available tags and matching GitSuper pins, 0 commits outside compared refs, HEAD ${tip.slice(0, 12)}`,
    ])
  })

  test("a missing local tip is hydrated from its remote before counting value", async () => {
    const slot = await linkedSlot(fixtureRoot("module-missing-published-tip"))
    const store = join(slot.modules, "packages/alpha")
    const published = advanceRepository(slot.fixture.alpha, "alpha.ts", "export const alpha = 7\n")
    dropAlphaFromHead(slot.linked)
    // The slot records a commit whose bytes are currently available only from its remote.
    writeFileSync(join(store, "HEAD"), `${published}\n`)
    expect(() => storeGitOutput(slot.fixture.product, store, "cat-file", "-e", published)).toThrow()

    expect(moduleStoreValue(store)).toMatchObject({
      defaultBranch: "main",
      head: published.slice(0, 12),
      valueCommits: 0,
    })
    expect(storeGitOutput(slot.fixture.product, store, "cat-file", "-t", published)).toBe("commit")
  })

  test("a missing local tip that cannot be recovered still preserves the worktree", async () => {
    const slot = await linkedSlot(fixtureRoot("module-missing-local-tip"))
    const store = join(slot.modules, "packages/alpha")
    dropAlphaFromHead(slot.linked)
    const unavailable = "a".repeat(slot.fixture.alphaBase.length)
    writeFileSync(join(store, "HEAD"), `${unavailable}\n`)

    await expect(slot.store.remove(slot.linked)).rejects.toThrow(/could not resolve its local commit tips/)
    expect(existsSync(slot.linked)).toBe(true)
    expect(existsSync(store)).toBe(true)
  })

  test("a remote whose default branch is master is measured against master, not a local main (row 1)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-remote-master"))
    const tip = localCommit(slot.child)
    git(slot.fixture.alpha, "branch", "-m", "main", "master")
    landOnRemote(slot.fixture.alpha, slot.child)
    dropAlphaFromHead(slot.linked)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([
      expect.objectContaining({ name: "packages/alpha", valueCommits: 0, defaultBranch: "master" }),
    ])
    expect(describeModuleStores(inventory.stores)).toEqual([
      `module store packages/alpha released: origin default master, existing archive refs, available tags and matching GitSuper pins, 0 commits outside compared refs, HEAD ${tip.slice(0, 12)}`,
    ])
  })

  test("a commit only a local archive ref holds is value, because the remote does not hold it (row 1)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-local-archive"))
    const tip = localCommit(slot.child)
    git(slot.child, "update-ref", `refs/archive/${DATE}/someone/kept`, tip)
    // HEAD leaves the commit, so nothing but the local archive ref holds it.
    git(slot.child, "checkout", "-q", "--detach", "HEAD~1")
    dropAlphaFromHead(slot.linked)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores[0]!.valueCommits).toBe(1)
    expect(inventory.stores[0]).toEqual(
      expect.objectContaining({
        valueCommits: 1,
        refs: [{ source: `refs/archive/${DATE}/someone/kept`, label: `archive/${DATE}/someone/kept` }],
      }),
    )
  })

  test("a commit the remote holds only under refs/archive is released (row 1)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-remote-archive"))
    const store = join(slot.modules, "packages/alpha")
    const tip = localCommit(slot.child)
    git(slot.child, "push", "-q", "origin", "HEAD:refs/archive/2026-10-01/someone/packages/alpha/HEAD")
    dropAlphaFromHead(slot.linked)
    expect(storeGitOutput(slot.fixture.product, store, "for-each-ref", "refs/archive")).toBe("")
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([expect.objectContaining({ name: "packages/alpha", valueCommits: 0 })])
    expect(describeModuleStores(inventory.stores)).toEqual([
      `module store packages/alpha released: origin default main, existing archive refs, available tags and matching GitSuper pins, 0 commits outside compared refs, HEAD ${tip.slice(0, 12)}`,
    ])
  })

  test("a local tag the remote holds is excluded, and a local-only tag is value (row 1)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-tags"))
    // An annotated tag the remote holds: ls-remote lists its tag object, and its commit under `^{}`.
    localCommit(slot.child)
    git(slot.child, "tag", "-a", "-m", "published", "v-published")
    git(slot.child, "push", "-q", "origin", "refs/tags/v-published")
    writeFileSync(join(slot.child, "preserved.txt"), "bytes only a local tag holds\n")
    git(slot.child, "add", "-A")
    git(slot.child, "commit", "-q", "-m", "preserved work")
    git(slot.child, "tag", "preserve/kept")
    git(slot.child, "checkout", "-q", "--detach", "HEAD~1")
    dropAlphaFromHead(slot.linked)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores[0]).toEqual(
      expect.objectContaining({
        valueCommits: 1,
        refs: [{ source: "refs/tags/preserve/kept", label: "tags/preserve/kept" }],
      }),
    )
  })

  test("a remote that cannot be read stops removal, naming the store, with no fallback to local copies (row 1)", async () => {
    const root = fixtureRoot("module-remote-unreadable")
    const slot = await linkedSlot(root)
    const store = join(slot.modules, "packages/alpha")
    dropAlphaFromHead(slot.linked)
    storeGitOutput(slot.fixture.product, store, "config", "remote.origin.url", join(root, "gone"))
    const message = refusal(() => inspectModuleStores(slot.linked, slot.gitDir))
    expect(message).toContain(`module store ${store} could not be read: its remote origin did not answer ls-remote`)
    expect(message).toContain("worktree preserved")
    await expect(slot.store.remove(slot.linked)).rejects.toThrow(/did not answer ls-remote/)
    expect(existsSync(slot.linked)).toBe(true)
    expect(existsSync(store)).toBe(true)
  })

  test.each(["remove", "recoverDestroyed"] as const)(
    "%s preserves a value-holding store without writing an archive and names the value call",
    async (operation) => {
      const slot = await linkedSlot(fixtureRoot(`module-value-${operation}`))
      const tip = localCommit(slot.child)
      const moduleStore = join(slot.modules, "packages/alpha")
      if (operation === "remove") {
        dropAlphaFromHead(slot.linked)
      } else {
        advanceRepository(slot.fixture.alpha, "alpha.ts", "export const alpha = 8\n")
        renameSync(slot.linked, `${slot.linked}-moved`)
      }
      const archivesBefore = git(
        slot.fixture.alpha,
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/archive/",
      )
      let failure: unknown
      try {
        // The report channel is unrelated to this contract; keep fixture output inside the test.
        await createLocalGitWorktreeStore({ repo: slot.fixture.product, report: () => {} })[operation](slot.linked)
      } catch (error) {
        failure = error
      }
      // Read the real effects before asserting: the old path writes an archive and destroys this store.
      expect({
        archives: git(slot.fixture.alpha, "for-each-ref", "--format=%(refname) %(objectname)", "refs/archive/"),
        storePresent: existsSync(moduleStore),
        registered: (await slot.store.inspect(slot.linked)).registered,
      }).toEqual({ archives: archivesBefore, storePresent: true, registered: true })
      expect(storeGitOutput(slot.fixture.product, moduleStore, "rev-parse", "HEAD")).toBe(tip)
      expect(failure).toBeInstanceOf(Error)
      const message = (failure as Error).message
      expect(message).toContain("packages/alpha")
      expect(message).toContain("worktree preserved")
      expect(message).toContain("land")
      expect(message).toContain("real branch")
      expect(message).toContain("record")
    },
  )

  test("with no report sink a no-value release prints nothing; a sink names the released store", async () => {
    const releasedSlot = await linkedSlot(fixtureRoot("module-stderr-release"))
    dropAlphaFromHead(releasedSlot.linked)
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    let written: string[]
    try {
      await releasedSlot.store.remove(releasedSlot.linked)
      written = stderr.mock.calls.map(([chunk]) => String(chunk)).filter((line) => line.startsWith("module store"))
    } finally {
      stderr.mockRestore()
    }
    expect(written).toEqual([])
    const sunk = await linkedSlot(fixtureRoot("module-sink-release"))
    const sunkTip = git(sunk.child, "rev-parse", "HEAD")
    dropAlphaFromHead(sunk.linked)
    const sink: string[] = []
    await createLocalGitWorktreeStore({ repo: sunk.fixture.product, report: (line) => sink.push(line) }).remove(
      sunk.linked,
    )
    expect(sink.filter((line) => line.startsWith("module store"))).toEqual([
      `module store packages/alpha released: origin default main, existing archive refs, available tags and matching GitSuper pins, 0 commits outside compared refs, HEAD ${sunkTip.slice(0, 12)}\n`,
    ])
  })

  test("recovering a destroyed slot whose store's remote cannot be read keeps the registration", async () => {
    const root = fixtureRoot("module-destroyed-unreadable")
    const slot = await linkedSlot(root)
    const store = join(slot.modules, "packages/alpha")
    storeGitOutput(slot.fixture.product, store, "config", "remote.origin.url", join(root, "gone"))
    renameSync(slot.linked, `${slot.linked}-moved`)
    await expect(slot.store.recoverDestroyed(slot.linked)).rejects.toThrow(/did not answer ls-remote/)
    expect(existsSync(store)).toBe(true)
    expect(await slot.store.inspect(slot.linked)).toEqual(expect.objectContaining({ registered: true }))
  })

  test("prune recovers a destroyed no-value slot and leaves a live slot (30616)", async () => {
    const root = fixtureRoot("module-prune")
    const slot = await linkedSlot(root)
    const tip = git(slot.child, "rev-parse", "HEAD").trim()
    const live = join(root, "live")
    await slot.store.add({ kind: "detached", path: live, ref: "HEAD" })
    // Something other than git-super deleted the checkout, so only its registration still holds its stores.
    renameSync(slot.linked, `${slot.linked}-moved`)
    const sink: string[] = []
    await createLocalGitWorktreeStore({ repo: slot.fixture.product, report: (line) => sink.push(line) }).prune()
    expect(await slot.store.inspect(slot.linked)).toEqual({ registered: false })
    expect(existsSync(slot.gitDir)).toBe(false)
    expect(await slot.store.inspect(live)).toEqual(expect.objectContaining({ registered: true }))
    expect(sink.filter((line) => line.startsWith("module store"))).toEqual([
      `module store packages/alpha released: origin default main, existing archive refs, available tags and matching GitSuper pins, 0 commits outside compared refs, HEAD ${tip.slice(0, 12)}\n`,
    ])
  })

  test("prune preserves a destroyed slot whose module store still holds value", async () => {
    const slot = await linkedSlot(fixtureRoot("module-prune-value"))
    const tip = localCommit(slot.child)
    dropAlphaFromHead(slot.linked)
    git(slot.linked, "branch", "held-for-prune")
    const store = join(slot.modules, "packages/alpha")
    // Keep the root fixture's HEAD on its normal branch so prune reaches module-store custody.
    renameSync(slot.linked, `${slot.linked}-moved`)
    const message = await slot.store.prune().then(
      () => "prune proceeded",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    expect(message).toContain(`worktree ${slot.linked}`)
    expect(message).toContain("holds 1 commit(s) outside compared refs")
    expect(existsSync(store)).toBe(true)
    expect(storeGitOutput(slot.fixture.product, store, "rev-parse", "HEAD")).toBe(tip)
    expect(await slot.store.inspect(slot.linked)).toEqual(expect.objectContaining({ registered: true }))
    expect(git(slot.fixture.alpha, "for-each-ref", "refs/archive")).toBe("")
  })

  test("prune keeps and names a destroyed slot it cannot recover, and still recovers the others (30616)", async () => {
    const root = fixtureRoot("module-prune-unreadable")
    const slot = await linkedSlot(root)
    const store = join(slot.modules, "packages/alpha")
    // Write the store's config file directly: an older git enters its core.worktree even under --git-dir --bare.
    git(slot.fixture.product, "config", "--file", join(store, "config"), "remote.origin.url", join(root, "gone"))
    const other = join(root, "other")
    await slot.store.add({ kind: "detached", path: other, ref: "HEAD" })
    renameSync(slot.linked, `${slot.linked}-moved`)
    renameSync(other, `${other}-moved`)
    const message = await slot.store.prune().then(
      () => "prune proceeded",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    expect(message).toContain(`worktree ${slot.linked}`)
    expect(message).toContain("did not answer ls-remote")
    expect(existsSync(store)).toBe(true)
    expect(await slot.store.inspect(slot.linked)).toEqual(expect.objectContaining({ registered: true }))
    expect(await slot.store.inspect(other)).toEqual({ registered: false })
  })

  test("prune keeps a destroyed slot whose detached HEAD no ref holds, and names that HEAD (30616)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-prune-detached"))
    // recoverDestroyed archives module stores, never the slot's own HEAD, so this commit has no other copy.
    git(slot.linked, "commit", "-q", "--allow-empty", "-m", "work only this slot's HEAD holds")
    const head = git(slot.linked, "rev-parse", "HEAD").trim()
    renameSync(slot.linked, `${slot.linked}-moved`)
    const message = await slot.store.prune().then(
      () => "prune proceeded",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    expect(message).toContain(`worktree ${slot.linked}: detached HEAD ${head.slice(0, 12)} held by no ref`)
    expect(existsSync(slot.gitDir)).toBe(true)
    expect(await slot.store.inspect(slot.linked)).toEqual(expect.objectContaining({ registered: true }))
  })

  test("a GIT_COMMON_DIR or GIT_OBJECT_DIRECTORY a git hook exports never redirects the value read", async () => {
    const slot = await linkedSlot(fixtureRoot("module-hook-environment"))
    const tip = localCommit(slot.child)
    dropAlphaFromHead(slot.linked)
    const outer = join(slot.fixture.product, ".git")
    vi.stubEnv("GIT_COMMON_DIR", outer)
    vi.stubEnv("GIT_OBJECT_DIRECTORY", join(outer, "objects"))
    let stores: ReturnType<typeof inspectModuleStores>["stores"]
    try {
      stores = inspectModuleStores(slot.linked, slot.gitDir).stores
    } finally {
      vi.unstubAllEnvs()
    }
    expect(stores).toEqual([
      expect.objectContaining({ name: "packages/alpha", valueCommits: 1, head: tip.slice(0, 12) }),
    ])
  })

  test("a stash-only commit is value and is attributed to its reflog entry", async () => {
    const slot = await linkedSlot(fixtureRoot("module-stash"))
    writeFileSync(join(slot.child, "alpha.ts"), "export const alpha = 999\n")
    git(slot.child, "stash", "push", "-q", "-m", "only in the stash")
    const stashTip = git(slot.child, "rev-parse", "refs/stash").trim()
    dropAlphaFromHead(slot.linked)
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores[0]!.valueCommits).toBeGreaterThan(0)
    expect(inventory.stores[0]!.refs).toContainEqual({ source: stashTip, label: "stash/1" })
  })

  test("an undeclared store under another name is measured under that name", async () => {
    const slot = await linkedSlot(fixtureRoot("module-undeclared"))
    const tip = localCommit(slot.child)
    dropAlphaFromHead(slot.linked)
    mkdirSync(join(slot.modules, "components"), { recursive: true })
    renameSync(join(slot.modules, "packages/alpha"), join(slot.modules, "components/outer"))
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores).toEqual([
      expect.objectContaining({
        name: "components/outer",
        valueCommits: 1,
        refs: expect.arrayContaining([expect.objectContaining({ source: tip })]),
      }),
    ])
  })

  test("a fully mapped slot passes the inventory and still removes", async () => {
    const slot = await linkedSlot(fixtureRoot("module-mapped"))
    expect(inspectModuleStores(slot.linked, slot.gitDir)).toEqual({ stores: [] })
    await slot.store.remove(slot.linked)
    expect(existsSync(slot.linked)).toBe(false)
    expect(existsSync(slot.modules)).toBe(false)
  })

  test("a declared linked module uses its common store instead of treating FETCH_HEAD as an unknown entry (34434)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-linked-common"), true)
    const module = join(slot.modules, "packages/alpha")
    // Existing mapped-slot coverage has a full local store, so it misses valid commondir administration.
    expect(git(slot.child, "rev-parse", "HEAD")).toBe(slot.fixture.alphaBase)
    expect(git(slot.child, "rev-parse", "--path-format=absolute", "--git-common-dir")).toBe(
      join(slot.fixture.alpha, ".git"),
    )
    expect(existsSync(join(module, "objects"))).toBe(false)
    expect(existsSync(join(module, "config"))).toBe(false)
    expect(existsSync(join(module, "FETCH_HEAD"))).toBe(true)
    expect(inspectModuleStores(slot.linked, slot.gitDir)).toEqual({ stores: [] })
    // Relocating administration does not create a native registration in the shared store.
    // Recognition must not relax that independent removal check.
    await expect(slot.store.remove(slot.linked)).rejects.toThrow(/no exact native registration/u)
    expect(existsSync(slot.linked)).toBe(true)
    expect(git(slot.fixture.alpha, "rev-parse", "HEAD")).toBe(slot.fixture.alphaBase)
    expect(git(slot.child, "rev-parse", "HEAD")).toBe(slot.fixture.alphaBase)
  })

  test.each(["missing", "corrupt"] as const)(
    "a %s linked common repository fails native validation and preserves the slot (34434)",
    async (damage) => {
      const slot = await linkedSlot(fixtureRoot("module-linked-invalid"), true)
      if (damage === "missing") {
        renameSync(join(slot.fixture.alpha, ".git"), join(slot.fixture.alpha, ".git-preserved"))
      } else {
        writeFileSync(join(slot.fixture.alpha, ".git/config"), "not a git config\n")
      }
      const message = refusal(() => inspectModuleStores(slot.linked, slot.gitDir))
      expect(message).toContain(`module store ${join(slot.modules, "packages/alpha")} is not a readable Git repository`)
      expect(message).not.toContain("FETCH_HEAD")
      expect(existsSync(slot.child)).toBe(true)
      expect(existsSync(join(slot.modules, "packages/alpha/HEAD"))).toBe(true)
      expect(
        existsSync(join(slot.fixture.alpha, damage === "missing" ? ".git-preserved/objects" : ".git/objects")),
      ).toBe(true)
    },
  )

  test("an undeclared linked HEAD keeps its private value without changing its shared primary (34434)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-linked-value"), true)
    git(slot.child, "remote", "add", "origin", slot.fixture.alpha)
    const tip = localCommit(slot.child)
    // Drop only the declaration; the linked checkout and its native HEAD remain available for custody.
    git(slot.linked, "config", "--file", ".gitmodules", "--remove-section", "submodule.packages/alpha")
    git(slot.linked, "add", ".gitmodules")
    git(slot.linked, "commit", "-q", "-m", "drop alpha declaration")
    expect(inspectModuleStores(slot.linked, slot.gitDir).stores).toEqual([
      expect.objectContaining({
        name: "packages/alpha",
        gitDir: join(slot.modules, "packages/alpha"),
        valueCommits: 1,
        head: tip.slice(0, 12),
      }),
    ])
    await expect(slot.store.remove(slot.linked)).rejects.toThrow(/holds 1 commit\(s\)/u)
    expect(git(slot.fixture.alpha, "rev-parse", "HEAD")).toBe(slot.fixture.alphaBase)
    expect(git(slot.child, "rev-parse", "HEAD")).toBe(tip)
  })

  test("an unknown module entry still refuses removal and preserves the slot (34434)", async () => {
    const slot = await linkedSlot(fixtureRoot("module-unknown-entry"))
    writeFileSync(join(slot.modules, "unknown"), "unclassified custody\n")
    await expect(slot.store.remove(slot.linked)).rejects.toThrow(/unknown is not a Git store/u)
    expect(existsSync(slot.linked)).toBe(true)
    expect(existsSync(slot.gitDir)).toBe(true)
  })

  test("an unreadable store stops removal before anything is deleted", async () => {
    const slot = await linkedSlot(fixtureRoot("module-unreadable"))
    dropAlphaFromHead(slot.linked)
    writeFileSync(join(slot.modules, "packages/alpha/config"), "not a git config\n")
    const message = refusal(() => inspectModuleStores(slot.linked, slot.gitDir))
    expect(message).toContain("worktree preserved")
    expect(message).toMatch(/unreadable refs|could not be read|could not be counted/)
  })

  test("a store holding value with no remote stops removal, naming the store", async () => {
    const slot = await linkedSlot(fixtureRoot("module-remoteless"))
    localCommit(slot.child)
    dropAlphaFromHead(slot.linked)
    const store = join(slot.modules, "packages/alpha")
    git(slot.fixture.product, "--git-dir", store, "config", "--remove-section", "remote.origin")
    const inventory = inspectModuleStores(slot.linked, slot.gitDir)
    expect(inventory.stores[0]!.remote).toBeUndefined()
    const message = await slot.store.remove(slot.linked).then(
      () => "removal proceeded",
      (error: unknown) => (error instanceof Error ? error.message : String(error)),
    )
    // With no remote nothing proves any commit exists elsewhere: the base commit its leftover local
    // `refs/remotes/origin/main` names counts too, because that copy is not a remote.
    expect(message).toContain(`module store packages/alpha at ${store} holds 2 commit(s) outside compared refs`)
    expect(message).toContain("(no remote refs (store has no remote))")
    expect(message).toContain("; worktree preserved. Owner value call: land, keep one real branch, or recorded delete.")
    expect(existsSync(slot.linked)).toBe(true)
    expect(existsSync(store)).toBe(true)
  })

  test("a caller-proved excluded store is never judged, and an unclaimed exclusion still stops removal", async () => {
    const slot = await linkedSlot(fixtureRoot("module-excluded"))
    const claimed = join(slot.modules, "packages/alpha")
    mkdirSync(join(slot.modules, "components"), { recursive: true })
    cpSync(claimed, join(slot.modules, "components/outer"), { recursive: true })
    expect(inspectModuleStores(slot.linked, slot.gitDir, [claimed]).stores).toEqual([
      expect.objectContaining({ name: "components/outer", valueCommits: 0 }),
    ])
    const message = refusal(() => inspectModuleStores(slot.linked, slot.gitDir, [claimed], ["vendor/private"]))
    expect(message).toContain("excluded vendor/private: target-owned store")
    expect(message).toContain("has no included parent identity")
  })

  test("an empty checkout with an exact published GitSuper pin passes removal admission", async () => {
    const slot = await linkedSlot(fixtureRoot("module-status-pin"))
    const tip = localCommit(slot.child)
    const ref = pinRef(tip)
    const module = join(slot.modules, "packages/alpha")

    git(slot.child, "update-ref", ref, tip)
    expect(moduleStoreValue(module).valueCommits).toBe(1)
    git(slot.child, "push", "-q", "origin", `${slot.fixture.alphaBase}:${ref}`)
    expect(moduleStoreValue(module).valueCommits).toBe(1)

    git(slot.child, "push", "-q", "origin", `${tip}:${ref}`)
    rmSync(slot.child, { recursive: true, force: true })
    const inspection = await slot.store.inspectRemoval(slot.linked)
    expect(inspection.uninitializedSubmodules).toContain("packages/alpha")
    await slot.store.remove(slot.linked)
    expect(existsSync(slot.linked)).toBe(false)
  })

  test("an empty checkout whose store is on remote main holds nothing; a local commit there still refuses (30563)", async () => {
    const pushed = createProductFixture(fixtureRoot("module-status-pushed"))
    const pushedChild = join(pushed.product, "packages/alpha")
    const advanced = advanceRepository(pushed.alpha, "alpha.ts", "export const alpha = 42\n")
    git(pushedChild, "fetch", "-q", "origin")
    git(pushedChild, "checkout", "-q", advanced)
    rmSync(pushedChild, { recursive: true, force: true })
    const admitted = superStatus({ repo: pushed.product })
    expect(admitted.uninitializedSubmodules).toContain("packages/alpha")
    expect(admitted.submoduleProblems).toEqual([])
    // The same store with a remote that cannot be read is unknown, never "holds nothing".
    const pushedStore = join(pushed.product, ".git/modules/packages/alpha")
    // Write the store's config file directly: its core.worktree names the removed checkout, and an older
    // git (CI's ubuntu-latest) still enters it under --git-dir --bare and dies with "cannot chdir".
    git(
      pushed.product,
      "config",
      "--file",
      join(pushedStore, "config"),
      "remote.origin.url",
      join(pushed.alpha, "..", "gone"),
    )
    const unread = superStatus({ repo: pushed.product })
    expect(unread.uninitializedSubmodules).not.toContain("packages/alpha")
    expect(unread.submoduleProblems).toHaveLength(1)
    expect(unread.submoduleProblems[0]!.reason).toContain("what it holds is unknown")
    expect(unread.submoduleProblems[0]!.reason).toContain("did not answer ls-remote")

    const local = createProductFixture(fixtureRoot("module-status-local"))
    const localChild = join(local.product, "packages/alpha")
    writeFileSync(join(localChild, "local.txt"), "bytes that exist only here\n")
    git(localChild, "add", "-A")
    git(localChild, "commit", "-q", "-m", "local work")
    rmSync(localChild, { recursive: true, force: true })
    const stopped = superStatus({ repo: local.product })
    expect(stopped.uninitializedSubmodules).toEqual([])
    expect(stopped.submoduleProblems).toHaveLength(1)
    expect(stopped.submoduleProblems[0]!.reason).toContain(
      "holds 1 commit(s) outside its remote default branch, archive refs, available tags and matching GitSuper pins (remote origin main)",
    )
    expect(stopped.submoduleProblems[0]!.reason).toContain("submodule update --init packages/alpha")
  })
})
