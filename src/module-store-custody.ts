import { existsSync, lstatSync, readdirSync, type Dirent } from "node:fs"
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path"
import type { Traversal } from "./status-traversal.ts"
import { pinRef } from "./objects.ts"

/**
 * A module repository under a slot's own `<git-dir>/modules/`, which removal destroys with the slot, and the
 * commits outside the remote coverage this reader compares. The remote's default branch, existing archive
 * refs, available tags and matching GitSuper pins are read from the remote itself. A positive count preserves
 * the store for its owner's value call; removal does not create archive refs.
 */
export type ModuleStore = Readonly<{
  /** The store's path relative to `modules/`: git's own submodule name, or the path default. */
  name: string
  gitDir: string
  /** Short HEAD, so a report names the same commit a reader sees in `git log`. */
  head?: string
  /** The remote whose existing refs the value reader compares, when the store has one. */
  remote?: string
  /** The remote's default branch the value was measured against, when its HEAD names one. */
  defaultBranch?: string
  /** Commits outside the compared remote refs. */
  valueCommits: number
  /** The refs holding those commits, with labels identifying their local source. */
  refs: readonly Readonly<{ source: string; label: string }>[]
}>

/** What one removal's module-store inspection found, before custody or deletion. */
export type ModuleInventory = Readonly<{ stores: readonly ModuleStore[] }>

type Capture = Readonly<{ status: number; stdout: string; stderr: string }>

const STORE_TIMEOUT_MS = 30_000
const REMOTE_READ_TIMEOUT_MS = 120_000

/**
 * Custody yields every Git read to the existing status traversal driver. Worktree callers use their supplied
 * GitProcess; synchronous status keeps its native driver. A failed or unfinished read names what could not be
 * read and preserves the worktree, rather than producing an empty answer.
 */
function* readGit(
  cwd: string,
  args: readonly string[],
  what: string,
  timeout = STORE_TIMEOUT_MS,
  input?: string,
): Traversal<Capture> {
  try {
    return yield { cwd, args, timeoutMs: timeout, reportOnly: true, ...(input === undefined ? {} : { stdin: input }) }
  } catch (error) {
    throw new Error(
      `${what} could not be read: ${error instanceof Error ? error.message : String(error)}; worktree preserved`,
      {
        cause: error,
      },
    )
  }
}

/**
 * A store's `core.worktree` points at a checkout that removal may already have emptied or deleted. `--bare`
 * does not reach git's own subprocesses: `pack-objects` under a push and `unpack-objects` under a fetch re-read
 * `core.worktree` and die on `cannot chdir`. So the work tree is the store itself, an existing directory these
 * commands never write to, and git hands that to every subprocess.
 */
function* storeGit(
  gitDir: string,
  args: readonly string[],
  timeout = STORE_TIMEOUT_MS,
  input?: string,
): Traversal<Capture> {
  return yield* readGit(
    gitDir,
    ["--git-dir", gitDir, "--work-tree", gitDir, ...args],
    `module store ${gitDir}`,
    timeout,
    input,
  )
}

function within(parent: string, candidate: string): boolean {
  const part = relative(parent, candidate)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

function* isStore(path: string): Traversal<boolean> {
  if (!existsSync(join(path, "HEAD"))) return false
  if (existsSync(join(path, "objects")) && existsSync(join(path, "config"))) return true
  if (!existsSync(join(path, "commondir"))) return false
  // Linked administration owns HEAD/index, while native Git resolves its required shared repository.
  // Explicit --git-dir prevents an invalid candidate from resolving to the enclosing checkout instead.
  const resolved = yield* storeGit(path, ["rev-parse", "--absolute-git-dir"])
  if (resolved.status !== 0 || resolved.stdout.trim() === "") {
    throw new Error(
      `module store ${path} is not a readable Git repository (${resolved.stderr.trim()}); worktree preserved`,
    )
  }
  return true
}

function readEntries(path: string): Dirent[] {
  try {
    // Name order, so stores are archived and reported in the same order on every filesystem.
    return readdirSync(path, { withFileTypes: true }).sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    )
  } catch (error) {
    throw new Error(
      `module directory ${path} could not be read, so the slot's stores are unknown: ${error instanceof Error ? error.message : String(error)}; worktree preserved`,
      { cause: error },
    )
  }
}

/**
 * Every entry under `modules/`, in git's own layout: a full store or native-validated linked administration is a
 * repository, and the walk never descends into one (nested submodules live at `<store>/modules/` and ride with
 * that store). Namespace directories between the root and a store are transparent; anything else is handed back
 * as a non-store entry rather than guessed at.
 */
function* moduleEntries(
  root: string,
  path = root,
): Traversal<Readonly<{ name: string; path: string; store: boolean }>[]> {
  const entries: Readonly<{ name: string; path: string; store: boolean }>[] = []
  for (const entry of readEntries(path)) {
    const candidate = join(path, entry.name)
    if (!entry.isDirectory()) {
      entries.push({ name: relative(root, candidate), path: candidate, store: false })
      continue
    }
    if (yield* isStore(candidate)) {
      entries.push({ name: relative(root, candidate), path: candidate, store: true })
      continue
    }
    // An empty namespace directory holds nothing, so it is safe to release with the slot; a directory with
    // contents recurses, and anything inside it that is not a store still refuses.
    entries.push(...(yield* moduleEntries(root, candidate)))
  }
  return entries
}

function* refsMatching(gitDir: string, prefixes: readonly string[]): Traversal<string[]> {
  const listed = yield* storeGit(gitDir, ["for-each-ref", "--format=%(refname)", ...prefixes])
  // Git leaves a ref it can't read out of the list and still exits 0; only its warning says so.
  if (listed.status !== 0 || /ignoring broken ref/u.test(listed.stderr)) {
    throw new Error(`module store ${gitDir} has unreadable refs (${listed.stderr.trim()}); worktree preserved`)
  }
  return listed.stdout.split("\n").filter((ref) => ref.trim() !== "")
}

/** The commits among `shas` whose objects the store does not have yet. */
function* missingObjects(gitDir: string, shas: readonly string[]): Traversal<string[]> {
  if (shas.length === 0) return []
  const checked = yield* storeGit(gitDir, ["cat-file", "--batch-check"], STORE_TIMEOUT_MS, `${shas.join("\n")}\n`)
  if (checked.status !== 0) {
    throw new Error(
      `module store ${gitDir} could not be read (git cat-file: ${checked.stderr.trim()}); worktree preserved`,
    )
  }
  return checked.stdout
    .split("\n")
    .map((line) => /^(\S+) missing$/u.exec(line.trim())?.[1])
    .filter((sha): sha is string => sha !== undefined)
}

/**
 * The tips the value test subtracts, read from the store's remote now (operator 2026-10-21): the remote's default
 * branch, every `refs/archive/*` and every `refs/tags/*` it holds (a published tag is permanent and holds no
 * worktree work, @cto 2026-10-21). A local remote-tracking ref can be stale or name the wrong default, and a local
 * archive ref is not on the remote at all, so neither decides. Default-branch and archive tips whose objects the
 * store lacks are fetched first, because reachability needs them. Tags are never fetched: a tag tip the store
 * lacks is left out, so the work it would cover still counts as value. A remote that cannot be read stops
 * removal, with no fallback to the local copies.
 * GitSuper publishes permanent pins named for the exact commit they hold. Query only the pins for local tips:
 * those objects are already here, so this adds neither a remote-wide pin listing nor any pin fetches.
 */
function* remoteDurableTips(
  gitDir: string,
  remote: string,
  pinNames: ReadonlySet<string>,
): Traversal<Readonly<{ defaultBranch?: string; tips: string[]; archiveRefs: string[] }>> {
  const listed = yield* storeGit(
    gitDir,
    ["ls-remote", "--symref", remote, "HEAD", "refs/archive/*", "refs/tags/*", ...pinNames],
    REMOTE_READ_TIMEOUT_MS,
  )
  if (listed.status !== 0) {
    throw new Error(
      `module store ${gitDir} could not be read: its remote ${remote} did not answer ls-remote (${listed.stderr.trim() || `exit ${String(listed.status)}`}), so its value is unknown; worktree preserved`,
    )
  }
  let defaultBranch: string | undefined
  let headTip: string | undefined
  const archive = new Map<string, string>()
  const tags = new Map<string, string>()
  const pins: string[] = []
  for (const line of listed.stdout.split("\n")) {
    if (line.trim() === "") continue
    const [, target, symrefName] = /^ref: (\S+)\t(\S+)$/u.exec(line) ?? []
    if (target !== undefined && symrefName !== undefined) {
      if (symrefName === "HEAD" && target.startsWith("refs/heads/")) defaultBranch = target.slice("refs/heads/".length)
      continue
    }
    const [, sha, ref] = /^([0-9a-f]{40,64})\t(\S+)$/u.exec(line) ?? []
    if (sha === undefined || ref === undefined) {
      throw new Error(
        `module store ${gitDir}: ls-remote ${remote} answered an unreadable line ${JSON.stringify(line)}; worktree preserved`,
      )
    }
    // The `HEAD` pattern also matches every ref ending in `/HEAD`; only the remote's own HEAD is its default branch.
    if (ref === "HEAD") headTip = sha
    else if (ref.startsWith("refs/archive/")) archive.set(ref, sha)
    else if (pinNames.has(ref) && ref === pinRef(sha)) pins.push(sha)
    else if (ref.startsWith("refs/tags/")) {
      // An annotated tag lists its tag object, then its commit under `^{}`; the commit is what counts.
      const peeled = ref.endsWith("^{}")
      const name = peeled ? ref.slice(0, -"^{}".length) : ref
      if (peeled || !tags.has(name)) tags.set(name, sha)
    }
  }
  // A remote HEAD that is unborn or detached names no default branch, so only its archive refs are subtracted.
  const head =
    defaultBranch === undefined || headTip === undefined ? [] : [[`refs/heads/${defaultBranch}`, headTip] as const]
  const named = [...head, ...archive]
  const tips = [...new Set(named.map(([, sha]) => sha))]
  const missing = new Set(yield* missingObjects(gitDir, tips))
  if (missing.size > 0) {
    const wanted = named.filter(([, sha]) => missing.has(sha)).map(([ref]) => ref)
    // An empty `--refmap` keeps this read from rewriting the store's own remote-tracking refs: only objects land.
    // A tip the remote rewrote meanwhile stays absent, and the count below then fails loudly on it.
    const fetched = yield* storeGit(
      gitDir,
      [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        "--no-auto-maintenance",
        "--refmap=",
        remote,
        ...wanted,
      ],
      REMOTE_READ_TIMEOUT_MS,
    )
    if (fetched.status !== 0) {
      throw new Error(
        `module store ${gitDir} could not be read: fetching ${wanted.join(", ")} from ${remote} failed (${fetched.stderr.trim() || `exit ${String(fetched.status)}`}), so its value is unknown; worktree preserved`,
      )
    }
  }
  const tagTips = [...new Set(tags.values())]
  const absentTags = new Set(yield* missingObjects(gitDir, tagTips))
  return {
    ...(defaultBranch === undefined ? {} : { defaultBranch }),
    tips: [...new Set([...tips, ...tagTips.filter((sha) => !absentTags.has(sha)), ...pins])],
    archiveRefs: [...archive.keys()],
  }
}

/** A ref that could hold work, and the name its commit is archived under. */
type LocalRef = Readonly<{ source: string; label: string }>

function* localPinNames(gitDir: string, remote: string, refs: readonly LocalRef[]): Traversal<ReadonlySet<string>> {
  if (refs.length === 0) return new Set()
  const input = refs.map(({ source }) => `${source}\n`).join("")
  const args = ["rev-list", "--no-walk=unsorted", "--stdin"]
  let tips = yield* storeGit(gitDir, args, STORE_TIMEOUT_MS, input)
  if (tips.status === 128) {
    // Git exits 128 when it cannot resolve a missing tip. The existing remote read can
    // hydrate published objects. Require every local tip to resolve before comparing pins.
    yield* remoteDurableTips(gitDir, remote, new Set())
    tips = yield* storeGit(gitDir, args, STORE_TIMEOUT_MS, input)
  }
  if (tips.status !== 0) {
    throw new Error(
      `module store ${gitDir} could not resolve its local commit tips (${tips.stderr.trim()}); worktree preserved`,
    )
  }
  return new Set(tips.stdout.split("\n").filter(Boolean).map(pinRef))
}

/**
 * The store's own refs that could hold work: HEAD, every branch, every tag, every local archive ref (it dies with
 * the store, so it holds work rather than proving it is kept), and every stash entry. A stash entry has no ref
 * name of its own, so its commit is archived under its position.
 */
function* localRefs(gitDir: string): Traversal<LocalRef[]> {
  const refs = yield* refsMatching(gitDir, ["refs/heads", "refs/tags", "refs/archive"])
  const head = yield* storeGit(gitDir, ["rev-parse", "--verify", "--quiet", "HEAD"])
  // Exit 1 without a word is Git's answer for a HEAD on a branch that has no commit yet. Anything else is no answer.
  if (head.status !== 0 && (head.status !== 1 || head.stdout.trim() !== "" || head.stderr.trim() !== "")) {
    throw new Error(`module store ${gitDir} has an unreadable HEAD (${head.stderr.trim()}); worktree preserved`)
  }
  const headTip = head.stdout.trim()
  // Stash entries are commits reachable only through refs/stash's reflog, so its tip alone is not enough.
  const hasStash = yield* storeGit(gitDir, ["reflog", "exists", "refs/stash"])
  const stash: LocalRef[] = []
  if (hasStash.status === 0) {
    const entries = yield* storeGit(gitDir, ["reflog", "show", "--format=%H", "refs/stash"])
    if (entries.status !== 0) {
      throw new Error(
        `module store ${gitDir} has an unreadable stash reflog (${entries.stderr.trim()}); worktree preserved`,
      )
    }
    for (const [index, sha] of entries.stdout
      .split("\n")
      .filter((line) => line.trim() !== "")
      .entries()) {
      stash.push({ source: sha.trim(), label: `stash/${String(index + 1)}` })
    }
  } else if (hasStash.status !== 1) {
    throw new Error(
      `module store ${gitDir} has an unreadable stash ref (${hasStash.stderr.trim()}); worktree preserved`,
    )
  }
  return [
    ...(headTip === "" ? [] : [{ source: headTip, label: "HEAD" }]),
    ...refs.map((ref) => ({ source: ref, label: ref.replace(/^refs\/(heads|tags|archive)\//u, "$1/") })),
    ...stash,
  ]
}

/**
 * The remote an archive may be pushed to: `origin` when configured, otherwise the one configured remote. Removal
 * reads the same remote for its on-target proof of a component store (30715).
 */
export function* storeRemote(gitDir: string): Traversal<string | undefined> {
  const remotes = yield* storeGit(gitDir, ["config", "--get-regexp", "^remote\\..*\\.url$"])
  // Exit 1 is git's answer for "no remote configured"; any other failure leaves the configuration unread.
  if (remotes.status === 1) return undefined
  if (remotes.status !== 0) {
    throw new Error(
      `module store ${gitDir} could not be read: its remote configuration is unreadable (${remotes.stderr.trim()}); worktree preserved`,
    )
  }
  const names = remotes.stdout
    .split("\n")
    .map((line) => /^remote\.([^.]+)\.url\b/u.exec(line.trim())?.[1])
    .filter((name): name is string => name !== undefined && name !== "")
  return names.includes("origin") ? "origin" : names[0]
}

function* count(gitDir: string, wants: readonly string[], exclusions: readonly string[]): Traversal<number> {
  if (wants.length === 0) return 0
  const args = ["rev-list", "--count", ...wants, ...(exclusions.length === 0 ? [] : ["--not", ...exclusions])]
  const counted = yield* storeGit(gitDir, args)
  if (counted.status !== 0) {
    throw new Error(`module store ${gitDir} could not be counted (${counted.stderr.trim()}); worktree preserved`)
  }
  const value = Number.parseInt(counted.stdout.trim(), 10)
  if (!Number.isInteger(value) || value < 0) {
    throw new Error(
      `module store ${gitDir} reported no usable commit count (${JSON.stringify(counted.stdout)}); worktree preserved`,
    )
  }
  return value
}

/**
 * The one value predicate removal and #30563's status check share (operator 2026-10-21): the commits a store's
 * own refs hold that are not reachable from its remote's default branch, any `refs/archive/*` or any `refs/tags/*`
 * or its local tips' exact published pins on that remote, all read from the remote now. A store with no remote
 * has nothing proving its bytes exist elsewhere, so every commit it holds counts as value.
 */
export function* moduleStoreValue(gitDir: string): Traversal<
  Readonly<{
    valueCommits: number
    refs: readonly Readonly<{ source: string; label: string }>[]
    remote?: string
    defaultBranch?: string
    head?: string
  }>
> {
  const remote = yield* storeRemote(gitDir)
  const local = yield* localRefs(gitDir)
  const durable =
    remote === undefined
      ? { tips: [], archiveRefs: [] }
      : yield* remoteDurableTips(gitDir, remote, yield* localPinNames(gitDir, remote, local))
  const exclusions = durable.tips
  const valueCommits = yield* count(
    gitDir,
    local.map((ref) => ref.source),
    exclusions,
  )
  const valuedRefs: LocalRef[] = []
  if (valueCommits > 0) {
    for (const ref of local) {
      if ((yield* count(gitDir, [ref.source], exclusions)) > 0) valuedRefs.push(ref)
    }
  }
  const headShort = local.find((ref) => ref.label === "HEAD")?.source.slice(0, 12)
  return {
    valueCommits,
    refs: valuedRefs,
    ...(remote === undefined ? {} : { remote }),
    ...(durable.defaultBranch === undefined ? {} : { defaultBranch: durable.defaultBranch }),
    ...(headShort === undefined ? {} : { head: headShort }),
  }
}

/** The module names a slot's own HEAD declares, read from the committed `.gitmodules` rather than a working file. */
function* headModuleNames(checkout: string): Traversal<string[]> {
  const declarations = `HEAD:.gitmodules in ${checkout}`
  const blob = yield* readGit(checkout, ["cat-file", "-e", "HEAD:.gitmodules"], declarations)
  // 128 is git's answer for a commit that carries no `.gitmodules` at all: no declarations, not unreadable.
  if (blob.status === 128) return []
  if (blob.status !== 0) {
    throw new Error(
      `${declarations} could not be read, so the slot's own stores are unknown: ${blob.stderr}; worktree preserved`,
    )
  }
  const listing = yield* readGit(
    checkout,
    ["config", "-z", "--blob", "HEAD:.gitmodules", "--get-regexp", "^submodule\\..*\\.path$"],
    declarations,
  )
  // Exit 1 means the commit declares no submodule paths; any other failure leaves the declarations unread.
  if (listing.status !== 0 && listing.status !== 1) {
    throw new Error(
      `${declarations} could not be parsed, so the slot's own stores are unknown: ${listing.stderr}; worktree preserved`,
    )
  }
  const names: string[] = []
  for (const record of listing.stdout.split("\0")) {
    const newline = record.indexOf("\n")
    if (newline < 0) continue
    const name = record
      .slice(0, newline)
      .replace(/^submodule\./u, "")
      .replace(/\.path$/u, "")
    if (name !== "") names.push(name)
  }
  return names
}

/** Each declared module's own store inside this slot, whether or not its checkout still exists. */
function* referencedModuleStores(checkout: string): Traversal<string[]> {
  const stores: string[] = []
  for (const name of yield* headModuleNames(checkout)) {
    const what = `module store for declared submodule ${name} in ${checkout}`
    const resolved = yield* readGit(
      checkout,
      ["rev-parse", "--path-format=absolute", "--git-path", `modules/${name}`],
      what,
    )
    if (resolved.status !== 0) {
      throw new Error(`${what} could not be resolved: ${resolved.stderr}; worktree preserved`)
    }
    const store = resolved.stdout.trim()
    if (store === "" || !isAbsolute(store)) {
      throw new Error(
        `module store for declared submodule ${name} resolved to ${JSON.stringify(store)} in ${checkout}; worktree preserved`,
      )
    }
    if (existsSync(store)) stores.push(store)
  }
  return stores
}

/**
 * Enumerate a slot's own `modules/` inventory before removal, on every removal. The stores HEAD's `.gitmodules`
 * declares are the ones status consults, so they are skipped here. Every other module repository is reported
 * with the work it holds that its remote's default branch and archive refs do not: value to archive, or nothing
 * to discard.
 * A non-store entry, an unreadable store, and an unclaimed excluded store still stop removal and preserve the slot.
 *
 * `excludedStores` are paths a caller has already taken custody of; they are never judged here.
 *
 * `unclaimedExclusions` are excluded paths with no declaration identity left at HEAD and nothing on disk. A
 * caller's custody claim cannot reach a store nothing names, so any unreferenced store here stays unclaimed and
 * refuses exactly as before 30580 rather than being judged on the caller's behalf.
 */
export function* inspectModuleStores(
  checkout: string,
  gitDir: string,
  excludedStores: readonly string[] = [],
  unclaimedExclusions: readonly string[] = [],
): Traversal<ModuleInventory> {
  const modules = modulesDirectory(gitDir)
  if (modules === undefined) return { stores: [] }
  return yield* judgeStores(
    modules,
    [...(yield* referencedModuleStores(checkout)), ...excludedStores],
    unclaimedExclusions,
  )
}

/**
 * The inventory of a registration whose checkout is already gone (`recoverDestroyed` without retention): no
 * checkout is left to consult any store, so every store under `modules/` is judged, declared or not.
 */
export function* inspectDestroyedModuleStores(gitDir: string): Traversal<ModuleInventory> {
  const modules = modulesDirectory(gitDir)
  return modules === undefined ? { stores: [] } : yield* judgeStores(modules, [], [])
}

/**
 * Refs whose commit another repository already owns, so a slot's copy is never the only one and its loss loses
 * nothing. Only these two namespaces are exempt; every other namespace stays judged, including any other
 * `refs/git-super/*` ref.
 */
const MIRROR_REF_PREFIXES = [
  // The remote is the authority for refs it advertises; this namespace caches them and any consumer refetches.
  "refs/remotes/",
  // `preparePinCarrier` publishes a pin to the component's remote before it can be carried, so the remote owns it.
  "refs/git-super/pins/",
] as const

function isMirrorRef(ref: string): boolean {
  return MIRROR_REF_PREFIXES.some((prefix) => ref.startsWith(prefix))
}

/**
 * #37970: a slot's own `modules/` stores are destroyed with the slot, and a ref a seat created inside the slot (a km
 * worktree branch, a tmpx branch) can exist nowhere else. Before anything is removed, every ref a declared module
 * store keeps must be readable from the surviving store the projection keeps for that module. A ref that is not is
 * named and refuses the removal: refusing is recoverable, deleting the only copy is not.
 *
 * Refs that only mirror another repository's authority are skipped, counted, and named in every refusal:
 * a remote-tracking ref and a published pin are copies, and their loss loses nothing.
 *
 * The survivor is derived from git's own layout, never guessed: a linked worktree's slot sits at
 * `<repo>/.git/worktrees/<slot>`, and the projection's stores at `<repo>/.git/modules`, so module `name` pairs with
 * `modules/<name>`. A slot outside that layout has no derivable survivor and is left to its caller.
 */
export function* assertModuleRefsRecoverable(checkout: string, gitDir: string): Traversal<void> {
  if (!existsSync(checkout)) return
  const modules = modulesDirectory(gitDir)
  if (modules === undefined || basename(dirname(gitDir)) !== "worktrees") return
  const survivors = join(dirname(dirname(gitDir)), "modules")
  const unrecoverable: string[] = []
  let judged = 0
  let mirrors = 0
  for (const store of yield* referencedModuleStores(checkout)) {
    const surviving = join(survivors, relative(modules, store))
    const listing = yield* storeGit(store, ["for-each-ref", "--format=%(objectname) %(refname)"])
    if (listing.status !== 0) {
      throw new Error(
        `${checkout} removal refused: the refs of its module store ${store} could not be read ` +
          `(${listing.stderr.trim() || `git exited ${listing.status}`}); the worktree is preserved.`,
      )
    }
    const refs = listing.stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => ({ sha: line.slice(0, line.indexOf(" ")), ref: line.slice(line.indexOf(" ") + 1) }))
    if (refs.length === 0) continue
    const candidates = refs.filter(({ ref }) => !isMirrorRef(ref))
    mirrors += refs.length - candidates.length
    judged += candidates.length
    if (candidates.length === 0) continue
    if (!existsSync(surviving)) {
      for (const { sha, ref } of candidates) {
        unrecoverable.push(`${ref} ${sha} (surviving store ${surviving} does not exist)`)
      }
      continue
    }
    const probe = yield* storeGit(
      surviving,
      ["cat-file", "--batch-check=%(objectname)"],
      STORE_TIMEOUT_MS,
      `${candidates.map(({ sha }) => sha).join("\n")}\n`,
    )
    if (probe.status !== 0) {
      throw new Error(
        `${checkout} removal refused: surviving module store ${surviving} could not be read ` +
          `(${probe.stderr.trim() || `git exited ${probe.status}`}); the worktree is preserved.`,
      )
    }
    const present = new Set(
      probe.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "" && !line.endsWith(" missing")),
    )
    for (const { sha, ref } of candidates) {
      if (!present.has(sha)) unrecoverable.push(`${ref} ${sha} (not in ${surviving})`)
    }
  }
  if (unrecoverable.length === 0) return
  const shown = unrecoverable.slice(0, 8).join("; ")
  const more = unrecoverable.length > 8 ? `; and ${unrecoverable.length - 8} more` : ""
  throw new Error(
    `${checkout} removal refused: ${unrecoverable.length} ref(s) in its own module stores exist in no surviving ` +
      `store — ${judged} refs judged, ${mirrors} mirrors skipped (remotes, pins) — ${shown}${more}; the worktree ` +
      `is preserved. Fetch them into the projection's store, then retry.`,
  )
}

function modulesDirectory(gitDir: string): string | undefined {
  const modules = join(gitDir, "modules")
  const state = lstatSync(modules, { throwIfNoEntry: false })
  if (state === undefined) return undefined
  if (!state.isDirectory() || state.isSymbolicLink()) {
    throw new Error(
      `worktree module directory ${modules} is not a directory; worktree preserved before store inspection`,
    )
  }
  return modules
}

function* judgeStores(
  modules: string,
  skipped: readonly string[],
  unclaimedExclusions: readonly string[],
): Traversal<ModuleInventory> {
  const stores: ModuleStore[] = []
  for (const entry of yield* moduleEntries(modules)) {
    if (skipped.some((store) => within(entry.path, store))) continue
    if (!entry.store) {
      throw new Error(
        `worktree module entry ${entry.path} is not a Git store; worktree preserved so its contents can be inspected and moved deliberately`,
      )
    }
    if (unclaimedExclusions.length > 0) {
      throw new Error(
        `excluded ${unclaimedExclusions.join(", ")}: target-owned store ${entry.path} has no included parent identity; worktree preserved before store inspection; preserve the store outside the slot's checkout and git dir before retrying removal`,
      )
    }
    const value = yield* moduleStoreValue(entry.path)
    stores.push({
      name: entry.name,
      gitDir: entry.path,
      valueCommits: value.valueCommits,
      refs: value.refs,
      ...(value.head === undefined ? {} : { head: value.head }),
      ...(value.remote === undefined ? {} : { remote: value.remote }),
      ...(value.defaultBranch === undefined ? {} : { defaultBranch: value.defaultBranch }),
    })
  }
  return { stores }
}

/** Name the store and the limited remote comparison; this is not a proof against every durable anchor. */
export function describeModuleStores(stores: readonly ModuleStore[]): string[] {
  return stores.map((store) => {
    const head = store.head === undefined ? "" : `, HEAD ${store.head}`
    const compared =
      store.remote === undefined
        ? "no remote refs (store has no remote)"
        : `${store.remote} ${store.defaultBranch === undefined ? "no default branch" : `default ${store.defaultBranch}`}, existing archive refs, available tags and matching GitSuper pins`
    if (store.valueCommits === 0) {
      return `module store ${store.name} released: ${compared}, 0 commits outside compared refs${head}`
    }
    return `module store ${store.name} at ${store.gitDir} holds ${String(store.valueCommits)} commit(s) outside compared refs (${compared})${head}`
  })
}

/**
 * Every Git store under one modules root, in Git's own layout, whether or not a checkout names it: a store left by
 * a slot whose submodule was never initialized is still deleted with the slot. Namespace directories between the
 * root and a store are transparent, and the walk never descends into a store (nested stores live at
 * `<store>/modules/` and ride with it). A non-store file, or a directory that cannot be read, throws: the caller
 * must answer `unknown`, never "no stores" (#38246, @cto 2026-11-24T21:28Z).
 */
export function* moduleStorePaths(modulesRoot: string): Traversal<string[]> {
  const stores: string[] = []
  for (const entry of yield* moduleEntries(modulesRoot)) {
    if (!entry.store) throw new Error(`module entry ${entry.path} under ${modulesRoot} is not a Git store`)
    stores.push(entry.path)
  }
  return stores
}
