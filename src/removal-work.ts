import { existsSync, lstatSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import type { GitRun } from "./retention-contents.ts"
import { parsePorcelain, porcelainStatusArgs, statusWithGit } from "./status-traversal.ts"
import { ignoredIsDerivable, type IgnoredAllowlist, type SuperStatusResult } from "./status.ts"
import type { Git } from "./worktree.ts"

/** A worktree kept for an ignored file that nothing declares derivable: only its owner can say what the file is. */
export class IgnoredPayloadError extends Error {
  override readonly name = "IgnoredPayloadError"
}

type Checkout = Readonly<{
  component: string
  gitDir: string
  index: string
  marker: string
  /** Its store lies in the worktree's own admin directory, so its refs go with the removal. */
  ownStore: boolean
}>

/** What one checkout holds that a removal would take: each line names one thing, so a difference names itself. */
type Work = Readonly<{
  head: string
  log: number
  refs: ReadonlyMap<string, string>
  files: ReadonlyMap<string, string>
  /** What Git warned about while it answered: a new warning can stand for something it didn't list. */
  warnings: string
}>

export type RemovalWorkOptions = Readonly<{
  /** Refuse ignored files that aren't derivable, whenever they appeared. Otherwise only new ones count. */
  refuseIgnored?: boolean
  derivable?: IgnoredAllowlist
  excludedSubmodules?: readonly string[]
}>

export type RemovalWorkCheck = Readonly<{
  /** The first call remembers the work; every later one refuses, by name, what has been added or changed since. */
  check(root: string, runAt: (path: string) => GitRun, signal: AbortSignal): Promise<void>
  /** The removal itself took this checkout away: it's no longer compared. */
  forget(checkout: string): void
}>

/** How many checkouts are read at once: the second read runs under the root writer lease. */
const READS_AT_ONCE = 4

function checkoutPath(root: string, component: string): string {
  if (component === "") return root
  const parts = component.split("/")
  if (
    isAbsolute(component) ||
    component.includes("\uFFFD") ||
    (sep === "\\" && component.includes("\\")) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`cannot inspect ignored paths in component ${JSON.stringify(component)}`)
  }
  let directory = root
  for (const part of parts.slice(0, -1)) {
    directory = join(directory, part)
    if (!lstatSync(directory).isDirectory()) throw new Error(`unsafe component ancestor ${directory}`)
  }
  return join(directory, parts.at(-1)!)
}

function witness(path: string, kind: "index" | "marker" | "file"): string {
  const stat = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (stat === undefined) {
    if (kind === "file") return "absent"
    throw new Error(`no Git ${kind} at ${path}`)
  }
  if (kind !== "file" && !stat.isFile() && (kind !== "marker" || !stat.isDirectory())) {
    throw new Error(`unexpected Git ${kind} at ${path}`)
  }
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

function embeddedWork(at: string, name: string, gitDir: string, derivable?: IgnoredAllowlist): [string, string][] {
  const found: [string, string][] = []
  const pending = [""]
  while (pending.length > 0) {
    const directory = pending.pop()!
    for (const entry of readdirSync(join(at, directory), { withFileTypes: true })) {
      const file = join(directory, entry.name)
      if (file === ".git") continue
      if (ignoredIsDerivable(join(name, file) + (entry.isDirectory() ? "/" : ""), derivable)) continue
      if (entry.isDirectory()) pending.push(file)
      else found.push([join(name, file), witness(join(at, file), "file")])
    }
  }
  for (const own of ["HEAD", "logs/HEAD", "refs/stash"]) {
    found.push([join(name, ".git", own), witness(join(gitDir, own), "file")])
  }
  return found
}

/** A component whose checkout was interrupted before it got a commit, and the commit it should stand on. */
export type PinOnly = Readonly<{ path: string; gitDir: string; pin: string }>

/** Everything `git submodule update` makes in a new store before the first checkout, and the lock file of a removal. */
const EMPTY_STORE =
  /^(?:HEAD|config|description|packed-refs|(?:hooks|info|yrd-worktree-mutations)\/.+|objects\/info\/alternates|(?:logs\/)?refs\/remotes\/.+)$/u

/**
 * What a component without a commit holds that its pin doesn't, or undefined when there's nothing: every file is the
 * pinned one and its store has no object, name or log of its own. What can't be read or compared is named too.
 */
async function beyondPin(
  run: GitRun,
  at: string,
  { gitDir, pin }: PinOnly,
  refusedWhenIgnored: (path: string) => boolean = () => false,
): Promise<string | undefined> {
  const pending = [""]
  while (pending.length > 0) {
    const directory = pending.pop()!
    for (const entry of readdirSync(join(gitDir, directory), { withFileTypes: true })) {
      const file = join(directory, entry.name).replaceAll("\\", "/")
      if (entry.isDirectory()) pending.push(file)
      else if (!entry.isFile() || !EMPTY_STORE.test(file)) return `${file} in its own store`
    }
  }
  const packed = join(gitDir, "packed-refs")
  const names = existsSync(packed) ? readFileSync(packed, "utf8").split("\n") : []
  const name = names.find((line) => /^[0-9a-f]/u.test(line) && !/^\S+ refs\/remotes\//u.test(line))
  if (name !== undefined) return `${name.split(" ")[1]!} in its own store`
  const scratch = mkdtempSync(join(tmpdir(), "git-super-pin-"))
  try {
    const ask = async (args: readonly string[]): Promise<string> => {
      const env = { GIT_INDEX_FILE: join(scratch, "index") }
      const answer = await run(["--no-replace-objects", "--git-dir", gitDir, "--work-tree", at, ...args], { env })
      if (answer.code !== 0 || answer.stderr.trim() !== "") {
        throw new Error(answer.stderr.trim() || `git exit ${String(answer.code)}`)
      }
      return answer.stdout
    }
    await ask(["read-tree", pin])
    // Git doesn't look into the place of a component inside this one.
    const inner = (await ask(["ls-files", "--stage", "-z"])).split("\0").find((line) => line.startsWith("160000 "))
    if (inner !== undefined) return `a component of its own at ${inner.split("\t")[1]!}`
    const other = parsePorcelain(await ask(porcelainStatusArgs(true))).find((record) =>
      record.startsWith("!! ") ? refusedWhenIgnored(record.slice(3)) : !record.startsWith("A  "),
    )
    return other === undefined ? undefined : `${JSON.stringify(other.slice(3))}, which isn't the pinned file`
  } catch (error) {
    return `what can't be compared with ${pin}: ${error instanceof Error ? error.message : String(error)}`
  } finally {
    // raw-delete-allow: this call's own mkdtemp folder.
    rmSync(scratch, { recursive: true, force: true })
  }
}

/** Take a component without a commit off the problems when it holds nothing beyond its pin; otherwise say what it holds. */
export async function withoutPinOnly(
  git: Git,
  root: string,
  status: SuperStatusResult,
): Promise<Readonly<{ status: SuperStatusResult; pinOnly: readonly PinOnly[] }>> {
  const pinOnly: PinOnly[] = []
  const submoduleProblems: SuperStatusResult["submoduleProblems"][number][] = []
  for (const problem of status.submoduleProblems) {
    const { kind, path, gitDir, pin } = problem
    if (kind !== "unborn-head" || gitDir === undefined || pin === undefined) {
      submoduleProblems.push(problem)
      continue
    }
    const at = checkoutPath(root, path)
    const run: GitRun = (args, options) => git.run(at, args, true, undefined, options)
    const found = await beyondPin(run, at, { path, gitDir, pin })
    if (found === undefined) pinOnly.push({ path, gitDir, pin })
    else submoduleProblems.push({ ...problem, reason: `it holds ${found}; ${problem.reason}` })
  }
  return { status: { ...status, submoduleProblems }, pinOnly }
}

/** Where an embedded repository's Git directory is while the worktree still stands at its own place. */
function embeddedGitDir(at: string): string | undefined {
  const marker = join(at, ".git")
  const stat = lstatSync(marker, { throwIfNoEntry: false })
  if (stat === undefined) return undefined
  // Its own directory inside the checkout moves along with it.
  if (stat.isDirectory()) return ".git"
  const pointer = /^gitdir: (.+)$/mu.exec(readFileSync(marker, "utf8"))?.[1]
  if (pointer === undefined) throw new Error(`no Git directory named in ${marker}`)
  return resolve(at, pointer.trim())
}

/** What the removal of `path` must not lose. Reads the admin and index locations before the worktree is staged. */
export async function removalWork(
  path: string,
  git: Git,
  timeoutMs: number,
  options: RemovalWorkOptions = {},
): Promise<RemovalWorkCheck> {
  const { refuseIgnored = false, derivable } = options
  const found = await statusWithGit(
    {
      repo: path,
      ...(options.excludedSubmodules === undefined ? {} : { excludedSubmodules: options.excludedSubmodules }),
    },
    git,
    timeoutMs,
  )
  const { status, pinOnly } = await withoutPinOnly(git, path, found)
  const problem = status.submoduleProblems[0]
  if (problem !== undefined) throw new Error(`cannot inspect ignored paths in ${problem.path}: ${problem.reason}`)
  const notCompared = status.notCompared.find((entry) => refuseIgnored || entry.reason !== "excluded")
  if (notCompared !== undefined) {
    throw new Error(`cannot inspect ignored paths in ${notCompared.path}: ${notCompared.message}`)
  }

  const checkouts: Checkout[] = []
  for (const repo of status.consultedRepositories) {
    const component = repo.path === "." ? "" : repo.path
    const root = checkoutPath(path, component)
    if (repo.root !== root || !lstatSync(root).isDirectory()) {
      throw new Error(`cannot verify checkout identity at ${root}`)
    }
    const [gitDir, index] = (
      await git.text(
        root,
        ["rev-parse", "--path-format=absolute", "--absolute-git-dir", "--git-path", "index"],
        timeoutMs,
      )
    ).split("\n")
    if (gitDir === undefined || index === undefined || !isAbsolute(gitDir) || !isAbsolute(index)) {
      throw new Error(`cannot identify Git directory and index for ${root}`)
    }
    const inCheckout = relative(realpathSync(path), realpathSync(gitDir))
    if (!inCheckout.startsWith("..") && !isAbsolute(inCheckout)) {
      throw new Error(`${component} keeps its whole Git store in its own folder, ${inCheckout}, and would lose it`)
    }
    const inAdmin = relative(join(checkouts[0]?.gitDir ?? gitDir, "modules"), gitDir)
    checkouts.push({
      component,
      gitDir,
      index,
      marker: witness(join(root, ".git"), "marker"),
      ownStore: inAdmin !== "" && !inAdmin.startsWith("..") && !isAbsolute(inAdmin),
    })
  }
  if (checkouts[0]?.component !== "") throw new Error(`ignored inventory did not consult ${path}`)

  let remembered: ReadonlyMap<string, Work> | undefined
  /** Embedded repositories by their path in the worktree, found by the first read. */
  const embedded = new Map<string, string>()
  const read = async (
    checkout: Checkout,
    root: string,
    runAt: (path: string) => GitRun,
    signal: AbortSignal,
  ): Promise<Work> => {
    signal.throwIfAborted()
    const at = checkoutPath(root, checkout.component)
    const identity = () => {
      if (!lstatSync(at).isDirectory() || witness(join(at, ".git"), "marker") !== checkout.marker) {
        throw new Error(`Git marker or index changed for ignored inventory at ${at}`)
      }
      return witness(checkout.index, "index")
    }
    const warnings: string[] = []
    const ask = async (args: readonly string[], options?: Parameters<GitRun>[1]): Promise<string> => {
      const result = await runAt(at)(["--git-dir", checkout.gitDir, "--work-tree", at, ...args], options)
      signal.throwIfAborted()
      const said = result.stderr.trim()
      if (said !== "") warnings.push(said.replaceAll(root, "."))
      if (result.code !== 0 || (refuseIgnored && said !== "")) {
        throw new Error(
          `cannot inspect ignored paths at ${at}: ${result.stderr.trim() || `incomplete Git ${args.find((arg) => !arg.startsWith("-"))} (exit ${result.code})`}`,
        )
      }
      return result.stdout
    }
    const before = identity()
    const refs = new Map(
      (checkout.ownStore
        ? await ask(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/stash", "refs/notes"])
        : ""
      )
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => line.split(" ", 2) as [string, string]),
    )
    // The branch name or commit in HEAD, and for a branch the commit it stands on. An unborn branch has none.
    const name = readFileSync(join(checkout.gitDir, "HEAD"), "utf8").trim()
    const tip = name.startsWith("ref: ")
      ? await ask(["for-each-ref", "--format=%(objectname)", name.slice("ref: ".length)])
      : ""
    const output = await ask(porcelainStatusArgs(true), { env: { GIT_INDEX_FILE: checkout.index } })
    if (output !== "" && !output.endsWith("\0")) {
      throw new Error(`cannot inspect ignored paths at ${at}: incomplete Git status (exit 0)`)
    }
    if (identity() !== before) throw new Error(`Git marker or index changed for ignored inventory at ${at}`)
    const records = parsePorcelain(output)
    const kept = (record: string) => !ignoredIsDerivable(join(checkout.component, record.slice(3)), derivable)
    const ignored = refuseIgnored ? records.find((record) => record.startsWith("!! ") && kept(record)) : undefined
    if (ignored !== undefined) {
      throw new IgnoredPayloadError(
        `ignored payload at ${JSON.stringify(join(checkout.component, ignored.slice(3)))}; worktree kept`,
      )
    }
    const repositories = records.filter((record) => record.startsWith("?? ") && record.endsWith("/"))
    if (refuseIgnored && repositories[0] !== undefined) {
      throw new Error(
        `cannot inspect ignored paths in ${JSON.stringify(join(checkout.component, repositories[0].slice(3)))}; worktree kept`,
      )
    }
    if (remembered === undefined) {
      for (const record of repositories) {
        const store = embeddedGitDir(join(at, record.slice(3)))
        if (store !== undefined) embedded.set(join(checkout.component, record.slice(3)), store)
      }
    }
    const inside = [...embedded].filter(([name]) =>
      name.startsWith(checkout.component === "" ? "" : `${checkout.component}/`),
    )
    const loose = (record: string) =>
      !inside.some(([name]) => join(checkout.component, record.slice(3)).startsWith(name))
    return {
      head: `${name} ${tip.trim()}`,
      // A commit that was made and reset away again is only in here.
      log: lstatSync(join(checkout.gitDir, "logs", "HEAD"), { throwIfNoEntry: false })?.size ?? 0,
      refs,
      files: new Map([
        ...records
          .filter((record) => (!record.startsWith("!! ") || kept(record)) && loose(record))
          .map((record): [string, string] => [
            record.slice(3),
            record.startsWith("!! ")
              ? "ignored"
              : `${record.slice(0, 2)} ${witness(join(at, record.slice(3)), "file")}`,
          ]),
        ...inside.flatMap(([name, store]) => {
          const own = relative(checkout.component, name)
          return embeddedWork(join(at, own), own, store === ".git" ? join(at, own, store) : store, derivable)
        }),
      ]),
      warnings: warnings.join("\n"),
    }
  }

  const forgotten = new Set<string>()
  return {
    forget(checkout) {
      forgotten.add(relative(path, checkout).replaceAll("\\", "/"))
    },
    async check(root, runAt, signal) {
      for (const component of status.uninitializedSubmodules) {
        signal.throwIfAborted()
        const child = checkoutPath(root, component)
        const stat = lstatSync(child, { throwIfNoEntry: false })
        if (stat !== undefined && (!stat.isDirectory() || readdirSync(child).length !== 0)) {
          throw new Error(
            `cannot inspect contents of uninitialized component ${JSON.stringify(component)}; worktree kept`,
          )
        }
      }
      for (const component of pinOnly) {
        signal.throwIfAborted()
        const at = checkoutPath(root, component.path)
        const kept = (ignored: string) => refuseIgnored && !ignoredIsDerivable(join(component.path, ignored), derivable)
        const holds = await beyondPin(runAt(at), at, component, kept)
        if (holds !== undefined) {
          throw new Error(`${component.path} has no commit, and it holds ${holds}; worktree kept`)
        }
      }
      const present = checkouts.filter(
        ({ component }) => ![...forgotten].some((gone) => component === gone || component.startsWith(`${gone}/`)),
      )
      const found = new Map<string, Work>()
      for (let first = 0; first < present.length; first += READS_AT_ONCE) {
        const batch = present.slice(first, first + READS_AT_ONCE)
        const works = await Promise.all(batch.map((checkout) => read(checkout, root, runAt, signal)))
        batch.forEach((checkout, index) => found.set(checkout.component, works[index]!))
      }
      if (remembered === undefined) {
        remembered = found
        return
      }
      const changes = [...found].flatMap(([component, now]) =>
        changedWork(component, remembered!.get(component), now, forgotten),
      )
      if (changes.length > 0) {
        const more = changes.length > 5 ? `, and ${String(changes.length - 5)} more` : ""
        throw new Error(
          `${path} changed while its removal was under way: ${changes.slice(0, 5).join(", ")}${more}; worktree kept`,
        )
      }
    },
  }
}

function changedWork(
  component: string,
  before: Work | undefined,
  now: Work,
  forgotten: ReadonlySet<string>,
): readonly string[] {
  const where = component === "" ? "" : ` in ${component}`
  if (before === undefined) return [`new checkout ${component}`]
  const changes: string[] = []
  if (now.head !== before.head) changes.push(`HEAD${where} is now ${now.head.trim()}`)
  else if (now.log !== before.log) changes.push(`HEAD${where} moved and came back`)
  for (const [ref, tip] of now.refs) if (before.refs.get(ref) !== tip) changes.push(`${ref}${where} is now ${tip}`)
  for (const [file, state] of now.files) {
    const name = component === "" ? file : `${component}/${file}`
    if (forgotten.has(name.replace(/\/$/u, "")) || before.files.get(file) === state) continue
    changes.push(
      `${before.files.has(file) ? "changed" : state === "ignored" ? "new ignored" : /^[^?]. /u.test(state) ? "changed" : "new"} file ${JSON.stringify(name)}`,
    )
  }
  if (now.warnings !== before.warnings) changes.push(`Git now says${where}: ${now.warnings || "no warning"}`)
  return changes
}
