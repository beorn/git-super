import {
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  rmdirSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { ARCHIVE_REF_PREFIX, DURABLE_GIT_CONFIG, WORKTREE_COMMIT_REF_PREFIX } from "./archive-ref.ts"
import { shellQuote } from "./shell-command.ts"
import type { Git } from "./worktree.ts"

/** A commit that got a name because its worktree was the last to know it, and the repository that has it now. */
export type KeptCommit = Readonly<{ repository: string; commit: string }>

/** One Git call and the lines it says. Throws unless Git answered in full. */
export type CopyGit = (args: readonly string[], stdin?: string) => Promise<readonly string[]>

const COMMIT = /^(?!0+$)[0-9a-f]{40,64}$/u

/** Every Git store under a worktree's own `modules/`, the stores inside a store included, with its component's path. */
function storesUnder(directory: string, component = ""): { store: string; component: string }[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    if (!entry.isDirectory()) return []
    const path = join(directory, entry.name)
    const at = join(component, entry.name)
    // A store of its own, or the administration of a checkout linked to a store elsewhere.
    if (existsSync(join(path, "HEAD")))
      return [{ store: path, component: at }, ...storesUnder(join(path, "modules"), at)]
    return storesUnder(path, at)
  })
}

function filesUnder(directory: string): string[] {
  if (!existsSync(directory)) return []
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    return entry.isDirectory() ? filesUnder(path) : [path]
  })
}

/** Commits a HEAD and the logs beside it name: what was amended, rebased or reset away is only in a log. */
function namedByFiles(admin: string): string[] {
  const head = existsSync(join(admin, "HEAD")) ? readFileSync(join(admin, "HEAD"), "utf8").trim() : ""
  const remotes = join(admin, "logs", "refs", "remotes") + sep
  const logged = filesUnder(join(admin, "logs"))
    .filter((file) => !file.startsWith(remotes))
    .flatMap((file) => readFileSync(file, "utf8").split("\n"))
    .flatMap((line) => line.split(" ", 2))
  return [head, ...logged].filter((name) => COMMIT.test(name))
}

const inStore = (store: string, args: readonly string[]) => [
  "--no-replace-objects",
  "--git-dir",
  store,
  "--work-tree",
  store,
  ...args,
]

const ONLY_COMMITS = [
  "cat-file",
  "--batch-all-objects",
  "--unordered",
  "--filter=object:type=commit",
  "--batch-check=%(objectname)",
] as const

async function commitsOnlyIn(git: CopyGit, store: string, lasting: string | undefined) {
  const commits = (await git(inStore(store, ONLY_COMMITS))).filter((line) => COMMIT.test(line))
  if (lasting === undefined || commits.length === 0) return commits
  const looked = await git(inStore(lasting, ["cat-file", "--batch-check=%(objectname)"]), `${commits.join("\n")}\n`)
  return looked.flatMap((line) => (line.endsWith(" missing") ? [line.split(" ", 1)[0]!] : []))
}

/** The store that stays for one under `modules`, whether that one holds objects itself, and where a store was looked for. */
function lastingStoreOf(modules: string, commonDir: string, store: string, component: string) {
  // Only the administration of a checkout is here; its store is elsewhere and keeps its own refs.
  const pointer = join(store, "commondir")
  const shared = existsSync(pointer) ? resolve(store, readFileSync(pointer, "utf8").trim()) : undefined
  // That store is in the same list itself, with this checkout's HEAD and log.
  const listed =
    shared !== undefined && !relative(modules, shared).startsWith("..") && !isAbsolute(relative(modules, shared))
  const inMain = [join(commonDir, "modules", relative(modules, store)), join(dirname(commonDir), component, ".git")]
  const places = shared === undefined ? inMain : [shared]
  const [lasting, ...others] = places.filter((place) => existsSync(join(place, "HEAD")))
  return { listed, own: shared === undefined, places, lasting, others }
}

async function refsOf(git: CopyGit, store: string): Promise<string[]> {
  const listed = await git(inStore(store, ["for-each-ref", "--format=%(objectname) %(refname)"]))
  return listed
    .filter((line) => line !== "" && !/^\S+ refs\/(?:remotes|git-super\/pins)\//u.test(line))
    .map((line) => line.split(" ", 1)[0]!)
}

function namedByCheckouts(store: string): string[] {
  const checkouts = join(store, "worktrees")
  const linked = existsSync(checkouts) ? readdirSync(checkouts).map((name) => join(checkouts, name)) : []
  return [store, ...linked].flatMap(namedByFiles)
}

/** The newest of every row of commits that `known` reaches and `held` doesn't: a name on it holds the ones before. */
async function tipsBeyond(git: CopyGit, store: string, known: readonly string[], held: readonly string[]) {
  // --ignore-missing: a log can name a commit that was already collected, and that's in no store any more.
  const walked = await git(
    inStore(store, ["rev-list", "--ignore-missing", "--parents", "--stdin"]),
    `${[...known, "--not", ...new Set(held)].filter(Boolean).join("\n")}\n`,
  )
  const alone = walked.filter((line) => line !== "").map((line) => line.split(" "))
  const parents = new Set(alone.flatMap((line) => line.slice(1)))
  return alone.map((line) => line[0]!).filter((commit) => !parents.has(commit))
}

/** Give `tips`, which `from` can read, their names in `lasting`. The names are written into `from` first. */
async function nameIn(git: CopyGit, from: string, lasting: string, tips: readonly string[], held: readonly string[]) {
  const names = tips.map((commit) => `${WORKTREE_COMMIT_REF_PREFIX}/${commit}`)
  await git(
    inStore(from, ["update-ref", "--stdin"]),
    names.map((name, index) => `update ${name} ${tips[index]!}\n`).join(""),
  )
  // Through a file: serving a fetch, Git would step into the store's checkout, which is already moved away.
  const bundle = join(from, "keep-commits.bundle")
  await git(
    inStore(from, ["bundle", "create", "--quiet", bundle, "--ignore-missing", "--stdin"]),
    `${[...names, "--not", ...new Set(held)].filter(Boolean).join("\n")}\n`,
  )
  await git(
    inStore(lasting, [
      ...DURABLE_GIT_CONFIG,
      "fetch",
      "--quiet",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      "--refmap=",
      bundle,
      ...names.map((name) => `${name}:${name}`),
    ]),
  )
}

/**
 * The worktree's own component stores are deleted with it. Every commit in them that neither the component's lasting
 * store in the main repository nor the server's branches hold gets a name in that lasting store first, whatever knew it:
 * a branch, a tag, a stash, a note, a detached HEAD, only a log, or nothing at all (#48698). Throws when one can't be kept: the caller
 * must then keep the worktree. `copied` says that a retained copy holds these stores, so a component without a lasting
 * store loses nothing. Every call names its store itself and runs from the main repository: a caller's Git process may
 * answer for that one only.
 */
export async function keepComponentCommits(
  mainGit: Git,
  adminDir: string,
  commonDir: string,
  copied: boolean,
  preview = false,
): Promise<readonly KeptCommit[]> {
  const git: CopyGit = async (args, stdin) => {
    const options = stdin === undefined ? undefined : { stdin }
    return (await mainGit.run(commonDir, args, false, undefined, options)).stdout.split("\n")
  }
  const kept: KeptCommit[] = []
  const modules = join(adminDir, "modules")
  for (const { store, component } of storesUnder(modules)) {
    const { listed, own, places, lasting, others } = lastingStoreOf(modules, commonDir, store, component)
    if (listed) continue
    const refs = own ? await refsOf(git, store) : []
    const unnamed = own ? await commitsOnlyIn(git, store, lasting) : []
    const known = [...new Set([...refs, ...namedByCheckouts(store), ...unnamed])]
    if (known.length === 0) continue
    const namesIn = (place: string) => git(inStore(place, ["for-each-ref", "--format=%(objectname)"]))
    const lastingRefs = lasting === undefined ? [] : await namesIn(lasting)
    const otherRefs = (await Promise.all(others.map(namesIn))).flat()
    const tips = await tipsBeyond(git, store, known, ["--remotes", ...lastingRefs, ...otherRefs])
    if (tips.length === 0) continue
    if (lasting === undefined) {
      if (copied) continue
      throw new Error(
        `${store} holds ${String(tips.length)} commit(s) nothing else has (e.g. ${tips[0]!.slice(0, 12)}), and there is no lasting store at ${places.join(" or ")} to keep them in; worktree kept`,
      )
    }
    if (!preview) await nameIn(git, store, lasting, tips, lastingRefs)
    kept.push(...tips.map((commit) => ({ repository: lasting, commit })))
  }
  return kept
}

/** The commits that only the logs and other files in `adminDir` name: nothing in the store at `commonDir` reaches them. */
export async function commitsOnlyInLogs(mainGit: Git, commonDir: string, adminDir: string): Promise<readonly string[]> {
  const known = [...new Set(namedByFiles(adminDir))]
  if (known.length === 0) return []
  const args = ["rev-list", "--ignore-missing", "--stdin"]
  const listed = await mainGit.run(commonDir, args, false, undefined, { stdin: `${known.join("\n")}\n--not\n--all\n` })
  return listed.stdout.split("\n").filter((line) => line !== "")
}

/** An empty repository that sees exactly the objects lying in `objects` itself, without what that one borrows. */
async function viewOf(git: CopyGit, view: string, objects: string | undefined, named: readonly string[]) {
  const format = named.some((commit) => commit.length === 64) ? "sha256" : "sha1"
  await git(["init", "--quiet", "--bare", "--template=", `--object-format=${format}`, view])
  if (objects === undefined) return view
  for (const entry of readdirSync(objects, { withFileTypes: true })) {
    if (entry.name !== "pack" && !/^[0-9a-f]{2}$/u.test(entry.name)) continue
    if (!entry.isDirectory()) throw new Error(`${join(objects, entry.name)} is no directory of its own`)
    if (entry.name === "pack") rmdirSync(join(view, "objects", "pack"))
    symlinkSync(join(objects, entry.name), join(view, "objects", entry.name))
  }
  return view
}

/**
 * The store at `store` is about to lose the store it borrows from. Its own commits that no name reaches get archive names
 * here, so that the repack that follows copies the parents and files they borrowed too (#48697). Throws when one of them
 * can't be read whole, after the others have their names: the caller must then keep the lender.
 */
export async function nameOwnCommits(git: CopyGit, store: string): Promise<void> {
  const scratch = mkdtempSync(join(store, "unnamed-"))
  try {
    const named = (await git(inStore(store, ["for-each-ref", "--format=%(objectname)"]))).filter(Boolean)
    const reached = new Set(
      named.length === 0 ? [] : await git(inStore(store, ["rev-list", "--stdin"]), named.join("\n")),
    )
    const view = await viewOf(git, join(scratch, "view"), join(store, "objects"), named)
    const own = (await git(inStore(view, ONLY_COMMITS))).filter((line) => COMMIT.test(line) && !reached.has(line))
    if (own.length === 0) return
    const broken = await unreadable(git, store, own, named)
    const whole = own.filter((commit) => !broken.includes(commit))
    if (whole.length > 0) {
      const tips = await tipsBeyond(git, store, whole, named)
      const names = tips.map((commit) => `update ${WORKTREE_COMMIT_REF_PREFIX}/${commit} ${commit}\n`)
      await git(inStore(store, ["update-ref", "--stdin"]), names.join(""))
    }
    if (broken.length > 0) {
      throw new Error(
        `${store} holds ${String(broken.length)} commit(s) on no branch or tag that couldn't be read whole (${broken.map((commit) => commit.slice(0, 12)).join(", ")})`,
      )
    }
  } finally {
    // raw-delete-allow: this call's own mkdtemp folder; its links to the store's objects are removed, never followed.
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Those of `commits` that Git couldn't read whole in `store`: a parent, a folder or a file is missing, or it took too long. */
async function unreadable(git: CopyGit, store: string, commits: readonly string[], named: readonly string[]) {
  const read = (some: readonly string[]) =>
    git(
      inStore(store, ["rev-list", "--objects", "--quiet", "--stdin"]),
      `${[...some, "--not", ...named].join("\n")}\n`,
    ).then(
      () => true,
      () => false,
    )
  if (await read(commits)) return []
  const broken: string[] = []
  for (const commit of commits) if (!(await read([commit]))) broken.push(commit)
  return broken
}

/** The lines of an alternates file that lets a view of `objects` read on where the copy itself did. */
function lendersOf(objects: string, lasting: string): string {
  const file = join(objects, "info", "alternates")
  const declared = existsSync(file) ? readFileSync(file, "utf8").split("\n") : []
  const lenders = declared.filter((line) => isAbsolute(line) && existsSync(line))
  return `${[...new Set([join(lasting, "objects"), ...lenders])].join("\n")}\n`
}

/**
 * Read every object that `commits` reach and `held` doesn't in full, out of `store` into a pack at `scratch`. An
 * object with the wrong content packs without a complaint, under another name: so the names are compared too.
 */
async function readBack(
  git: CopyGit,
  store: string,
  commits: readonly string[],
  held: readonly string[],
  scratch: string,
): Promise<void> {
  const range = `${[...commits, "--not", ...new Set(held)].filter(Boolean).join("\n")}\n`
  const wanted = await git(inStore(store, ["rev-list", "--objects", "--stdin"]), range)
  const [packed = ""] = await git(inStore(store, ["pack-objects", "--quiet", "--revs", scratch]), range)
  await git(inStore(store, ["index-pack", `${scratch}-${packed}.pack`]))
  const listed = await git(inStore(store, ["verify-pack", "--verbose", `${scratch}-${packed}.idx`]))
  const found = new Set(listed.map((line) => line.split(" ", 1)[0]!))
  const damaged = wanted.map((line) => line.split(" ", 1)[0]!).find((object) => !found.has(object))
  if (damaged !== undefined) throw new Error(`object ${damaged} in ${store} can't be read back as it was written`)
}

/** What of a retained copy has to stay when the copy goes. */
export type CopyCommits = Readonly<{
  /** Commits without a lasting name; `apply` gave each of them one. */
  unnamed: readonly KeptCommit[]
  /** Commits that aren't on the target branch, read whole in the lasting store. Empty without `apply`. */
  read: readonly KeptCommit[]
}>

/**
 * A retained copy is about to be deleted. Every commit it knows, by a ref, a HEAD, a log or only because its object is
 * there, must stay reachable from the target branch, a pin or an archive name of the component's lasting store. Another
 * branch there doesn't count: it can be deleted tomorrow. What isn't reachable gets its archive name, and then all of it
 * that isn't on the target branch or a pin is packed out of the lasting store and checked, so that a damaged object
 * keeps the copy. The copy itself is only read: names and packs are made in `scratch`, which this removes again.
 * Throws when anything can't be read or kept; the caller must then keep the copy (#48697).
 */
export async function keepCopyCommits(
  git: CopyGit,
  modules: string,
  commonDir: string,
  options: Readonly<{ targetBranch: string; scratch: string; apply: boolean }>,
): Promise<CopyCommits> {
  const { targetBranch, apply } = options
  const unnamed: KeptCommit[] = []
  const read: KeptCommit[] = []
  const scratch = mkdtempSync(join(options.scratch, "keep-"))
  try {
    for (const [index, { store, component }] of storesUnder(modules).entries()) {
      const { listed, own, places, lasting } = lastingStoreOf(modules, commonDir, store, component)
      if (listed) continue
      const named = [...(own ? await refsOf(git, store) : []), ...namedByCheckouts(store)]
      const view = await viewOf(git, join(scratch, String(index)), own ? join(store, "objects") : undefined, named)
      const known = [...new Set([...named, ...(await git(inStore(view, ONLY_COMMITS)))])]
      if (known.every((commit) => commit === "")) continue
      if (lasting === undefined) {
        throw new Error(
          `${store} knows commits, and there is no lasting store at ${places.join(" or ")} to look for them`,
        )
      }
      writeFileSync(join(view, "objects", "info", "alternates"), lendersOf(join(store, "objects"), lasting))
      const heldBy = (...patterns: string[]) =>
        git(inStore(lasting, ["for-each-ref", "--format=%(objectname)", ...patterns]))
      const onTarget = await heldBy(
        `refs/heads/${targetBranch}`,
        `refs/remotes/*/${targetBranch}`,
        "refs/git-super/pins",
      )
      const beyond = await tipsBeyond(git, view, known, onTarget)
      if (beyond.length === 0) continue
      const held = [...onTarget, ...(await heldBy(ARCHIVE_REF_PREFIX))]
      const tips = await tipsBeyond(git, view, beyond, held)
      unnamed.push(...tips.map((commit) => ({ repository: lasting, commit })))
      if (!apply) continue
      if (tips.length > 0) await nameIn(git, view, lasting, tips, held)
      await readBack(git, lasting, beyond, onTarget, join(view, "read"))
      read.push(...beyond.map((commit) => ({ repository: lasting, commit })))
    }
  } finally {
    // raw-delete-allow: this call's own mkdtemp folder; its links to the copy's objects are removed, never followed.
    rmSync(scratch, { recursive: true, force: true })
  }
  return { unnamed, read }
}

/** One line per commit: its name, how to bring it back, and how to list them all. */
export function describeKeptCommit(path: string, { repository, commit }: KeptCommit): string {
  const short = commit.slice(0, 12)
  return `${path}: commit ${short} was on no branch or tag that stays, kept as ${WORKTREE_COMMIT_REF_PREFIX}/${commit}. Bring it back: git -C ${shellQuote(repository)} branch <name> ${short}. All of them: git -C ${shellQuote(repository)} for-each-ref ${WORKTREE_COMMIT_REF_PREFIX}\n`
}
