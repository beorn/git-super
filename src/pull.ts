import { chmodSync, copyFileSync, existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { decorrelatedJitter } from "@bearly/pacing"
import { isAbsolute, join, relative, resolve } from "node:path"
import { readCommitGitlinks } from "./commit-graph.ts"
import { createExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type Exclusive } from "./exclusive.ts"
import { isSubmoduleExcluded, probeRepository, validateExcludedSubmodules } from "./git.ts"
import type { NotCompared } from "./diff.ts"
import { inspectExcludedCheckout } from "./status.ts"
import { ensureCommitObject } from "./objects.ts"
import { createLocalGitProcess, type GitProcess, type GitProcessResult } from "./process.ts"
import { observeRemoteRefs } from "./remote-observation.ts"
import { materializeSubmodulesWithProcess, type SubmoduleMaterializationResult } from "./submodules.ts"
import { gitSuperResult, type GitResultDetail, type GitSuperRepositoryResult, type GitSuperResult } from "./result.ts"
import { shellQuote } from "./shell-command.ts"

/** Added-checkout receipts expose the shared materializer's actual borrow partition. */
type PullRepositoryResult = GitSuperRepositoryResult &
  Readonly<{
    /**
     * How many objects the fetch-transition-objects phase fetched into this repository before its tree transition
     * (hh 41033, 41035): 0 when it held them all. Present on every repository the phase ran for; absent on an added
     * gitlink, which has no checkout to transition.
     */
    transitionObjects?: number
    materialization?: Pick<
      SubmoduleMaterializationResult,
      "considered" | "borrowed" | "remoteFallbacks" | "unreferenced" | "timedOut" | "failure"
    >
  }>
type PullResult = Omit<GitSuperResult, "repositories"> &
  Readonly<{ repositories: readonly PullRepositoryResult[]; notCompared: readonly NotCompared[] }>

export type SuperPullOptions = Readonly<{
  repo: string
  repository?: string
  refspecs?: readonly string[]
  ffOnly: boolean
  dryRun?: boolean
  excludedSubmodules?: readonly string[]
  timeoutMs?: number
  git?: GitProcess
  exclusive?: Exclusive
  /**
   * Receives one line as each phase starts, with the milliseconds since the pull began, so a caller that kills a
   * slow pull still holds the phase it was in (24907). The CLI binds it to stderr.
   */
  report?: (message: string) => void
  /**
   * Receives the lines a pull always says, progress or not: a signal deferred during the apply (24907). Defaults to
   * stderr.
   */
  warn?: (message: string) => void
}>

/** Announce that a named phase is starting. */
type Phase = (name: string) => void

type PullPlan = Readonly<{
  root: string
  repository: string
  refspecs: readonly string[]
  remoteRef?: string
  observedRemoteTarget?: string
  detail?: GitResultDetail
  repositories: readonly PullRepositoryPlan[]
  excludedSubmodules: readonly string[]
  declaredCheckouts: readonly ExcludedCheckout[]
  excludedCheckouts: readonly ExcludedCheckout[]
  notCompared: NotCompared[]
}>

export type ExcludedCheckout = Readonly<{ path: string; repository: string; allowAbsent: boolean }>

function excludedObservations(checkouts: readonly ExcludedCheckout[]): NotCompared[] {
  return checkouts.map(({ path }) => ({ path, reason: "excluded", message: "component excluded, not compared" }))
}

export function proveExcludedCheckouts(root: string, checkouts: readonly ExcludedCheckout[], verb = "pull"): void {
  for (const checkout of checkouts) {
    const { state } = inspectExcludedCheckout(root, checkout.path)
    if (state === "empty" || (state === "absent" && checkout.allowAbsent)) continue
    throw Object.assign(new Error(`Excluded submodule ${checkout.path} has an unsafe ${state} checkout.`), {
      resultDetail: detail(
        "excluded-submodule-unsafe",
        "preflight-excluded-checkouts",
        `Excluded submodule ${checkout.path} has a ${state} checkout; only an empty uninitialized checkout${checkout.allowAbsent ? " or an absent added checkout" : ""} can be skipped by ${verb}.`,
        {
          paths: [checkout.path],
          remedy: `Preserve the private checkout and its Git store before rerunning ${verb}; exclusion does not authorize accessing or replacing private content.`,
        },
      ),
    })
  }
}

type PullRepositoryPlan = Readonly<{
  repository: string
  path: string
  current: string
  target: string
  /**
   * A gitlink the target adds: absent from the parent's current commit, so it has no checkout to freeze. It is
   * initialized after its parent moves, when the path and its .gitmodules entry are in the parent's index (26972).
   */
  added?: Readonly<{ parent: string; path: string }>
  /** The fetch-transition-objects count for this repository, once the phase ran for it. */
  transitionObjects?: number
}>

const DEFAULT_GIT_TIMEOUT_MS = 90_000
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

function detail(code: string, phase: string, message: string, extra: Partial<GitResultDetail> = {}): GitResultDetail {
  return { code, phase, message, ...extra }
}

async function run(git: GitProcess, repository: string, args: readonly string[], environment?: NodeJS.ProcessEnv) {
  return git.run({ repo: repository, args, ...(environment === undefined ? {} : { env: environment }) })
}

/** An apply command: in its own process group, so a terminal's Ctrl-C to the caller's group cannot tear it (24907). */
async function runApply(git: GitProcess, repository: string, args: readonly string[]) {
  return git.run({ repo: repository, args, detached: true })
}

/** The signals a pull defers from its first write until every repository is at the target (@cto 73a0e53e). */
const APPLY_DEFERRED_SIGNALS = ["SIGTERM", "SIGINT", "SIGHUP"] as const

type DeferredSignal = Readonly<{ signal: NodeJS.Signals; phase: string }>

/**
 * Hold SIGTERM, SIGINT and SIGHUP while the apply runs: the first one is said on one line, naming the signal and the
 * phase, and nothing stops. Planning, fetch and the lock wait install no handler, so they stay killable.
 */
function deferApplySignals(warn: (message: string) => void): Readonly<{
  at(phase: string): void
  release(): DeferredSignal | undefined
}> {
  let phase = "apply-preflight"
  let deferred: DeferredSignal | undefined
  const handlers = APPLY_DEFERRED_SIGNALS.map((signal) => {
    const handler = () => {
      if (deferred !== undefined) return
      deferred = { signal, phase }
      warn(`git-super pull: deferring ${signal} until the apply completes (phase ${phase})\n`)
    }
    process.on(signal, handler)
    return [signal, handler] as const
  })
  return {
    at(name) {
      phase = name
    },
    release() {
      for (const [signal, handler] of handlers) process.off(signal, handler)
      return deferred
    },
  }
}

/**
 * A scratch hooks directory that runs every executable hook of the root's own except post-merge, each through a
 * wrapper that execs the real file (hooks that find their siblings from $0 keep working). The root merge runs with it,
 * and post-merge runs once after the last checkout, on the whole tree (@cto 73a0e53e condition 2).
 */
async function hooksWithoutPostMerge(
  git: GitProcess,
  root: string,
): Promise<Readonly<{ dir: string; remove(): void }>> {
  const hooks = await required(git, root, ["rev-parse", "--path-format=absolute", "--git-path", "hooks"], "apply-hooks")
  const dir = mkdtempSync(join(tmpdir(), "git-super-hooks-"))
  if (existsSync(hooks)) {
    for (const name of readdirSync(hooks)) {
      if (name === "post-merge") continue
      const real = join(hooks, name)
      const stat = statSync(real, { throwIfNoEntry: false })
      if (stat === undefined || !stat.isFile() || (stat.mode & 0o111) === 0) continue
      const wrapper = join(dir, name)
      writeFileSync(wrapper, `#!/bin/sh\nexec ${shellQuote(real)} "$@"\n`)
      chmodSync(wrapper, 0o755)
    }
  }
  return { dir, remove: () => rmSync(dir, { recursive: true, force: true }) }
}

async function required(git: GitProcess, repository: string, args: readonly string[], phase: string): Promise<string> {
  const result = await run(git, repository, args)
  if (result.failure !== undefined || result.timedOut || result.stalled || result.code !== 0) {
    throw operationError(repository, phase, args, result)
  }
  return result.stdout.trim()
}

/**
 * True when a preflight refresh result carries a supervised failure rather than the allowed exit codes. Native Git
 * reports a needs-update copy as exit 1; a timeout, stall, signal or settlement failure must never pass as one
 * (27246).
 */
function refreshFailed(result: GitProcessResult): boolean {
  return (
    result.failure !== undefined ||
    result.timedOut === true ||
    result.stalled === true ||
    (result.signal !== undefined && result.signal !== null) ||
    result.code > 1
  )
}

function operationError(
  repository: string,
  phase: string,
  args: readonly string[],
  result: GitProcessResult,
): Error & Readonly<{ repository: string; resultDetail: GitResultDetail }> {
  const summary = result.timedOut
    ? `git ${args.join(" ")} timed out in ${repository}`
    : result.stalled
      ? `git ${args.join(" ")} stalled in ${repository}`
      : `git ${args.join(" ")} failed in ${repository} (exit ${result.code})`
  const message = `${summary}${result.stderr ? `\n${result.stderr}` : ""}${result.failure === undefined ? "" : `\n${result.failure}`}`
  // 31077: the repository the command ran in is the one that failed, so a superPull catch names it in the row.
  return Object.assign(new Error(message), {
    repository,
    resultDetail: detail(result.timedOut ? "git-timeout" : "git-failed", phase, message, {
      remedy: "Resolve the reported Git condition, then rerun the same git super pull command.",
    }),
  })
}

/**
 * The repository a failure names as the one that refused, when the error carries it (31074). A failed row's
 * `repository` is the one home of "who refused"; an error without one stays the root's, as before.
 */
function failedRepository(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("repository" in error)) return undefined
  const repository = (error as { repository: unknown }).repository
  return typeof repository === "string" ? repository : undefined
}

function resultError(error: unknown, phase: string): GitResultDetail {
  if (typeof error === "object" && error !== null && "resultDetail" in error) {
    return (error as { resultDetail: GitResultDetail }).resultDetail
  }
  if (error instanceof Error && error.message.includes("worktree mutation lock is busy")) {
    return detail("mutation-lock-busy", "acquire-mutation-lock", error.message, {
      remedy: "Wait for the named lock holder to finish, then rerun git super pull.",
    })
  }
  return detail("unexpected-error", phase, error instanceof Error ? error.message : String(error), {
    remedy: "Inspect the named phase and rerun after the underlying condition is resolved.",
  })
}

async function planPull(
  git: GitProcess,
  options: SuperPullOptions,
  phase: Phase,
  excludedCheckouts: ExcludedCheckout[],
): Promise<PullPlan> {
  validateExcludedSubmodules(options.excludedSubmodules)
  if (!options.ffOnly) {
    throw Object.assign(new Error("git super pull requires --ff-only"), {
      resultDetail: detail("ff-only-required", "validate", "git super pull requires --ff-only"),
    })
  }
  const root = await required(git, options.repo, ["rev-parse", "--show-toplevel"], "discover-root")
  const excludedSubmodules = options.excludedSubmodules ?? []
  // This guard proves safety before parent walks, not membership in the frozen graph. An absent declaration
  // becomes an admitted skip only when the graph proves it is an added gitlink, or the materializer finds it.
  const declaredCheckouts = excludedSubmodules.map((path) => ({
    path,
    repository: join(root, path),
    allowAbsent: true,
  }))
  proveExcludedCheckouts(root, declaredCheckouts)
  const { repository, refspecs, remoteRef, exactTarget } = await resolvePullTarget(git, root, options)
  phase("fetch-root-target")
  await required(
    git,
    root,
    ["fetch", "--no-recurse-submodules", "--no-write-fetch-head", repository, ...refspecs],
    "fetch-root-target",
  )
  phase("observe-root-target")
  const observedRemoteTarget =
    remoteRef === undefined
      ? undefined
      : await observeRemoteTarget(git, root, repository, remoteRef, "observe-root-target")
  const targetObject = observedRemoteTarget ?? exactTarget
  if (targetObject === undefined) {
    throw Object.assign(new Error("git super pull could not resolve the requested root target"), {
      resultDetail: detail(
        "unresolved-root-target",
        "freeze-root-target",
        "The requested root refspec did not name one remote ref or exact object ID.",
        { remedy: "Use one unambiguous remote ref or exact commit object ID as the pull target." },
      ),
    })
  }
  phase("verify-root-target")
  await ensureCommitObject({
    repository: root,
    remote: repository,
    commit: targetObject,
    timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
    git,
  })
  let target = await required(git, root, ["rev-parse", `${targetObject}^{commit}`], "freeze-root-target")
  const current = await required(git, root, ["rev-parse", "HEAD^{commit}"], "freeze-root-current")
  const forwardArgs = ["merge-base", "--is-ancestor", current, target]
  const ancestor = await run(git, root, forwardArgs)
  if (ancestor.code !== 0 && ancestor.code !== 1) {
    throw operationError(root, "prove-root-ancestry", forwardArgs, ancestor)
  }
  let rootDetail: GitResultDetail | undefined
  if (ancestor.code === 1) {
    const reverseArgs = ["merge-base", "--is-ancestor", target, current]
    const contained = await run(git, root, reverseArgs)
    if (contained.code !== 0 && contained.code !== 1) {
      throw operationError(root, "prove-root-ancestry", reverseArgs, contained)
    }
    if (contained.code === 0) {
      rootDetail = detail(
        "already-up-to-date",
        "prove-root-ancestry",
        `Target ${target} is an ancestor of current ${current}; kept the current root tree and its recorded submodule pins.`,
        { objectIds: [current, target] },
      )
      target = current
    } else {
      throw Object.assign(new Error(`git super pull --ff-only refused divergent root ${root}`), {
        resultDetail: detail(
          "non-fast-forward",
          "prove-root-ancestry",
          `Current ${current} is not an ancestor of ${target}.`,
          {
            objectIds: [current, target],
            remedy: "Reconcile the local branch explicitly; git super pull never merges, rebases, stashes, or forces.",
          },
        ),
      })
    }
  }
  phase("freeze-target-graph")
  const repositories = await freezeRepositoryGraph(
    git,
    root,
    current,
    target,
    phase,
    excludedSubmodules,
    excludedCheckouts,
  )
  phase("fetch-transition-objects")
  const counted: PullRepositoryPlan[] = []
  for (const plan of repositories) {
    if (plan.added !== undefined) {
      counted.push(plan)
      continue
    }
    const transitionObjects = await fetchMissingTransitionObjects(
      git,
      plan.repository,
      plan.path === "." ? repository : "origin",
      plan.current,
      plan.target,
    )
    counted.push({ ...plan, transitionObjects })
  }
  phase("preflight-tree-transitions")
  await proveRepositoryTransitions(git, counted, excludedCheckouts)
  return {
    root,
    repository,
    refspecs,
    ...(remoteRef === undefined ? {} : { remoteRef }),
    ...(observedRemoteTarget === undefined ? {} : { observedRemoteTarget }),
    ...(rootDetail === undefined ? {} : { detail: rootDetail }),
    repositories: counted,
    excludedSubmodules,
    declaredCheckouts,
    excludedCheckouts,
    notCompared: excludedObservations(excludedCheckouts),
  }
}

async function configuredUpstream(
  git: GitProcess,
  root: string,
): Promise<Readonly<{ repository: string; ref: string }>> {
  const branch = await run(git, root, ["symbolic-ref", "--quiet", "--short", "HEAD"])
  if (branch.code !== 0 || branch.stdout.trim() === "") {
    throw Object.assign(new Error("git super pull requires a configured upstream when no root refspec is given"), {
      resultDetail: detail(
        "configured-upstream-required",
        "resolve-default-target",
        "The current checkout has no branch whose configured upstream can select the pull target.",
        { remedy: "Check out a branch with an upstream, or name both the repository and root refspec explicitly." },
      ),
    })
  }
  const configured = await required(
    git,
    root,
    [
      "for-each-ref",
      "--count=1",
      "--format=%(upstream:remotename)%00%(upstream:remoteref)",
      `refs/heads/${branch.stdout.trim()}`,
    ],
    "resolve-default-target",
  )
  const [repository, ref] = configured.split("\0")
  if (repository === undefined || repository === "" || ref === undefined || ref === "") {
    throw Object.assign(new Error("git super pull requires a configured upstream when no root refspec is given"), {
      resultDetail: detail(
        "configured-upstream-required",
        "resolve-default-target",
        `Branch ${branch.stdout.trim()} has no configured upstream.`,
        { remedy: "Configure the branch upstream, or name both the repository and root refspec explicitly." },
      ),
    })
  }
  return { repository, ref }
}

async function resolvePullTarget(
  git: GitProcess,
  root: string,
  options: SuperPullOptions,
): Promise<Readonly<{ repository: string; refspecs: readonly string[]; remoteRef?: string; exactTarget?: string }>> {
  const refspecs = options.refspecs ?? []
  if (refspecs.length > 1) {
    throw Object.assign(new Error("git super pull currently requires one root refspec"), {
      resultDetail: detail("multiple-pull-heads", "validate-refspecs", "More than one root refspec was requested.", {
        remedy: "Pull one root branch at a time so --ff-only has one frozen target.",
      }),
    })
  }
  if (refspecs.length === 0) {
    const upstream = await configuredUpstream(git, root)
    return {
      repository: options.repository ?? upstream.repository,
      refspecs: [upstream.ref],
      remoteRef: upstream.ref,
    }
  }
  const repository = options.repository ?? (await configuredUpstream(git, root)).repository
  const requested = refspecs[0]
  if (requested === undefined) throw new Error("git-super: validated pull target contained no refspec")
  const source = requested.replace(/^\+/u, "").split(":", 1)[0]
  return {
    repository,
    refspecs,
    ...(source === undefined || source === ""
      ? {}
      : OBJECT_ID.test(source)
        ? { exactTarget: source }
        : { remoteRef: source }),
  }
}

/** The full ref names git's ref_rev_parse_rules derive from a short name; a full `refs/` name names only itself. */
function remoteRefCandidates(remoteRef: string): readonly string[] {
  if (remoteRef.startsWith("refs/")) return [remoteRef]
  return [
    remoteRef,
    `refs/${remoteRef}`,
    `refs/tags/${remoteRef}`,
    `refs/heads/${remoteRef}`,
    `refs/remotes/${remoteRef}`,
    `refs/remotes/${remoteRef}/HEAD`,
  ]
}

async function observeRemoteTarget(
  git: GitProcess,
  root: string,
  repository: string,
  remoteRef: string,
  phase: string,
): Promise<string> {
  // Short names can select several refs, but archive tails never count (#30615).
  const names = remoteRef.startsWith("refs/") ? { required: remoteRef } : { candidates: remoteRefCandidates(remoteRef) }
  const observed = await observeRemoteRefs(git, root, repository, names)
  if (observed.kind === "failed") throw operationError(root, phase, observed.args, observed.result)
  const objectIds = [...new Set(observed.objectIds)]
  const [objectId] = objectIds
  if (observed.kind === "observed" && objectId === undefined) {
    const message = `Remote ${repository} did not advertise ref ${remoteRef}.`
    throw Object.assign(new Error(message), {
      repository: root,
      resultDetail: detail("git-failed", phase, message, {
        remedy: "Confirm that the requested ref exists on the remote, then rerun the pull.",
      }),
    })
  }
  if (observed.kind === "invalid" || objectIds.length !== 1 || objectId === undefined) {
    throw Object.assign(new Error(`remote ref ${remoteRef} did not resolve to exactly one object`), {
      resultDetail: detail(
        "ambiguous-remote-target",
        phase,
        `Remote ref ${remoteRef} did not resolve to exactly one object.`,
        {
          objectIds,
          remedy: "Use one unambiguous branch or ref as the pull target.",
        },
      ),
    })
  }
  return objectId
}

async function refuseUnpublishedDetachedHead(
  git: GitProcess,
  repository: string,
  path: string,
  recorded: string | undefined,
  actual: string,
  target: string,
): Promise<void> {
  if (recorded === undefined || actual === recorded) return
  const branch = await run(git, repository, ["symbolic-ref", "-q", "HEAD"])
  if (branch.code === 0) return
  const args = ["merge-base", "--is-ancestor", actual, target]
  const ancestor = await run(git, repository, args)
  if (
    ancestor.failure !== undefined ||
    ancestor.timedOut ||
    ancestor.stalled ||
    (ancestor.code !== 0 && ancestor.code !== 1)
  ) {
    throw operationError(repository, "prove-submodule-ancestry", args, ancestor)
  }
  if (ancestor.code === 0) return
  const refArgs = ["for-each-ref", "--format=%(refname)", "--contains", actual]
  if ((await required(git, repository, refArgs, "find-durable-submodule-ref")) !== "") return
  // Exact-object preparation can leave remote-tracking refs behind a published HEAD.
  await required(
    git,
    repository,
    ["fetch", "--no-recurse-submodules", "--no-write-fetch-head", "origin"],
    "refresh-submodule-refs",
  )
  if ((await required(git, repository, refArgs, "find-durable-submodule-ref")) !== "") return
  throw Object.assign(
    new Error(`detached submodule HEAD ${actual} in ${repository} is not reachable from a durable ref`),
    {
      resultDetail: detail(
        "unpublished-detached-submodule",
        "protect-submodule-head",
        `Detached HEAD ${actual} in submodule ${path} differs from recorded commit ${recorded} and is contained in neither incoming commit ${target} nor any local durable ref after fetching origin.`,
        {
          paths: [path],
          objectIds: [actual, recorded, target],
          remedy: `In ${repository}, run: git branch preserve/detached-${actual} ${actual}. Then rerun git super pull.`,
        },
      ),
    },
  )
}

async function freezeRepositoryGraph(
  git: GitProcess,
  root: string,
  current: string,
  target: string,
  phase: Phase,
  excludedSubmodules: readonly string[],
  excludedCheckouts: ExcludedCheckout[],
): Promise<PullRepositoryPlan[]> {
  const repositories: PullRepositoryPlan[] = []
  const walk = async (repository: string, path: string, from: string, to: string): Promise<void> => {
    repositories.push({ repository, path, current: from, target: to })
    const entries = await readCommitGitlinks(git, repository, to)
    const before = await readCommitGitlinks(git, repository, from)
    const recordedBefore = new Set(before.map((entry) => entry.path))
    const allEntries = [...entries, ...before.filter((entry) => !entries.some((next) => next.path === entry.path))]
    for (const entry of allEntries) {
      const childPath = path === "." ? entry.path : `${path}/${entry.path}`
      if (!isSubmoduleExcluded(childPath, excludedSubmodules)) continue
      const checkout = {
        path: childPath,
        repository: join(repository, entry.path),
        allowAbsent: !recordedBefore.has(entry.path),
      }
      proveExcludedCheckouts(root, [checkout])
      excludedCheckouts.push(checkout)
    }
    for (const entry of entries) {
      const childPath = path === "." ? entry.path : `${path}/${entry.path}`
      if (isSubmoduleExcluded(childPath, excludedSubmodules)) continue
      const childRepository = join(repository, entry.path)
      const discovered = await run(git, childRepository, ["rev-parse", "--show-toplevel"])
      const probe =
        discovered.code === 0
          ? probeRepository(
              discovered.stdout.trim(),
              await required(git, childRepository, ["rev-parse", "--show-prefix"], "freeze-target-graph"),
            )
          : undefined
      if ((probe === undefined || probe.kind === "absent") && !recordedBefore.has(entry.path)) {
        // Added by this target: there is nothing to freeze yet, and nothing below it to walk until it exists.
        repositories.push({
          repository: childRepository,
          path: childPath,
          current: "0".repeat(entry.target.length),
          target: entry.target,
          added: { parent: repository, path: entry.path },
        })
        continue
      }
      if (probe === undefined || probe.kind === "absent") {
        throw Object.assign(new Error(`submodule ${childPath} is not initialized`), {
          resultDetail: detail(
            "submodule-not-initialized",
            "freeze-target-graph",
            `Submodule ${childPath} is not initialized.`,
            {
              paths: [childPath],
              objectIds: [entry.target],
              remedy: "Initialize the recorded submodule checkout, then rerun git super pull.",
            },
          ),
        })
      }
      phase(`freeze-submodule ${childPath}`)
      await ensureCommitObject({ repository: childRepository, remote: "origin", commit: entry.target, git })
      const actual = await required(git, childRepository, ["rev-parse", "HEAD^{commit}"], "freeze-submodule-current")
      const priorTree = await run(git, repository, ["ls-tree", from, "--", entry.path])
      const recorded = /^160000 commit ([0-9a-f]+)\t/mu.exec(priorTree.stdout)?.[1]
      await refuseUnpublishedDetachedHead(git, childRepository, childPath, recorded, actual, entry.target)
      await walk(childRepository, childPath, actual, entry.target)
    }
  }
  await walk(root, ".", current, target)
  return repositories
}

/**
 * Fetch the objects a transition needs that this repository does not hold (hh 41033), and return how many it fetched.
 * A partial (promisor) clone keeps only what it has read, and under an auth policy every Git call runs with lazy fetch
 * off (git-authentication), so read-tree would refuse rather than fetch. This is the one fetch that brings them,
 * through the same authenticated process as pull's own fetch, shaped like Git's own promisor fetch. A clone that
 * misses nothing fetches nothing and returns 0.
 *
 * The wanted set is the blobs the transition writes: `diff-tree -r current target`'s new side, gitlinks and deletions
 * left out (41035). A range walk would also name blobs of intermediate commits that read-tree never reads. The
 * missing check is `rev-list --no-walk --missing=print` over those ids, which reports a missing object without
 * fetching it, whatever the lazy-fetch setting.
 */
async function fetchMissingTransitionObjects(
  git: GitProcess,
  repository: string,
  remote: string,
  current: string,
  target: string,
): Promise<number> {
  if (current === target) return 0
  const written = (
    await required(git, repository, ["diff-tree", "-r", "--no-renames", current, target], "fetch-transition-objects")
  )
    .split("\n")
    .map((line) => line.split(/\s+/u))
    .filter(([, mode, , id]) => mode !== undefined && mode !== "160000" && id !== undefined && !/^0+$/u.test(id))
    .map(([, , , id]) => id as string)
  if (written.length === 0) return 0
  const unique = [...new Set(written)]
  const checkArgs = ["rev-list", "--objects", "--no-walk", "--missing=print", "--stdin"]
  const missing = async (): Promise<string[]> => {
    const listed = await git.run({ repo: repository, args: checkArgs, stdin: `${unique.join("\n")}\n` })
    if (listed.failure !== undefined || listed.timedOut || listed.stalled || listed.code !== 0) {
      throw operationError(repository, "fetch-transition-objects", checkArgs, listed)
    }
    return listed.stdout
      .split("\n")
      .filter((line) => line.startsWith("?"))
      .map((line) => line.slice(1).trim())
  }
  const wanted = await missing()
  if (wanted.length === 0) return 0
  const fetchArgs = [
    "-c",
    "fetch.negotiationAlgorithm=noop",
    "fetch",
    "--no-tags",
    "--no-recurse-submodules",
    "--no-write-fetch-head",
    "--filter=blob:none",
    "--stdin",
    remote,
  ]
  const fetched = await git.run({ repo: repository, args: fetchArgs, stdin: `${wanted.join("\n")}\n` })
  if (fetched.failure !== undefined || fetched.timedOut || fetched.stalled || fetched.code !== 0) {
    throw operationError(repository, "fetch-transition-objects", fetchArgs, fetched)
  }
  const still = await missing()
  if (still.length > 0) {
    throw Object.assign(
      new Error(`git super pull fetched the transition objects but ${still.length} are still missing`),
      {
        repository,
        resultDetail: detail(
          "transition-objects-missing",
          "fetch-transition-objects",
          `${remote} did not supply ${still.length} of the ${wanted.length} objects the transition to ${target} needs.`,
          {
            objectIds: still.slice(0, 20),
            remedy: "Fetch the named objects from the remote, then rerun the same git super pull command.",
          },
        ),
      },
    )
  }
  return wanted.length
}

async function proveRepositoryTransitions(
  git: GitProcess,
  repositories: readonly PullRepositoryPlan[],
  excludedCheckouts: readonly ExcludedCheckout[],
): Promise<void> {
  for (const repository of repositories) {
    if (repository.added !== undefined) continue
    const excludedPaths = excludedCheckouts.flatMap(({ path }) =>
      repository.path === "."
        ? [path]
        : path.startsWith(`${repository.path}/`)
          ? [path.slice(repository.path.length + 1)]
          : [],
    )
    await proveTreeTransition(git, repository.repository, repository.current, repository.target, excludedPaths)
  }
}

async function proveTreeTransition(
  git: GitProcess,
  repository: string,
  current: string,
  target: string,
  excludedSubmodules: readonly string[],
): Promise<void> {
  if (current === target) return
  await refuseIgnoredIncomingCollisions(git, repository, current, target, excludedSubmodules)
  const index = await required(git, repository, ["rev-parse", "--git-path", "index"], "locate-index")
  const sourceIndex = isAbsolute(index) ? index : resolve(repository, index)
  const scratch = mkdtempSync(join(tmpdir(), "git-super-index-"))
  const temporaryIndex = join(scratch, "index")
  try {
    copyFileSync(sourceIndex, temporaryIndex)
    // A file rewritten with identical bytes (bun writes its bin symlink targets and chmods them after the index was
    // written) leaves a stale stat entry, and read-tree -m -u then refuses a transition the working tree is clean
    // for. Refresh the COPY, never the repository own index: exit 0 and exit 1 (a path needs update) are the only
    // allowed outcomes, and the read-tree below still decides a needs-update copy. A supervised failure, timeout,
    // stall or signal can settle with those same codes, so it is refused by name rather than publishing the pull (27246).
    const refresh = await run(git, repository, ["update-index", "-q", "--refresh"], { GIT_INDEX_FILE: temporaryIndex })
    if (refreshFailed(refresh)) {
      throw operationError(repository, "preflight-tree-transition", ["update-index", "--refresh"], refresh)
    }
    const transition = await run(
      git,
      repository,
      ["-c", "submodule.recurse=false", "read-tree", "-n", "-m", "-u", current, target],
      { GIT_INDEX_FILE: temporaryIndex },
    )
    if (transition.code !== 0) throw operationError(repository, "preflight-tree-transition", ["read-tree"], transition)
  } finally {
    rmSync(scratch, { recursive: true, force: true })
  }
}

function nulPaths(output: string): string[] {
  return output.split("\0").filter((path) => path !== "")
}

function pathsCollide(left: string, right: string): boolean {
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`)
}

async function refuseIgnoredIncomingCollisions(
  git: GitProcess,
  repository: string,
  current: string,
  target: string,
  excludedSubmodules: readonly string[],
): Promise<void> {
  const changed = await run(git, repository, [
    "diff",
    "--name-only",
    "--diff-filter=ACMRTUXB",
    "-z",
    current,
    target,
    "--",
    ".",
  ])
  if (changed.code !== 0) {
    throw operationError(repository, "preflight-ignored-paths", ["diff", current, target], changed)
  }
  const incoming = nulPaths(changed.stdout).filter((path) => !isSubmoduleExcluded(path, excludedSubmodules))
  if (incoming.length === 0) return
  const ignored = new Set<string>()
  for (let offset = 0; offset < incoming.length; offset += 128) {
    const batch = incoming.slice(offset, offset + 128)
    const listed = await run(git, repository, [
      "ls-files",
      "--others",
      "--ignored",
      "--exclude-standard",
      "--directory",
      "--no-empty-directory",
      "-z",
      "--",
      ...batch,
    ])
    if (listed.code !== 0) {
      throw operationError(repository, "preflight-ignored-paths", ["ls-files", "--ignored"], listed)
    }
    for (const path of nulPaths(listed.stdout)) ignored.add(path.replace(/\/+$/u, ""))
  }
  const collisions = [...ignored].flatMap((ignoredPath) =>
    incoming
      .filter((incomingPath) => pathsCollide(ignoredPath, incomingPath))
      .map((incomingPath) => ({
        ignoredPath,
        incomingPath,
      })),
  )
  if (collisions.length === 0) return
  const paths = [...new Set(collisions.flatMap(({ ignoredPath, incomingPath }) => [ignoredPath, incomingPath]))].sort()
  const message = `Ignored operator bytes collide with incoming tracked paths: ${collisions
    .map(({ ignoredPath, incomingPath }) => `${ignoredPath} <- ${incomingPath}`)
    .join(", ")}.`
  // 31074: the paths and objectIds are this repository's, so the failed row names it, not the root.
  throw Object.assign(new Error(message), {
    repository,
    resultDetail: detail("ignored-path-collision", "preflight-tree-transition", message, {
      paths,
      objectIds: [current, target],
      remedy: "Move or preserve the ignored bytes explicitly, then rerun git super pull.",
    }),
  })
}

async function lockDirectory(git: GitProcess, root: string): Promise<string> {
  const common = await required(git, root, ["rev-parse", "--git-common-dir"], "locate-mutation-lock")
  return join(isAbsolute(common) ? common : resolve(root, common), "yrd-worktree-mutations")
}

function repositoryResult(
  repository: PullRepositoryPlan,
  state: "updated" | "unchanged" | "failed" | "not-run",
  failure?: GitResultDetail,
): PullRepositoryResult {
  return {
    repository: repository.repository,
    state,
    ...(failure === undefined ? {} : { detail: failure }),
    ...(repository.transitionObjects === undefined ? {} : { transitionObjects: repository.transitionObjects }),
    refs: [
      {
        source: repository.target,
        destination: "HEAD",
        state,
        // The head this decision was actually made against. `state` is derived
        // from comparing it to `source`, so reporting the verdict without the
        // input it was computed from is what made `unchanged` unfalsifiable.
        observed: repository.current,
        ...(failure === undefined ? {} : { detail: failure }),
      },
    ],
  }
}

/** Fetch, freeze, preflight, recheck under the shared mutation lock, then fast-forward. */
/**
 * Move every repository to its target: the root merge (post-merge suppressed), each submodule checkout, then the
 * root's post-merge hook once, on the whole tree. A hook failure leaves the pull applied, with a detail that says so.
 */
async function applyRepositories(
  git: GitProcess,
  plan: PullPlan,
  hooksDir: string,
  phase: Phase,
  warn: (message: string) => void,
): Promise<GitSuperResult> {
  const results: PullRepositoryResult[] = []
  // One elapsed contention allowance for the frozen graph, never a fresh wait for each child (27246).
  let contentionRemainingMs = 8_000
  for (const [index, repository] of plan.repositories.entries()) {
    if (repository.current === repository.target) {
      results.push(repositoryResult(repository, "unchanged"))
      continue
    }
    if (repository.added !== undefined) {
      phase(`apply-added-submodule ${repository.path}`)
      const parentPath = relative(plan.root, repository.added.parent).split("\\").join("/")
      const parentPrefix = parentPath === "" ? "" : `${parentPath}/`
      const excludedSubmodules = plan.excludedSubmodules
        .filter((path) => path.startsWith(parentPrefix))
        .map((path) => path.slice(parentPrefix.length))
      const initialized: GitProcessResult & Partial<SubmoduleMaterializationResult> =
        await materializeSubmodulesWithProcess(
          git,
          {
            worktree: repository.added.parent,
            paths: [repository.added.path],
            source: "head",
            excludedSubmodules,
          },
          { resolveReferenceWorktree: true, detached: true },
        ).catch((error: unknown) => ({
          code: 1,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
        }))
      if (initialized.notCompared === undefined && initialized.code === 0) {
        throw new Error(
          `git-super pull: materializer for ${repository.path} returned success without notCompared observations`,
        )
      }
      if (initialized.notCompared !== undefined) {
        for (const observation of initialized.notCompared) {
          const path = `${parentPrefix}${observation.path}`
          if (plan.notCompared.some((known) => known.path === path && known.reason === observation.reason)) continue
          const mapped = { ...observation, path }
          plan.notCompared.push(mapped)
          warn(`git-super pull: ${path}: ${mapped.message}${mapped.remedy === undefined ? "" : ` ${mapped.remedy}`}\n`)
        }
      }
      const { considered, borrowed, remoteFallbacks, unreferenced } = initialized
      const materialization =
        considered === undefined ||
        borrowed === undefined ||
        remoteFallbacks === undefined ||
        unreferenced === undefined
          ? {}
          : {
              materialization: {
                considered,
                borrowed,
                remoteFallbacks,
                unreferenced,
                ...(initialized.timedOut === undefined ? {} : { timedOut: initialized.timedOut }),
                ...(initialized.failure === undefined ? {} : { failure: initialized.failure }),
              },
            }
      if ((initialized.unreferenced ?? 0) > 0) {
        warn(
          `git-super pull: materializing ${repository.path} used no reference store for ${initialized.unreferenced} of ${initialized.considered} gitlinks: ${initialized.unreferencedPaths?.join(", ")}\n`,
        )
      }
      const head: GitProcessResult = existsSync(join(repository.repository, ".git"))
        ? await run(git, repository.repository, ["rev-parse", "HEAD^{commit}"]).catch((error: unknown) => ({
            code: 1,
            stdout: "",
            stderr: error instanceof Error ? error.message : String(error),
          }))
        : { code: 1, stdout: "", stderr: `Submodule checkout ${repository.path} has no .git entry.` }
      const actual = head.code === 0 && !head.timedOut && head.failure === undefined ? head.stdout.trim() : undefined
      const initializationFailed =
        initialized.code !== 0 || initialized.timedOut === true || initialized.failure !== undefined
      const failure =
        initializationFailed || actual !== repository.target
          ? detail(
              initializationFailed
                ? "added-submodule-initialization-failed"
                : actual === undefined
                  ? "added-submodule-head-unreadable"
                  : "added-submodule-not-at-gitlink",
              "apply-added-submodule",
              `Submodule ${repository.path} could not be initialized at recorded gitlink ${repository.target}; actual checkout ${actual ?? "unreadable"}. ${initializationFailed ? operationError(repository.repository, "apply-added-submodule", ["submodule", "update", "--init"], initialized).message : actual === undefined ? operationError(repository.repository, "observe-added-submodule", ["rev-parse", "HEAD^{commit}"], head).message : "The checkout did not match the recorded pin."}`,
              { paths: [repository.path], objectIds: [repository.target, ...(actual === undefined ? [] : [actual])] },
            )
          : undefined
      if (failure !== undefined) {
        results.push({ ...repositoryResult(repository, "failed", failure), ...materialization })
        for (const remaining of plan.repositories.slice(index + 1)) {
          results.push(repositoryResult(remaining, "not-run", failure))
        }
        return gitSuperResult(results, failure)
      }
      results.push({ ...repositoryResult(repository, "updated"), ...materialization })
      continue
    }
    phase(index === 0 ? "apply-root" : `apply-submodule ${repository.path}`)
    const args =
      index === 0
        ? [
            "-c",
            `core.hooksPath=${hooksDir}`,
            "-c",
            "submodule.recurse=false",
            "merge",
            "--ff-only",
            "--no-edit",
            repository.target,
          ]
        : ["-c", "submodule.recurse=false", "checkout", "--detach", repository.target]
    let attemptStarted = performance.now()
    let applied = await runApply(git, repository.repository, args)
    let retryDelayMs = 100
    let retries = 0
    let attempts = 1
    let contentionExhausted = false
    while (
      applied.code !== 0 &&
      applied.failure === undefined &&
      applied.timedOut !== true &&
      applied.stalled !== true &&
      applied.backstop === undefined &&
      applied.signal == null &&
      /Unable to create '[^\n]*index\.lock': File exists/u.test(applied.stderr)
    ) {
      contentionRemainingMs -= performance.now() - attemptStarted
      if (contentionRemainingMs <= 0) {
        contentionExhausted = true
        break
      }
      retryDelayMs = decorrelatedJitter(100, 1_000, retryDelayMs)
      phase(`index-lock-wait ${repository.path} retry=${++retries} remaining=${Math.ceil(contentionRemainingMs)}ms`)
      const sleepStarted = performance.now()
      await new Promise<void>((resolve) => {
        setTimeout(resolve, Math.min(retryDelayMs, contentionRemainingMs))
      })
      contentionRemainingMs -= performance.now() - sleepStarted
      if (contentionRemainingMs <= 0) {
        contentionExhausted = true
        break
      }
      // Keep the ordinary native command bound; a timeout/signal is an unknown outcome, never a lock retry.
      attemptStarted = performance.now()
      attempts++
      applied = await runApply(git, repository.repository, args)
    }
    if (applied.code !== 0) {
      let failure = operationError(
        repository.repository,
        index === 0 ? "apply-root" : "apply-submodule",
        args,
        applied,
      ).resultDetail
      if (contentionExhausted) {
        const exhausted = `index-lock-exhausted ${repository.path} attempts=${attempts} remaining=${Math.max(0, Math.ceil(contentionRemainingMs))}ms`
        phase(exhausted)
        const lookupArgs = ["rev-parse", "--path-format=absolute", "--git-path", "index.lock"]
        const lookup = await git.run({ repo: repository.repository, args: lookupArgs, timeoutMs: 1_000 })
        const lock = lookup.stdout.trim()
        const readable =
          lookup.code === 0 &&
          lookup.failure === undefined &&
          lookup.timedOut !== true &&
          lookup.stalled !== true &&
          lookup.signal == null &&
          lookup.backstop === undefined &&
          isAbsolute(lock)
        let observation: string
        if (readable) {
          try {
            observation = `lock age=${Math.max(0, Math.round(Date.now() - statSync(lock).mtimeMs))}ms`
          } catch (error) {
            observation = `lock age could not be read at ${lock}: ${error instanceof Error ? error.message : String(error)}`
          }
        } else {
          observation = `native index.lock path could not be read: ${operationError(repository.repository, "observe-index-lock", lookupArgs, lookup).message}; stdout=${JSON.stringify(lookup.stdout)}`
        }
        failure = {
          ...failure,
          ...(readable ? { subject: lock } : {}),
          message: `${failure.message}\n8000ms contention allowance exhausted across the frozen pull; ${exhausted}; ${readable ? `path=${lock}; ` : ""}${observation}. No lock was removed.`,
        }
      }
      results.push(repositoryResult(repository, "failed", failure))
      for (const remaining of plan.repositories.slice(index + 1)) {
        results.push(repositoryResult(remaining, "not-run", failure))
      }
      return gitSuperResult(results, failure)
    }
    results.push(repositoryResult(repository, "updated"))
  }

  const root = plan.repositories[0]
  if (root !== undefined && root.current !== root.target) {
    phase("post-merge-hook")
    const hook = await runApply(git, root.repository, ["hook", "run", "--ignore-missing", "post-merge", "--", "0"])
    if (hook.code !== 0 || hook.failure !== undefined || hook.timedOut === true) {
      const why = hook.timedOut === true ? "timed out" : (hook.failure ?? `exited ${String(hook.code)}`)
      return gitSuperResult(
        results,
        detail(
          "post-merge-hook-failed",
          "post-merge-hook",
          `Every repository is at its target, but the root's post-merge hook ${why}: ${hook.stderr || "<no stderr>"}`,
          {
            paths: [root.path],
            remedy: "The pull is applied. Rerun the hook with `git hook run post-merge -- 0` in the root.",
          },
        ),
      )
    }
  }
  phase("applied")
  return gitSuperResult(results, plan.detail)
}

export async function superPull(options: SuperPullOptions): Promise<PullResult> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    const failure = detail("invalid-timeout", "validate", "Git command timeout must be a positive finite number.")
    return {
      ...gitSuperResult([{ repository: resolve(options.repo), state: "failed", detail: failure, refs: [] }], failure),
      notCompared: [],
    }
  }
  const process = options.git ?? createLocalGitProcess()
  const git: GitProcess = {
    run: (request) => process.run({ ...request, timeoutMs: request.timeoutMs ?? timeoutMs }),
  }
  const startedAt = Date.now()
  let deferral: ReturnType<typeof deferApplySignals> | undefined
  const phase: Phase = (name) => {
    deferral?.at(name)
    options.report?.(`git-super pull: ${name} +${Date.now() - startedAt}ms\n`)
  }
  const warn = options.warn ?? ((message: string) => globalThis.process.stderr.write(message))
  const excludedCheckouts: ExcludedCheckout[] = []
  let plan: PullPlan
  try {
    plan = await planPull(git, options, phase, excludedCheckouts)
  } catch (error) {
    const failure = resultError(error, "plan")
    const notCompared = excludedObservations(excludedCheckouts)
    for (const observation of notCompared) warn(`${observation.path}: ${observation.message}\n`)
    return {
      ...gitSuperResult(
        // A planning failure can carry options.repo itself (required() before the root is known), which may be relative.
        [{ repository: resolve(failedRepository(error) ?? options.repo), state: "failed", detail: failure, refs: [] }],
        failure,
      ),
      notCompared,
    }
  }
  for (const observation of plan.notCompared) warn(`${observation.path}: ${observation.message}\n`)
  const changed = plan.repositories.some((repository) => repository.current !== repository.target)
  if (!changed || options.dryRun) {
    return {
      ...gitSuperResult(
        plan.repositories.map((repository) =>
          repositoryResult(repository, repository.current === repository.target ? "unchanged" : "updated"),
        ),
        plan.detail,
      ),
      notCompared: plan.notCompared,
    }
  }
  const exclusive =
    options.exclusive ??
    createExclusive(await lockDirectory(git, plan.root), {
      timeoutMs: DEFAULT_MUTATION_LOCK_WAIT_MS,
      onContended: (holder) => phase(`lock-wait held by ${holder}`),
    })
  phase("lock-wait")
  try {
    return {
      ...(await exclusive.run(
        async () => {
          phase("lock-acquired")
          if (plan.remoteRef !== undefined && plan.observedRemoteTarget !== undefined) {
            const observed = await observeRemoteTarget(
              git,
              plan.root,
              plan.repository,
              plan.remoteRef,
              "recheck-root-target",
            )
            if (observed !== plan.observedRemoteTarget) {
              throw Object.assign(new Error(`requested remote target changed after planning`), {
                resultDetail: detail(
                  "target-changed",
                  "recheck-root-target",
                  `${plan.remoteRef} changed after planning.`,
                  {
                    objectIds: [plan.observedRemoteTarget, observed],
                    remedy: "Rerun git super pull so it can freeze and preflight the new target.",
                  },
                ),
              })
            }
          }
          for (const repository of plan.repositories) {
            if (repository.added !== undefined) continue
            const current = await required(
              git,
              repository.repository,
              ["rev-parse", "HEAD^{commit}"],
              "recheck-repository-current",
            )
            if (current !== repository.current) {
              throw Object.assign(
                new Error(`repository HEAD changed after planning: expected ${repository.current}, found ${current}`),
                {
                  resultDetail: detail(
                    "repository-changed",
                    "recheck-repository-current",
                    `${repository.path} HEAD changed after planning.`,
                    {
                      paths: [repository.path],
                      objectIds: [repository.current, current],
                      remedy: "Rerun git super pull so it can plan against the new repository state.",
                    },
                  ),
                },
              )
            }
          }
          phase("apply-preflight")
          proveExcludedCheckouts(plan.root, plan.declaredCheckouts)
          proveExcludedCheckouts(plan.root, plan.excludedCheckouts)
          await proveRepositoryTransitions(git, plan.repositories, plan.excludedCheckouts)
          const root = plan.repositories[0]
          if (root === undefined) throw new Error("git-super: pull plan contained no root repository")
          const hooks = await hooksWithoutPostMerge(git, root.repository)
          // From the first write until every repository is at the target, no signal stops the apply (24907).
          deferral = deferApplySignals(warn)
          let applied: GitSuperResult
          let deferred: DeferredSignal | undefined
          try {
            applied = await applyRepositories(git, plan, hooks.dir, phase, warn)
          } finally {
            deferred = deferral.release()
            deferral = undefined
            hooks.remove()
          }
          if (deferred === undefined) return applied
          warn(`git-super pull: the apply is complete; exiting for the deferred ${deferred.signal}\n`)
          return { ...applied, deferredSignal: deferred }
        },
        { holder: "git super pull --ff-only" },
      )),
      notCompared: plan.notCompared,
    }
  } catch (error) {
    const failure = resultError(error, "apply")
    const root = plan.repositories[0]
    if (root === undefined) throw new Error("git-super: pull plan contained no root repository")
    const refusing = failedRepository(error)
    const matched = plan.repositories.find((repository) => repository.repository === refusing)
    // 31077: a carried repository outside the plan (a realpath difference would do it) keeps the root's row, said aloud.
    if (refusing !== undefined && matched === undefined) {
      warn(
        `git-super pull: the failure names ${refusing}, which matches no repository in this pull's plan; ` +
          `its row is reported against the root ${root.repository}\n`,
      )
    }
    const failedAt = matched ?? root
    return {
      ...gitSuperResult(
        plan.repositories.map((repository) =>
          repositoryResult(repository, repository === failedAt ? "failed" : "not-run", failure),
        ),
        failure,
      ),
      notCompared: plan.notCompared,
    }
  }
}
