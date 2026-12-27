import { driveSync, statusTraversal } from "./status-traversal.ts"
import { lstatSync } from "node:fs"
import { join } from "node:path"
import type { ConsultedRepository, NotCompared } from "./diff.ts"
export type { ConsultedRepository } from "./diff.ts"
import { inspectUninitializedCheckout, validateExcludedSubmodules } from "./git.ts"

/** Async form of superStatus using the caller's supplied Git runner and timeout. */
export { statusWithGit } from "./status-traversal.ts"

export type SuperStatusOptions = Readonly<{
  repo: string
  indexFile?: string
  excludedSubmodules?: readonly string[]
  /** Read ignored entries in the same `status` call that reads the records, instead of a second scan. */
  readIgnored?: boolean
}>

/** Inspect selected checkout metadata without following an ancestor or reading Git pointer/store bytes. */
export function inspectExcludedCheckout(root: string, path: string) {
  validateExcludedSubmodules([path])
  let ancestor = root
  let unsafeAncestor: string | undefined
  for (const part of path.split("/").slice(0, -1)) {
    ancestor = join(ancestor, part)
    const metadata = lstatSync(ancestor, { throwIfNoEntry: false })
    if (metadata === undefined) break
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      unsafeAncestor = ancestor
      break
    }
  }
  const state = unsafeAncestor === undefined ? inspectUninitializedCheckout(join(root, path)) : "unsafe-ancestor"
  const checkout: NonNullable<NotCompared["exclusion"]>["checkout"] =
    state === "non-directory"
      ? "content"
      : state === "nonempty"
        ? lstatSync(join(root, path, ".git"), { throwIfNoEntry: false }) === undefined
          ? "content"
          : "checkout"
        : state
  return { state, checkout, unsafeAncestor }
}

/** Classify parent identity from frozen native evidence and checkout metadata, without any Git or filesystem reads. */
export function classifyExcludedPath(
  path: string,
  parents: NonNullable<NotCompared["exclusion"]>["parents"],
  checkout: NonNullable<NotCompared["exclusion"]>["checkout"],
): NonNullable<NotCompared["exclusion"]> {
  validateExcludedSubmodules([path])
  if (parents.length === 0 || parents.some((parent) => parent.path !== path)) {
    throw new Error(
      `missing selected parent evidence for excluded ${path}; collect its frozen parent identity before classification`,
    )
  }
  const declared = parents.every(
    (parent) =>
      parent.treeEntry?.mode === "160000" && parent.treeEntry.type === "commit" && parent.declarations.length === 1,
  )
  const absent =
    parents.every(
      (parent) =>
        parent.treeEntry === null &&
        parent.declarations.length === 0 &&
        (parent.index === undefined || parent.index.entries.length === 0),
    ) &&
    (checkout === "absent" || checkout === "empty")
  return { classification: declared ? "declared" : absent ? "absent" : "unclassified", parents, checkout }
}

/** The derivable allowlist a path-custody read classifies ignored entries against: build products whose loss is not a loss. */
export type IgnoredAllowlist = Readonly<{
  dirs?: readonly string[]
  paths?: readonly string[]
  suffixes?: readonly string[]
  /** Directory names derivable at any depth, such as node_modules in every workspace package. */
  segments?: readonly string[]
}>

const installedEntry = /^\.(?:bin|bun|vite|vite-temp|vitest|package-lock\.json|hab-workspace-install)$/u

/** True when an ignored path is a build product the allowlist calls derivable (its loss is not a loss). */
export function ignoredIsDerivable(path: string, allow: IgnoredAllowlist | undefined): boolean {
  if (allow === undefined) return false
  const parts = path.split("/")
  if (parts.includes("node_modules")) {
    if (path.endsWith("/") || parts.some((name) => /^\.(?:env|(?:cache|auth|git)$)/u.test(name))) return false
  }
  for (const [i, child] of parts.entries()) {
    if (parts[i - 1] === "node_modules" && child.startsWith(".") && !installedEntry.test(child)) return false
  }
  const normalized = path.replace(/\/+$/u, "")
  const underDir = (allow.dirs ?? []).some((dir) => {
    const base = dir.replace(/\/+$/u, "")
    return normalized === base || normalized.startsWith(`${base}/`)
  })
  return (
    underDir ||
    (allow.paths ?? []).includes(normalized) ||
    (allow.suffixes ?? []).some((suffix) => normalized.endsWith(suffix)) ||
    (allow.segments ?? []).some((segment) => parts.slice(0, -1).includes(segment))
  )
}

export type SuperStatusResult = Readonly<{
  records: readonly string[]
  /** Gitlink selections whose index pin, checkout, and module-store refs are on the component's remote default branch. Not dirt. Present only after a removal census. */
  onRemote?: readonly string[]
  /** Why a component's removal record remains dirt; record is the unchanged records[] entry. */
  offRemote?: readonly Readonly<{ record: string; reason: string }>[]
  consultedRepositories: readonly ConsultedRepository[]
  notCompared: readonly NotCompared[]
  /** Gitlinks whose checkout is absent or an empty directory AND whose module repository is gone --
   * they hold nothing, so they are not dirty records and not a problem. Two other shapes are a
   * `submoduleProblems` entry naming that repository's own command: a checkout directory that exists
   * WITH contents, and a checkout with no files whose module repository survives at
   * `<git-dir>/modules/<name>` (`deinit` and `rm -rf` both keep it). */
  uninitializedSubmodules: readonly string[]
  /** Named uncertainty is observable, but never sufficient evidence for worktree removal. */
  submoduleProblems: readonly Readonly<{
    kind: "repository-not-consulted" | "diff-unreadable" | "unborn-head"
    path: string
    reason: string
    gitDir?: string
    /** For `unborn-head`: the commit the component should stand on. */
    pin?: string
  }>[]
  /** Ignored entries in the inspected root, each marked derivable (a build product) or not. Present after a path-custody read. */
  ignored?: readonly Readonly<{ path: string; derivable: boolean }>[]
  /** Root-relative ignored entries as the one `status` call read them, before an admission classifies them. */
  ignoredPaths?: readonly string[]
  /** The derivable allowlist a path-custody read applied, echoed as data. */
  derivable?: IgnoredAllowlist
}>

export function superStatus(options: SuperStatusOptions): SuperStatusResult {
  return driveSync(statusTraversal(options))
}
