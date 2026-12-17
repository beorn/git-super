import { lstatSync, readdirSync } from "node:fs"
import { isAbsolute, join, sep } from "node:path"
import type { GitRun } from "./retention-contents.ts"
import { parsePorcelain, porcelainStatusArgs, statusWithGit } from "./status-traversal.ts"
import { ignoredIsDerivable, type IgnoredAllowlist } from "./status.ts"
import type { Git } from "./worktree.ts"

type Checkout = Readonly<{ component: string; gitDir: string; index: string; marker: string; indexIdentity: string }>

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

function witness(path: string, kind: "index" | "marker"): string {
  const stat = lstatSync(path, { bigint: true })
  if (!stat.isFile() && (kind !== "marker" || !stat.isDirectory())) {
    throw new Error(`unexpected Git ${kind} at ${path}`)
  }
  return `${stat.dev}:${stat.ino}:${stat.mode}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
}

/** Capture the original admin and index locations before the worktree is staged. */
export async function ignoredPayloadCheck(path: string, git: Git, timeoutMs: number, derivable?: IgnoredAllowlist) {
  const status = await statusWithGit({ repo: path }, git, timeoutMs)
  const problem = status.submoduleProblems[0]
  if (problem !== undefined) throw new Error(`cannot inspect ignored paths in ${problem.path}: ${problem.reason}`)
  const notCompared = status.notCompared[0]
  if (notCompared !== undefined)
    throw new Error(`cannot inspect ignored paths in ${notCompared.path}: ${notCompared.message}`)

  const checkouts: Checkout[] = []
  for (const repo of status.consultedRepositories) {
    const component = repo.path === "." ? "" : repo.path
    const root = checkoutPath(path, component)
    if (repo.root !== root || !lstatSync(root).isDirectory()) {
      throw new Error(`cannot verify checkout identity at ${root}`)
    }
    const gitDir = await git.text(root, ["rev-parse", "--absolute-git-dir"], timeoutMs)
    const index = await git.text(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"], timeoutMs)
    if (!isAbsolute(gitDir) || !isAbsolute(index))
      throw new Error(`cannot identify Git directory and index for ${root}`)
    checkouts.push({
      component,
      gitDir,
      index,
      marker: witness(join(root, ".git"), "marker"),
      indexIdentity: witness(index, "index"),
    })
  }
  if (checkouts[0]?.component !== "") throw new Error(`ignored inventory did not consult ${path}`)

  return async (root: string, runAt: (path: string) => GitRun, signal: AbortSignal): Promise<void> => {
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
    for (const checkout of checkouts) {
      signal.throwIfAborted()
      const at = checkoutPath(root, checkout.component)
      const checkIdentity = () => {
        if (
          !lstatSync(at).isDirectory() ||
          witness(join(at, ".git"), "marker") !== checkout.marker ||
          witness(checkout.index, "index") !== checkout.indexIdentity
        ) {
          throw new Error(`Git marker or index changed for ignored inventory at ${at}`)
        }
      }
      checkIdentity()
      const result = await runAt(at)(["--git-dir", checkout.gitDir, "--work-tree", at, ...porcelainStatusArgs(true)], {
        env: { GIT_INDEX_FILE: checkout.index },
      })
      signal.throwIfAborted()
      if (result.code !== 0 || result.stderr.trim() !== "" || (result.stdout !== "" && !result.stdout.endsWith("\0"))) {
        throw new Error(
          `cannot inspect ignored paths at ${at}: ${result.stderr.trim() || `incomplete Git status (exit ${result.code})`}`,
        )
      }
      checkIdentity()
      const records = parsePorcelain(result.stdout)
      const ignored = records.find(
        (record) =>
          record.startsWith("!! ") && !ignoredIsDerivable(join(checkout.component, record.slice(3)), derivable),
      )
      if (ignored !== undefined) {
        throw new Error(
          `ignored payload at ${JSON.stringify(join(checkout.component, ignored.slice(3)))}; worktree kept`,
        )
      }
      const embedded = records.find((record) => record.startsWith("?? ") && record.endsWith("/"))
      if (embedded !== undefined) {
        throw new Error(
          `cannot inspect ignored paths in ${JSON.stringify(join(checkout.component, embedded.slice(3)))}; worktree kept`,
        )
      }
    }
  }
}
