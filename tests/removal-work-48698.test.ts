/**
 * @failure 48698: a worktree is checked, the removal waits for the writer lock, and then deletes without looking again:
 *          a commit, a file or a stash made in between is gone. 48167: a streamed Git read that loses its input answers
 *          "nothing found".
 * @level l1
 * @consumer `git super worktree remove`, `yrd env close` and Yrd's own close after a merge
 * @reach fs-walk <fixture-only: mkdtemp Git repositories and local bare remotes the test owns>
 * @testonly none
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { acquireExclusive } from "../src/exclusive.ts"
import { adaptProcessGit, createLocalGitProcess, type GitProcess } from "../src/process.ts"
import { shellQuote } from "../src/shell-command.ts"
import { createGitWorktreeStore, selectedCustodyAdapters } from "../src/worktree.ts"
import type { WorktreeRemovalProof } from "../src/worktree-removal.ts"
import { canonicalTmpdir, createRepository, git, retainRoot } from "./fixture.ts"

// Whether a checkout elsewhere can go depends on the host's own processes; these tests are about its work.
vi.mock("removely", async (original) => ({
  ...(await original<typeof import("removely")>()),
  inspectPathHolderCensus: async () => ({
    holders: [],
    coverage: { platform: "darwin", mechanism: "lsof", complete: true },
  }),
}))

const ALPHA = "packages/alpha"

function published(root: string, name: string): string {
  const remote = join(root, `${name}.git`)
  mkdirSync(remote, { recursive: true })
  git(remote, "init", "-q", "--bare", "-b", "main")
  const repo = join(root, name)
  createRepository(repo, "kept.txt", "before\n")
  git(repo, "remote", "add", "origin", remote)
  git(repo, "push", "-q", "origin", "main")
  return repo
}

/** A product with one submodule, everything on its remotes, and one worktree of it at `env`. */
async function withEnvironment(
  run: (at: Readonly<{ root: string; product: string; env: string }>) => Promise<void>,
): Promise<void> {
  const root = mkdtempSync(join(canonicalTmpdir(), "git-super-48698-"))
  try {
    published(root, "alpha")
    const product = published(root, "product")
    git(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", join(root, "alpha.git"), ALPHA)
    git(product, "commit", "-q", "-m", "add alpha")
    git(product, "push", "-q", "origin", "main")
    const env = join(root, "env")
    git(product, "worktree", "add", "-q", "--detach", env)
    git(env, "-c", "protocol.file.allow=always", "submodule", "update", "-q", "--init")
    await run({ root, product, env })
  } finally {
    // raw-delete-allow: this isolated mkdtemp root owns every path beneath it
    await rm(root, { recursive: true, force: true })
  }
}

/** Remove `env` and work in it: while somebody else holds the writer lock, or after the last look before deletion. */
async function removeWhile(
  at: Readonly<{ root: string; product: string; env: string }>,
  work: () => void,
  gitProcess: GitProcess = createLocalGitProcess(),
  moment: "waiting" | "admitted" = "waiting",
): Promise<string> {
  const lease = await acquireExclusive(
    join(at.product, ".git", "yrd-worktree-mutations"),
    { timeoutMs: 1_000 },
    "other",
  )
  let waited = false
  let admissions = 0
  const store = createGitWorktreeStore({
    repo: at.product,
    gitProcess,
    report: (line) => {
      if (waited || !line.includes("waiting for writer lock")) return
      waited = true
      if (moment === "waiting") work()
      lease.release()
    },
  })
  try {
    return await store
      .remove(at.env, {
        retention: { root: retainRoot(at.root), report: () => undefined },
        beforeRemove: async () => {
          if (++admissions === 2 && moment === "admitted") work()
        },
      })
      .then(
        () => "removed",
        (error: Error) => error.message,
      )
  } finally {
    if (!waited) lease.release()
    expect(waited, "the removal waited for the lock").toBe(true)
    if (moment === "admitted") expect(admissions, "the last admission was reached").toBe(2)
  }
}

const commit = (repo: string) => {
  writeFileSync(join(repo, "work.txt"), "work\n")
  git(repo, "add", "work.txt")
  git(repo, "commit", "-q", "-m", "work")
}

describe.each(["", ALPHA])("work that comes in while a removal waits, in %j", (component) => {
  const secret = (repo: string) => {
    writeFileSync(git(repo, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude"), "secret.txt\n")
    writeFileSync(join(repo, "secret.txt"), "only here\n")
  }
  it.each<[what: string, names: string, file: string, work: (repo: string) => void]>([
    ["a new file", "new file", "note.txt", (repo) => writeFileSync(join(repo, "note.txt"), "note\n")],
    ["a changed file", "changed file", "kept.txt", (repo) => writeFileSync(join(repo, "kept.txt"), "after\n")],
    ["an ignored file", "new ignored file", "secret.txt", secret],
  ])("%s after the last admission keeps the worktree and is named", async (_what, names, file, work) => {
    await withEnvironment(async (at) => {
      const repo = join(at.env, component)
      const said = await removeWhile(at, () => work(repo), createLocalGitProcess(), "admitted")
      expect(said).toContain("changed while its removal was under way")
      expect(said).toContain(`${names} ${JSON.stringify(join(component, file))}`)
      expect(existsSync(join(repo, file))).toBe(true)
      expect(git(at.product, "worktree", "list")).toContain(at.env)
    })
  })

  it.each<[what: string, names: string, work: (repo: string) => void]>([
    ["a new file", "note.txt", (repo) => writeFileSync(join(repo, "note.txt"), "note\n")],
    ["a changed file", "kept.txt", (repo) => writeFileSync(join(repo, "kept.txt"), "after\n")],
    ["a commit without a branch", "HEAD", (repo) => (git(repo, "checkout", "-q", "--detach"), commit(repo))],
    ["a commit on a new branch", "HEAD", (repo) => (git(repo, "checkout", "-q", "-b", "mine"), commit(repo))],
    [
      "a commit reset away again",
      "moved and came back",
      (repo) => (commit(repo), git(repo, "reset", "-q", "--hard", "HEAD~1")),
    ],
    ["an ignored file", "new ignored file", secret],
  ])("%s keeps the worktree and is named", async (_what, names, work) => {
    await withEnvironment(async (at) => {
      const repo = join(at.env, component)
      let before = ""
      const said = await removeWhile(at, () => {
        work(repo)
        before = `${git(repo, "rev-parse", "HEAD")} ${git(repo, "status", "--porcelain", "--ignored")}`
      })
      expect(said).toContain(names)
      if (component !== "") expect(said).toContain(component)
      expect(`${git(repo, "rev-parse", "HEAD")} ${git(repo, "status", "--porcelain", "--ignored")}`).toBe(before)
      expect(git(at.product, "worktree", "list")).toContain(at.env)
    })
  })
})

it("a folder Git can't look into keeps the worktree when it appears during the wait", async () => {
  await withEnvironment(async (at) => {
    const locked = join(at.env, "locked")
    const said = await removeWhile(
      at,
      () => {
        mkdirSync(locked)
        chmodSync(locked, 0)
      },
      createLocalGitProcess(),
      "admitted",
    )
    chmodSync(locked, 0o700)
    expect(said).toContain("Git now says: warning: could not open directory 'locked/'")
    expect(git(at.product, "worktree", "list")).toContain(at.env)
  })
})

it("a stash in a submodule keeps the worktree, and nothing at all lets it go", async () => {
  await withEnvironment(async (at) => {
    const alpha = join(at.env, ALPHA)
    const said = await removeWhile(at, () => {
      writeFileSync(join(alpha, "kept.txt"), "stashed\n")
      git(alpha, "stash", "push", "-q")
    })
    expect(said).toContain("refs/stash")
    git(alpha, "stash", "drop", "-q")
    expect(await removeWhile(at, () => undefined)).toBe("removed")
    expect(existsSync(at.env)).toBe(false)
  })
})

it("the checkout a removed submodule left behind is watched too, and goes when nobody touches it", async () => {
  await withEnvironment(async (at) => {
    git(at.product, "rm", "-q", "-f", ALPHA)
    git(at.product, "commit", "-q", "-m", "drop alpha")
    git(at.product, "push", "-q", "origin", "main")
    git(at.env, "merge", "-q", "--ff-only", "main")
    const alpha = join(at.env, ALPHA)
    expect(git(at.env, "status", "--porcelain", "--untracked-files=all")).toContain(`?? ${ALPHA}/`)
    const note = join(alpha, "note.txt")
    const file = await removeWhile(at, () => writeFileSync(note, "note\n"), createLocalGitProcess(), "admitted")
    expect(file).toContain(`new file "${ALPHA}/note.txt"`)
    expect(existsSync(note)).toBe(true)
    await rm(note)
    const head = git(alpha, "rev-parse", "HEAD")
    const made = await removeWhile(
      at,
      () => git(alpha, "commit", "-q", "--allow-empty", "-m", "late"),
      createLocalGitProcess(),
      "admitted",
    )
    expect(made).toContain(`${ALPHA}/.git/logs/HEAD`)
    git(alpha, "reset", "-q", "--hard", head)
    expect(await removeWhile(at, () => undefined)).toBe("removed")
  })
})

it("a Git process that captures instead of streaming finds the same", async () => {
  await withEnvironment(async (at) => {
    const local = createLocalGitProcess()
    const said = await removeWhile(
      at,
      () => writeFileSync(join(at.env, "note.txt"), "note\n"),
      { run: local.run },
      "admitted",
    )
    expect(said).toContain('new file "note.txt"')
  })
})

describe("the walk over every component commit can be left out", () => {
  it.each([true, false])("and then the certificate claims no such proof (walk %j)", async (walk) => {
    await withEnvironment(async ({ root, product, env }) => {
      const walks: string[] = []
      const local = createLocalGitProcess()
      const lines: string[] = []
      const proofs: WorktreeRemovalProof[] = []
      const store = createGitWorktreeStore({
        repo: product,
        report: (line) => void lines.push(line),
        gitProcess: {
          ...local,
          stream: (request) => {
            if (request.args.includes("--batch-all-objects")) walks.push(request.repo)
            return local.stream!(request)
          },
        },
      })
      const outcome = await store.remove(env, {
        retention: { root: retainRoot(root), report: (proof) => void proofs.push(proof) },
        componentCustody: { primaryRoot: product, targetBranch: "main", ...(walk ? {} : { walk: false }) },
      })
      expect(outcome ?? {}).not.toHaveProperty("custodyRefusal")
      expect(existsSync(env)).toBe(false)
      expect(walks.length > 0).toBe(walk)
      expect(proofs).toHaveLength(1)
      if (walk) expect(proofs[0]?.componentCustody).toMatchObject({ effectiveCommitCount: expect.any(Number) })
      else expect(proofs[0]?.componentCustody).toBe("walk not run")
      expect(lines.join("").includes("get a name in the store that stays")).toBe(!walk)
    })
  })
})

describe("a commit that only the worktree names", () => {
  const removed = async (product: string, env: string) => {
    const lines: string[] = []
    const store = createGitWorktreeStore({
      repo: product,
      gitProcess: createLocalGitProcess(),
      report: (line) => void lines.push(line),
    })
    await store.remove(env)
    return lines.join("")
  }
  const names = (product: string) => git(product, "for-each-ref", "--format=%(refname)", "refs/archive")

  it("gets one archive ref, however many worktrees stand on it, and the line says how to bring it back", async () => {
    await withEnvironment(async ({ root, product, env }) => {
      git(env, "commit", "-q", "--allow-empty", "-m", "only here")
      const sha = git(env, "rev-parse", "HEAD")
      const second = join(root, "second")
      git(product, "worktree", "add", "-q", "--detach", second, sha)
      const said = await removed(product, env)
      expect(names(product)).toBe(`refs/archive/preserve-worktree/${sha}`)
      const back = /git -C \S+ branch <name> [0-9a-f]+/u.exec(said)?.[0]
      expect(back).toBeDefined()
      git(
        product,
        ...back!
          .split(" ")
          .slice(3)
          .map((part) => part.replace("<name>", "back")),
      )
      expect(git(product, "rev-parse", "back")).toBe(sha)
      expect(await removed(product, second)).not.toContain("preserve-worktree")
      expect(names(product)).toBe(`refs/archive/preserve-worktree/${sha}`)
    })
  })

  const removable = async (at: Readonly<{ root: string; product: string; env: string }>, lines: string[] = []) => {
    // What Yrd's automatic close asks for: a copy only when something looks unpublished, and no walk.
    await createGitWorktreeStore({
      repo: at.product,
      gitProcess: createLocalGitProcess(),
      report: (line) => void lines.push(line),
    }).remove(at.env, {
      retention: { root: retainRoot(at.root), report: () => undefined },
      componentCustody: { primaryRoot: at.product, targetBranch: "main", walk: false },
    })
    return lines.join("")
  }

  it.each<[knownBy: string, make: (alpha: string) => string]>([
    [
      "a log",
      (alpha) => {
        commit(alpha)
        const sha = git(alpha, "rev-parse", "HEAD")
        git(alpha, "reset", "-q", "--hard", "HEAD~1")
        return sha
      },
    ],
    [
      "a tag",
      (alpha) => {
        const sha = git(alpha, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "tagged")
        git(alpha, "tag", "-a", "-m", "mine", "mine", sha)
        return sha
      },
    ],
    ["nothing at all", (alpha) => git(alpha, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "no name, no log")],
    [
      "the log of a checkout elsewhere",
      (alpha) => {
        // Its store is the worktree's own, so it's removed along with the worktree, and its log first of all.
        const elsewhere = join(alpha, "..", "..", "..", "elsewhere")
        git(alpha, "worktree", "add", "-q", "--detach", elsewhere, "HEAD")
        commit(elsewhere)
        const sha = git(elsewhere, "rev-parse", "HEAD")
        git(elsewhere, "reset", "-q", "--hard", "HEAD~1")
        return sha
      },
    ],
    [
      "a store inside the store",
      (alpha) => {
        const inner = join(git(alpha, "rev-parse", "--absolute-git-dir"), "modules", "inner")
        git(alpha, "clone", "-q", "--bare", alpha, inner)
        const sha = git(inner, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "inner")
        git(inner, "update-ref", "refs/heads/mine", sha)
        return sha
      },
    ],
  ])("in a component gets its name in the component's lasting store, known only by %s", async (_knownBy, make) => {
    await withEnvironment(async (at) => {
      const lasting = git(join(at.product, ALPHA), "rev-parse", "--path-format=absolute", "--git-common-dir")
      if (_knownBy.startsWith("a store"))
        git(at.product, "clone", "-q", "--bare", lasting, join(lasting, "modules/inner"))
      const sha = make(join(at.env, ALPHA))
      const said = await removable(at)
      expect(existsSync(at.env)).toBe(false)
      const store = _knownBy.startsWith("a store") ? join(lasting, "modules/inner") : lasting
      expect(git(store, "rev-parse", `refs/archive/preserve-worktree/${sha}^{commit}`)).toBe(sha)
      expect(git(store, "rev-list", sha)).toContain(sha)
      expect(said).toContain(`commit ${sha.slice(0, 12)} was on no branch or tag that stays`)
      expect(said).toContain(`All of them: git -C ${shellQuote(store)} for-each-ref refs/archive/preserve-worktree`)
      expect(git(store, "for-each-ref", "refs/archive").split("\n")).toHaveLength(1)
    })
  })

  it("that nothing names stays unnamed when the component's lasting store has it already", async () => {
    await withEnvironment(async (at) => {
      const lasting = git(join(at.product, ALPHA), "rev-parse", "--path-format=absolute", "--git-common-dir")
      const store = git(join(at.env, ALPHA), "rev-parse", "--absolute-git-dir")
      const sha = git(lasting, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "of the lasting store")
      writeFileSync(join(store, "objects/info/alternates"), join(lasting, "objects") + "\n")
      expect(git(store, "cat-file", "-t", sha)).toBe("commit")
      expect(await removable(at)).not.toContain("preserve-worktree")
      expect(existsSync(at.env)).toBe(false)
      expect(git(lasting, "for-each-ref", "refs/archive")).toBe("")
    })
  })

  it.each(["held", "alone"])("in a component is looked for in the main checkout's own copy too: %s", async (state) => {
    await withEnvironment(async (at) => {
      // A queue's clone has a component's store in its checkout, not under .git/modules.
      const inCheckout = join(at.product, ALPHA)
      const lasting = join(at.product, ".git", "modules", ALPHA)
      git(at.product, "config", "--file", join(lasting, "config"), "--unset", "core.worktree")
      await rm(join(inCheckout, ".git"))
      renameSync(lasting, join(inCheckout, ".git"))
      const alpha = join(at.env, ALPHA)
      git(alpha, "update-ref", "-d", "refs/heads/main")
      git(alpha, "commit", "-q", "--allow-empty", "-m", "composed here")
      const commit = git(alpha, "rev-parse", "HEAD")
      if (state === "held") git(inCheckout, "fetch", "-q", alpha, "HEAD:refs/yrd/pins/one")

      const lines: string[] = []
      const gitProcess = createLocalGitProcess()
      await createGitWorktreeStore({ repo: at.product, gitProcess, report: (line) => lines.push(line) }).remove(at.env)

      expect(existsSync(at.env)).toBe(false)
      expect(git(inCheckout, "cat-file", "-t", commit)).toBe("commit")
      const name = `refs/archive/preserve-worktree/${commit}`
      expect(git(inCheckout, "for-each-ref", "--format=%(refname)", name)).toBe(state === "held" ? "" : name)
      if (state === "alone") expect(lines.join("")).toContain(inCheckout)
    })
  })

  it("gets none in a throwaway worktree, which its caller made for itself", async () => {
    await withEnvironment(async (at) => {
      git(at.env, "commit", "-q", "--allow-empty", "-m", "a queue's trial")
      git(join(at.env, ALPHA), "commit", "-q", "--allow-empty", "-m", "a trial in a component")

      const store = createGitWorktreeStore({ repo: at.product, gitProcess: createLocalGitProcess() })
      await store.remove(at.env, { throwaway: true })

      expect(existsSync(at.env)).toBe(false)
      expect(git(at.product, "for-each-ref", "refs/archive")).toBe("")
      expect(git(join(at.product, ALPHA), "for-each-ref", "refs/archive")).toBe("")
    })
  })

  it.each(["root", "component"])("that can't get its name keeps the worktree (%s)", async (where) => {
    await withEnvironment(async (at) => {
      const repo = where === "root" ? at.env : join(at.env, ALPHA)
      const common = where === "root" ? join(at.product, ".git") : join(at.product, ".git", "modules", ALPHA)
      let sha = git(repo, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "only here")
      if (where === "root") git(repo, "checkout", "-q", sha)
      else {
        commit(repo)
        sha = git(repo, "rev-parse", "HEAD")
        git(repo, "reset", "-q", "--hard", "HEAD~1")
      }
      // Somebody else is writing that very name.
      mkdirSync(join(common, "refs/archive/preserve-worktree"), { recursive: true })
      writeFileSync(join(common, `refs/archive/preserve-worktree/${sha}.lock`), "")
      await expect(removable(at)).rejects.toThrow(`preserve-worktree/${sha}`)
      expect(git(repo, "cat-file", "-t", sha)).toBe("commit")
      expect(git(at.product, "worktree", "list")).toContain(at.env)
      expect(git(at.env, "status", "--porcelain")).toBe("")
    })
  })

  it("in the stores of a worktree whose folder is already gone gets its name too", async () => {
    await withEnvironment(async ({ product, env }) => {
      const alpha = join(env, ALPHA)
      commit(alpha)
      const sha = git(alpha, "rev-parse", "HEAD")
      git(alpha, "reset", "-q", "--hard", "HEAD~1")
      await rm(env, { recursive: true })
      const store = createGitWorktreeStore({ repo: product, gitProcess: createLocalGitProcess() })
      await store.recoverDestroyed(env)
      expect(git(product, "worktree", "list")).not.toContain(env)
      expect(git(join(product, ALPHA), "rev-parse", `refs/archive/preserve-worktree/${sha}`)).toBe(sha)
    })
  })

  it("gets none when a branch, a tag or the server has it", async () => {
    await withEnvironment(async ({ product, env }) => {
      git(env, "commit", "-q", "--allow-empty", "-m", "tagged")
      git(env, "tag", "kept")
      expect(await removed(product, env)).not.toContain("preserve-worktree")
      expect(names(product)).toBe("")
    })
  })
})

describe("input for a streamed read (#48167)", () => {
  const count = async (gitProcess: GitProcess, repo: string) => {
    const { stream } = selectedCustodyAdapters(gitProcess, repo, process.env, undefined, Date.now() + 20_000)
    const roots = (async function* () {
      yield `${git(repo, "rev-parse", "HEAD")}\n`
    })()
    const read = stream(["rev-list", "--stdin"], { stdin: roots })
    let lines = 0
    for await (const line of read.lines) if (line !== "") lines++
    expect((await read.outcome).code).toBe(0)
    return lines
  }

  it("reaches Git, and a process that can't hand it on refuses instead of finding nothing", async () => {
    await withEnvironment(async ({ product }) => {
      const local = createLocalGitProcess()
      expect(await count(local, product)).toBe(2)
      await expect(count({ run: local.run, stream: local.stream! }, product)).rejects.toThrow("can't hand input")
      expect(adaptProcessGit({ run: () => Promise.reject(new Error("unused")) }).streamsInput).toBeUndefined()
    })
  })
})

describe("a read that never started (#37965)", () => {
  const run = createLocalGitProcess().run
  const refused = () => {
    throw new Error("no room for a process")
  }

  it.each([
    { why: "no room for a process", gitProcess: { run, stream: refused } },
    { why: "does not support bounded output streaming", gitProcess: { run } },
  ])("says so in `failure`, so nobody takes it for Git's own answer: $why", async ({ why, gitProcess }) => {
    const selected = selectedCustodyAdapters(gitProcess, "/", process.env, undefined, Date.now() + 20_000)
    const result = await selected.run(["rev-parse", "HEAD"])
    expect(result.failure).toContain(why)
  })
})
