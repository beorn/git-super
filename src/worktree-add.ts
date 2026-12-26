import { lstat, readFile, realpath } from "node:fs/promises"
import { basename, dirname, join, relative, resolve } from "node:path"
import type { ConditionalLogger } from "loggily"
import { isStrictlyInside } from "removely"
import type { NotCompared } from "./diff.ts"
import { readCommitPath } from "./commit-graph.ts"
import { isSubmoduleExcluded, validateExcludedSubmodules } from "./git.ts"
import { gitSuperResult, type GitResultDetail, type GitSuperResult } from "./result.ts"
import { shellQuote } from "./shell-command.ts"
import { materializeSubmodulesFromLocalWorktreeParallel } from "./submodules.ts"
import { configureSparseCheckout } from "./sparse-checkout.ts"
import { canonicalProspectivePath } from "./worktree-removal.ts"
import { createLocalGitWorktreeStore, type GitWorktreeStore } from "./worktree.ts"

/**
 * Owner attribution for a worktree registration (@i/4-supervision/24306).
 *
 * Git derives a worktree registration name from the basename of the path it is
 * added at, and there is no flag to set it independently. MEASURED on git 2.53,
 * because the whole mechanism hinges on it:
 *
 *   - `git worktree list --porcelain` emits worktree/HEAD/branch and does NOT
 *     print the registration name, so the field a reconciler reads is the PATH;
 *   - two paths sharing a basename COLLIDE, and git dedupes with a numeric
 *     suffix (same, same1) — so a registration name is not unique by
 *     construction and cannot be trusted to identify anything on its own.
 *
 * That second point is why this belongs here rather than in a caller: the
 * collision is a REGISTRATION concern, and this module is where a worktree gets
 * registered, so it is the only layer that can refuse an ambiguous name at
 * composition time instead of discovering a dedupe afterwards.
 *
 * Measured on the live estate 2026-09-08: 866 registered worktrees against a
 * ceiling of 5, across fifteen parent directories, and not one path said who
 * owned it — so a reconciler needed a lookup table beside git own registry, and
 * a second source of truth is the drift 24306 exists to remove.
 *
 * The separator is the whole parsing contract, so an owner id may not contain
 * it. A name without exactly one separator is UNATTRIBUTABLE rather than owned
 * by an accidental prefix: every worktree registered before this must read that
 * way, because a false attribution is worse than none for a reconciler that will
 * act on the answer.
 */
const OWNER_SEPARATOR = "~"

export function registrationNameForOwner(ownerId: string, label: string): string {
  assertRegistrationComponent(ownerId, "owner id")
  assertRegistrationComponent(label, "label")
  return `${label}${OWNER_SEPARATOR}${ownerId}`
}

export function ownerFromRegistrationName(name: string): string | undefined {
  const parts = name.split(OWNER_SEPARATOR)
  if (parts.length !== 2) return undefined
  const [label, ownerId] = parts
  if (label === undefined || ownerId === undefined) return undefined
  if (label.length === 0 || ownerId.length === 0) return undefined
  return ownerId
}

function assertRegistrationComponent(value: string, what: string): void {
  if (value.length === 0) {
    throw new Error(`worktree registration ${what} may not be empty`)
  }
  if (value.includes(OWNER_SEPARATOR)) {
    throw new Error(
      `worktree registration ${what} may not contain ${OWNER_SEPARATOR}: it is the owner separator, and an id carrying it could register a name that reads as another owner (${value})`,
    )
  }
  if (value.includes("/") || value.includes("\\") || value.includes("\u0000")) {
    throw new Error(`worktree registration ${what} must be one path segment (${value})`)
  }
}

export {
  DEFAULT_WORKTREE_HOME,
  POOL_ROOT_CONFIG_KEY,
  WORKTREE_HOME_ENV,
  worktreeHomeRoot,
  type WorktreeHomeOptions,
} from "./worktree-home.ts"

/**
 * How many gitlinks may open their own connection to their configured remote.
 *
 * Unbounded HERE and nowhere else. The materializer defaults to zero because
 * its usual caller has a healthy reference store and a fallback is an incident;
 * this command's whole contract is the opposite — a pin the reference lacks is
 * expected, and refusing it would leave the caller with no way to create a
 * worktree for a commit whose submodules the reference has never seen.
 *
 * UNBOUNDED PINS, NOT UNBOUNDED CLONES. A reference that holds no object store
 * for a gitlink at all is refused by the materializer regardless of this value,
 * and deliberately so: this budget was written for a store that exists and is
 * one pin behind, and on 2026-09-09 it silently also licensed a `--no-checkout`
 * queue reference with no `modules/` to clone all fifteen of its submodules
 * from GitHub on every compose.
 */
const UNBOUNDED_REMOTE_FALLBACKS = Number.POSITIVE_INFINITY

/**
 * The three-way split the report line prints. The partition is EXACT: every
 * gitlink this run resolved lands in exactly one bucket, and
 * `borrowed + fetched + absent === considered`.
 *
 * It is a projection of the materializer's five counters, not a second
 * measurement:
 *
 * - `borrowed` = `borrowed - warmed` — already present in the reference's store.
 * - `fetched` = `remoteFallbacks + warmed` — had to come over the network.
 * - `absent` = `unreferenced` — NO reference was in play for it, so the network
 *   was the only source. Not the same thing as a reference that has no store
 *   for the gitlink: that is refused outright and reaches no count at all.
 *
 * `warmed` is a SUBSET of the materializer's `borrowed`: the pins that only
 * became borrowable after one fetch into the reference. Reporting those as
 * "borrowed" would print "0 fetched" for a run that went to the network for
 * every single pin, which is precisely the quiet reading this split exists to
 * prevent.
 */
export type WorktreeGitlinkCounts = Readonly<{
  considered: number
  borrowed: number
  fetched: number
  absent: number
  /**
   * WHICH gitlinks each non-borrowed count is about.
   *
   * A consumer that reads `fetched: 3` on a fifteen-gitlink compose knows its
   * reference is degraded and cannot say which three stores to look at, so the
   * only way to act on the number is to re-derive it. `fetchedPaths.length ===
   * fetched` and `absentPaths.length === absent`; both are empty on the healthy
   * path, which is the ordinary case and costs nothing to carry.
   */
  fetchedPaths: readonly string[]
  absentPaths: readonly string[]
}>

export type SuperWorktreeAddOptions = Readonly<{
  repo: string
  path: string
  commit: string
  /** Whose object stores the gitlinks borrow from; defaults to `repo`. */
  reference?: string
  /**
   * Literal root-relative submodule paths left empty and uninitialized, with
   * no init, module store or gitfile, and no reference store opened for them.
   * Each one is reported as an `excluded` observation in `notCompared`.
   */
  excludedSubmodules?: readonly string[]
  /** Literal directories absent from this fresh checkout, without omitting any gitlink. */
  omitCheckoutDirectories?: readonly string[]
  env?: NodeJS.ProcessEnv
  log?: ConditionalLogger
  report?: (line: string) => void
}>

export type SuperWorktreeAddResult = GitSuperResult &
  Readonly<{
    path: string
    /** The commit as the caller wrote it, before Git resolved it. */
    requested: string
    /** The resolved object ID; absent only when the worktree never came up. */
    commit?: string
    /** Whether the commit records a `.gitmodules` at all. */
    gitmodules?: boolean
    gitlinks?: WorktreeGitlinkCounts
    /** One observation per excluded submodule; empty when the caller excluded nothing. */
    notCompared?: readonly NotCompared[]
    /** Tracked files below the verified absent directory paths. */
    omittedTrackedFiles?: number
  }>

const NO_GITLINKS: WorktreeGitlinkCounts = {
  considered: 0,
  borrowed: 0,
  fetched: 0,
  absent: 0,
  fetchedPaths: [],
  absentPaths: [],
}

function detail(code: string, phase: string, message: string, remedy?: string): GitResultDetail {
  return { code, phase, message, ...(remedy === undefined ? {} : { remedy }) }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function at(path: string, requested: string, commit: string | undefined): string {
  const resolved = commit === undefined ? requested : commit
  const original = commit === undefined || commit === requested ? "" : ` (${requested})`
  return `worktree add ${path} at ${resolved}${original}`
}

function counts(gitlinks: WorktreeGitlinkCounts): string {
  return (
    `${String(gitlinks.considered)} gitlink${gitlinks.considered === 1 ? "" : "s"} ` +
    `(${String(gitlinks.borrowed)} borrowed, ${String(gitlinks.fetched)} fetched, ${String(gitlinks.absent)} absent)`
  )
}

/**
 * Undo the worktree, and say which of the two states we are in.
 *
 * A rollback that fails is NOT the same failure as the one that triggered it:
 * the first leaves nothing behind, the second leaves a half-materialized tree
 * standing. Collapsing them into one "failed" is how a caller retries into an
 * existing path and gets a second, unrelated error.
 */
async function rollback(store: GitWorktreeStore, path: string): Promise<Readonly<{ failure?: string }>> {
  try {
    await store.remove(path, {
      operation: `git super worktree add rollback ${path}`,
      throwaway: true,
    })
    return {}
  } catch (error) {
    return { failure: message(error) }
  }
}

/** A private component store sits under the registration of its linked superproject. */
async function privateComponentAuthor(
  git: GitWorktreeStore["git"],
  commonDir: string,
): Promise<Readonly<{ path: string; canonicalStore: string }> | undefined> {
  for (let directory = commonDir; dirname(directory) !== directory; directory = dirname(directory)) {
    const admin = dirname(directory)
    const registrations = dirname(admin)
    if (basename(directory) !== "modules" || basename(registrations) !== "worktrees") continue

    let commonPointer: string
    try {
      commonPointer = (await readFile(join(admin, "commondir"), "utf8")).trim()
    } catch (error) {
      // silent-fallback-allow: a directory named worktrees does not establish Git administration.
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
      throw error
    }
    if (commonPointer === "") throw new Error(`empty Git common-directory pointer in ${admin}/commondir`)
    if ((await realpath(resolve(admin, commonPointer))) !== dirname(registrations)) continue

    const pointer = (await readFile(join(admin, "gitdir"), "utf8")).trim()
    const gitfile = resolve(admin, pointer)
    if (basename(gitfile) !== ".git") throw new Error(`invalid author worktree backlink in ${admin}/gitdir`)
    const author = await realpath(dirname(gitfile))
    const ownerAdmin = await realpath(await git.text(author, ["rev-parse", "--absolute-git-dir"]))
    if (ownerAdmin !== admin) throw new Error(`author worktree ${author} no longer points to ${admin}`)
    // Module storage names need not match checkout paths. Keep the module's
    // relative store address and let the primary store identify its checkout.
    return { path: author, canonicalStore: join(dirname(registrations), "modules", relative(directory, commonDir)) }
  }
}

async function canonicalComponentCheckout(git: GitWorktreeStore["git"], path: string): Promise<string | undefined> {
  try {
    let store = path
    for (;;) {
      // An enclosing author's component checkout may not have initialized this module.
      // Follow the owner's registration instead of requiring the intermediate store.
      const enclosing = await privateComponentAuthor(git, store)
      if (enclosing === undefined) break
      store = enclosing.canonicalStore
    }
    if ((await realpath(store)) !== store) return undefined
    const checkout = await realpath(await git.text(store, ["rev-parse", "--path-format=absolute", "--show-toplevel"]))
    const checkoutGitDir = await realpath(await git.text(checkout, ["rev-parse", "--absolute-git-dir"]))
    return checkoutGitDir === store ? checkout : undefined
  } catch {
    // silent-fallback-allow: the refusal tells the caller to select the canonical component checkout explicitly.
    return undefined
  }
}

/**
 * Create a detached worktree and materialize every gitlink the commit records.
 *
 * The caller selects naming, lease and lifetime. Registration stays within an
 * author-owned component store's lifetime and materialization is all-or-nothing.
 */
export async function superWorktreeAdd(options: SuperWorktreeAddOptions): Promise<SuperWorktreeAddResult> {
  const repo = resolve(options.repo)
  const requestedPath = resolve(options.path)
  let path = requestedPath
  const reference = options.reference === undefined ? repo : resolve(options.reference)
  const env = options.env
  const store = createLocalGitWorktreeStore({
    repo,
    ...(env === undefined ? {} : { env }),
    ...(options.report === undefined ? {} : { report: options.report }),
  })

  const failed = (
    state: "failed" | "unknown",
    failure: GitResultDetail,
    commit?: string,
    gitmodules?: boolean,
  ): SuperWorktreeAddResult => ({
    ...gitSuperResult([{ repository: repo, state, detail: failure, refs: [] }], failure),
    path: requestedPath,
    requested: options.commit,
    ...(commit === undefined ? {} : { commit }),
    ...(gitmodules === undefined ? {} : { gitmodules }),
  })

  const requestedSubmodules = options.excludedSubmodules ?? []
  try {
    validateExcludedSubmodules(requestedSubmodules)
  } catch (error) {
    return failed(
      "failed",
      detail(
        "invalid-excluded-submodule",
        "parameters",
        `${at(path, options.commit, undefined)} refused before the worktree existed.\n${message(error)}`,
        "Name each excluded submodule as a literal normalized root-relative path, then rerun.",
      ),
    )
  }

  const excludedSubmodules = [...new Set(requestedSubmodules)].sort()
  const omissions = [...new Set(options.omitCheckoutDirectories ?? [])].sort()
  const byCheckout = new Map<string, string[]>()
  let omittedTrackedFiles = 0
  let frozenCommit = options.commit
  try {
    if (omissions.length > 0) {
      frozenCommit = await store.git.commit(repo, options.commit)
      const git = {
        run: (request: { repo: string; args: readonly string[] }) => store.git.run(request.repo, request.args, true),
      }
      for (const directory of omissions) {
        if (isSubmoduleExcluded(directory, excludedSubmodules) || /[*?[\]]/u.test(directory)) {
          throw new Error(`invalid checkout omission ${JSON.stringify(directory)} at ${frozenCommit}`)
        }
        let owner = { component: "", checkout: reference, pin: frozenCommit }
        const entry = await readCommitPath(git, reference, frozenCommit, directory, (component, checkout, pin) => {
          owner = { component, checkout, pin }
        })
        if (entry?.type !== "tree") {
          throw new Error(
            `checkout omission ${JSON.stringify(directory)} is not a directory in the tree at ${frozenCommit}`,
          )
        }
        if (omissions.some((other) => directory.startsWith(`${other}/`))) continue
        const relative = owner.component === "" ? directory : directory.slice(owner.component.length + 1)
        const types = (
          await store.git.text(owner.checkout, [
            "--literal-pathspecs",
            "ls-tree",
            "-r",
            "--format=%(objecttype)",
            owner.pin,
            "--",
            relative,
          ])
        ).split("\n")
        if (types.includes("commit")) {
          throw new Error(`checkout omission ${JSON.stringify(directory)} at ${frozenCommit} would omit a gitlink`)
        }
        omittedTrackedFiles += types.filter((type) => type === "blob").length
        const group = byCheckout.get(owner.component)
        if (group === undefined) byCheckout.set(owner.component, [relative])
        else group.push(relative)
      }
    }
  } catch (error) {
    return failed(
      "failed",
      detail(
        "invalid-checkout-omission",
        "parameters",
        message(error),
        "Name only literal tracked directories at the selected commit which contain no gitlinks.",
      ),
      frozenCommit,
    )
  }
  const rootOmissions = byCheckout.get("")

  try {
    const commonDir = await realpath(
      await store.git.text(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
    )
    const author = await privateComponentAuthor(store.git, commonDir)
    if (author !== undefined) {
      path = canonicalProspectivePath(requestedPath)
      if (path !== author.path && !isStrictlyInside(path, author.path)) {
        const commit = await store.git.commit(repo, frozenCommit)
        const canonical = await canonicalComponentCheckout(store.git, author.canonicalStore)
        const source = canonical === undefined ? "<canonical-component-checkout>" : shellQuote(canonical)
        const hint = canonical === undefined ? " (the component's checkout under the shared dev repo)" : ""
        return failed(
          "failed",
          detail(
            "private-component-worktree-outside-author-root",
            "add",
            `Worktree ${requestedPath} is outside ${author.path}, whose private component store would be retired with it, losing this checkout.`,
            `Use git super --repo ${source} worktree add ${shellQuote(requestedPath)} ${shellQuote(commit)}${hint}`,
          ),
          commit,
        )
      }
    }
    await store.add({
      kind: "detached",
      path,
      ref: frozenCommit,
      ...(rootOmissions === undefined ? {} : { noCheckout: true }),
      operation: `git super worktree add ${path}`,
    })
  } catch (error) {
    return failed(
      "failed",
      detail(
        "worktree-add-failed",
        "add",
        `${at(path, options.commit, undefined)} failed before the worktree existed.\n${message(error)}`,
        "Resolve the reported Git condition, then rerun the same git super worktree add command.",
      ),
    )
  }

  let commit: string | undefined
  let gitmodules: boolean | undefined
  const verifyOmissions = async () => {
    for (const directory of omissions) {
      try {
        await lstat(join(path, directory))
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue
        throw error
      }
      throw new Error(`checkout omission ${JSON.stringify(directory)} was present after materialization at ${commit}`)
    }
  }
  try {
    commit = await store.git.text(path, ["rev-parse", "HEAD"])
    if (rootOmissions !== undefined) {
      await configureSparseCheckout((args) => store.git.text(path, args), commit, rootOmissions)
      await store.git.run(path, ["read-tree", "-mu", commit])
    }
    // `optionalText` and NOT `run(..., allowFailure)`: an absent `.gitmodules`
    // is a real answer, but a stalled or timed-out repository is not, and
    // `allowFailure` returns both as one non-zero code. That collapse would
    // report "plain worktree add" for a superproject whose submodules were
    // never even enumerated — a passing exit for a check that never looked.
    gitmodules = (await store.git.optionalText(path, ["cat-file", "-e", "HEAD:.gitmodules"])) !== undefined
    if (!gitmodules) {
      await verifyOmissions()
      const mode = omissions.length === 0 ? "plain" : "sparse"
      const report = `${at(path, options.commit, commit)}: no .gitmodules at this commit; ${mode} worktree add`
      return {
        ...gitSuperResult(
          [{ repository: repo, state: "updated", refs: [] }],
          detail("worktree-added", "report", report),
        ),
        path: requestedPath,
        requested: options.commit,
        commit,
        gitmodules,
        gitlinks: NO_GITLINKS,
        notCompared: [],
        ...(omissions.length === 0 ? {} : { omittedTrackedFiles }),
      }
    }
    const materialized = await materializeSubmodulesFromLocalWorktreeParallel({
      worktree: path,
      ...(options.reference === undefined ? {} : { referenceWorktree: reference }),
      maxRemoteFallbacks: UNBOUNDED_REMOTE_FALLBACKS,
      ...(excludedSubmodules.length === 0 ? {} : { excludedSubmodules }),
      ...(byCheckout.size === 0 ? {} : { checkoutOmissions: byCheckout }),
      ...(env === undefined ? {} : { env }),
      ...(options.log === undefined ? {} : { log: options.log }),
    })
    if (materialized.exitCode !== 0) {
      throw new Error(
        materialized.stderr.trim() ||
          materialized.stdout.trim() ||
          `git-super: submodule materialization exited ${String(materialized.exitCode)}`,
      )
    }
    await verifyOmissions()
    const gitlinks: WorktreeGitlinkCounts = {
      considered: materialized.considered,
      borrowed: materialized.borrowed - materialized.warmed,
      fetched: materialized.remoteFallbacks + materialized.warmed,
      absent: materialized.unreferenced,
      fetchedPaths: materialized.remotePaths,
      absentPaths: materialized.unreferencedPaths,
    }
    const excluded = materialized.notCompared.filter((observation) => observation.reason === "excluded")
    const report =
      `${at(path, options.commit, commit)}: ${counts(gitlinks)}` +
      (excluded.length === 0
        ? ""
        : `; ${String(excluded.length)} excluded, left empty and uninitialized (${excluded.map((entry) => entry.path).join(", ")})`)
    return {
      ...gitSuperResult([{ repository: repo, state: "updated", refs: [] }], detail("worktree-added", "report", report)),
      path: requestedPath,
      requested: options.commit,
      commit,
      gitmodules,
      gitlinks,
      notCompared: materialized.notCompared,
      ...(omissions.length === 0 ? {} : { omittedTrackedFiles }),
    }
  } catch (error) {
    const reason = message(error)
    // The rollback undoes this add's own half-made tree. Its removal progress is not the add's to report: on stderr
    // it would stand in front of the refusal for a caller that reads stderr first (yrd, hh 34589). A rollback that
    // fails is still said, in the refusal below.
    const quiet = createLocalGitWorktreeStore({ repo, ...(env === undefined ? {} : { env }) })
    const { failure: undone } = await rollback(quiet, path)
    if (undone === undefined) {
      return failed(
        "failed",
        detail(
          "worktree-materialize-failed",
          "materialize",
          `${at(path, options.commit, commit)} failed; the worktree was removed.\n${reason}`,
          "Repair the reported submodule condition, then rerun the same git super worktree add command.",
        ),
        commit,
        gitmodules,
      )
    }
    return failed(
      "unknown",
      detail(
        "worktree-rollback-failed",
        "rollback",
        `${at(path, options.commit, commit)} failed AND the worktree could not be removed; ` +
          `'${path}' is left half-materialized.\n${reason}\nrollback: ${undone}`,
        `Inspect '${path}', remove it with 'git -C ${repo} worktree remove --force ${path}', then rerun.`,
      ),
      commit,
      gitmodules,
    )
  }
}
