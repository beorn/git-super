/**
 * @failure 48697: the preview of a removal says nothing, and the removal then refuses; or a component whose checkout was
 *          interrupted before its first commit blocks the removal although it holds nothing but its pin.
 * @level l1
 * @consumer `git super worktree remove --dry-run`, which people read before the removal itself
 * @reach fs-walk <fixture-only: mkdtemp Git repositories and local bare remotes the test owns>
 * @testonly none
 */
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs"
import { rm } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it, vi } from "vitest"
import { createLocalGitProcess } from "../src/process.ts"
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

type Places = Readonly<{ product: string; env: string; admin: string; store: string }>

/** What `git submodule update` leaves when it's stopped between cloning alpha and its first checkout, files already there. */
function interrupted({ product, env, store }: Places): void {
  for (const own of ["objects", "logs", "index", "refs/heads", "ORIG_HEAD", "COMMIT_EDITMSG"])
    rmSync(join(store, own), { recursive: true, force: true })
  mkdirSync(join(store, "objects/info"), { recursive: true })
  mkdirSync(join(store, "refs/heads"))
  writeFileSync(join(store, "objects/info/alternates"), `${join(product, ".git/modules/alpha/objects")}\n`)
  writeFileSync(join(store, "HEAD"), "ref: refs/heads/master\n")
  const packed = existsSync(join(store, "packed-refs")) ? readFileSync(join(store, "packed-refs"), "utf8") : ""
  writeFileSync(join(store, "packed-refs"), packed.replace(/^\S+ refs\/heads\/.*\n/gmu, ""))
  expect(() => git(join(env, "alpha"), "rev-parse", "--verify", "HEAD")).toThrow()
}

/** An environment that `change` was at: the reason its preview gives, then the reason of the removal, undefined when it went. */
async function both(change: (places: Places) => void, retained: boolean, late?: (places: Places) => void) {
  const root = mkdtempSync(join(canonicalTmpdir(), "git-super-48697-preview-"))
  try {
    published(root, "alpha")
    const product = published(root, "product")
    git(product, ...LOCAL, "submodule", "add", "-q", join(root, "alpha.git"), "alpha")
    writeFileSync(join(product, ".gitignore"), "*.log\n")
    git(product, "add", ".gitignore")
    git(product, "commit", "-q", "-m", "alpha")
    git(product, "push", "-q", "origin", "main")
    const env = join(root, "env")
    git(product, "worktree", "add", "-q", "--detach", env)
    git(env, ...LOCAL, "submodule", "update", "-q", "--init")
    const admin = git(env, "rev-parse", "--absolute-git-dir")
    const places = { product, env, admin, store: git(join(env, "alpha"), "rev-parse", "--absolute-git-dir") }
    change(places)
    let admissions = 0
    const store = createGitWorktreeStore({
      repo: product,
      gitProcess: createLocalGitProcess(),
      report: () => undefined,
    })
    const kept = retainRoot(root)
    const remove = async (dryRun: boolean): Promise<string | undefined> => {
      const retention = retained ? { retention: { root: kept, report: () => undefined } } : {}
      try {
        await store.remove(env, {
          ...retention,
          dryRun,
          beforeRemove: async () => {
            if (!dryRun && ++admissions === 2) late?.(places)
          },
        })
        return undefined
      } catch (error) {
        // The removal has taken its own locks by then, and adds where they are.
        return String(error)
          .replace(/^Error: /u, "")
          .replace(/; writer lock paths created by this removal.*$/su, "")
      }
    }
    const preview = await remove(true)
    expect(existsSync(join(env, "kept.txt"))).toBe(true)
    const real = await remove(false)
    return { preview, real, there: existsSync(env) }
  } finally {
    // raw-delete-allow: this isolated mkdtemp root owns every path beneath it
    await rm(root, { recursive: true, force: true })
  }
}

const alpha = (places: Places, file: string) => join(places.env, "alpha", file)

const GOES: readonly [string, (places: Places) => void, readonly RegExp[]][] = [
  ["nothing was done in it", () => undefined, []],
  [
    "a component has no commit, and holds only its pin",
    interrupted,
    [/^git-super: retained compaction failed for .*\/alpha: compact: rev-parse HEAD failed/u],
  ],
]

const STAYS: readonly [string, (places: Places) => void, RegExp][] = [
  [
    "a component with its whole Git store in its own folder",
    (at) => {
      rmSync(join(at.env, "alpha"), { recursive: true })
      git(at.env, "clone", "-q", join(at.product, "../alpha.git"), "alpha")
    },
    /alpha keeps its whole Git store in its own folder, alpha\/\.git, and would lose it/u,
  ],
  [
    "a changed file in a component without a commit",
    (at) => (interrupted(at), writeFileSync(alpha(at, "kept.txt"), "work\n")),
    /it holds "kept\.txt", which isn't the pinned file/u,
  ],
  [
    "a new file in a component without a commit",
    (at) => (interrupted(at), writeFileSync(alpha(at, "new.txt"), "work\n")),
    /it holds "new\.txt"/u,
  ],
  [
    "a missing file in a component without a commit",
    (at) => (interrupted(at), rmSync(alpha(at, "kept.txt"))),
    /it holds "kept\.txt"/u,
  ],
  [
    "a file's mode in a component without a commit",
    (at) => (interrupted(at), chmodSync(alpha(at, "kept.txt"), 0o755)),
    /it holds "kept\.txt"/u,
  ],
  [
    "an object in the store of a component without a commit",
    (at) => {
      interrupted(at)
      writeFileSync(join(at.product, ".git/draft"), "work\n")
      git(join(at.env, "alpha"), "hash-object", "-w", join(at.product, ".git/draft"))
    },
    /it holds objects\/[0-9a-f/]+ in its own store/u,
  ],
  [
    "a name in the store of a component without a commit",
    (at) => {
      const pin = git(join(at.env, "alpha"), "rev-parse", "HEAD")
      interrupted(at)
      git(join(at.env, "alpha"), "-c", "core.logAllRefUpdates=false", "update-ref", "refs/heads/feature", pin)
    },
    /it holds refs\/heads\/feature in its own store/u,
  ],
  [
    "a packed name in the store of a component without a commit",
    (at) => {
      const pin = git(join(at.env, "alpha"), "rev-parse", "HEAD")
      interrupted(at)
      appendFileSync(join(at.store, "packed-refs"), `${pin} refs/heads/feature\n`)
    },
    /it holds refs\/heads\/feature in its own store/u,
  ],
  [
    "a file where a component without a commit has a component of its own",
    (at) => {
      const checkout = join(at.env, "alpha")
      const pin = git(checkout, "rev-parse", "HEAD")
      writeFileSync(join(checkout, ".gitmodules"), '[submodule "inner"]\n\tpath = inner\n\turl = ../inner.git\n')
      git(checkout, "add", ".gitmodules")
      git(checkout, "update-index", "--add", "--cacheinfo", `160000,${pin},inner`)
      git(checkout, "commit", "-q", "-m", "inner")
      git(checkout, "push", "-q", "origin", "HEAD:main")
      git(join(at.product, "alpha"), "fetch", "-q", "origin")
      git(at.env, "add", "alpha")
      git(at.env, "commit", "-q", "-m", "alpha has a component")
      interrupted(at)
      mkdirSync(join(checkout, "inner"), { recursive: true })
      writeFileSync(join(checkout, "inner/new.txt"), "work\n")
    },
    /it holds a component of its own at inner/u,
  ],
  [
    "a log in the store of a component without a commit",
    (at) => (interrupted(at), mkdirSync(join(at.store, "logs")), writeFileSync(join(at.store, "logs/HEAD"), "x\n")),
    /it holds logs\/HEAD in its own store/u,
  ],
  [
    "a component without a commit whose pin can't be read",
    (at) => (interrupted(at), rmSync(join(at.store, "objects/info/alternates"))),
    /it holds what can't be compared/u,
  ],
  ["a changed file", (at) => writeFileSync(join(at.env, "kept.txt"), "work\n"), /kept\.txt/u],
  ["a new file", (at) => writeFileSync(join(at.env, "new.txt"), "work\n"), /new\.txt/u],
  ["a changed file in a component", (at) => writeFileSync(alpha(at, "kept.txt"), "work\n"), /kept\.txt/u],
  ["a lock", (at) => void git(at.product, "worktree", "lock", "--reason", "in use", at.env), /in use/u],
  ["another program's Git lock file", (at) => writeFileSync(join(at.admin, "index.lock"), ""), /index\.lock/u],
]

describe("a removal and its preview", () => {
  describe.each([true, false])("with a retained copy: %s", (retained) => {
    it.each(GOES)(
      "both go when %s",
      async (_what, change, warnings) => {
        const warned = vi.spyOn(console, "warn").mockImplementation(() => undefined)
        try {
          expect(await both(change, retained)).toEqual({ preview: undefined, real: undefined, there: false })
          expect(warned.mock.calls.flat()).toEqual(retained ? warnings.map((said) => expect.stringMatching(said)) : [])
        } finally {
          warned.mockRestore()
        }
      },
      30_000,
    )
  })

  it.each(STAYS)(
    "the preview gives the removal's own reason: %s",
    async (_what, change, reason) => {
      const { preview, real, there } = await both(change, true)
      expect(real).toMatch(reason)
      expect(preview).toBe(real)
      expect(there).toBe(true)
    },
    30_000,
  )

  it("a file that comes into a component without a commit after the last look but one keeps the worktree", async () => {
    const { preview, real, there } = await both(interrupted, true, (at) =>
      writeFileSync(alpha(at, "late.txt"), "work\n"),
    )
    expect(preview).toBeUndefined()
    expect(real).toMatch(/alpha has no commit, and it holds "late\.txt"/u)
    expect(there).toBe(true)
  }, 30_000)

  it("without a retained copy the preview says that no store stays to keep a commit in", async () => {
    const { preview, real, there } = await both(({ product, env }) => {
      git(join(env, "alpha"), "commit", "-q", "--allow-empty", "-m", "work")
      git(join(env, "alpha"), "reset", "-q", "--hard", "HEAD~1")
      git(join(env, "alpha"), "update-ref", "-d", "refs/heads/main")
      renameSync(join(product, ".git/modules/alpha"), join(product, ".git/alpha-away"))
    }, false)
    expect(real).toMatch(/there is no lasting store at/u)
    expect(preview).toBe(real)
    expect(there).toBe(true)
  }, 30_000)
})
