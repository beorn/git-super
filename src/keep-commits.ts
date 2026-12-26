import { existsSync, readFileSync, readdirSync } from "node:fs"
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { DURABLE_GIT_CONFIG, WORKTREE_COMMIT_REF_PREFIX } from "./archive-ref.ts"
import { shellQuote } from "./shell-command.ts"
import type { Git } from "./worktree.ts"

/** A commit that got a name because its worktree was the last to know it, and the repository that has it now. */
export type KeptCommit = Readonly<{ repository: string; commit: string }>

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

const inStore = (store: string, args: readonly string[]) => ["--git-dir", store, "--work-tree", store, ...args]

async function commitsOnlyIn(git: Git, commonDir: string, store: string, lasting: string | undefined) {
  const listed = await git.run(
    commonDir,
    inStore(store, [
      "cat-file",
      "--batch-all-objects",
      "--unordered",
      "--filter=object:type=commit",
      "--batch-check=%(objectname)",
    ]),
  )
  const commits = listed.stdout.split("\n").filter((line) => COMMIT.test(line))
  if (lasting === undefined || commits.length === 0) return commits
  const looked = await git.run(
    commonDir,
    inStore(lasting, ["cat-file", "--batch-check=%(objectname)"]),
    false,
    undefined,
    { stdin: `${commits.join("\n")}\n` },
  )
  return looked.stdout.split("\n").flatMap((line) => (line.endsWith(" missing") ? [line.split(" ", 1)[0]!] : []))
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
  git: Git,
  adminDir: string,
  commonDir: string,
  copied: boolean,
): Promise<readonly KeptCommit[]> {
  const kept: KeptCommit[] = []
  const modules = join(adminDir, "modules")
  for (const { store, component } of storesUnder(modules)) {
    // Only the administration of a checkout is here; its store is elsewhere and keeps its own refs.
    const pointer = join(store, "commondir")
    const shared = existsSync(pointer) ? resolve(store, readFileSync(pointer, "utf8").trim()) : undefined
    if (shared !== undefined && !relative(modules, shared).startsWith("..") && !isAbsolute(relative(modules, shared))) {
      continue // That store is in this list itself, with this checkout's HEAD and log.
    }
    const inMain = [join(commonDir, "modules", relative(modules, store)), join(dirname(commonDir), component, ".git")]
    const places = shared === undefined ? inMain : [shared]
    const [lasting, ...others] = places.filter((place) => existsSync(join(place, "HEAD")))
    const refs = (
      await git.run(commonDir, inStore(store, ["for-each-ref", "--format=%(objectname) %(refname)"]))
    ).stdout
      .split("\n")
      .filter((line) => shared === undefined && line !== "" && !/^\S+ refs\/(?:remotes|git-super\/pins)\//u.test(line))
      .map((line) => line.split(" ", 1)[0]!)
    const checkouts = join(store, "worktrees")
    const linked = existsSync(checkouts) ? readdirSync(checkouts).map((name) => join(checkouts, name)) : []
    const unnamed = shared === undefined ? await commitsOnlyIn(git, commonDir, store, lasting) : []
    const known = [...new Set([...refs, ...[store, ...linked].flatMap(namedByFiles), ...unnamed])]
    if (known.length === 0) continue
    const namesIn = async (place: string) =>
      (await git.run(commonDir, inStore(place, ["for-each-ref", "--format=%(objectname)"]))).stdout.split("\n")
    const lastingRefs = lasting === undefined ? [] : await namesIn(lasting)
    const otherRefs = (await Promise.all(others.map(namesIn))).flat()
    // --ignore-missing: a log can name a commit that was already collected, and that's in no store any more.
    const alone = (
      await git.run(
        commonDir,
        inStore(store, ["rev-list", "--ignore-missing", "--parents", "--stdin"]),
        false,
        undefined,
        {
          stdin: `${[...known, "--not", "--remotes", ...new Set([...lastingRefs, ...otherRefs])].filter(Boolean).join("\n")}\n`,
        },
      )
    ).stdout
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => line.split(" "))
    // A name on the newest of a row holds the ones before it.
    const parents = new Set(alone.flatMap((line) => line.slice(1)))
    const tips = alone.map((line) => line[0]!).filter((commit) => !parents.has(commit))
    if (tips.length === 0) continue
    if (lasting === undefined) {
      if (copied) continue
      throw new Error(
        `${store} holds ${String(tips.length)} commit(s) nothing else has (e.g. ${tips[0]!.slice(0, 12)}), and there is no lasting store at ${places.join(" or ")} to keep them in; worktree kept`,
      )
    }
    const names = tips.map((commit) => `${WORKTREE_COMMIT_REF_PREFIX}/${commit}`)
    await git.run(commonDir, inStore(store, ["update-ref", "--stdin"]), false, undefined, {
      stdin: names.map((name, index) => `update ${name} ${tips[index]!}\n`).join(""),
    })
    // Through a file: serving a fetch, Git would step into the store's checkout, which is already moved away.
    const bundle = join(store, "keep-commits.bundle")
    await git.run(
      commonDir,
      inStore(store, ["bundle", "create", "--quiet", bundle, "--ignore-missing", "--stdin"]),
      false,
      undefined,
      { stdin: `${[...names, "--not", ...new Set(lastingRefs)].filter(Boolean).join("\n")}\n` },
    )
    await git.run(
      commonDir,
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
    kept.push(...tips.map((commit) => ({ repository: lasting, commit })))
  }
  return kept
}

/** One line per commit: its name, how to bring it back, and how to list them all. */
export function describeKeptCommit(path: string, { repository, commit }: KeptCommit): string {
  const short = commit.slice(0, 12)
  return `${path}: commit ${short} was on no branch or tag that stays, kept as ${WORKTREE_COMMIT_REF_PREFIX}/${commit}. Bring it back: git -C ${shellQuote(repository)} branch <name> ${short}. All of them: git -C ${shellQuote(repository)} for-each-ref ${WORKTREE_COMMIT_REF_PREFIX}\n`
}
