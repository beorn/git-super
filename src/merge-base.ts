import { join } from "node:path"
import type { ConsultedRepository, NotCompared } from "./diff.ts"
import {
  gitError,
  inspectUninitializedCheckout,
  isSubmoduleExcluded,
  probeRepository,
  repositoryRoot,
  runGit,
  tryGit,
  validateExcludedSubmodules,
  type GitResult,
} from "./git.ts"
import { pinRef } from "./objects.ts"

export type SuperIsAncestorOptions = Readonly<{
  repo: string
  ancestor: string
  descendant: string
  excludedSubmodules?: readonly string[]
}>

export type SuperIsAncestorResult = Readonly<{
  isAncestor: boolean
  owningRepository: string
  comparedTo: string
  consultedRepositories: readonly ConsultedRepository[]
  notCompared: readonly NotCompared[]
}>

type TreeGitlink = Readonly<{ path: string; pin: string }>

const HEX_PREFIX = /^[0-9a-f]{4,40}$/u

/**
 * The commit an ancestor spelling names, decided in the --repo root ONLY.
 *
 * Ownership below is a question about an object, so a NAME has to become an
 * oid before any store is consulted: a ref name such as origin/main resolves in
 * every repository that has that remote, and asking each nested store whether
 * it "has" the name made km's own origin/main ambiguous across km and its
 * nested apps/maddoc, so the equality half of every pin measurement was refused
 * (2026-09-05 to 2026-09-10, @i/1-instruments/24411). A hex prefix is an object
 * spelling and keeps the presence-based ownership; a name that does not resolve
 * in the root is its own refusal, naming the repository it looked in, never a
 * fall-through to a name-based search of the nested stores.
 */
function resolveAncestorInRoot(root: string, ancestor: string): string {
  if (HEX_PREFIX.test(ancestor)) return ancestor
  const resolved = tryGit(root, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ancestor}^{commit}`])
  if (resolved.exitCode === 0 && resolved.stdout.trim() !== "") return resolved.stdout.trim()
  throw new Error(
    `git super: ancestor '${ancestor}' is a name, and it does not resolve to a commit in ${root}` +
      ` (git rev-parse --verify ${ancestor}^{commit} exited ${resolved.exitCode}${resolved.stderr ? `: ${resolved.stderr}` : ""}).` +
      " Ownership is decided on an oid and a name is resolved only in the --repo root:" +
      " name the commit by its sha, or run inside the repository that owns the ref",
  )
}

function objectProbe(root: string, revision: string): GitResult {
  return tryGit(root, ["cat-file", "-e", `${revision}^{commit}`])
}

/**
 * The remote a missing component pin is most likely published under: `origin` when the component
 * configures it, otherwise its first configured remote. Undefined only when it has none, and then the
 * remedy still names the shape with a placeholder rather than guessing a name.
 */
function componentRemote(root: string): string | undefined {
  const listed = tryGit(root, ["remote"])
  if (listed.exitCode !== 0) return undefined
  const remotes = listed.stdout
    .split("\n")
    .map((row) => row.trim())
    .filter((row) => row !== "")
  return remotes.includes("origin") ? "origin" : remotes[0]
}

/**
 * The exact fetch that lands a missing pin. It matches what git-super itself fetches
 * (`ensureCommitObject`): the pin goes to the ref that keeps it reachable, so a later `gc` cannot take it.
 * A refusal that names no next step costs the next reader the same search twice (31308).
 */
export function pinFetchRemedy(root: string, pin: string): string {
  const remote = componentRemote(root) ?? "<remote>"
  return `git -C ${root} fetch --no-tags --no-recurse-submodules --no-write-fetch-head ${remote} ${pin}:${pinRef(pin)}`
}

function objectExists(root: string, revision: string): boolean {
  return objectProbe(root, revision).exitCode === 0
}

function isAncestor(root: string, ancestor: string, descendant: string): boolean {
  const result = tryGit(root, ["merge-base", "--is-ancestor", ancestor, descendant])
  if (result.exitCode === 0) return true
  if (result.exitCode === 1) {
    // 39361: a shallow clone hides every commit past .git/shallow, so its "no" can be a lie (2026-11-28: a
    // `git fetch --depth=1` turned /hh/hightea shallow and merged commits read as unmerged). A "yes" stays true.
    if (runGit(root, ["rev-parse", "--is-shallow-repository"]).trim() === "true") {
      throw new Error(
        `git super: ${root} is a shallow clone, so it cannot answer whether ${ancestor} is an ancestor of ` +
          `${descendant} (history past .git/shallow is hidden). Run 'git fetch --unshallow origin' there; never ` +
          "pass --depth to a fetch in a shared clone.",
      )
    }
    return false
  }
  throw gitError(root, ["merge-base", "--is-ancestor", ancestor, descendant], result.exitCode, result.stderr)
}

/**
 * Whether a repository's OWN refs reach a commit.
 *
 * Ownership, not mere presence. A superproject's object store accumulates its
 * submodules' commits — through a stray fetch, shared alternates, or a
 * component branch pushed onto the superproject's remote — and `cat-file -e`
 * cannot tell those apart from its own history. Reachability can: an object
 * that arrived sideways is named by no ref.
 */
function reachableFromAnyRef(root: string, revision: string): boolean {
  return tryGit(root, ["name-rev", "--no-undefined", revision]).exitCode === 0
}

function treeGitlinks(root: string, ref: string): TreeGitlink[] {
  const fields = runGit(root, ["ls-tree", "-r", "-z", ref]).split("\0").filter(Boolean)
  return fields
    .map((field) => {
      const match = /^160000 commit ([0-9a-f]{40})\t(.+)$/u.exec(field)
      return match ? { pin: match[1]!, path: match[2]! } : undefined
    })
    .filter((value): value is TreeGitlink => value !== undefined)
    .sort((left, right) => left.path.localeCompare(right.path))
}

export function superIsAncestor(options: SuperIsAncestorOptions): SuperIsAncestorResult {
  validateExcludedSubmodules(options.excludedSubmodules)
  const root = repositoryRoot(options.repo)
  const consultedRepositories: ConsultedRepository[] = [{ path: ".", root }]

  runGit(root, ["rev-parse", "--verify", `${options.descendant}^{commit}`])
  const ancestor = resolveAncestorInRoot(root, options.ancestor)
  const spelled = ancestor === options.ancestor ? ancestor : `${options.ancestor} (${ancestor})`
  const owners: Array<{ path: string; root: string; target: string }> = []
  const notCompared: NotCompared[] = []
  // The superproject is a CANDIDATE owner, never an automatic one. Returning
  // here on object presence alone is the defect this replaces: a submodule sha
  // sitting in the root store resolved to ".", compared an unrelated history
  // against the superproject tip, and returned a confident `false` — reporting
  // landed work as not landed. That manufactured a "km-revert" finding against
  // a rescue ref whose pin had only ever moved forward.
  const rootProbe = objectProbe(root, ancestor)
  const presentAtRoot = rootProbe.exitCode === 0
  if (presentAtRoot && reachableFromAnyRef(root, ancestor)) {
    owners.push({ path: ".", root, target: options.descendant })
  }
  for (const gitlink of treeGitlinks(root, options.descendant)) {
    if (isSubmoduleExcluded(gitlink.path, options.excludedSubmodules)) {
      notCompared.push({ path: gitlink.path, reason: "excluded", message: "component excluded, not compared" })
      continue
    }
    const child = join(root, gitlink.path)
    const checkout = inspectUninitializedCheckout(child)
    if (checkout === "absent" || checkout === "empty") {
      // An uninitialized checkout holds no local work, so it can own nothing: name the
      // absence and keep the verdict of the repositories that WERE consulted.
      notCompared.push({
        path: gitlink.path,
        reason: "absent",
        message: "not checked out here: no local work",
        objectIds: [gitlink.pin],
      })
      continue
    }
    try {
      const nestedRoot = repositoryRoot(child)
      if (probeRepository(nestedRoot, runGit(child, ["rev-parse", "--show-prefix"])).kind === "absent") {
        throw new Error(`not initialized; initialize ${gitlink.path} before searching its commit ownership`)
      }
      if (!objectExists(nestedRoot, gitlink.pin)) {
        throw new Error(
          `comparison pin ${gitlink.pin} is unreadable in ${nestedRoot}; fetch it with: ${pinFetchRemedy(nestedRoot, gitlink.pin)}`,
        )
      }
      consultedRepositories.push({ path: gitlink.path, root: nestedRoot, to: gitlink.pin })
      if (!objectExists(nestedRoot, ancestor)) continue
      owners.push({ path: gitlink.path, root: nestedRoot, target: gitlink.pin })
    } catch (error) {
      notCompared.push({
        path: gitlink.path,
        reason: "unreadable",
        objectIds: [gitlink.pin],
        message: error instanceof Error ? error.message : String(error),
      })
    }
  }
  if (notCompared.some(({ reason }) => reason === "unreadable")) {
    throw new Error(
      `git super: ancestry unknown for ${spelled}; searched ${root} and included components:\n${notCompared.map(({ path, message }) => `${path}: ${message}`).join("\n")}`,
    )
  }
  if (owners.length === 0) {
    // The breadcrumb for the case that used to answer silently and wrongly.
    // "Present but unreachable" is a different problem from "absent", and a
    // reader who is told only "no owner" will go looking in the wrong place.
    const orphaned = presentAtRoot
      ? " — the object IS in the superproject's store but no ref reaches it, so the superproject does not own it either;" +
        " run the comparison inside the repository the commit belongs to (git -C <submodule>)"
      : ""
    // "Unknown because not checked out here" must stay distinguishable from "unknown
    // because nobody has it", so the absent components are named as the ancestry-unknown
    // error names its unreadable ones.
    const absentLines = notCompared
      .filter(({ reason }) => reason === "absent")
      .map(({ path, message }) => `${path}: ${message}`)
    const absent = absentLines.length === 0 ? "" : `\n${absentLines.join("\n")}`
    // A read failure is not an answer. Print what Git itself said about the
    // root, so a missing object is never read as a measured "not an ancestor"
    // (30528); exit 2 already separates this refusal from a true no.
    const probe = presentAtRoot
      ? ""
      : `\nroot read: git -C ${root} cat-file -e ${ancestor}^{commit} exited ${rootProbe.exitCode}${rootProbe.stderr ? `: ${rootProbe.stderr}` : ""}`
    const shortShaHint =
      spelled.length < 40 && /^[0-9a-f]{4,39}$/iu.test(spelled)
        ? ` (if ${spelled} is an abbreviated submodule SHA, resolve its full 40-char commit OID with 'git -C <submodule> rev-parse ${spelled}' or compare inside the owning repository)`
        : ""
    throw new Error(
      `git super: no consulted repository owns commit ${spelled}${shortShaHint}${orphaned}${absent}${probe}`,
    )
  }
  if (owners.length > 1) {
    // Named, never silently preferred. Picking one here is how the wrong
    // object store wins an argument it should not have been in.
    throw new Error(
      `git super: commit ${spelled} is ambiguous across ${owners.map(({ path }) => path).join(", ")}` +
        " — compare it inside the repository you mean (git -C <path> merge-base --is-ancestor)",
    )
  }
  const owner = owners[0]!
  return {
    isAncestor: isAncestor(owner.root, ancestor, owner.target),
    owningRepository: owner.path,
    comparedTo: owner.target,
    consultedRepositories,
    notCompared,
  }
}
