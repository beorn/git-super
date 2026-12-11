import { existsSync, readFileSync, statSync } from "node:fs"
import { rm } from "node:fs/promises"
import { dirname, isAbsolute, join, resolve } from "node:path"
import { readCommitSubmodules, resolveSubmoduleBranch, type CommitSubmodule } from "./commit-graph.ts"
import {
  composeSubmoduleCommits,
  findSubmoduleCompositionOverlaps,
  planSubmoduleComposition,
  type SubmoduleCommitResolution,
  type SubmoduleCompositionExecutionOptions,
  type SubmoduleCompositionOverlap,
  type SubmoduleResolution,
  type SubmoduleTreeConflict,
} from "./composition.ts"
import { ensureCommitObject, pinRef } from "./objects.ts"
import { composeGitlinkCarrier, type GitlinkCarrier } from "./gitlink-carrier.ts"
import {
  materializeSubmodulesWithProcess,
  type SubmoduleMaterializationResult,
  type SubmoduleGitResult,
} from "./submodules.ts"
import { prepareSubmoduleTreeUnderLock } from "./submodule-prepare.ts"
import { mapInOrder } from "./map-in-order.ts"
import { capturePushIntent, discoverRepository, type ObservedMains, rootPushIdentity } from "./push.ts"
import {
  PUSH_INTENT_TRAILER,
  readFrozenPushIntent,
  sameHostedOwner,
  sameHostedRepository,
  type FrozenPushIntent,
} from "./push-intent.ts"
import { createExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type Exclusive } from "./exclusive.ts"
import { parseIndexEntries, type IndexEntry } from "./index-entries.ts"
import { createLocalGitProcess, type GitProcess, type GitProcessRequest, type GitProcessResult } from "./process.ts"
import { createProgressReporter } from "./progress.ts"
import { shellQuote } from "./shell-command.ts"
import type { NotCompared } from "./diff.ts"
import { isSubmoduleExcluded, validateExcludedSubmodules } from "./git.ts"
import { proveExcludedCheckouts, type ExcludedCheckout } from "./pull.ts"
import type { GitResultDetail, GitSuperRepositoryResult, GitSuperResult } from "./result.ts"

/**
 * How a `merged` gitlink was composed: the two parents and the size of each
 * side's change.
 *
 * A `merged` row is the ONE settlement whose recorded pin exists in no
 * submitter's tree, because the merge authored it. So the evidence that
 * admitted it travels beside it: `files` counts the paths each side changed
 * since `base`, proven to intersect nowhere before anything was composed.
 */
export type SuperMergeCompositionResult = Readonly<{
  base: string
  /** First parent: the component pin this root's HEAD already records. */
  parent: string
  /** Second parent: the pin the merge target carries. */
  pin: string
  files: Readonly<{ parent: number; pin: number }>
}>

export type SuperMergeGitlinkResult = Readonly<{
  path: string
  /**
   * The gitlink the PROSPECTIVE merge tree records for the component -- what the root records for it at the merge
   * target, before component settling rewrites it to `landingPin` (for a `merged` row it is already the composed
   * child). A settle REFERENCE POINT, not a move's `from`: read `landingPin` for the move.
   */
  recordedPin: string
  /** The component main this merge read and stood the recorded pin against. */
  mainPin: string
  /**
   * The pin this merge WILL RECORD, and the one a consumer publishes: `mainPin` for `raised`, `recordedPin` for
   * `kept-ahead`, `kept-behind`, `left-off-main` and `as-written`, and the composition commit for `merged`. The merge
   * is the only thing that decides it, so it is computed in ONE place (this file) and every reader reads the field.
   *
   * `recordedPin` and `mainPin` are two REFERENCE POINTS, not a move: `mainPin` is BEHIND the recorded pin whenever the
   * component's own main has not caught up, so a pair printed under a move's names reads backwards. A reader that
   * wants the move this merge makes reads `recordedPin` -> `landingPin`, which are equal when nothing moves.
   */
  landingPin: string
  /**
   * `merged` is a pin this merge COMPOSED: its two sides diverged, they changed
   * disjoint files, and the merge created the two-parent commit carrying both.
   * Its `landingPin` is that composed commit and its `mainPin` the submodule main the commit descends from, exactly as
   * `kept-ahead` reads, so a consumer that publishes `kept-ahead` publishes this the same way: the composition's FIRST
   * parent is that main, which makes the publication a plain fast-forward.
   */
  state: "raised" | "kept-ahead" | "kept-behind" | "as-written" | "left-off-main" | "merged" | "not-run"
  /** Present on a `merged` row and on no other. */
  composition?: SuperMergeCompositionResult
  /** Present when child main was resolved from a local alternate/store rather than fetched. */
  store?: string
}>

type SuperMergeInitializationResult = Readonly<{
  path: string
  index: string
  checkout?: string
  materialization?: Pick<
    SubmoduleMaterializationResult,
    "considered" | "borrowed" | "remoteFallbacks" | "unreferenced" | "timedOut" | "failure"
  >
  state: "initialized" | "initialization-failed" | "not-run" | "initialization-required"
}>

export type SuperMergeCheckoutResult = Readonly<{
  path: string
  recorded: string
  index: string
  preCheckout: string
  checkout?: string
  state: "settled" | "settle-failed" | "restored" | "restore-failed" | "not-run"
}>

/**
 * One nested child seen while descending into an Ahead parent.
 *
 * `equal` is why this record exists. Every other classification pushes a
 * settlement row, so it reaches the consumer's journal on its own; an Equal
 * gitlink is recorded as-is and emits NOTHING, which makes the most common
 * nested outcome indistinguishable from a walk that never ran. Proving the
 * descent happened then means grepping for the side effect of a git flag in a
 * subprocess whose stderr git-super captures — which is not evidence anyone
 * can reach from the output.
 */
export type SuperMergeDescentChildResult = Readonly<{
  /**
   * Full path from the root, e.g. `km/apps/maddoc`.
   *
   * THE PRESENCE OF THIS ROW IS THE GUARD'S RESULT. `discoverRepository(...,
   * guard=true)` runs before any classification arm, so a child appears here
   * only after the guard admitted its store; a guard that refuses throws
   * `gitlink-store-absent` and the run returns a failed result with no plan at
   * all. There is no separate `guard` field because there is no state it could
   * hold other than "passed".
   */
  path: string
  /** The gitlink the parent records for this child. */
  target: string
  /** How the walk classified it. */
  state: "equal" | "kept-ahead" | "kept-behind" | "as-written" | "left-off-main"
}>

/** The descent into one Ahead parent: what it found and how it classified each. */
export type SuperMergeDescentResult = Readonly<{
  /** The Ahead parent whose walk this records. */
  parent: string
  /** The parent gitlink that was descended into. */
  parentTarget: string
  /** Every nested child found beneath it, in walk order. */
  children: readonly SuperMergeDescentChildResult[]
}>

/**
 * The merge's phases, in the order they run. They never overlap, and together
 * they cover the whole `superMerge` call, so the `ms` of the steps a result
 * carries sum to the call's wall time. The list is closed: a new phase is a new
 * name here, never time left out of every step.
 */
export const SUPER_MERGE_STEPS = [
  /**
   * Discovering the root, taking the worktree lock (including any wait for it),
   * the clean-worktree status, HEAD and target resolution, and the proof that a
   * merge is needed.
   */
  "preflight",
  /** The prospective `merge-tree`, plus composing any diverged gitlinks it conflicts on. */
  "merge-tree",
  /** Classifying every gitlink against its submodule main: child-main fetches and the nested descent. */
  "plan",
  /** The Settled trailers and the frozen `Git-Super-Push:` publication inputs. */
  "capture",
  /** Preparing affected submodule checkouts and proving the worktree clean. */
  "checkouts",
  /** The native no-ff merge and the proved gitlink raises. */
  "merge",
  /** Materializing added submodules at their staged pins, before existing checkouts move. */
  "initialize",
  /** Checking affected submodules out at their staged pins. */
  "settle",
  /** The concluding commit, its hooks, and the root receipt. */
  "commit",
] as const

export type SuperMergeStepName = (typeof SUPER_MERGE_STEPS)[number]

/** How long one phase of the merge took. */
export type SuperMergeStepResult = Readonly<{ name: SuperMergeStepName; ms: number }>

/** An unchanged pin compared with a local child main without an age bound. */
export type SuperMergeUnboundedLocalMain = Readonly<{ path: string; pin: string; store: string }>
/** An untouched Equal child main read from its store's refresh, ageSeconds old, without asking its remote. */
export type SuperMergeReusedMain = Readonly<{ path: string; pin: string; ageSeconds: number; maxAgeSeconds: number }>

export type SuperMergeResult = GitSuperResult &
  Readonly<{
    /** Recomputed objects only; no checkout or ref adopted this tree. */
    replay?: Readonly<{ source: string; tree: string }>
    commit?: string
    /** Native pending state observed by this invocation; this does not witness its creator. */
    pending?: Readonly<{ branch: string; head: string; target: string; unmergedPaths: readonly string[] }>
    /** Added paths have no prior recorded or checkout pin. */
    initializations?: readonly SuperMergeInitializationResult[]
    gitlinks: readonly SuperMergeGitlinkResult[]
    notCompared?: readonly NotCompared[]
    /**
     * Additive timing evidence: one row per phase that ran, in the order it
     * ran. A merge that stops early ends on the phase that stopped it. Optional
     * because an older git-super does not write it; this one always does.
     */
    steps?: readonly SuperMergeStepResult[]
    /** Additive recovery evidence for submodule checkouts touched by a merge. */
    checkouts?: readonly SuperMergeCheckoutResult[]
    /**
     * Additive descent evidence: one row per Ahead parent the walk descended
     * into. Optional and absent when no parent was Ahead, so a consumer that
     * does not read it is unaffected.
     */
    descents?: readonly SuperMergeDescentResult[]
    /** Present only when requested local main reads bypassed the refresh age bound. */
    unboundedLocalMains?: readonly SuperMergeUnboundedLocalMain[]
    /** Present only when a --no-fetch merge reused a child main's recent refresh instead of fetching it (#43222). */
    reusedMains?: readonly SuperMergeReusedMain[]
  }>

export type SuperMergeOptions = Readonly<{
  repo: string
  commit: string
  message?: string
  noVerify?: boolean
  timeoutMs?: number
  git?: GitProcess
  exclusive?: Exclusive
  /** Reports writer-lock contention and unavailable refresh-cache evidence. */
  report?: (line: string) => void
  /**
   * Reuse untouched Equal child mains observed within ten minutes in their
   * persistent stores. Moved or non-Equal pins always fetch fresh.
   */
  noFetch?: boolean
  /** With noFetch, classify unchanged Equal pins from local main regardless of refresh age. */
  unboundedLocalMain?: boolean
  /**
   * With noFetch, how old (in minutes) an untouched Equal main's refresh may be and still be reused. Default 10.
   * A longer age keeps the raise of a main moved outside the caller, only later (#43222, @cto 896b6d32).
   */
  mainRefreshMaxAgeMinutes?: number
  excludedSubmodules?: readonly string[]
  preserveConflicts?: boolean
  continue?: boolean
  expectedHead?: string
  expectedBranch?: string
  /** Exact checked train candidate at the compose HEAD. Its frozen intents own child bases. */
  predecessor?: string
  /** Recompute this exact merge from its recorded inputs without remote reads or ref writes. */
  replayOf?: string
  /**
   * Whether this merge keeps what it fetches and composes under permanent `refs/git-super/pins/<sha>`, here and at a
   * composed child's origin. Defaults to TRUE: a merge whose result lands must never name an object no store retains.
   * `false` is a PREVIEW's policy (27510): the caller owns custody of the composed closure (yrd's preview anchors),
   * so this merge writes no pin ref anywhere and pushes nothing.
   */
  retainPins?: boolean
}>

type GitlinkPlan = Readonly<{
  path: string
  /** The pin the tree being merged onto RECORDS for this component (the merge plan's `from`). */
  recordedPin: string
  /** The component's own main, which the merge read (the merge plan's `to`). */
  mainPin: string
  state: "raised" | "kept-ahead" | "kept-behind" | "as-written" | "left-off-main"
  changedByMerge: boolean
  store?: string
}>

type GitlinkPlans = Readonly<{
  added: readonly string[]
  settlements: readonly GitlinkPlan[]
  stores: ReadonlyMap<string, string>
  checkouts: readonly GitlinkCheckoutPlan[]
  descents: readonly SuperMergeDescentResult[]
  /** Every child main the plan read from its remote, which the push freeze reuses rather than reads again. */
  mains: ObservedMains
  unboundedLocalMains: readonly SuperMergeUnboundedLocalMain[]
  reusedMains: readonly SuperMergeReusedMain[]
}>

type GitlinkCheckoutPlan = Readonly<{
  path: string
  recorded: string
  index: string
}>

type PreparedCheckout = GitlinkCheckoutPlan & Readonly<{ preCheckout: string }>

type CheckoutFailure = Readonly<{
  plan: PreparedCheckout
  args: readonly string[]
  result: GitProcessResult
}>

const DEFAULT_GIT_TIMEOUT_MS = 30_000
/**
 * Retaining a composed pin is a network push to the component remote, not a local read: the 30 s per-call bound
 * killed slow pushes that a rerun then finished in 13 s (#39580). It matches the remote-read bound in
 * module-store-custody.ts. A caller's larger bound still wins. The lease against an absent ref makes a rerun of a push
 * that did land answer "Everything up-to-date", so a longer wait never risks a second write.
 */
const PIN_PUSH_TIMEOUT_MS = 120_000
/**
 * The concluding commit runs the repository's hooks, which are the repository's code and not one plumbing call:
 * bounded by a plumbing call's timeout, a slow pre-commit hook killed a finished merge and left it staged for a
 * person to recover (25807 row 2). It waits up to the merge's budget, the fleet's ten-minute ceiling.
 */
const COMMIT_BUDGET_MS = 10 * 60_000
const OBJECT_ID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u

export async function superMerge(options: SuperMergeOptions): Promise<SuperMergeResult> {
  const steps = createStepClock()
  steps.begin("preflight")
  const initializations: SuperMergeInitializationResult[] = []
  const result = await mergeWithSteps(options, steps, initializations)
  return { ...result, steps: steps.finish(), ...(initializations.length === 0 ? {} : { initializations }) }
}

async function mergeWithSteps(
  options: SuperMergeOptions,
  steps: StepClock,
  initializations: SuperMergeInitializationResult[],
): Promise<SuperMergeResult> {
  const process = options.git ?? createLocalGitProcess()
  const git = options.replayOf === undefined ? process : replayGit(process)
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  // The one default (27510): every inner step takes the policy as a required argument, so a forward cannot be dropped.
  const retainPins = options.replayOf === undefined && (options.retainPins ?? true)
  const fallbackRoot = resolve(options.repo)
  let root: string
  try {
    root = resolve(await required(git, options.repo, ["rev-parse", "--show-toplevel"], "discover-root", timeoutMs))
  } catch (error) {
    return failed(fallbackRoot, [], resultError(error, "discover-root"))
  }

  const progress = createProgressReporter(
    options.report,
    (holder) => `git-super merge: waiting for writer lock held by ${holder}\n`,
  )
  try {
    const exclusive =
      options.exclusive ??
      createExclusive(await lockDirectory(git, root, timeoutMs), {
        timeoutMs: DEFAULT_MUTATION_LOCK_WAIT_MS,
        onContended: progress.phase,
      })
    return await exclusive.run(
      () => {
        progress.cancel()
        return mergeUnderLock(git, root, options, timeoutMs, retainPins, steps, initializations)
      },
      { holder: "git super merge" },
    )
  } catch (error) {
    return failed(root, [], resultError(error, "merge"))
  } finally {
    progress.cancel()
  }
}

type StepClock = Readonly<{
  /** Close the phase that is running, if any, and start `name`. */
  begin(name: SuperMergeStepName): void
  /** Close the phase that is running and return every phase in order. */
  finish(): SuperMergeStepResult[]
}>

function createStepClock(): StepClock {
  const now = () => performance.now()
  const done: SuperMergeStepResult[] = []
  let running: { name: SuperMergeStepName; start: number } | undefined
  const close = () => {
    if (running === undefined) return
    done.push({ name: running.name, ms: Math.max(0, Math.round(now() - running.start)) })
    running = undefined
  }
  return {
    begin(name) {
      close()
      running = { name, start: now() }
    },
    finish() {
      close()
      return [...done]
    },
  }
}

async function mergeUnderLock(
  git: GitProcess,
  root: string,
  options: SuperMergeOptions,
  timeoutMs: number,
  retainPins: boolean,
  steps: StepClock,
  initializations: SuperMergeInitializationResult[],
): Promise<SuperMergeResult> {
  const nativeHeads = await nativeMergeHeads(git, root, timeoutMs)
  const pending = nativeHeads === undefined ? undefined : await observePending(git, root, nativeHeads, timeoutMs)
  try {
    const refuse = (code: string, message: string): SuperMergeResult => {
      const result = failed(
        root,
        [],
        obviousDetail(
          code,
          message,
          `git -C ${shellQuote(root)} status --short`,
          pending === undefined
            ? "Use one merge mode with its required expectations."
            : pendingRemedy(root, pending, options.excludedSubmodules),
          undefined,
        ),
      )
      return pending === undefined ? result : unchangedPending(result, pending, options.excludedSubmodules)
    }
    for (const marker of ["rebase-merge", "rebase-apply", "CHERRY_PICK_HEAD"] as const) {
      const path = await required(git, root, ["rev-parse", "--git-path", marker], "observe-native-operation", timeoutMs)
      try {
        statSync(resolve(root, path))
      } catch (error) {
        if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") continue
        throw error
      }
      return refuse(
        "merge-other-operation-pending",
        `Native operation marker ${marker} is present; finish or abort that operation before merging.`,
      )
    }
    // Pending native state takes precedence over every mode's prospective interpretation.
    if (pending !== undefined && !options.continue) {
      return refuse("merge-already-pending", "A native merge is already pending.")
    }
    const maxAge = options.mainRefreshMaxAgeMinutes
    if (maxAge !== undefined && (!Number.isSafeInteger(maxAge) || maxAge < 1 || !options.noFetch)) {
      const result = failed(
        root,
        [],
        obviousDetail(
          "main-refresh-max-age-invalid",
          `git super merge --main-refresh-max-age ${String(maxAge)} needs a whole number of minutes, at least 1, with --no-fetch.`,
          "Pass a whole number of minutes together with --no-fetch, or omit --main-refresh-max-age for the 10-minute default.",
          "Rerun with --no-fetch --main-refresh-max-age <minutes>.",
          "the caller",
        ),
      )
      return pending === undefined ? result : unchangedPending(result, pending, options.excludedSubmodules)
    }
    if (options.unboundedLocalMain && !options.noFetch) {
      const result = failed(
        root,
        [],
        obviousDetail(
          "unbounded-local-main-requires-no-fetch",
          "git super merge --unbounded-local-main requires --no-fetch.",
          "Pass both options together, or omit --unbounded-local-main.",
          "Rerun with --no-fetch when local Equal classification is intended.",
          "the caller",
        ),
      )
      return pending === undefined ? result : unchangedPending(result, pending, options.excludedSubmodules)
    }
    if (options.preserveConflicts && options.continue) {
      return refuse("merge-modes-exclusive", "--preserve-conflicts and --continue are mutually exclusive.")
    }
    if (!options.continue && (options.expectedHead !== undefined || options.expectedBranch !== undefined)) {
      return refuse("merge-expectations-require-continue", "Merge expectations require --continue.")
    }
    if (options.continue) {
      if (pending === undefined) return refuse("merge-not-pending", "No native merge is pending.")
      if (
        nativeHeads?.length !== 1 ||
        options.expectedHead !== pending.head ||
        options.expectedBranch !== pending.branch
      ) {
        return refuse(
          "merge-continuation-lease-mismatch",
          "Continuation requires exactly one MERGE_HEAD and matching original HEAD and full symbolic branch expectations.",
        )
      }
      const target = await required(
        git,
        root,
        ["rev-parse", `${options.commit}^{commit}`],
        "resolve-merge-target",
        timeoutMs,
      )
      if (target !== pending.target) {
        return refuse(
          "merge-continuation-target-mismatch",
          `Continuation target ${target} differs from pending target ${pending.target}.`,
        )
      }
      if (pending.unmergedPaths.length > 0) {
        return refuse(
          "merge-continuation-unresolved",
          `Unmerged paths remain: ${pending.unmergedPaths.map(shellQuote).join(", ")}.`,
        )
      }
    }
    let result: SuperMergeResult
    try {
      result = await mergeObserved(git, root, options, timeoutMs, retainPins, steps, initializations)
    } catch (error) {
      result = failed(root, [], resultError(error, "merge"))
    }
    if (result.partial && result.detail?.code === "settled-merge-commit-failed") {
      try {
        const heads = await nativeMergeHeads(git, root, timeoutMs)
        if (heads === undefined) throw new Error(`Rejected commit at ${root}: expected native MERGE_HEAD is missing`)
        const observed = await observePending(git, root, heads, timeoutMs)
        const detail = {
          ...result.detail,
          next: `Inspect the named Git failure. ${pendingRemedy(root, observed, options.excludedSubmodules)}`,
        }
        return {
          ...result,
          pending: observed,
          detail,
          repositories: result.repositories.map((row) => ({ ...row, detail })),
        }
      } catch (error) {
        const detail = resultError(error, "observe-rejected-pending-merge")
        return { ...result, detail, repositories: result.repositories.map((row) => ({ ...row, detail })) }
      }
    }
    return pending !== undefined && result.state === "failed" && !result.partial
      ? unchangedPending(result, pending, options.excludedSubmodules)
      : result
  } catch (error) {
    const detail = resultError(error, "merge-preflight")
    const result = failed(
      root,
      [],
      pending === undefined
        ? detail
        : obviousDetail(
            detail.code,
            detail.subject ?? `Pending merge at ${root}: ${messageOf(error)}`,
            detail.evidence ?? `git -C ${shellQuote(root)} status --short`,
            pendingRemedy(root, pending, options.excludedSubmodules),
            undefined,
            {
              phase: detail.phase,
              ...(detail.paths === undefined ? {} : { paths: detail.paths }),
              ...(detail.objectIds === undefined ? {} : { objectIds: detail.objectIds }),
            },
          ),
    )
    return pending === undefined ? result : unchangedPending(result, pending, options.excludedSubmodules)
  }
}

async function mergeObserved(
  git: GitProcess,
  root: string,
  options: SuperMergeOptions,
  timeoutMs: number,
  retainPins: boolean,
  steps: StepClock,
  initializations: SuperMergeInitializationResult[],
): Promise<SuperMergeResult> {
  let replayIntent: FrozenPushIntent | undefined
  let replayParents: readonly string[] | undefined
  if (options.replayOf !== undefined) {
    if (
      !OBJECT_ID.test(options.replayOf) ||
      options.predecessor !== undefined ||
      options.continue ||
      options.preserveConflicts
    ) {
      throw replayInputMissing(".", "exact two-parent merge OID in standalone replay mode")
    }
    const parents = await required(
      git,
      root,
      ["show", "-s", "--format=%P", options.replayOf],
      "replay-input",
      timeoutMs,
    )
    replayParents = parents.trim().split(/\s+/u)
    if (replayParents.length !== 2) throw replayInputMissing(".", "two parents")
    replayIntent = await readFrozenPushIntent(git, root, options.replayOf)
    if (replayIntent === undefined) throw replayInputMissing(".", "frozen push intent")
    if (!sameHostedRepository(replayIntent.rootRemote, await rootPushIdentity(git, root))) {
      throw replayInputMissing(".", "matching root remote identity")
    }
  }
  const requestedExclusions =
    replayIntent === undefined
      ? (options.excludedSubmodules ?? [])
      : (replayIntent.excluded ?? []).map((entry) => entry.path)
  try {
    validateExcludedSubmodules(requestedExclusions)
  } catch (error) {
    return failed(
      root,
      [],
      obviousDetail(
        "excluded-submodule-invalid",
        messageOf(error),
        "validate excluded submodule paths",
        "Use literal normalized root-relative gitlink paths.",
        "the caller",
      ),
    )
  }
  const head = await required(git, root, ["rev-parse", "HEAD^{commit}"], "resolve-head", timeoutMs)
  if (options.predecessor !== undefined && (!OBJECT_ID.test(options.predecessor) || options.predecessor !== head)) {
    return failed(
      root,
      [],
      obviousDetail(
        "merge-train-predecessor-mismatch",
        `@gate/merge-train-predecessor-mismatch: asserted predecessor ${options.predecessor}; compose HEAD ${head}.`,
        `git -C ${shellQuote(root)} rev-parse HEAD`,
        "Compose on the exact checked predecessor, or compose this change without the train input.",
        "the caller",
        { phase: "preflight-predecessor", objectIds: [options.predecessor, head] },
      ),
    )
  }
  const excludedSubmodules = [...new Set(requestedExclusions)].sort()
  let target: string
  try {
    target = await required(git, root, ["rev-parse", `${options.commit}^{commit}`], "resolve-merge-target", timeoutMs)
  } catch (error) {
    return failed(root, [], resultError(error, "resolve-merge-target"))
  }
  if (replayParents !== undefined && (head !== replayParents[0] || target !== replayParents[1])) {
    throw replayInputMissing(".", "scratch HEAD and target matching the original parents")
  }
  const continuationTree = options.continue
    ? await required(git, root, ["write-tree"], "read-resolved-index", timeoutMs)
    : undefined
  let admittedExclusions: readonly NotCompared[] = []
  let alreadyContained = false
  if (excludedSubmodules.length > 0) {
    const refuseExcluded = (path: string, reason: string): SuperMergeResult =>
      failed(
        root,
        [],
        obviousDetail(
          "excluded-submodule-unproven",
          `Cannot exclude ${path}: ${reason}`,
          `git -C ${shellQuote(root)} show HEAD:${shellQuote(path)}`,
          "Only exclude a root gitlink whose pin is identical in HEAD, the target, and their single merge base.",
          "the caller",
          { paths: [path], phase: "preflight-excluded-checkouts" },
        ),
      )
    const headEntries = await readCommitSubmodules(git, root, head)
    const headPins = new Map(headEntries.map((entry) => [entry.path, entry.target]))
    for (const path of excludedSubmodules) {
      if (headPins.has(path)) continue
      if (headEntries.some((entry) => path.startsWith(`${entry.path}/`))) {
        return refuseExcluded(path, "nested exclusions under an included owner cannot be proved from root commits")
      }
      return refuseExcluded(path, "the selected path is not a root gitlink in HEAD")
    }
    const baseArgs = ["merge-base", "--all", head, target]
    const baseResult = await run(git, root, baseArgs, timeoutMs)
    const bases = baseResult.code === 0 ? baseResult.stdout.trim().split(/\r?\n/u).filter(Boolean) : []
    const targetEntries = await readCommitSubmodules(git, root, target)
    const targetPins = new Map(targetEntries.map((entry) => [entry.path, entry.target]))
    // Every exclusion keeps the single merge base the design requires, so its head, target and base pins all compare.
    const firstComparedPath = excludedSubmodules[0]
    if (firstComparedPath !== undefined && bases.length !== 1) {
      return refuseExcluded(
        firstComparedPath,
        `HEAD and target have ${bases.length === 0 ? "no readable" : "multiple"} merge bases`,
      )
    }
    const base = bases.length === 1 ? bases[0] : undefined
    const baseEntries = base === undefined ? [] : await readCommitSubmodules(git, root, base)
    const basePins = new Map(baseEntries.map((entry) => [entry.path, entry.target]))
    const stagedPins =
      continuationTree === undefined
        ? undefined
        : new Map((await readCommitSubmodules(git, root, continuationTree)).map((entry) => [entry.path, entry.target]))
    for (const path of excludedSubmodules) {
      const coveredByExcludedRoot = excludedSubmodules.some(
        (parent) => parent !== path && headPins.has(parent) && path.startsWith(`${parent}/`),
      )
      if (coveredByExcludedRoot) continue
      const pin = headPins.get(path)
      if (pin === undefined) {
        if (targetPins.has(path) || stagedPins?.has(path) === true) {
          return refuseExcluded(path, "the merge would introduce this gitlink that HEAD does not carry")
        }
        continue
      }
      if (targetPins.get(path) !== pin || basePins.get(path) !== pin) {
        return refuseExcluded(path, "its HEAD, target, and merge-base gitlink pins are not identical")
      }
      if (stagedPins !== undefined) {
        if (stagedPins.get(path) !== pin) return refuseExcluded(path, "the staged continuation pin differs from HEAD")
      }
    }
    try {
      const checkouts: ExcludedCheckout[] = excludedSubmodules
        .filter((path) => headPins.has(path))
        .map((path) => ({
          path,
          repository: join(root, path),
          allowAbsent: false,
        }))
      // Replay never applies a checkout, so an initialized excluded component cannot lose private content.
      if (replayIntent === undefined) proveExcludedCheckouts(root, checkouts, "merge")
    } catch (error) {
      const detail = (error as Error & { resultDetail?: GitResultDetail }).resultDetail
      return failed(root, [], detail ?? resultError(error, "preflight-excluded-checkouts"))
    }
    admittedExclusions = excludedSubmodules.map((path) => ({
      path,
      reason: "excluded",
      message: "component excluded, not compared",
    }))
    alreadyContained = target === base
  }
  const statusArgs = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
  const status = await run(git, root, statusArgs, timeoutMs)
  if (status.code !== 0) {
    return failed(root, [], resultDetailFromGit("git-failed", "verify-clean", root, statusArgs, status))
  }
  const observedStatus = status.stdout
  const containmentArgs = ["merge-base", "--is-ancestor", target, head]
  const containment = excludedSubmodules.length > 0 ? undefined : await run(git, root, containmentArgs, timeoutMs)
  if (alreadyContained || containment?.code === 0) {
    return failed(
      root,
      [],
      obviousDetail(
        "merge-target-already-contained",
        `Merge target ${target} is already contained by current HEAD ${head}, so Git cannot create the required merge commit.`,
        `git -C ${root} merge-base --is-ancestor ${target} ${head}`,
        "Submit a target that is not already contained by the current branch.",
        "the caller",
        { objectIds: [head, target] },
      ),
    )
  }
  if (containment !== undefined && containment.code !== 1) {
    return failed(
      root,
      [],
      resultDetailFromGit(
        "merge-target-ancestry-unreadable",
        "prove-merge-needed",
        root,
        containmentArgs,
        containment,
        `Containment of merge target ${target} by current HEAD ${head} could not be proved.`,
        `git -C ${root} merge-base --is-ancestor ${target} ${head}`,
        "Repair the object graph, then rerun the same git super merge command.",
        "the caller",
        { objectIds: [head, target] },
      ),
    )
  }
  if (options.continue) {
    const checkoutFailure = await verifyRestingCheckouts(git, root, head, timeoutMs, excludedSubmodules)
    if (checkoutFailure !== undefined) return failed(root, [], checkoutFailure)
    const unstaged = await required(
      git,
      root,
      ["diff", "--name-only", "-z", "--ignore-submodules=all"],
      "verify-resolved-worktree",
      timeoutMs,
    )
    const untracked = await required(
      git,
      root,
      ["ls-files", "--others", "--exclude-standard", "-z"],
      "verify-resolved-worktree",
      timeoutMs,
    )
    if (unstaged !== "" || untracked !== "") {
      return failed(
        root,
        [],
        dirtyWorktreeDetail(root, options.commit, [...nulRecords(unstaged), ...nulRecords(untracked)]),
      )
    }
  }
  steps.begin("merge-tree")
  const prospective = await prospectiveTree(git, root, head, target, timeoutMs)
  /**
   * COMPOSE A DIVERGED GITLINK RATHER THAN BOUNCING IT (24951).
   *
   * A conflict whose every path is a gitlink is the shape a root carrier takes
   * when another change moved the same component's main under it. Neither side
   * is wrong and neither contains the other, so the refusal costs the author a
   * re-cut for a component the merge could settle itself. Anything else — a file
   * conflict, a missing stage, a path that is not a gitlink — still refuses
   * exactly as it did, which is what `undefined` means here.
   */
  let tree: string
  let composed: ReadonlyMap<string, ComposedGitlink> = new Map()
  let forkComposed: ReadonlyMap<string, ComposedGitlink> = new Map()
  const predecessor: CheckedPredecessor | undefined =
    replayIntent !== undefined && options.replayOf !== undefined
      ? {
          head: options.replayOf,
          children: new Map(replayIntent.children.map((child) => [child.path, child])),
          replay: true,
        }
      : options.predecessor === undefined
        ? undefined
        : {
            head,
            children: new Map(
              (await readFrozenPushIntent(git, root, head))?.children.map((child) => [child.path, child]),
            ),
          }
  const published =
    predecessor === undefined ? await publishedMergeTarget(git, root, options.commit, timeoutMs) : undefined
  const knownMains: MergeMains = {
    known: new Map(),
    ...(predecessor === undefined ? {} : { predecessor }),
    ...(published === undefined ? {} : { published }),
  }
  if (published !== undefined) {
    try {
      await seedPublishedMains(
        git,
        root,
        published,
        target,
        knownMains.known,
        excludedSubmodules,
        timeoutMs,
        options.report,
      )
    } catch (error) {
      return failed(root, [], resultError(error, "inspect-gitlinks"))
    }
  }
  if (options.continue) {
    if (continuationTree === undefined) {
      return failed(
        root,
        [],
        obviousDetail(
          "merge-continuation-tree-unavailable",
          "The resolved continuation index has no tree.",
          "git write-tree",
          "Resolve the pending index before continuing.",
          "the caller",
        ),
      )
    }
    tree = continuationTree
    const pinFailure = await validateContinuationPins(git, root, tree, prospective, timeoutMs, excludedSubmodules)
    if (pinFailure !== undefined) return failed(root, [], pinFailure)
  } else if ("failure" in prospective) {
    if (
      options.preserveConflicts &&
      prospective.conflict !== undefined &&
      prospective.conflict.entries.every((entry) => entry.mode !== "160000")
    ) {
      if (observedStatus !== "") {
        return failed(root, [], dirtyWorktreeDetail(root, options.commit, nulRecords(observedStatus)))
      }
      const checkoutFailure = await verifyRestingCheckouts(git, root, head, timeoutMs, excludedSubmodules)
      if (checkoutFailure !== undefined) return failed(root, [], checkoutFailure)
      const branch = await required(git, root, ["symbolic-ref", "HEAD"], "observe-merge-branch", timeoutMs)
      steps.begin("merge")
      const args = [
        "-c",
        "core.commitGraph=false",
        "-c",
        "submodule.recurse=false",
        "merge",
        "--no-ff",
        "--no-commit",
        ...(options.noVerify ? ["--no-verify"] : []),
        target,
      ]
      const applied = await run(git, root, args, timeoutMs)
      const native = await nativeMergeHeads(git, root, timeoutMs)
      const paths = await unmergedPaths(git, root, timeoutMs)
      if (
        applied.code !== 1 ||
        native?.length !== 1 ||
        native[0] !== target ||
        paths === undefined ||
        paths.length === 0
      ) {
        return mergeApplicationFailure(git, root, head, target, args, applied, timeoutMs)
      }
      const observed = { branch, head, target, unmergedPaths: paths }
      return {
        ...partial(
          root,
          undefined,
          [],
          obviousDetail(
            "merge-conflicts-pending",
            `Ordinary merge conflicts remain pending on ${branch}. ${pendingRemedy(root, observed, options.excludedSubmodules)}`,
            `git -C ${shellQuote(root)} status --short`,
            pendingRemedy(root, observed, options.excludedSubmodules),
            undefined,
            { paths, objectIds: [head, target] },
          ),
        ),
        pending: observed,
      }
    }
    const composition =
      prospective.conflict === undefined
        ? await composeWrongStoreGitlinks(
            git,
            root,
            head,
            target,
            prospective.failure,
            options.message,
            timeoutMs,
            retainPins,
            knownMains,
            options.report,
          )
        : await composeDivergedGitlinks(
            git,
            root,
            head,
            target,
            prospective.conflict,
            options.message,
            timeoutMs,
            retainPins,
            knownMains,
            options.report,
          )
    if (composition === undefined) {
      const gitlinkPaths = [
        ...new Set(prospective.conflict?.entries.filter((entry) => entry.mode === "160000").map((entry) => entry.path)),
      ]
      const failure =
        options.preserveConflicts && gitlinkPaths.length > 0
          ? {
              ...prospective.failure,
              message: `${prospective.failure.message} --preserve-conflicts was declined because gitlink paths conflict: ${gitlinkPaths.map((path) => JSON.stringify(path)).join(", ")}; nothing was preserved.`,
            }
          : prospective.failure
      return failed(root, [], failure)
    }
    if ("failure" in composition) return failed(root, [], composition.failure)
    tree = composition.tree
    composed = composition.composed
  } else {
    tree = prospective.tree
  }

  steps.begin("plan")
  let planned: GitlinkPlans
  try {
    planned = await planGitlinks(
      git,
      root,
      head,
      tree,
      timeoutMs,
      options.noFetch,
      options.unboundedLocalMain,
      options.report,
      excludedSubmodules,
      MINUTE_MS * (options.mainRefreshMaxAgeMinutes ?? MAIN_REFRESH_TTL_MINUTES),
      retainPins,
      knownMains,
    )
  } catch (error) {
    return failed(root, [], resultError(error, "inspect-gitlinks"))
  }
  /**
   * COMPOSE A ONE-SIDED FORK RATHER THAN REFUSING IT (25389). A root-level pin this merge changes, off its own
   * main without a root conflict, is merged into the component the same way a two-sided one is, onto the tree
   * the plan ran on, and the plan is read once more so the composed pin renames below. The `composed` map is
   * the union of both steps.
   */
  const forked = await composeForkedGitlinks(
    git,
    root,
    head,
    target,
    tree,
    planned,
    options.message,
    timeoutMs,
    retainPins,
  )
  if (forked !== undefined) {
    if ("failure" in forked) return failed(root, [], forked.failure)
    tree = forked.tree
    forkComposed = forked.composed
    composed = new Map([...composed, ...forked.composed])
    try {
      planned = await planGitlinks(
        git,
        root,
        head,
        tree,
        timeoutMs,
        options.noFetch,
        options.unboundedLocalMain,
        options.report,
        excludedSubmodules,
        MINUTE_MS * (options.mainRefreshMaxAgeMinutes ?? MAIN_REFRESH_TTL_MINUTES),
        retainPins,
        knownMains,
      )
    } catch (error) {
      return failed(root, [], resultError(error, "inspect-gitlinks"))
    }
  }
  const plans = planned.settlements
  const refusal = plans.find((plan) => plan.state === "left-off-main" && plan.changedByMerge)
  if (refusal !== undefined) {
    return failed(
      root,
      [],
      obviousDetail(
        "gitlink-off-main",
        `Merge ${target} would change ${refusal.path} to ${refusal.recordedPin}, which fetched submodule main ${refusal.mainPin} does not contain.`,
        `git -C ${join(root, refusal.path)} merge-base --is-ancestor ${refusal.recordedPin} ${refusal.mainPin}`,
        `Rebase ${refusal.path} onto its configured submodule branch, then rerun the same git super merge command.`,
        "the submodule writer",
        { paths: [refusal.path], objectIds: [refusal.recordedPin, refusal.mainPin] },
      ),
    )
  }
  /**
   * A composed pin classifies as `kept-ahead` and is RENAMED here, not there.
   * `planGitlinks` answers one question — how does this pin stand against its
   * own submodule main — and a composition is ahead of that main by
   * construction, because the main tip is its first parent. What the planner
   * cannot know is that THIS merge authored the commit, and that is exactly the
   * difference a consumer publishing the pin needs to see.
   */
  const visiblePlans: SuperMergeGitlinkResult[] = plans.map(({ changedByMerge: _changedByMerge, ...plan }) => {
    const composition = composed.get(plan.path)
    const merged = composition !== undefined && plan.state === "kept-ahead" && plan.recordedPin === composition.sha
    return {
      path: plan.path,
      recordedPin: plan.recordedPin,
      mainPin: plan.mainPin,
      landingPin: merged ? composition.sha : plan.state === "raised" ? plan.mainPin : plan.recordedPin,
      state: merged ? ("merged" as const) : plan.state,
      ...(merged ? { composition: composition.evidence } : {}),
      ...(plan.store === undefined ? {} : { store: plan.store }),
    }
  })

  if (options.replayOf !== undefined) {
    const rootPaths = new Set((await readCommitSubmodules(git, root, tree)).map((entry) => entry.path))
    const resolved = await resolveComposedTree(
      git,
      root,
      tree,
      new Map(visiblePlans.filter((plan) => rootPaths.has(plan.path)).map((plan) => [plan.path, plan.landingPin])),
      timeoutMs,
    )
    if ("failure" in resolved) return failed(root, [], resolved.failure)
    if (resolved.tree === undefined) throw replayInputMissing(".", "fully resolved replay tree")
    return {
      state: "unchanged",
      partial: false,
      repositories: [{ repository: root, state: "unchanged", refs: [] }],
      gitlinks: visiblePlans,
      replay: { source: options.replayOf, tree: resolved.tree },
    }
  }

  // Existing parents can acquire children even when their selected pin is a raise to main.
  // Refuse this unsupported initialization before touching the root or existing checkouts.
  const missingNested: Array<{ path: string; target: string; parent: string; parentTarget: string }> = []
  for (const checkout of planned.checkouts) {
    const repository = join(root, checkout.path)
    const before = new Set((await readCommitSubmodules(git, repository, checkout.recorded)).map((entry) => entry.path))
    for (const addition of await readCommitSubmodules(git, repository, checkout.index)) {
      if (before.has(addition.path) || existsSync(join(repository, addition.path, ".git"))) continue
      const path = `${checkout.path}/${addition.path}`
      initializations.push({ path, index: addition.target, state: "initialization-required" })
      missingNested.push({ path, target: addition.target, parent: repository, parentTarget: checkout.index })
    }
  }
  if (missingNested.length > 0) {
    return failed(
      root,
      [],
      obviousDetail(
        "nested-submodule-initialization-required",
        `Merge requires nested checkout initialization before it can apply: ${missingNested.map(({ path, target }) => `${path}@${target}`).join(", ")}.`,
        missingNested.map(({ parent, parentTarget }) => `git -C ${parent} show ${parentTarget}:.gitmodules`).join("; "),
        `Initialize the named additions at their selected parent commits, preserving the root recorded pins, then rerun the same merge.`,
        "the submodule writer",
        {
          paths: missingNested.map(({ path }) => path),
          objectIds: missingNested.flatMap(({ target, parentTarget }) => [target, parentTarget]),
          phase: "preflight-nested-initialization",
        },
      ),
    )
  }

  steps.begin("capture")
  const requestedMessage = options.message ?? `Merge ${target.slice(0, 12)} into ${head.slice(0, 12)}`
  const frozenPins = new Map((await readCommitSubmodules(git, root, tree)).map((entry) => [entry.path, entry.target]))
  for (const plan of visiblePlans) if (plan.state === "raised") frozenPins.set(plan.path, plan.landingPin)
  const frozenModules = await required(
    git,
    root,
    ["ls-tree", "-z", tree, "--", ".gitmodules"],
    "freeze-merge-descriptors",
    timeoutMs,
  )
  const trailers = visiblePlans.map((plan) =>
    plan.state === "raised" || isSubmoduleExcluded(plan.path, excludedSubmodules)
      ? `Settled: ${plan.path}@${plan.landingPin}`
      : `Settled: ${plan.path}@${plan.recordedPin} ${plan.state} submodule-main@${plan.mainPin}`,
  )
  try {
    const parsed = await run(git, root, ["interpret-trailers", "--parse"], timeoutMs, requestedMessage)
    if (parsed.code !== 0) throw operationError(root, "parse-merge-trailers", ["interpret-trailers", "--parse"], parsed)
    if (
      parsed.stdout
        .split(/\r?\n/u)
        .some((line) => line.toLowerCase().startsWith(`${PUSH_INTENT_TRAILER.toLowerCase()}:`))
    ) {
      throw new Error(
        `${PUSH_INTENT_TRAILER} is produced from the selected merge tree; remove the caller-supplied trailer`,
      )
    }
    const frozen = await capturePushIntent(
      git,
      root,
      head,
      tree,
      new Map(visiblePlans.filter((plan) => plan.state === "raised").map((plan) => [plan.path, plan.landingPin])),
      timeoutMs,
      planned.stores,
      published === undefined ? planned.mains : new Map([...knownMains.known, ...planned.mains]),
      excludedSubmodules,
      options.predecessor,
    )
    if (frozen !== undefined) trailers.push(`${PUSH_INTENT_TRAILER}: ${frozen}`)
  } catch (error) {
    return failed(root, [], resultError(error, "freeze-merge-push"))
  }
  let settledMessage = requestedMessage
  if (trailers.length > 0) {
    const trailerArgs = ["interpret-trailers", ...trailers.flatMap((trailer) => ["--trailer", trailer])]
    const trailerResult = await run(git, root, trailerArgs, timeoutMs, requestedMessage)
    if (trailerResult.code !== 0) {
      return failed(
        root,
        [],
        resultDetailFromGit(
          "settlement-message-failed",
          "compose-settlement-report",
          root,
          trailerArgs,
          trailerResult,
          `The Settled report for merge ${target} could not be composed before any commit was written.`,
          `git -C ${root} interpret-trailers`,
          "Repair the merge message or trailer input, then rerun the same git super merge command.",
          "the caller",
        ),
      )
    }
    settledMessage = trailerResult.stdout
  }

  steps.begin("checkouts")
  const prepared = await prepareSubmoduleCheckouts(git, root, planned.checkouts, timeoutMs)
  if ("failure" in prepared) return failed(root, [], prepared.failure, prepared.rows)
  const preparedCheckouts = prepared.checkouts
  const preparedRows = checkoutResults(preparedCheckouts)
  const statusFailure = options.continue
    ? undefined
    : await validateWorktreeStatus(git, root, options.commit, observedStatus, preparedCheckouts, timeoutMs)
  if (statusFailure !== undefined) return failed(root, [], statusFailure, preparedRows)

  steps.begin("merge")
  // Interim for alternate-backed worktree modules: Git 2.55 can treat a split
  // commit-graph read failure as a submodule conflict. Keep this on both the
  // preflight and application paths until the minimal reproduction below no
  // longer diverges with core.commitGraph enabled.
  const mergeArgs = [
    "-c",
    "core.commitGraph=false",
    "merge",
    "--no-ff",
    "--no-commit",
    ...(options.noVerify === true ? ["--no-verify"] : []),
    target,
  ]
  const merged = options.continue ? { code: 0, stdout: "", stderr: "" } : await run(git, root, mergeArgs, timeoutMs)
  if (merged.code !== 0) {
    /**
     * THE NATIVE MERGE STILL CONFLICTS ON A COMPOSED GITLINK, and it has to.
     * `merge-tree` was re-asked against a tree carrying the composed pins, but
     * `git merge` reads HEAD, where the gitlink is still the unmerged one, and
     * Git resolves a submodule conflict only when one side descends from the
     * other. The resolution is the composition this merge already created,
     * proved and published — so it is applied to the index exactly as a raise
     * is, and only for paths this merge composed. Any other unmerged path is
     * the ordinary application failure.
     */
    const applied = await applyComposedResolutions(git, root, composed, timeoutMs)
    if (applied === "unsettled") {
      const unreadable = await applyPhaseUnreadable(git, root, tree, mergeArgs, merged, timeoutMs)
      return unreadable === undefined
        ? mergeApplicationFailure(git, root, head, target, mergeArgs, merged, timeoutMs)
        : failed(root, [], unreadable, preparedRows)
    }
    if (applied !== "settled") return partial(root, undefined, [], applied.detail)
  }
  /**
   * A ONE-SIDED COMPOSITION IS STATED OVER THE NATIVE MERGE (25389). Only one side moved that gitlink, so Git
   * merges it cleanly to the candidate's own pin; the composition is written into the index the way a raise is.
   */
  for (const [path, composition] of forkComposed) {
    const args = ["update-index", "--cacheinfo", `160000,${composition.sha},${path}`]
    const written = await run(git, root, args, timeoutMs)
    if (written.code !== 0) {
      return partial(
        root,
        undefined,
        [],
        resultDetailFromGit(
          "gitlink-compose-unsettled",
          "settle-composed-gitlink",
          root,
          args,
          written,
          `The merge composed ${path} at ${composition.sha}, but that composition could not be staged over the merged gitlink.`,
          `git -C ${root} status --short`,
          "Inspect and preserve the uncommitted merge before deciding whether a retry is safe.",
          "the caller",
          { objectIds: [composition.sha], paths: [path] },
        ),
        preparedRows,
      )
    }
  }
  const completed: SuperMergeGitlinkResult[] = visiblePlans
    .filter((plan) => plan.state !== "raised")
    .map((plan) => ({ ...plan }))
  const raises = visiblePlans.filter((plan) => plan.state === "raised")
  for (let index = 0; index < raises.length; index += 1) {
    const raise = raises[index]
    if (raise === undefined) continue
    const args = ["update-index", "--cacheinfo", `160000,${raise.landingPin},${raise.path}`]
    const written = await run(git, root, args, timeoutMs)
    if (written.code !== 0) {
      const notRun = raises.slice(index).map((plan) => ({ ...plan, state: "not-run" as const }))
      return partial(
        root,
        undefined,
        [...completed, ...notRun],
        resultDetailFromGit(
          "gitlink-raise-failed",
          "raise-gitlink",
          root,
          args,
          written,
          `The prospective merge of ${target} was applied, but ${raise.path} was not raised from ${raise.recordedPin} to ${raise.landingPin}.`,
          `git -C ${root} status --short`,
          "Inspect and preserve the uncommitted merge before deciding whether a retry is safe.",
          "the caller",
          { paths: [raise.path], objectIds: [raise.recordedPin, raise.landingPin] },
        ),
        preparedRows,
      )
    }
    completed.push({ ...raise })
  }

  steps.begin("initialize")
  try {
    for (const path of planned.added) {
      const index = await required(git, root, ["rev-parse", `:${path}`], "observe-added-gitlink", timeoutMs)
      initializations.push({ path, index, state: "not-run" })
    }
  } catch (error) {
    return partial(root, undefined, completed, resultError(error, "observe-added-gitlink"), preparedRows)
  }
  for (const [position, row] of initializations.entries()) {
    const initialized: SubmoduleGitResult & Partial<SubmoduleMaterializationResult> =
      await materializeSubmodulesWithProcess(
        git,
        {
          worktree: root,
          paths: [row.path],
          source: "index",
        },
        { resolveReferenceWorktree: true, timeoutMs },
      ).catch((error: unknown) => ({
        code: 1,
        stdout: "",
        stderr: error instanceof Error ? error.message : String(error),
      }))
    const { considered, borrowed, remoteFallbacks, unreferenced } = initialized
    const materialization =
      considered === undefined || borrowed === undefined || remoteFallbacks === undefined || unreferenced === undefined
        ? undefined
        : {
            considered,
            borrowed,
            remoteFallbacks,
            unreferenced,
            ...(initialized.timedOut === undefined ? {} : { timedOut: initialized.timedOut }),
            ...(initialized.failure === undefined ? {} : { failure: initialized.failure }),
          }
    if ((initialized.unreferenced ?? 0) > 0) {
      const warning = `git-super merge: materializing ${row.path} used no reference store for ${initialized.unreferenced} of ${initialized.considered} gitlinks: ${initialized.unreferencedPaths?.join(", ")}\n`
      if (options.report === undefined) process.stderr.write(warning)
      else options.report(warning)
    }
    const observed: GitProcessResult = existsSync(join(root, row.path, ".git"))
      ? await run(git, join(root, row.path), ["rev-parse", "HEAD^{commit}"], timeoutMs).catch((error: unknown) => ({
          code: 1,
          stdout: "",
          stderr: error instanceof Error ? error.message : String(error),
        }))
      : { code: 1, stdout: "", stderr: `Submodule checkout ${row.path} has no .git entry.` }
    const checkout =
      observed.code === 0 && !observed.timedOut && observed.failure === undefined ? observed.stdout.trim() : undefined
    const initializationFailed =
      initialized.code !== 0 || initialized.timedOut === true || initialized.failure !== undefined
    const ok = !initializationFailed && checkout === row.index
    initializations[position] = {
      ...row,
      ...(materialization === undefined ? {} : { materialization }),
      ...(checkout === undefined ? {} : { checkout }),
      state: ok ? "initialized" : "initialization-failed",
    }
    if (!ok) {
      const incoming = visiblePlans.find((plan) => plan.path === row.path)?.recordedPin
      const cause = initializationFailed
        ? resultDetailFromGit(
            "added-submodule-initialization-failed",
            "initialize-added-submodule",
            root,
            ["submodule", "update", "--init", "--", row.path],
            initialized,
          ).message + (initialized.failure === undefined ? "" : `; transport failure: ${initialized.failure}`)
        : observed.code !== 0 || observed.timedOut || observed.failure !== undefined
          ? resultDetailFromGit(
              "added-submodule-head-unreadable",
              "initialize-added-submodule",
              join(root, row.path),
              ["rev-parse", "HEAD^{commit}"],
              observed,
            ).message
          : "The checkout did not match the staged pin."
      return partial(
        root,
        undefined,
        completed,
        obviousDetail(
          initializationFailed
            ? "added-submodule-initialization-failed"
            : checkout === undefined
              ? "added-submodule-head-unreadable"
              : "added-submodule-not-at-gitlink",
          `The root merge remains staged: ${row.path}${incoming === undefined ? "" : ` incoming pin ${incoming}`} could not be initialized at staged index pin ${row.index}; actual checkout ${checkout ?? "unreadable"}. ${cause}`,
          `git -C ${root} status --short`,
          "Inspect and preserve the staged root merge and named addition before retrying; existing checkouts have not moved.",
          "the caller",
          {
            phase: "initialize-added-submodule",
            paths: [row.path],
            objectIds: [row.index, ...(checkout === undefined ? [] : [checkout])],
          },
        ),
        preparedRows,
      )
    }
  }

  steps.begin("settle")
  const settledCheckouts = await settleSubmoduleCheckouts(git, root, preparedCheckouts, timeoutMs)
  if (settledCheckouts.failure !== undefined) {
    const restored = await restoreSubmoduleCheckouts(git, root, preparedCheckouts, settledCheckouts.rows, timeoutMs)
    const failure = restored.failure
    const evidence = formatCheckoutEvidence(restored.rows)
    return partial(
      root,
      undefined,
      completed,
      failure === undefined
        ? resultDetailFromGit(
            "submodule-checkout-failed",
            "settle-submodule-checkout",
            join(root, settledCheckouts.failure.plan.path),
            settledCheckouts.failure.args,
            settledCheckouts.failure.result,
            `The prospective merge remains uncommitted because ${settledCheckouts.failure.plan.path} could not be checked out at staged index pin ${settledCheckouts.failure.plan.index}; every affected submodule checkout was restored to its recorded pin.`,
            evidence,
            "Inspect the preserved root merge and the named checkout failure before deciding whether a retry is safe.",
            "the caller",
            {
              paths: [settledCheckouts.failure.plan.path],
              objectIds: [settledCheckouts.failure.plan.recorded, settledCheckouts.failure.plan.index],
            },
          )
        : rollbackFailureDetail(
            root,
            "submodule checkout preparation",
            settledCheckouts.failure,
            failure,
            restored.rows,
          ),
      restored.rows,
    )
  }

  steps.begin("commit")
  const commitArgs = ["commit", ...(options.noVerify === true ? ["--no-verify"] : []), "-F", "-"]
  const committed = await run(git, root, commitArgs, Math.max(timeoutMs, COMMIT_BUDGET_MS), settledMessage)
  if (committed.code !== 0) {
    const observedHead = await run(git, root, ["rev-parse", "HEAD^{commit}"], timeoutMs)
    if (observedHead.code !== 0) {
      return partial(
        root,
        undefined,
        completed,
        resultDetailFromGit(
          "settled-merge-commit-state-unknown",
          "observe-rejected-settled-merge",
          root,
          ["rev-parse", "HEAD^{commit}"],
          observedHead,
          `Git reported that the settled merge commit failed, and HEAD could not be read, so submodule checkouts were not rolled back.`,
          formatCheckoutEvidence(settledCheckouts.rows),
          "Preserve the root and submodule checkouts until the commit outcome is known.",
          "the caller",
        ),
        settledCheckouts.rows,
      )
    }
    const observedCommit = observedHead.stdout.trim()
    if (observedCommit !== head) {
      return partial(
        root,
        observedCommit,
        completed,
        resultDetailFromGit(
          "settled-merge-commit-reported-failed",
          "write-settled-merge",
          root,
          commitArgs,
          committed,
          `Git reported that the settled merge commit failed, but HEAD moved from ${head} to ${observedCommit}; submodule checkouts remain at the staged pins.`,
          formatCheckoutEvidence(settledCheckouts.rows),
          "Preserve the observed commit and inspect the named Git failure before any retry.",
          "the caller",
          { objectIds: [head, observedCommit] },
        ),
        settledCheckouts.rows,
      )
    }

    const restored = await restoreSubmoduleCheckouts(git, root, preparedCheckouts, settledCheckouts.rows, timeoutMs)
    const evidence = formatCheckoutEvidence(restored.rows)
    return partial(
      root,
      undefined,
      completed,
      restored.failure === undefined
        ? resultDetailFromGit(
            "settled-merge-commit-failed",
            "write-settled-merge",
            root,
            commitArgs,
            committed,
            `The prospective merge of ${target} and its Settled report remain staged, the concluding commit was not written, and every submodule checkout was restored to its recorded pin.`,
            evidence,
            "Inspect the preserved root merge and named Git failure before continuing or aborting.",
            "the caller",
          )
        : rollbackFailureDetail(root, "the rejected settled merge commit", undefined, restored.failure, restored.rows),
      restored.rows,
    )
  }
  const observedSettled = await run(git, root, ["rev-parse", "HEAD^{commit}"], timeoutMs)
  if (observedSettled.code !== 0) {
    return partial(
      root,
      undefined,
      completed,
      resultDetailFromGit(
        "post-commit-observation-failed",
        "observe-settled-merge",
        root,
        ["rev-parse", "HEAD^{commit}"],
        observedSettled,
        `Git reported that the settled merge of ${target} was committed, but the resulting HEAD could not be read.`,
        `git -C ${root} status --short`,
        "Inspect and preserve the checkout before deciding whether a retry is safe.",
        "the caller",
      ),
      settledCheckouts.rows,
    )
  }
  const mergeCommit = observedSettled.stdout.trim()
  try {
    const parents = await required(
      git,
      root,
      ["show", "-s", "--format=%P", mergeCommit],
      "verify-merge-postcondition",
      timeoutMs,
    )
    const actualPins = new Map(
      (await readCommitSubmodules(git, root, mergeCommit)).map((entry) => [entry.path, entry.target]),
    )
    const actualModules = await required(
      git,
      root,
      ["ls-tree", "-z", mergeCommit, "--", ".gitmodules"],
      "verify-merge-postcondition",
      timeoutMs,
    )
    if (
      parents !== `${head} ${target}` ||
      actualModules !== frozenModules ||
      actualPins.size !== frozenPins.size ||
      [...frozenPins].some(([path, pin]) => actualPins.get(path) !== pin)
    ) {
      throw new Error(`Observed commit ${mergeCommit} differs from frozen parents, gitlinks or .gitmodules`)
    }
  } catch (error) {
    return partial(
      root,
      mergeCommit,
      completed,
      obviousDetail(
        "merge-postcondition-mismatch",
        messageOf(error),
        `git -C ${shellQuote(root)} show ${mergeCommit}`,
        "Preserve the observed commit; no success receipt was written and nothing was rolled back.",
        undefined,
        { objectIds: [head, target, mergeCommit] },
      ),
      settledCheckouts.rows,
    )
  }
  try {
    await writeRootReceipt(git, root, mergeCommit, head, target, raises, timeoutMs)
  } catch (error) {
    return partial(
      root,
      mergeCommit,
      completed,
      obviousDetail(
        "root-receipt-failed",
        `Merge ${mergeCommit} was committed, but its automatic-change receipt could not be published.`,
        resultError(error, "write-root-receipt").message,
        `Preserve merge ${mergeCommit} and inspect refs/git-super/receipts/${mergeCommit} before retrying receipt publication.`,
        "the caller",
        { phase: "write-root-receipt", objectIds: [mergeCommit] },
      ),
      settledCheckouts.rows,
    )
  }

  return {
    state: "updated",
    partial: false,
    commit: mergeCommit,
    gitlinks: completed,
    ...(settledCheckouts.rows.length === 0 ? {} : { checkouts: settledCheckouts.rows }),
    ...(planned.descents.length === 0 ? {} : { descents: planned.descents }),
    ...(planned.unboundedLocalMains.length === 0 ? {} : { unboundedLocalMains: planned.unboundedLocalMains }),
    ...(planned.reusedMains.length === 0 ? {} : { reusedMains: planned.reusedMains }),
    ...(admittedExclusions.length === 0 ? {} : { notCompared: admittedExclusions }),
    repositories: [{ repository: root, state: "updated", refs: [] }],
  }
}

/** Bind only the producer's actual automatic raises to the completed native merge. */
async function writeRootReceipt(
  git: GitProcess,
  root: string,
  merge: string,
  head: string,
  target: string,
  raises: readonly SuperMergeGitlinkResult[],
  timeoutMs: number,
): Promise<void> {
  if (raises.length === 0) return
  const phase = "write-root-receipt"
  if (!OBJECT_ID.test(merge) || merge.length !== head.length) throw new Error("Receipt merge has an invalid full OID")
  const parents = await required(git, root, ["show", "-s", "--format=%P", merge], phase, timeoutMs)
  if (parents !== `${head} ${target}`) throw new Error(`Receipt merge ${merge} does not retain its exact two parents`)
  const actual = new Map(
    (await readCommitSubmodules({ run: (request) => git.run({ ...request, timeoutMs }) }, root, merge)).map((entry) => [
      entry.path,
      entry.target,
    ]),
  )
  const paths = new Set<string>()
  const changes = raises.map(({ path, recordedPin, landingPin, state }) => {
    if (
      state !== "raised" ||
      paths.has(path) ||
      !OBJECT_ID.test(recordedPin) ||
      recordedPin.length !== merge.length ||
      !OBJECT_ID.test(landingPin) ||
      landingPin.length !== merge.length ||
      recordedPin === landingPin ||
      actual.get(path) !== landingPin
    ) {
      throw new Error(`Receipt row ${path} does not match an actual automatic gitlink raise in ${merge}`)
    }
    paths.add(path)
    return { path, mode: "160000", from: recordedPin, to: landingPin }
  })
  const payload = `${JSON.stringify({ version: 1, merge, changes })}\n`
  const blob = await required(git, root, ["hash-object", "-w", "--stdin"], phase, timeoutMs, payload)
  const tree = await required(git, root, ["mktree", "-z"], phase, timeoutMs, `100644 blob ${blob}\treceipt.json\0`)
  const ref = `refs/git-super/receipts/${merge}`
  const readExisting = async (): Promise<string | undefined> => {
    const args = ["rev-parse", "--verify", "--quiet", ref]
    const result = await run(git, root, args, timeoutMs)
    if (
      result.code === 1 &&
      !result.timedOut &&
      result.failure === undefined &&
      result.stdout === "" &&
      result.stderr === ""
    ) {
      return undefined
    }
    if (result.code !== 0 || result.timedOut || result.failure !== undefined) {
      throw operationError(root, phase, args, result)
    }
    const existing = result.stdout.trim()
    if (
      !OBJECT_ID.test(existing) ||
      existing.length !== merge.length ||
      (await required(git, root, ["cat-file", "-t", existing], phase, timeoutMs)) !== "commit"
    ) {
      throw new Error(`Existing receipt ref ${ref} does not name a commit`)
    }
    // Equal tree OIDs prove the exact sole file and JSON bytes without parsing a second format.
    const binding = await required(git, root, ["show", "-s", "--format=%P%n%T", existing], phase, timeoutMs)
    if (binding !== `${merge}\n${tree}`) {
      throw new Error(`Existing receipt ${existing} at ${ref} conflicts with the validated payload for ${merge}`)
    }
    return existing
  }
  if ((await readExisting()) !== undefined) return
  const receipt = await required(
    git,
    root,
    ["commit-tree", tree, "-p", merge],
    phase,
    timeoutMs,
    `Automatic root changes for ${merge}\n`,
  )
  const args = ["update-ref", ref, receipt, "0".repeat(merge.length)]
  const published = await run(git, root, args, timeoutMs)
  if (published.code === 0 && !published.timedOut && published.failure === undefined) return
  // A competing identical producer may have won the create-only CAS.
  if ((await readExisting()) !== undefined) return
  throw operationError(root, phase, args, published)
}

async function nativeMergeHeads(git: GitProcess, root: string, timeoutMs: number): Promise<string[] | undefined> {
  const path = await required(git, root, ["rev-parse", "--git-path", "MERGE_HEAD"], "observe-native-merge", timeoutMs)
  let text: string
  try {
    text = readFileSync(resolve(root, path), "utf8")
  } catch (error) {
    if (typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT") return undefined
    throw error
  }
  const heads = text.trim().split(/\r?\n/u)
  if (heads.length === 0 || heads.some((head) => !OBJECT_ID.test(head))) {
    throw new Error(`Malformed native MERGE_HEAD at ${root}; preserve its contents`)
  }
  return heads
}

async function observePending(
  git: GitProcess,
  root: string,
  heads: readonly string[],
  timeoutMs: number,
): Promise<NonNullable<SuperMergeResult["pending"]>> {
  const branch = await required(git, root, ["symbolic-ref", "HEAD"], "observe-pending-branch", timeoutMs)
  const head = await required(git, root, ["rev-parse", "HEAD^{commit}"], "observe-pending-head", timeoutMs)
  const paths = await unmergedPaths(git, root, timeoutMs)
  if (paths === undefined) throw new Error(`Pending merge at ${root}: unmerged paths could not be read`)
  return { branch, head, target: heads[0] ?? "", unmergedPaths: paths }
}

function pendingRemedy(
  root: string,
  pending: NonNullable<SuperMergeResult["pending"]>,
  excludedSubmodules: readonly string[] = [],
): string {
  const command = [
    "git",
    "super",
    "--repo",
    root,
    "merge",
    pending.target,
    "--continue",
    "--expected-head",
    pending.head,
    "--expected-branch",
    pending.branch,
    ...excludedSubmodules.flatMap((path) => ["--exclude-submodule", path]),
  ]
    .map(shellQuote)
    .join(" ")
  return `Resolve and stage the ordinary conflicts, then run ${command}; or run git -C ${shellQuote(root)} merge --abort.`
}

function unchangedPending(
  result: SuperMergeResult,
  pending: NonNullable<SuperMergeResult["pending"]>,
  excludedSubmodules: readonly string[] = [],
): SuperMergeResult {
  const detail =
    result.detail === undefined
      ? undefined
      : {
          ...result.detail,
          message: `${result.detail.message} The pending merge was left as found. ${pendingRemedy(result.repositories[0]?.repository ?? ".", pending, excludedSubmodules)}`,
        }
  return {
    ...result,
    pending,
    ...(detail === undefined ? {} : { detail }),
    repositories: result.repositories.map((row) => ({ ...row, ...(detail === undefined ? {} : { detail }) })),
  }
}

/** Child status includes dirty or moved nested checkouts; ignore configuration must not hide them. */
async function verifyRestingCheckouts(
  git: GitProcess,
  root: string,
  head: string,
  timeoutMs: number,
  excludedSubmodules: readonly string[] = [],
): Promise<GitResultDetail | undefined> {
  for (const entry of await readCommitSubmodules(git, root, head)) {
    if (isSubmoduleExcluded(entry.path, excludedSubmodules)) continue
    const child = join(root, entry.path)
    if (!existsSync(join(child, ".git"))) continue // No checkout exists to move; materialization keeps its existing owner.
    const observed = await required(git, child, ["rev-parse", "HEAD^{commit}"], "observe-resting-checkout", timeoutMs)
    const status = await required(
      git,
      child,
      ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none"],
      "observe-resting-checkout",
      timeoutMs,
    )
    if (observed !== entry.target || status !== "") {
      return obviousDetail(
        "merge-resting-checkout-mismatch",
        `${entry.path} must remain clean at pre-merge HEAD pin ${entry.target}; observed ${observed}${status === "" ? "" : ` with changes ${JSON.stringify(status)}`}.`,
        `git -C ${shellQuote(child)} status --short`,
        `Preserve child work and restore ${entry.path} to ${entry.target} before continuing.`,
        undefined,
        { paths: [entry.path], objectIds: [entry.target, observed] },
      )
    }
  }
  return undefined
}

async function validateContinuationPins(
  git: GitProcess,
  root: string,
  stagedTree: string,
  prospective: Readonly<{ tree: string }> | ProspectiveFailure,
  timeoutMs: number,
  excludedSubmodules: readonly string[] = [],
): Promise<GitResultDetail | undefined> {
  if ("failure" in prospective && prospective.conflict?.tree === undefined) return prospective.failure
  let referenceTree = "failure" in prospective ? prospective.conflict?.tree : prospective.tree
  if (referenceTree === undefined) throw new Error("Prospective merge has no reference tree")
  // The human's staged descriptor owns metadata; the prospective tree is only
  // the reference for pins. Reuse composition's scratch-index owner rather
  // than parsing unresolved descriptor text or changing the caller's index.
  const staged = new Map((await readCommitSubmodules(git, root, stagedTree)).map((entry) => [entry.path, entry]))
  if ("failure" in prospective && prospective.conflict?.paths.includes(".gitmodules")) {
    const raw = await required(
      git,
      root,
      ["ls-files", "--stage", "-z", "--", ".gitmodules"],
      "read-resolved-descriptor",
      timeoutMs,
    )
    const entries = parseIndexEntries(
      raw,
      (record) => new Error(`Malformed resolved .gitmodules index entry ${JSON.stringify(record)}`),
    )
    const descriptor = entries[0]
    if (
      entries.length !== 1 ||
      descriptor === undefined ||
      descriptor.stage !== 0 ||
      !/^100[0-9]{3}$/u.test(descriptor.mode)
    ) {
      throw new Error(
        "Continuation requires a resolved regular-file .gitmodules index entry before validating the prospective gitlinks",
      )
    }
    const resolved = await resolveComposedTree(git, root, referenceTree, new Map(), timeoutMs, descriptor)
    if ("failure" in resolved) return resolved.failure
    if (resolved.tree === undefined) throw new Error("Resolved descriptor reference still has unmerged entries")
    referenceTree = resolved.tree
  }
  const requiredPins = new Map(
    (await readCommitSubmodules(git, root, referenceTree))
      .filter((entry) => !isSubmoduleExcluded(entry.path, excludedSubmodules))
      .map((entry) => [entry.path, [entry.target]]),
  )
  if ("failure" in prospective) {
    for (const entry of prospective.conflict?.entries ?? []) {
      if (entry.mode !== "160000" || entry.stage === 1) continue
      const pins = requiredPins.get(entry.path) ?? []
      if (!pins.includes(entry.oid)) pins.push(entry.oid)
      requiredPins.set(entry.path, pins)
    }
  }
  const refusal = (path: string, pin: string | undefined, requiredPins: readonly string[]): GitResultDetail => {
    const cure =
      requiredPins.length === 1
        ? `git -C ${shellQuote(root)} update-index --cacheinfo ${shellQuote(`160000,${requiredPins[0]},${path}`)}`
        : requiredPins.length === 0
          ? `git -C ${shellQuote(root)} update-index --force-remove -- ${shellQuote(path)}`
          : `Merge the required component pins ${requiredPins.join(" and ")}, then git -C ${shellQuote(root)} update-index --cacheinfo ${shellQuote(`160000,<resolved-pin>,${path}`)}`
    return obviousDetail(
      "merge-continuation-gitlink-mismatch",
      `Staged gitlink ${path} is ${pin ?? "absent"}; the prospective merge requires ${requiredPins.join(" and ") || "no gitlink"}. ${cure}`,
      `git -C ${shellQuote(root)} ls-files --stage -- ${shellQuote(path)}`,
      cure,
      undefined,
      { paths: [path], objectIds: [...(pin === undefined ? [] : [pin]), ...requiredPins] },
    )
  }
  for (const [path, pins] of requiredPins) {
    const entry = staged.get(path)
    if (entry === undefined) return refusal(path, undefined, pins)
    for (const pin of pins) {
      if (entry.target === pin) continue
      const store = await discoverRepository(git, join(root, path), "inspect-continuation-gitlink", true)
      const contained = await containsCommit(git, store, pin, entry.target, timeoutMs)
      if (typeof contained === "string") throw new Error(contained)
      if (!contained) return refusal(path, entry.target, pins)
    }
  }
  for (const [path, entry] of staged) {
    if (!isSubmoduleExcluded(path, excludedSubmodules) && !requiredPins.has(path)) {
      return refusal(path, entry.target, [])
    }
  }
  return undefined
}

async function prepareSubmoduleCheckouts(
  git: GitProcess,
  root: string,
  plans: readonly GitlinkCheckoutPlan[],
  timeoutMs: number,
): Promise<
  | Readonly<{ checkouts: readonly PreparedCheckout[] }>
  | Readonly<{ failure: GitResultDetail; rows: readonly SuperMergeCheckoutResult[] }>
> {
  const checkouts: PreparedCheckout[] = []
  for (const plan of plans) {
    const submodule = join(root, plan.path)
    const args = ["rev-parse", "HEAD^{commit}"]
    const observed = await run(git, submodule, args, timeoutMs)
    if (observed.code !== 0) {
      return {
        failure: resultDetailFromGit(
          "submodule-checkout-unreadable",
          "prepare-submodule-checkout",
          submodule,
          args,
          observed,
          `The pre-merge checkout pin for ${plan.path} could not be read, so no merge was started.`,
          `git -C ${submodule} rev-parse HEAD^{commit}`,
          `Restore an initialized checkout for ${plan.path} at recorded pin ${plan.recorded}, then rerun the merge.`,
          "the caller",
          { paths: [plan.path], objectIds: [plan.recorded, plan.index] },
        ),
        rows: checkoutResults(checkouts),
      }
    }
    const preCheckout = observed.stdout.trim()
    if (!OBJECT_ID.test(preCheckout) || (preCheckout !== plan.recorded && preCheckout !== plan.index)) {
      const row: SuperMergeCheckoutResult = {
        ...plan,
        preCheckout,
        checkout: preCheckout,
        state: "not-run",
      }
      return {
        failure: obviousDetail(
          "submodule-checkout-drift",
          `Before the merge, ${plan.path} records ${plan.recorded} but its checkout is ${preCheckout}; no merge was started.`,
          formatCheckoutEvidence([row]),
          `Restore ${plan.path} to recorded pin ${plan.recorded}, then rerun the merge.`,
          "the caller",
          { paths: [plan.path], objectIds: [plan.recorded, plan.index, preCheckout] },
        ),
        rows: [...checkoutResults(checkouts), row],
      }
    }
    checkouts.push({ ...plan, preCheckout })
  }
  return { checkouts }
}

async function validateWorktreeStatus(
  git: GitProcess,
  root: string,
  commit: string,
  status: string,
  plans: readonly PreparedCheckout[],
  timeoutMs: number,
): Promise<GitResultDetail | undefined> {
  const alreadySettled = plans.filter((plan) => plan.preCheckout === plan.index)
  const allowedRootRecords = new Set(alreadySettled.map((plan) => ` M ${plan.path}`))
  const unexpectedRootRecords = nulRecords(status).filter((record) => !allowedRootRecords.has(record))
  if (unexpectedRootRecords.length > 0) return dirtyWorktreeDetail(root, commit, unexpectedRootRecords)

  for (const plan of alreadySettled) {
    const submodule = join(root, plan.path)
    const args = ["status", "--porcelain=v1", "-z", "--untracked-files=all"]
    const submoduleStatus = await run(git, submodule, args, timeoutMs)
    if (submoduleStatus.code !== 0) {
      return resultDetailFromGit("git-failed", "verify-clean", submodule, args, submoduleStatus)
    }
    const submoduleRecords = nulRecords(submoduleStatus.stdout)
    if (submoduleRecords.length > 0) {
      return dirtyWorktreeDetail(
        root,
        commit,
        submoduleRecords.map((record) => `${plan.path}: ${record}`),
      )
    }
  }
  return undefined
}

function nulRecords(output: string): string[] {
  return output.split("\0").filter(Boolean)
}

function dirtyWorktreeDetail(root: string, commit: string, paths: readonly string[]): GitResultDetail {
  return obviousDetail(
    "dirty-worktree",
    `The current worktree at ${root} is not clean, so merge ${commit} was not started.`,
    `git -C ${root} status --short`,
    "Commit or otherwise preserve the named changes, then rerun the same git super merge command.",
    "the caller",
    { paths },
  )
}

function checkoutResults(plans: readonly PreparedCheckout[]): SuperMergeCheckoutResult[] {
  return plans.map((plan) => ({
    ...plan,
    checkout: plan.preCheckout,
    state: plan.preCheckout === plan.index ? "settled" : "not-run",
  }))
}

async function settleSubmoduleCheckouts(
  git: GitProcess,
  root: string,
  plans: readonly PreparedCheckout[],
  timeoutMs: number,
): Promise<
  Readonly<{
    rows: readonly SuperMergeCheckoutResult[]
    failure?: CheckoutFailure
  }>
> {
  const rows = checkoutResults(plans)
  for (let index = 0; index < plans.length; index += 1) {
    const plan = plans[index]
    if (plan === undefined) continue
    if (plan.preCheckout === plan.index) continue
    const submodule = join(root, plan.path)
    // The staged parent commit also owns the exact pins of its initialized nested checkouts.
    const args = ["checkout", "--detach", "--recurse-submodules", plan.index]
    const checkedOut = await run(git, submodule, args, timeoutMs)
    if (checkedOut.code !== 0) {
      rows[index] = { ...plan, checkout: plan.preCheckout, state: "settle-failed" }
      return { rows, failure: { plan, args, result: checkedOut } }
    }
    const observeArgs = ["rev-parse", "HEAD^{commit}"]
    const observed = await run(git, submodule, observeArgs, timeoutMs)
    const checkout = observed.stdout.trim()
    if (observed.code !== 0 || checkout !== plan.index) {
      const result =
        observed.code !== 0
          ? observed
          : {
              code: 1,
              stdout: observed.stdout,
              stderr: `checkout observation mismatch: expected ${plan.index}, observed ${checkout}`,
            }
      rows[index] = { ...plan, ...(checkout === "" ? {} : { checkout }), state: "settle-failed" }
      return { rows, failure: { plan, args: observeArgs, result } }
    }
    rows[index] = { ...plan, checkout, state: "settled" }
  }
  return { rows }
}

async function restoreSubmoduleCheckouts(
  git: GitProcess,
  root: string,
  plans: readonly PreparedCheckout[],
  currentRows: readonly SuperMergeCheckoutResult[],
  timeoutMs: number,
): Promise<Readonly<{ rows: readonly SuperMergeCheckoutResult[]; failure?: CheckoutFailure }>> {
  const rows = [...currentRows]
  let failure: CheckoutFailure | undefined
  for (let index = plans.length - 1; index >= 0; index -= 1) {
    const plan = plans[index]
    if (plan === undefined) continue
    const row = rows[index]
    if (row?.state !== "settled" && row?.state !== "settle-failed") continue
    const submodule = join(root, plan.path)
    const args = ["checkout", "--detach", "--recurse-submodules", plan.recorded]
    const restored = await run(git, submodule, args, timeoutMs)
    const observed = await run(git, submodule, ["rev-parse", "HEAD^{commit}"], timeoutMs)
    const checkout = observed.code === 0 ? observed.stdout.trim() : undefined
    if (restored.code !== 0 || checkout !== plan.recorded) {
      const result =
        restored.code !== 0
          ? restored
          : observed.code !== 0
            ? observed
            : {
                code: 1,
                stdout: observed.stdout,
                stderr: `rollback observation mismatch: expected ${plan.recorded}, observed ${checkout ?? "unreadable"}`,
              }
      rows[index] = { ...plan, ...(checkout === undefined ? {} : { checkout }), state: "restore-failed" }
      failure ??= { plan, args, result }
      continue
    }
    rows[index] = { ...plan, checkout, state: "restored" }
  }
  return { rows, ...(failure === undefined ? {} : { failure }) }
}

function formatCheckoutEvidence(rows: readonly SuperMergeCheckoutResult[]): string {
  if (rows.length === 0) return "submodule-checkouts: none"
  return rows
    .map(
      (row) =>
        `${row.path}: recorded=${row.recorded} index=${row.index} checkout=${row.checkout ?? "unreadable"} pre-checkout=${row.preCheckout} state=${row.state}`,
    )
    .join(" | ")
}

function rollbackFailureDetail(
  root: string,
  cause: string,
  checkoutFailure: CheckoutFailure | undefined,
  rollbackFailure: CheckoutFailure,
  rows: readonly SuperMergeCheckoutResult[],
): GitResultDetail {
  const path = rollbackFailure.plan.path
  const causeText =
    checkoutFailure === undefined
      ? cause
      : `${cause} failed for ${checkoutFailure.plan.path} before ${path} rollback was attempted`
  return resultDetailFromGit(
    "submodule-checkout-rollback-failed",
    "restore-submodule-checkout",
    join(root, path),
    rollbackFailure.args,
    rollbackFailure.result,
    `The root merge remains preserved after ${causeText}, but ${path} could not be restored exactly to recorded pin ${rollbackFailure.plan.recorded}.`,
    formatCheckoutEvidence(rows),
    "Do not retry the commit; preserve the root and submodules, restore every restore-failed row to its recorded pin, then prove recorded, index, and checkout pins again.",
    "the caller",
    {
      paths: rows.filter((row) => row.state === "restore-failed").map((row) => row.path),
      objectIds: [
        ...new Set(
          rows.flatMap((row) => [
            row.recorded,
            row.index,
            row.preCheckout,
            ...(row.checkout === undefined ? [] : [row.checkout]),
          ]),
        ),
      ],
    },
  )
}

/**
 * A refused preflight, and — when the refusal was a conflict — the stage records
 * behind it.
 *
 * The records are returned rather than only formatted because a conflict whose
 * every path is a gitlink is not necessarily a refusal: the caller decides
 * whether the components can be composed, and it cannot decide that from the
 * message this function writes.
 */
type ProspectiveFailure = Readonly<{
  failure: GitResultDetail
  conflict?: Readonly<{
    entries: readonly IndexEntry[]
    paths: readonly string[]
    stageEvidence: string
    /**
     * THE TREE `merge-tree --write-tree` WROTE ANYWAY. A conflicted run still
     * emits a toplevel tree on its first line, and in it every unconflicted
     * path is merged by Git's real strategy — content merges included. Only the
     * listed paths are unresolved. A caller that can resolve exactly those
     * paths therefore has the whole merge already made for it, which a
     * rebuilt-from-scratch three-way could not reproduce.
     *
     * Absent when merge-tree printed no usable tree, which is the caller's cue
     * that there is nothing to seed from.
     */
    tree?: string
  }>
}>

async function prospectiveTree(
  git: GitProcess,
  root: string,
  head: string,
  target: string,
  timeoutMs: number,
): Promise<Readonly<{ tree: string }> | ProspectiveFailure> {
  const args = ["-c", "core.commitGraph=false", "merge-tree", "--write-tree", "-z", "--no-messages", head, target]
  const result = await run(git, root, args, timeoutMs)
  const [tree, ...records] = nulRecords(result.stdout)
  if (result.code === 0 && tree !== undefined && OBJECT_ID.test(tree)) return { tree }
  const unreadable = /(?:^|\n)error: Could not read ([0-9a-f]{40,64})(?:\r?$|\s)/imu.exec(result.stderr)?.[1]
  if (unreadable !== undefined) {
    return {
      failure: resultDetailFromGit(
        "submodule-history-unreadable",
        "preflight-merge",
        root,
        args,
        result,
        `The prospective merge of ${target} into ${head} could not read submodule history object ${unreadable}; no commit was written.`,
        `git -C ${root} ${args.join(" ")}`,
        "Repair the named object or its commit graph, then rerun the same git super merge command.",
        "the caller",
        { objectIds: [head, target, unreadable] },
      ),
    }
  }
  if (result.code === 1) {
    let entries: IndexEntry[]
    try {
      entries = parseIndexEntries(
        records.join("\0"),
        (record) => new Error(`${root}: git merge-tree returned a malformed stage record ${JSON.stringify(record)}.`),
      )
      const stageZero = entries.find((entry) => entry.stage === 0)
      if (stageZero !== undefined) {
        throw new Error(
          `${root}: git merge-tree returned stage zero for conflicted path ${JSON.stringify(stageZero.path)}.`,
        )
      }
    } catch (error) {
      return {
        failure: resultDetailFromGit(
          "merge-preflight-failed",
          "preflight-merge",
          root,
          args,
          result,
          `${error instanceof Error ? error.message : String(error)} No commit was written.`,
          undefined,
          "Inspect the named merge-tree output before retrying the same git super merge command.",
          undefined,
          { objectIds: [head, target] },
        ),
      }
    }
    const paths = [...new Set(entries.map((entry) => entry.path))]
    const gitlinks = entries.filter((entry) => entry.mode === "160000")
    const stagesByPath = new Map<string, string[]>()
    for (const entry of entries) {
      const labels = stagesByPath.get(entry.path) ?? []
      const label = entry.stage === 1 ? "base" : entry.stage === 2 ? "ours" : "theirs"
      labels.push(`${label}=${entry.oid}`)
      stagesByPath.set(entry.path, labels)
    }
    const stageEvidence = [...stagesByPath]
      .map(([path, stages]) => `${JSON.stringify(path)}: ${stages.join(" ")}`)
      .join("; ")
    const location =
      paths.length === 0
        ? "; Git reported no conflicted paths"
        : ` at ${paths.map((path) => JSON.stringify(path)).join(", ")}`
    return {
      conflict: {
        entries,
        paths,
        stageEvidence,
        ...(tree !== undefined && OBJECT_ID.test(tree) ? { tree } : {}),
      },
      failure: resultDetailFromGit(
        "merge-conflict",
        "preflight-merge",
        root,
        args,
        result,
        `Merge ${target} conflicts with current HEAD ${head}${location}; the non-mutating preflight left HEAD, index, and worktree unchanged.${stageEvidence ? ` ${stageEvidence}` : ""}`,
        `git -C ${root} ${args.join(" ")}`,
        `Start a fresh branch at ${target}, reapply the intended changes from ${head}, commit, then submit or merge that fresh branch. There are no in-place conflict markers or unmerged index stages to resolve.`,
        "the caller",
        { paths, objectIds: [...new Set([head, target, ...gitlinks.map((entry) => entry.oid)])] },
      ),
    }
  }
  return {
    failure: resultDetailFromGit(
      "merge-preflight-failed",
      "preflight-merge",
      root,
      args,
      result,
      `The prospective merge of ${target} into ${head} could not be computed; no commit was written.`,
      `git -C ${root} ${args.join(" ")}`,
      "Resolve the reported Git condition, then rerun the same git super merge command.",
      "the caller",
      { objectIds: [head, target] },
    ),
  }
}

/** One gitlink this merge composed: the commit it created and the evidence that admitted it. */
type ComposedGitlink = Readonly<{ sha: string; evidence: SuperMergeCompositionResult }>

type ComposedGitlinks = Readonly<{
  tree: string
  composed: ReadonlyMap<string, ComposedGitlink>
  /**
   * EVERY gitlink path this composition stated, composed or fast-forwarded
   * pin alike. The root conflict caller only needs `composed` to settle the
   * native merge, but the wrong-store carrier must reproduce the whole head
   * side of the gitlink divergence, so it reads this map instead.
   */
  substituted: ReadonlyMap<string, string>
}>

/** The scratch index the composed pins are staged into; the repository lock makes one name enough. */
const COMPOSE_INDEX = "git-super-compose.index"

/** Git's expected-old value for a ref that must not exist yet; the retention push is create-only. */
const ABSENT_OBJECT = "0".repeat(40)

/** Carried from the root merge message so the component history names the same change. */
const CARRIED_TRAILER = /^(?:Change|Merged-By):\s*\S/u

/**
 * `merge-base --is-ancestor` as a three-valued answer: exit 0 is yes, exit 1
 * is no, and anything else (128: an object is absent) is the error text,
 * never a "no". Reading an absent object as "not an ancestor" is how a
 * fast-forward became "diverged" (25280).
 */
async function containsCommit(
  git: GitProcess,
  store: string,
  ancestor: string,
  descendant: string,
  timeoutMs: number,
): Promise<boolean | string> {
  const probe = await run(git, store, ["merge-base", "--is-ancestor", ancestor, descendant], timeoutMs)
  const command = `git -C ${store} merge-base --is-ancestor ${ancestor} ${descendant}`
  if (probe.timedOut) return `${command} timed out after ${timeoutMs}ms`
  if (probe.failure !== undefined) return `${command} could not run: ${String(probe.failure)}`
  if (probe.code === 0) return true
  if (probe.code === 1) return false
  return `${command} exited ${probe.code}: ${probe.stderr.trim() || "no stderr"}`
}

async function ensureCompositionCommit(
  git: GitProcess,
  store: string,
  remote: string,
  sha: string,
  taskBranch: string | undefined,
  timeoutMs: number,
  retainPins: boolean,
): Promise<boolean> {
  const verified = await run(git, store, ["cat-file", "-e", `${sha}^{commit}`], timeoutMs)
  if (verified.code === 0) return true

  // The change's component commit has not been fetched into this checkout yet (25011).
  // Fetch by its pin ref, direct sha, or task branch before enumerating paths.
  const pin = pinRef(sha)
  const branchRef =
    taskBranch === undefined
      ? undefined
      : taskBranch.startsWith("refs/heads/")
        ? taskBranch
        : `refs/heads/${taskBranch}`
  // A preview (retainPins false) fetches the objects and writes no ref: its caller anchors what it keeps (27510).
  const refspecs = retainPins
    ? [`+${pin}:${pin}`, `+${sha}:${pin}`, ...(branchRef === undefined ? [] : [`+${branchRef}:${pin}`])]
    : [pin, sha, ...(branchRef === undefined ? [] : [branchRef])]
  const remotes = remote === "origin" ? ["origin"] : ["origin", remote]
  for (const targetRemote of remotes) {
    for (const refspec of refspecs) {
      const fetchArgs = [
        "fetch",
        "--quiet",
        "--no-tags",
        "--no-recurse-submodules",
        "--no-write-fetch-head",
        targetRemote,
        refspec,
      ]
      const fetched = await run(git, store, fetchArgs, timeoutMs)
      if (fetched.code === 0) {
        const check = await run(git, store, ["cat-file", "-e", `${sha}^{commit}`], timeoutMs)
        if (check.code === 0) return true
      }
    }
  }
  return false
}

/**
 * Merge the components of a conflict whose every path is a gitlink.
 *
 * `undefined` means this was not that shape — a file conflicted, a stage was
 * missing, an origin was undeclared, or one side simply descends from the other
 * — and the caller's own refusal stands unchanged. Neither predicate is relaxed
 * anywhere: the two sides must share a base and must have changed disjoint
 * PATHS, and the second is measured before anything is created, so a refusal
 * leaves no object behind to explain.
 */
async function composeDivergedGitlinks(
  git: GitProcess,
  root: string,
  head: string,
  target: string,
  conflict: NonNullable<ProspectiveFailure["conflict"]>,
  message: string | undefined,
  timeoutMs: number,
  retainPins: boolean,
  knownMains: MergeMains,
  report: ((line: string) => void) | undefined,
): Promise<ComposedGitlinks | Readonly<{ failure: GitResultDetail }> | undefined> {
  const { entries, paths, stageEvidence } = conflict
  if (paths.length === 0 || entries.some((entry) => entry.mode !== "160000")) return undefined
  const staged = new Map<string, { stage: number; mode: string; oid: string }[]>()
  for (const entry of entries) {
    const rows = staged.get(entry.path) ?? []
    rows.push({ mode: entry.mode, oid: entry.oid, stage: entry.stage })
    staged.set(entry.path, rows)
  }

  const reader = { run: (request: GitProcessRequest) => git.run({ timeoutMs, ...request }) }
  let declared: Map<string, string>
  try {
    declared = new Map(
      [...(await readCommitSubmodules(reader, root, head)), ...(await readCommitSubmodules(reader, root, target))]
        .filter((entry) => entry.url !== undefined)
        .map((entry) => [entry.path, entry.url as string] as const),
    )
  } catch (error) {
    return { failure: composeUnavailable(root, paths, "read the declared submodule origins", messageOf(error)) }
  }
  const conflicts = paths.map((path) => {
    const origin = declared.get(path)
    const conflicted: SubmoduleTreeConflict = { path, stages: staged.get(path) ?? [] }
    return origin === undefined ? conflicted : { ...conflicted, origin }
  })
  return composeGitlinks(
    git,
    root,
    conflicts,
    conflict.tree,
    {
      componentMerge: (path) => `git -C ${join(root, path)} merge-tree --write-tree --name-only <main> <pin>`,
      entries,
      head,
      rootConflict: true,
      stageEvidence,
      target,
    },
    message,
    timeoutMs,
    retainPins,
    knownMains,
    report,
  )
}

/**
 * COMPOSE A WRONG-STORE GITLINK DIVERGENCE (27268).
 *
 * Native `merge-tree --write-tree` resolves a diverged gitlink by reading the
 * component commit from the ROOT repository, so with two components that each
 * moved it can look for one component's commit in the other's store and exit
 * 128 (`Could not read <oid>`). `prospectiveTree` then has no tree and no stages
 * to compose from. The whole merge is instead re-stated over a scratch CARRIER:
 * a one-parent commit whose only change from HEAD is the cleanly composed pin of
 * each diverged component. `merge-tree(carrier, target)` then sees the gitlinks
 * already settled and merges the ordinary root paths natively.
 *
 * The trigger is narrow. The 128 must name an exact EXPECTED pin of this merge,
 * or — when the root merge-tree walked a component's history through the wrong
 * module store — an INTERNAL commit that exactly ONE involved component store
 * holds and its head or target pin reaches, and then only with every pin the
 * composition uses proven present in its owning store and a component advancing
 * on BOTH sides of the base. Every diverged component must compose cleanly in
 * its own store; the real conflicting component earns its own named refusal
 * instead. A carrier that
 * disagrees with the composed tree, or a carrier merge that still conflicts,
 * refuses by evidence rather than mutating. The carrier is scratch: it is never
 * retained, published, or named by a user-visible marker.
 */
async function admitOwningStoreInternalCommit(
  git: GitProcess,
  root: string,
  diverged: readonly string[],
  headPins: ReadonlyMap<string, string>,
  targetPins: ReadonlyMap<string, string>,
  basePins: ReadonlyMap<string, string>,
  unreadable: string,
  timeoutMs: number,
): Promise<boolean> {
  const advancesBothSides = diverged.some((path) => {
    const base = basePins.get(path)
    return base !== undefined && base !== headPins.get(path) && base !== targetPins.get(path)
  })
  if (!advancesBothSides) return false
  let holder: string | undefined
  for (const path of diverged) {
    const store = join(root, path)
    const head = headPins.get(path)
    const target = targetPins.get(path)
    const base = basePins.get(path)
    if (head === undefined || target === undefined || base === undefined) return false
    for (const pin of [base, head, target]) {
      const present = await run(git, store, ["cat-file", "-e", `${pin}^{commit}`], timeoutMs)
      if (present.code !== 0 || present.failure !== undefined) return false
    }
    const held = await run(git, store, ["cat-file", "-e", `${unreadable}^{commit}`], timeoutMs)
    if (held.code !== 0 || held.failure !== undefined) {
      // 27315 (review d0d1d55f): an UNAVAILABLE ownership probe proves nothing, and the rule is that a missing or
      // unreadable ownership proof keeps the original refusal. Only a PROVEN absence may continue to the next store;
      // reading "could not tell" as "not here" would admit composition on unproven unique ownership.
      if (!ownershipAbsenceProven(held)) return false
      continue
    }
    if (holder !== undefined) return false
    holder = path
    let reachable = false
    for (const pin of [head, target]) {
      const ancestor = await run(git, store, ["merge-base", "--is-ancestor", unreadable, pin], timeoutMs)
      if (ancestor.code === 0 && ancestor.failure === undefined) {
        reachable = true
        break
      }
    }
    if (!reachable) return false
  }
  return holder !== undefined
}

/**
 * Whether a `cat-file -e` answer PROVES the object absent from this store, rather than the store being unreadable.
 *
 * Git answers a name it cannot resolve with `fatal: Not a valid object name <spec>` (exit 128), or with exit 1 and no
 * output for a bare name (measured 2026-10-04: a temporary repository, an all-zero/absent SHA and a non-hex name).
 * Anything else — a timeout, a transport failure, or a repository git cannot even open — proved nothing about
 * ownership, so an absent answer is the ONLY non-zero result 27315 lets continue past.
 *
 * A PRESENT loose object truncated to empty is NOT absence (27315 review of candidate 8b5d142): git exits 128 and still
 * ends with that same generic invalid-name fatal, but prefixes it with `error: object file ... is empty`. Matching the
 * generic line anywhere read real corruption as absence and admitted composition on an unreadable ownership proof, so
 * the fatal must be the ENTIRE output. Extra diagnostics keep the original refusal — never drop it for a near miss.
 */
const ABSENCE_FATAL = /^fatal: Not a valid object name .+\^\{(?:commit|tree|object|tag)\}$/u

function ownershipAbsenceProven(result: GitProcessResult): boolean {
  if (result.failure !== undefined) return false
  if (result.timedOut === true || result.stalled === true) return false
  if (result.backstop !== undefined || result.signal != null) return false
  if (result.code === 1) return result.stderr.trim() === ""
  if (result.code !== 128) return false
  const lines = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
  const [only] = lines
  return lines.length === 1 && only !== undefined && ABSENCE_FATAL.test(only)
}

async function composeWrongStoreGitlinks(
  git: GitProcess,
  root: string,
  head: string,
  target: string,
  failure: GitResultDetail,
  message: string | undefined,
  timeoutMs: number,
  retainPins: boolean,
  knownMains: MergeMains,
  report: ((line: string) => void) | undefined,
): Promise<ComposedGitlinks | Readonly<{ failure: GitResultDetail }> | undefined> {
  if (failure.code !== "submodule-history-unreadable") return undefined
  const unreadable = failure.objectIds?.filter((oid) => oid !== head && oid !== target).at(-1)
  if (unreadable === undefined) return undefined

  const reader = { run: (request: GitProcessRequest) => git.run({ timeoutMs, ...request }) }
  let headSubs: readonly CommitSubmodule[]
  let targetSubs: readonly CommitSubmodule[]
  let baseSubs: readonly CommitSubmodule[]
  try {
    headSubs = await readCommitSubmodules(reader, root, head)
    targetSubs = await readCommitSubmodules(reader, root, target)
    const base = await required(git, root, ["merge-base", head, target], "compose-gitlinks", timeoutMs)
    baseSubs = await readCommitSubmodules(reader, root, base)
  } catch (error) {
    return { failure: composeUnavailable(root, [], "read the diverged gitlinks", messageOf(error)) }
  }
  const headPins = new Map(headSubs.map((entry) => [entry.path, entry.target] as const))
  const targetPins = new Map(targetSubs.map((entry) => [entry.path, entry.target] as const))
  const basePins = new Map(baseSubs.map((entry) => [entry.path, entry.target] as const))
  const declared = new Map(
    [...headSubs, ...targetSubs]
      .filter((entry) => entry.url !== undefined)
      .map((entry) => [entry.path, entry.url as string] as const),
  )
  const diverged = [...headPins.keys()]
    .filter((path) => {
      const ours = headPins.get(path)
      const theirs = targetPins.get(path)
      return ours !== undefined && theirs !== undefined && ours !== theirs && basePins.get(path) !== undefined
    })
    .toSorted((left, right) => (left < right ? -1 : left > right ? 1 : 0))
  if (diverged.length === 0) return undefined
  /**
   * THE 128 MUST NAME A PIN THIS MERGE CARRIES (27268), OR THE COMPOSITION
   * MUST BE FULLY PROVEN BEFORE IT IS ADMITTED (27315).
   *
   * The pin is the ordinary shape: the composer substitutes it directly. A
   * two-sided merge can instead fail on an INTERNAL commit that only the
   * advancing component's own store holds, because the root merge-tree reads
   * that submodule's history through one module store. Admitting that shape
   * assumes nothing: a component must advance on BOTH sides of the base, every
   * pin the composition uses must exist in its owning store, and the unreadable
   * object must live in exactly ONE involved store and be reachable from that
   * component's head or target pin. Anything less keeps the original refusal.
   */
  const namesPin = diverged.some((path) => headPins.get(path) === unreadable || targetPins.get(path) === unreadable)
  if (
    !namesPin &&
    !(await admitOwningStoreInternalCommit(git, root, diverged, headPins, targetPins, basePins, unreadable, timeoutMs))
  ) {
    return undefined
  }
  const conflicts = diverged.map((path) => {
    const stages = [
      { stage: 1, mode: "160000", oid: basePins.get(path) as string },
      { stage: 2, mode: "160000", oid: headPins.get(path) as string },
      { stage: 3, mode: "160000", oid: targetPins.get(path) as string },
    ]
    const origin = declared.get(path)
    return origin === undefined ? { path, stages } : { path, origin, stages }
  })
  const composed = await composeGitlinks(
    git,
    root,
    conflicts,
    head,
    {
      componentMerge: (path) => `git -C ${join(root, path)} merge-tree --write-tree --name-only <main> <pin>`,
      entries: [],
      head,
      rootConflict: false,
      stageEvidence: diverged
        .map(
          (path) =>
            `Component ${path}: head ${headPins.get(path)} and target ${targetPins.get(path)} both move from base ${basePins.get(path)}.`,
        )
        .join(" "),
      target,
    },
    message,
    timeoutMs,
    retainPins,
    knownMains,
    report,
  )
  if (composed === undefined) return undefined
  if ("failure" in composed) return composed
  let carrier: GitlinkCarrier
  try {
    carrier = await composeGitlinkCarrier({
      base: head,
      git,
      lock: "held",
      message: "git-super: scratch carrier for a wrong-store gitlink merge",
      pins: [...composed.substituted].map(([path, commit]) => ({ commit, path })),
      repo: root,
    })
  } catch (error) {
    return { failure: composeUnavailable(root, diverged, "build the wrong-store carrier", messageOf(error)) }
  }
  // The carrier must state exactly the tree the composition proved; a disagreement is evidence, not a retry.
  if (carrier.tree !== composed.tree) {
    return {
      failure: composeUnavailable(
        root,
        diverged,
        "verify the wrong-store carrier against the composed tree",
        `carrier tree ${carrier.tree} disagrees with the composed tree ${composed.tree}`,
      ),
    }
  }
  const merged = await prospectiveTree(git, root, carrier.commit, target, timeoutMs)
  if ("failure" in merged) {
    // The scratch carrier is an implementation detail. Nothing the caller can see may name it, so the refusal is
    // rebuilt from the REAL head and target and the ordinary conflict the composed tree revealed.
    const conflict = merged.conflict
    if (conflict === undefined) {
      return {
        failure: composeUnavailable(
          root,
          diverged,
          "verify the composed gitlinks against the merge target",
          "the composed-gitlink preflight could not be computed",
        ),
      }
    }
    const located =
      conflict.paths.length === 0 ? "" : ` at ${conflict.paths.map((path) => JSON.stringify(path)).join(", ")}`
    return {
      failure: obviousDetail(
        "gitlink-compose-conflict",
        `Merge ${target} conflicts with current HEAD ${head}${located}; composing the diverged gitlinks does not settle the conflict, and the non-mutating preflight left HEAD, index, and worktree unchanged. ${conflict.stageEvidence}`,
        `git -C ${root} status --short`,
        `Adjust the conflicting changes${located} on your current branch to be compatible with the incoming changes, commit the result, then rerun the same git super merge command.`,
        "the caller",
        {
          objectIds: [...new Set([head, target, ...conflict.entries.map((entry) => entry.oid)])],
          paths: conflict.paths,
          phase: "preflight-merge",
        },
      ),
    }
  }
  return { composed: composed.composed, substituted: composed.substituted, tree: merged.tree }
}

/**
 * Merge a one-sided fork: a ROOT-level gitlink this merge changes to a component commit that neither contains
 * nor is contained by the fetched component main (25389).
 *
 * The root merge is clean here, because only one side moved the gitlink, so there is no root conflict to
 * compose from. It is the common single-component shape: the branch's component work started from an older
 * component main, and the component main has moved since. Its three stages are the component's own: 1 is
 * `merge-base(main, pin)` in the component store, 2 is the fetched main and 3 is the pin. The root base's pin is
 * main itself in this shape, so it would make the current side empty. Every fork goes into ONE composition,
 * written onto the tree the plan was computed on.
 *
 * `undefined` means no root-level fork was changed by this merge. A nested fork is not composed (the queue settles
 * root-level gitlinks only) and keeps the caller's refusal. A pin that is an ancestor of main never reaches this,
 * because the planner raises it.
 */
async function composeForkedGitlinks(
  git: GitProcess,
  root: string,
  head: string,
  target: string,
  tree: string,
  planned: GitlinkPlans,
  message: string | undefined,
  timeoutMs: number,
  retainPins: boolean,
): Promise<ComposedGitlinks | Readonly<{ failure: GitResultDetail }> | undefined> {
  const reader = { run: (request: GitProcessRequest) => git.run({ timeoutMs, ...request }) }
  const candidates = planned.settlements.filter((plan) => plan.state === "left-off-main" && plan.changedByMerge)
  if (candidates.length === 0) return undefined
  let declared: Map<string, string | undefined>
  try {
    declared = new Map((await readCommitSubmodules(reader, root, tree)).map((entry) => [entry.path, entry.url]))
  } catch (error) {
    const paths = candidates.map((plan) => plan.path)
    return { failure: composeUnavailable(root, paths, "read the merged tree's submodules", messageOf(error)) }
  }
  const forks = candidates.filter((plan) => declared.has(plan.path))
  if (forks.length === 0) return undefined

  const conflicts: SubmoduleTreeConflict[] = []
  const described: string[] = []
  const merges = new Map<string, string>()
  for (const fork of forks) {
    const store = planned.stores.get(fork.path) ?? join(root, fork.path)
    const baseArgs = ["merge-base", fork.mainPin, fork.recordedPin]
    const base = await run(git, store, baseArgs, timeoutMs)
    const componentMerge = `git -C ${store} merge-tree --write-tree ${fork.mainPin} ${fork.recordedPin}`
    if (base.code === 1) {
      return {
        failure: obviousDetail(
          "gitlink-off-main",
          `Merge ${target} would change ${fork.path} to ${fork.recordedPin}, which shares no history with fetched submodule main ${fork.mainPin}, so the component cannot be merged.`,
          `git -C ${store} merge-base ${fork.mainPin} ${fork.recordedPin}`,
          `Rebuild ${fork.path}'s change on its configured submodule branch, then rerun the same git super merge command.`,
          "the submodule writer",
          { paths: [fork.path], objectIds: [fork.recordedPin, fork.mainPin] },
        ),
      }
    }
    if (base.code !== 0) {
      return {
        failure: composeUnavailable(
          root,
          [fork.path],
          `find the merge base of ${fork.mainPin} and ${fork.recordedPin}`,
          gitFailureText(store, baseArgs, base),
        ),
      }
    }
    const baseSha = base.stdout.trim()
    const origin = declared.get(fork.path)
    const stages = [
      { stage: 1, mode: "160000", oid: baseSha },
      { stage: 2, mode: "160000", oid: fork.mainPin },
      { stage: 3, mode: "160000", oid: fork.recordedPin },
    ]
    conflicts.push(origin === undefined ? { path: fork.path, stages } : { path: fork.path, origin, stages })
    merges.set(fork.path, componentMerge)
    described.push(
      `Component ${fork.path}: pin ${fork.recordedPin} forks from submodule main ${fork.mainPin} at ${baseSha} (${componentMerge}).`,
    )
  }
  return composeGitlinks(
    git,
    root,
    conflicts,
    tree,
    {
      componentMerge: (path) => merges.get(path) ?? `git -C ${join(root, path)} merge-tree --write-tree <main> <pin>`,
      entries: [],
      head,
      rootConflict: false,
      stageEvidence: described.join(" "),
      target,
    },
    message,
    timeoutMs,
    retainPins,
  )
}

/** What a composition's refusals name: the root conflict it came from, or the component merges of a one-sided fork. */
type CompositionEvidence = Readonly<{
  /** The command a content refusal names for the component merge at `path`. */
  componentMerge: (path: string) => string
  entries: readonly IndexEntry[]
  head: string
  /** False for a one-sided fork: the root merge was clean, so no refusal may say it conflicted. */
  rootConflict: boolean
  stageEvidence: string
  target: string
}>

/**
 * A two-sided conflict takes stage 2 from HEAD and stage 3 from target. In the queue direction HEAD is main and target
 * is the task branch; in a catch-up merge on a task branch HEAD is the task branch and target is main (30431). Always
 * put the side that carries the component's main on its first-parent chain first, so the composition commit's first
 * parent is component main in both directions.
 */
async function orientCompositionResolution(
  git: GitProcess,
  root: string,
  head: string,
  target: string,
  store: string,
  resolution: SubmoduleCommitResolution,
  timeoutMs: number,
  knownMains: MergeMains,
  report: ((line: string) => void) | undefined,
): Promise<Readonly<{ resolution: SubmoduleCommitResolution }> | Readonly<{ failure: GitResultDetail }>> {
  const operation = `orient ${resolution.path} (${resolution.currentSha} and ${resolution.incomingSha}) from base ${resolution.baseSha}`
  const currentContainsBase = await containsCommit(git, store, resolution.baseSha, resolution.currentSha, timeoutMs)
  const incomingContainsBase =
    currentContainsBase === true
      ? await containsCommit(git, store, resolution.baseSha, resolution.incomingSha, timeoutMs)
      : false
  if (typeof currentContainsBase === "string" || typeof incomingContainsBase === "string") {
    const detail = typeof currentContainsBase === "string" ? currentContainsBase : incomingContainsBase
    return {
      failure: composeUnavailable(root, [resolution.path], operation, String(detail)),
    }
  }
  if (!currentContainsBase || !incomingContainsBase) {
    return { resolution }
  }
  const reader = { run: (request: GitProcessRequest) => git.run({ timeoutMs, ...request }) }
  let main = knownMains.known.get(resolution.path)
  let currentSpine: string
  let incomingSpine: string
  try {
    const rootRemote = await rootPushIdentity(git, root)
    if (!sameHostedOwner(rootRemote, resolution.origin)) return { resolution }
    if (main === undefined) {
      const entry = (await readCommitSubmodules(reader, root, head)).find((item) => item.path === resolution.path) ??
        (await readCommitSubmodules(reader, root, target)).find((item) => item.path === resolution.path) ?? {
          name: resolution.path,
          path: resolution.path,
          target: resolution.currentSha,
          url: resolution.origin,
        }
      const selected = { ...entry, target: resolution.currentSha, url: resolution.origin }
      if (knownMains.predecessor === undefined) {
        main = await fetchSubmoduleMain(git, root, store, selected, timeoutMs, false, undefined, report)
      } else {
        main = await frozenPredecessorMain(git, root, store, selected, resolution.path, knownMains.predecessor)
        if (main === undefined) throw missingPredecessorMain(knownMains.predecessor.head, resolution.path)
      }
      knownMains.known.set(resolution.path, main)
    }
    currentSpine = await required(
      git,
      store,
      ["rev-list", "--first-parent", resolution.currentSha],
      "compose-gitlinks",
      timeoutMs,
    )
    incomingSpine = await required(
      git,
      store,
      ["rev-list", "--first-parent", resolution.incomingSha],
      "compose-gitlinks",
      timeoutMs,
    )
  } catch (error) {
    const detail = (error as { resultDetail?: GitResultDetail }).resultDetail
    if (detail?.code === "merge-train-predecessor-mismatch" || detail?.code === "replay-input-missing") {
      return { failure: detail }
    }
    return { failure: composeUnavailable(root, [resolution.path], operation, messageOf(error)) }
  }
  const currentHasMain = currentSpine.split(/\r?\n/u).includes(main.oid)
  const incomingHasMain = incomingSpine.split(/\r?\n/u).includes(main.oid)
  if (!currentHasMain && incomingHasMain) {
    return {
      resolution: {
        ...resolution,
        currentSha: resolution.incomingSha,
        incomingSha: resolution.currentSha,
      },
    }
  }
  return { resolution }
}

/**
 * Compose every diverged gitlink in `conflicts` into one tree: create each component merge commit, state it onto
 * `onto`, and retain it at the component remote (24951, 25389). The two-sided caller passes the root conflict's
 * stages and the tree merge-tree wrote; the one-sided caller passes component-level stages and the tree its plan
 * was computed on.
 *
 * `undefined` means the conflicts are not a shape this composes, and the caller's own refusal stands.
 */
async function composeGitlinks(
  git: GitProcess,
  root: string,
  conflicts: readonly SubmoduleTreeConflict[],
  onto: string | undefined,
  evidence: CompositionEvidence,
  message: string | undefined,
  timeoutMs: number,
  retainPins: boolean,
  knownMains?: MergeMains,
  report?: (line: string) => void,
): Promise<ComposedGitlinks | Readonly<{ failure: GitResultDetail }> | undefined> {
  const { entries, head, rootConflict, stageEvidence, target } = evidence
  const paths = conflicts.map((conflict) => conflict.path)
  const reader = { run: (request: GitProcessRequest) => git.run({ timeoutMs, ...request }) }
  const plan = planSubmoduleComposition(conflicts)
  if (plan.status === "refused") return undefined
  if (!plan.resolutions.some((resolution) => resolution.kind === "compose")) return undefined

  const storeByOrigin = new Map<string, string>()
  for (const conflict of conflicts) {
    if (conflict.origin !== undefined) storeByOrigin.set(conflict.origin, join(root, conflict.path))
  }
  let options: SubmoduleCompositionExecutionOptions
  try {
    options = {
      commit: {
        author: await commitIdentity(git, root, timeoutMs),
        message: (resolution) => compositionMessage(resolution, message),
      },
      inject: { git: reader, storeForOrigin: (origin) => storeByOrigin.get(origin) ?? "" },
      timeoutMs,
    }
  } catch (error) {
    return { failure: composeUnavailable(root, paths, "read this repository's committer identity", messageOf(error)) }
  }

  const taskBranch = /Change:\s*([^@\s]+)/u.exec(message ?? "")?.[1]
  for (const resolution of plan.resolutions) {
    if (resolution.kind !== "compose") continue
    const store = storeByOrigin.get(resolution.origin) ?? join(root, resolution.path)
    const hasCommit = await ensureCompositionCommit(
      git,
      store,
      resolution.origin,
      resolution.incomingSha,
      taskBranch,
      timeoutMs,
      retainPins,
    )
    if (!hasCommit) {
      return {
        failure: componentUnfetched({
          entries,
          evidence: `git -C ${store} fetch origin refs/git-super/pins/${resolution.incomingSha}`,
          head,
          path: resolution.path,
          sha: resolution.incomingSha,
          stageEvidence,
          target,
        }),
      }
    }
  }

  /**
   * SETTLE FAST-FORWARDS NOW THAT EVERY INCOMING COMMIT IS PRESENT (25280).
   * The planner sees only the three stages, and Git hands over a three-stage
   * gitlink conflict whenever the store lacks one side, even when that side
   * simply descends from the other. Composing such a pair builds a merge
   * commit where a fast-forward is the answer; while the path gate stood (it
   * went in 24977), it also read the older side's own changes as an overlap:
   * queue run q-20260923T145509635Z-1de06624 sent two ag fast-forwards back as
   * "diverged; files overlap" this way. So incoming is
   * a pin when base <= current <= incoming, which is Git's own fast-forward
   * rule. A pair that fails either step stays a composition, and the
   * composition names the rewind it cannot build on. Git already resolves
   * "current contains incoming" before this runs, so there is no second pin.
   */
  const settledResolutions: SubmoduleResolution[] = []
  for (const resolution of plan.resolutions) {
    if (resolution.kind !== "compose") {
      settledResolutions.push(resolution)
      continue
    }
    const store = storeByOrigin.get(resolution.origin) ?? join(root, resolution.path)
    const incomingContainsCurrent = await containsCommit(
      git,
      store,
      resolution.currentSha,
      resolution.incomingSha,
      timeoutMs,
    )
    const currentContainsBase =
      incomingContainsCurrent === true
        ? await containsCommit(git, store, resolution.baseSha, resolution.currentSha, timeoutMs)
        : false
    if (typeof incomingContainsCurrent === "string" || typeof currentContainsBase === "string") {
      const detail = typeof incomingContainsCurrent === "string" ? incomingContainsCurrent : currentContainsBase
      return {
        failure: composeUnavailable(
          root,
          [resolution.path],
          `decide whether ${resolution.incomingSha} fast-forwards ${resolution.currentSha} from base ${resolution.baseSha}`,
          String(detail),
        ),
      }
    }
    if (incomingContainsCurrent && currentContainsBase) {
      settledResolutions.push({ kind: "pin", path: resolution.path, sha: resolution.incomingSha })
    } else if (knownMains !== undefined) {
      const oriented = await orientCompositionResolution(
        git,
        root,
        head,
        target,
        store,
        resolution,
        timeoutMs,
        knownMains,
        report,
      )
      if ("failure" in oriented) return oriented
      settledResolutions.push(oriented.resolution)
    } else {
      settledResolutions.push(resolution)
    }
  }
  const settled = { ...plan, resolutions: settledResolutions }

  /**
   * NO PATH GATE (24977, @cto e8368e85 constraint 5): "clean" is merge-tree's
   * own answer below, not file disjointness. Both sides' changed files are still
   * counted, because the composition's evidence reports them.
   */
  let overlaps: readonly SubmoduleCompositionOverlap[]
  try {
    overlaps = await findSubmoduleCompositionOverlaps(settled, options)
  } catch (error) {
    return { failure: composeUnavailable(root, paths, "enumerate what each side changed", messageOf(error)) }
  }

  const executed = await composeSubmoduleCommits(settled, options)
  if (executed.status === "refused") {
    const { detail, kind, operation, path } = executed.failure
    if (kind === "unavailable") return { failure: composeUnavailable(root, [path], operation, detail) }
    const targeted = settled.resolutions.find((resolution) => resolution.path === path)
    return {
      failure: composeRefused({
        entries,
        evidence: evidence.componentMerge(path),
        head,
        ours: targeted !== undefined && targeted.kind === "compose" ? targeted.currentSha : undefined,
        paths,
        rootConflict,
        reasons: [
          `gitlink ${path}: diverged; ${kind === "conflict" ? detail : `Git could not ${operation}: ${detail}`}`,
        ],
        stageEvidence,
        target,
        theirs: targeted !== undefined && targeted.kind === "compose" ? targeted.incomingSha : undefined,
      }),
    }
  }

  const composed = new Map<string, ComposedGitlink>()
  const substituted = new Map<string, string>()
  const measured = new Map(overlaps.map((overlap) => [overlap.path, overlap.counts]))
  for (const resolution of executed.resolutions) {
    substituted.set(resolution.path, resolution.sha)
    if (resolution.kind !== "compose") continue
    const counts = measured.get(resolution.path)
    if (counts === undefined) throw new Error(`git-super: composed '${resolution.path}' without measuring its sides`)
    composed.set(resolution.path, {
      evidence: {
        base: resolution.baseSha,
        files: { parent: counts.current, pin: counts.incoming },
        parent: resolution.currentSha,
        pin: resolution.incomingSha,
      },
      sha: resolution.sha,
    })
  }

  /**
   * THE MERGE IS NOT REBUILT; ONLY THE GITLINKS ARE STATED.
   *
   * `merge-tree --write-tree` already wrote the whole merge, and a conflicted
   * run still emits it: every path but the conflicted ones is merged by Git's
   * real strategy, content merges included. Since this runs only when EVERY
   * conflicted path is a gitlink this merge composed, seeding the scratch index
   * from that tree and stating the composed sha at each gitlink finishes it.
   *
   * Asking `merge-tree` a SECOND time over a substituted head side would not be
   * guaranteed clean — the path still carries three distinct gitlink shas, and
   * Git's submodule resolution needs the component's objects reachable from the
   * ROOT repository. Rebuilding with a three-way `read-tree` instead would be
   * clean but WEAKER: it is a trivial merge, so two sides that edited the same
   * file in different hunks would come back conflicted although Git had already
   * merged them here.
   */
  if (onto === undefined) return undefined
  const resolvedTree = await resolveComposedTree(git, root, onto, substituted, timeoutMs)
  if ("failure" in resolvedTree) return resolvedTree
  if (resolvedTree.tree === undefined) return undefined

  for (const [path, sha] of substituted) {
    if (!composed.has(path)) continue
    // A preview keeps the composed child in its own custody and publishes nothing (27510).
    if (!retainPins) continue
    /**
     * RETAINED ONLY ONCE THE TREE IS CLEAN, AND BEFORE THE ROOT MERGE RECORDS
     * IT (D1 b). The root commit must never name an object the component remote
     * cannot supply; a round that later fails leaves the ref exactly as any
     * other retained pin, for the existing prune. Nothing here advances the
     * component's own branch — that publication is the consumer's, after the
     * merge lands.
     */
    const store = join(root, path)
    const ref = pinRef(sha)
    if (knownMains?.published !== undefined) {
      // A CATCH-UP KEEPS THE COMPOSED CHILD IN ITS OWN STORE (42806). The root commit is a task branch's, and
      // reaches no remote until the branch is published, which publishes this child as it does every component
      // commit the task authored. The merge itself never pushes: a seat reaches no component remote.
      const anchorArgs = ["update-ref", ref, sha]
      const anchored = await run(git, store, anchorArgs, timeoutMs)
      if (anchored.code !== 0) {
        return {
          failure: composeUnavailable(
            root,
            [path],
            `retain ${sha} at ${ref}`,
            gitFailureText(store, anchorArgs, anchored),
          ),
        }
      }
      continue
    }
    const args = ["push", "--quiet", `--force-with-lease=${ref}:${ABSENT_OBJECT}`, "origin", `${sha}:${ref}`]
    const pushTimeoutMs = Math.max(timeoutMs, PIN_PUSH_TIMEOUT_MS)
    const pushed = await run(git, store, args, pushTimeoutMs)
    if (pushed.code !== 0) {
      return {
        failure: composeUnavailable(
          root,
          [path],
          `retain ${sha} at ${ref}`,
          gitFailureText(store, args, pushed, pushTimeoutMs),
        ),
      }
    }
  }
  return { composed, substituted, tree: resolvedTree.tree }
}

/**
 * The merge Git already wrote, with every composed gitlink stated as a
 * stage-zero entry.
 *
 * `tree: undefined` means an entry stayed unmerged after the substitution — a
 * content conflict the composition cannot settle — and the caller's own refusal
 * stands. A plain `read-tree` writes no stages, so that check can only fire on
 * something genuinely unexpected; it is kept as the guard that says so rather
 * than as a condition anyone expects to see. `GIT_INDEX_FILE` is passed per
 * command and never exported, because it bleeds into anything that inherits it;
 * the scratch file is removed either way.
 */
async function resolveComposedTree(
  git: GitProcess,
  root: string,
  merged: string,
  pins: ReadonlyMap<string, string>,
  timeoutMs: number,
  descriptor?: Pick<IndexEntry, "path" | "mode" | "oid">,
): Promise<Readonly<{ tree: string | undefined }> | Readonly<{ failure: GitResultDetail }>> {
  const commonDir = await required(git, root, ["rev-parse", "--git-common-dir"], "compose-gitlinks", timeoutMs)
  const indexFile = join(isAbsolute(commonDir) ? commonDir : resolve(root, commonDir), COMPOSE_INDEX)
  const env = { GIT_INDEX_FILE: indexFile }
  const paths = [...pins.keys(), ...(descriptor === undefined ? [] : [descriptor.path])]
  try {
    const staging = [
      ["read-tree", merged],
      ...[...pins].map(([path, sha]) => ["update-index", "--cacheinfo", `160000,${sha},${path}`]),
      ...(descriptor === undefined
        ? []
        : [["update-index", "--cacheinfo", `${descriptor.mode},${descriptor.oid},${descriptor.path}`]]),
    ]
    for (const args of staging) {
      const result = await git.run({ args, env, repo: root, timeoutMs })
      if (result.code !== 0) {
        return {
          failure: composeUnavailable(root, paths, "stage the composed pins", gitFailureText(root, args, result)),
        }
      }
    }
    const unmergedArgs = ["ls-files", "-u", "-z"]
    const unmerged = await git.run({ args: unmergedArgs, env, repo: root, timeoutMs })
    if (unmerged.code !== 0) {
      return {
        failure: composeUnavailable(
          root,
          paths,
          "read the composed index",
          gitFailureText(root, unmergedArgs, unmerged),
        ),
      }
    }
    // A path still unmerged is content neither side's gitlink can explain, and
    // the caller's existing conflict refusal is the right one for it.
    if (nulRecords(unmerged.stdout).length > 0) return { tree: undefined }
    const writeArgs = ["write-tree"]
    const written = await git.run({ args: writeArgs, env, repo: root, timeoutMs })
    const tree = written.stdout.trim()
    if (written.code !== 0 || !OBJECT_ID.test(tree)) {
      return {
        failure: composeUnavailable(root, paths, "write the composed tree", gitFailureText(root, writeArgs, written)),
      }
    }
    return { tree }
  } finally {
    await rm(indexFile, { force: true })
  }
}

/** A native merge left conflicted: settled by this merge's own compositions, or not this merge's to settle. */
type ComposedApplication = "settled" | "unsettled" | Readonly<{ detail: GitResultDetail }>

async function applyComposedResolutions(
  git: GitProcess,
  root: string,
  composed: ReadonlyMap<string, ComposedGitlink>,
  timeoutMs: number,
): Promise<ComposedApplication> {
  if (composed.size === 0) return "unsettled"
  const unmerged = await unmergedPaths(git, root, timeoutMs)
  if (unmerged === undefined || unmerged.length === 0) return "unsettled"
  if (unmerged.some((path) => !composed.has(path))) return "unsettled"
  for (const path of unmerged) {
    const sha = composed.get(path)?.sha
    if (sha === undefined) return "unsettled"
    const args = ["update-index", "--cacheinfo", `160000,${sha},${path}`]
    const written = await run(git, root, args, timeoutMs)
    if (written.code !== 0) {
      return {
        detail: resultDetailFromGit(
          "gitlink-compose-unsettled",
          "settle-composed-gitlink",
          root,
          args,
          written,
          `The merge composed ${path} at ${sha}, but that composition could not be staged over the conflicted gitlink.`,
          `git -C ${root} status --short`,
          "Inspect and preserve the uncommitted merge before deciding whether a retry is safe.",
          "the caller",
          { objectIds: [sha], paths: [path] },
        ),
      }
    }
  }
  const remaining = await unmergedPaths(git, root, timeoutMs)
  return remaining === undefined || remaining.length > 0 ? "unsettled" : "settled"
}

/** Every path the index holds at a conflicted stage; `undefined` when the index could not be read. */
async function unmergedPaths(git: GitProcess, root: string, timeoutMs: number): Promise<string[] | undefined> {
  const result = await run(git, root, ["ls-files", "-u", "-z"], timeoutMs)
  if (result.code !== 0) return undefined
  const paths = nulRecords(result.stdout).flatMap((record) => {
    const tab = record.indexOf("\t")
    return tab === -1 ? [] : [record.slice(tab + 1)]
  })
  return [...new Set(paths)]
}

/** Who authors a composition: the identity this repository would put on any commit it wrote. */
async function commitIdentity(
  git: GitProcess,
  root: string,
  timeoutMs: number,
): Promise<Readonly<{ name: string; email: string }>> {
  const ident = await required(git, root, ["var", "GIT_COMMITTER_IDENT"], "compose-gitlinks", timeoutMs)
  const parsed = /^(?<name>.*) <(?<email>[^>]*)> \d+ [+-]\d{4}$/u.exec(ident)
  const name = parsed?.groups?.name ?? ""
  const email = parsed?.groups?.email ?? ""
  if (name === "" || email === "") {
    throw new Error(`no committer identity to author a composition with: ${JSON.stringify(ident)}`)
  }
  return { email, name }
}

/**
 * The composition's own message: what it merged, and the trailers the root
 * merge message already carries, so the component history and the root name the
 * same change. Nothing workflow-specific is invented here — a caller that
 * supplies no such trailers gets a subject and nothing else.
 */
function compositionMessage(resolution: SubmoduleCommitResolution, message: string | undefined): string {
  const carried = (message ?? "").split(/\r?\n/u).filter((line) => CARRIED_TRAILER.test(line))
  return [
    `Merge ${resolution.path} ${resolution.incomingSha.slice(0, 12)} into submodule main ${resolution.currentSha.slice(0, 12)}`,
    "",
    ...carried,
  ]
    .join("\n")
    .trimEnd()
}

/** The diverged component could not be merged, and the submitter is the one who can cure it. */
function composeRefused(
  refusal: Readonly<{
    entries: readonly IndexEntry[]
    evidence: string
    head: string
    ours: string | undefined
    paths: readonly string[]
    reasons: readonly string[]
    rootConflict: boolean
    stageEvidence: string
    target: string
    theirs: string | undefined
  }>,
): GitResultDetail {
  const { entries, evidence, head, ours, paths, reasons, rootConflict, stageEvidence, target, theirs } = refusal
  const located = paths.map((path) => JSON.stringify(path)).join(", ")
  const claim = rootConflict
    ? `conflicts with current HEAD ${head} at ${located}`
    : `moves ${located} to a pin off its submodule main`
  const onto = ours ?? "current submodule main"
  // Each refusal names the cure the submitter can execute, and nothing else
  // (38894, @cto 2026-11-27). A rewound base cannot be merged onto at all; a pin
  // that only forked below the base fails on its own conflicting paths. The
  // advice used to promise "a diverged submodule is merged here unless its own
  // merge conflicts" in both cases, which the code never did.
  const advice = reasons.some((reason) => reason.includes("rewound:"))
    ? `Submodule main was rewound away from the recorded base, so this pin cannot be merged onto it; re-cut onto ${onto} and submit again.`
    : // 28360: a conflicted pin still needs ITS OWN re-cut, and the remedy names
      // the merge that produces it rather than only the pin it must land on.
      `Re-cut onto ${onto}: start a new branch from ${onto} in the ${located} submodule, merge ${theirs ?? "the change's pinned commit"} into it so ${onto} stays the first parent (git -C <submodule> switch -c <branch> ${onto} && git -C <submodule> merge --no-ff ${theirs ?? "<pin>"}), re-record the gitlink, and submit again.`
  return obviousDetail(
    "gitlink-compose-refused",
    `Merge ${target} ${claim}, and the diverged submodule could not be merged: ${reasons.join("; ")}; no commit was written.${stageEvidence ? ` ${stageEvidence}` : ""}`,
    evidence,
    advice,
    "the caller",
    {
      objectIds: [...new Set([head, target, ...entries.map((entry) => entry.oid)])],
      paths,
      phase: "preflight-merge",
    },
  )
}

/**
 * The change's component commit (THEIRS) could not be fetched, so nothing about
 * the two sides is known: not "diverged", which is a claim about history this
 * merge never read (25280). The code stays gitlink-compose-refused and the
 * message keeps "could not be fetched", which is how yrd routes it back with
 * its publish-and-resubmit remedy.
 */
function componentUnfetched(
  refusal: Readonly<{
    entries: readonly IndexEntry[]
    evidence: string
    head: string
    path: string
    sha: string
    stageEvidence: string
    target: string
  }>,
): GitResultDetail {
  const { entries, evidence, head, path, sha, stageEvidence, target } = refusal
  return obviousDetail(
    "gitlink-compose-refused",
    `Merge ${target} moves ${JSON.stringify(path)} to component commit ${sha} (theirs), which could not be fetched ` +
      `from the submodule's remote as refs/git-super/pins/${sha}, by its sha, or from the task branch; ` +
      `no commit was written.${stageEvidence ? ` ${stageEvidence}` : ""}`,
    evidence,
    "Publish the component commit (yrd submit pushes it as refs/git-super/pins/<sha>), or repair the fetch the evidence names, then submit again.",
    "the caller",
    {
      objectIds: [...new Set([head, target, sha, ...entries.map((entry) => entry.oid)])],
      paths: [path],
      phase: "preflight-merge",
    },
  )
}

/** The merge could not JUDGE the diverged component, which is never the submitter's fault. */
function composeUnavailable(
  root: string,
  paths: readonly string[],
  operation: string,
  detail: string,
): GitResultDetail {
  const located = paths.map((path) => JSON.stringify(path)).join(", ")
  return obviousDetail(
    "gitlink-compose-unavailable",
    `The diverged submodule at ${located} could not be merged because this checkout could not ${operation}: ${detail}; no commit was written.`,
    `git -C ${root} status --short`,
    "Repair the named condition in this checkout, then rerun the same git super merge command.",
    "the merge operator",
    { paths, phase: "compose-gitlinks" },
  )
}

function gitFailureText(
  repository: string,
  args: readonly string[],
  result: GitProcessResult,
  timeoutMs?: number,
): string {
  // A child this merge's own bound stopped is a timeout, never a foreign signal (#39580).
  if (result.timedOut === true) {
    const bound = timeoutMs === undefined ? "its per-call bound" : `${String(timeoutMs)} ms`
    return `git ${args.join(" ")} did not finish within ${bound} in ${repository}, so git-super stopped it (exit ${String(result.code)})`
  }
  return `git ${args.join(" ")} failed in ${repository} (exit ${String(result.code)})${result.stderr ? `: ${result.stderr}` : ""}`
}

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause)
}

async function planGitlinks(
  git: GitProcess,
  root: string,
  head: string,
  tree: string,
  timeoutMs: number,
  noFetch: boolean | undefined,
  unboundedLocalMain: boolean | undefined,
  report: ((line: string) => void) | undefined,
  excludedSubmodules: readonly string[],
  mainRefreshMaxAgeMs: number,
  retainPins: boolean,
  knownMains?: MergeMains,
): Promise<GitlinkPlans> {
  const plans: GitlinkPlan[] = []
  const descents: SuperMergeDescentResult[] = []
  const unboundedLocalMains: SuperMergeUnboundedLocalMain[] = []
  const reusedMains: SuperMergeReusedMain[] = []
  const checkouts = new Map<string, GitlinkCheckoutPlan>()
  const stores = new Map<string, string>()
  const mains = new Map<string, SubmoduleMain>()
  const visiting = new Set<string>()
  const completed = new Set<string>()

  const rootMerged = await readCommitSubmodules(git, root, tree)
  if (rootMerged.length === 0) {
    return {
      added: [],
      settlements: plans,
      checkouts: [],
      stores,
      descents: [],
      mains,
      unboundedLocalMains,
      reusedMains,
    }
  }
  const rootRemote = await rootPushIdentity(git, root)
  const rootBefore = new Map((await readCommitSubmodules(git, root, head)).map((entry) => [entry.path, entry.target]))
  const added = new Set(
    rootMerged
      .filter((entry) => !rootBefore.has(entry.path) && !isSubmoduleExcluded(entry.path, excludedSubmodules))
      .map((entry) => entry.path),
  )
  if (added.size > 0) {
    const prepared = await prepareSubmoduleTreeUnderLock({ repo: root, commit: tree, remote: rootRemote, git }, added)
    if (prepared.state === "failed" || prepared.state === "unknown") {
      const message = prepared.detail?.message ?? `Cannot prepare submodules added by tree ${tree} in ${root}`
      throw Object.assign(new Error(message), { resultDetail: prepared.detail })
    }
    for (const submodule of prepared.submodules) {
      await ensureCommitObject({
        repository: submodule.gitdir,
        remote: submodule.url,
        commit: submodule.gitlink,
        timeoutMs,
        git,
        anchor: retainPins,
      })
      stores.set(submodule.path, submodule.gitdir)
    }
  }

  /**
   * REFUSE A NESTED PIN THAT MOVES BACKWARDS relative to what its parent's main
   * already records for it (@cto 2026-09-11, 24454 row 4).
   *
   * At depth 0 this cannot happen: a root gitlink behind its main is RAISED to
   * main, so the recorded pin is main itself. At depth 1 and below nothing
   * raises, and a stale nested checkout committed by accident is exactly how a
   * pin goes backwards. The invariant is about the parent COMMIT being
   * published, not about which rung the pin landed on, so this runs for every
   * nested entry of a published parent rather than only the Behind ones -- it
   * can refuse nothing that should pass, because equal passes and any
   * descendant passes.
   *
   * DIVERGED IS CHECKED FIRST AND WINS. A pin that is both off its own main and
   * lowered gets the Diverged refusal, because re-recording the gitlink cannot
   * cure a commit that is off its own main and the lowering remedy would send
   * the author to the wrong fix.
   */
  const refuseNestedLowering = async (
    submodule: string,
    path: string,
    entry: CommitSubmodule,
    parentPath: string,
    parentMainPins: ReadonlyMap<string, string>,
  ): Promise<void> => {
    const onParentMain = parentMainPins.get(entry.path)
    if (onParentMain === undefined || onParentMain === entry.target) return
    if (entry.url !== undefined) {
      // Best effort, and for the same reason as the candidate-pin fetch above:
      // a pin this repository cannot read is the SUBMITTER's problem, reported
      // by the command below, never an exception that stops the queue.
      try {
        await ensureCommitObject({
          repository: submodule,
          remote: entry.url,
          commit: onParentMain,
          timeoutMs,
          git,
          anchor: retainPins,
        })
      } catch {
        // silent-fallback-allow: the next three lines re-ask the same question
        // against the same store and answer it LOUDLY either way — an
        // unexpected code throws `operationError`, and a lowered pin throws
        // with `nested-pin-lowered`, its own cure, and the submodule writer
        // named as owner. The fetch only makes a publishable pin readable; a
        // pin that is not publishable stays exactly as unreadable as it was,
        // and is reported by the check that has always reported it.
      }
    }
    const args = ["merge-base", "--is-ancestor", onParentMain, entry.target]
    const descends = await run(git, submodule, args, timeoutMs)
    if (descends.code === 0) return
    if (descends.code !== 1) throw operationError(submodule, "prove-nested-pin-not-lowered", args, descends)
    const subject =
      `Merge would publish ${parentPath}, recording ${path}@${entry.target}, which does not descend from ` +
      `${onParentMain} already recorded at ${path} by ${parentPath} main.`
    throw Object.assign(new Error(subject), {
      resultDetail: obviousDetail(
        "nested-pin-lowered",
        subject,
        `git -C ${submodule} ${args.join(" ")}`,
        `Re-record the ${path} gitlink in ${parentPath} at or after ${onParentMain}, then rerun the same git super merge command.`,
        "the submodule writer",
        { phase: "inspect-gitlinks", paths: [path], objectIds: [entry.target, onParentMain] },
      ),
    })
  }

  /**
   * ONE LEVEL of the gitlink chain, then the levels below it (24454 row 4).
   *
   * The Equal/Behind/Ahead/Diverged ladder is unchanged; what is new is that it
   * now runs at every depth instead of only the root's own gitlinks. A nested
   * pin -- km/apps/maddoc in production -- used to be neither classified nor
   * validated by a merge, so a landing could record a nested pin diverged from
   * its own main and say nothing about it.
   *
   * NESTED LEVELS ARE VALIDATE-ONLY. A nested pin lives inside its PARENT
   * component's commit, and rewriting that commit is not a root merge's
   * business. It is also mechanically impossible here, which is worth recording
   * because it is easy to talk yourself into: raises are applied with
   * `update-index --cacheinfo 160000,<to>,<path>` against the ROOT index, which
   * holds no entry for `packages/alpha/apps/maddoc`, so a nested raise returns
   * `not-run` and turns a healthy merge partial. Measured 2026-09-11.
   *
   * THE WALK DESCENDS ONLY INTO PARENTS THAT WILL BE PUBLISHED -- the Ahead
   * rung. An Equal or Behind parent lands a commit its own main already holds,
   * and that commit's nested pins were validated when IT landed; re-walking
   * them would re-litigate history. This is also what bounds the walk.
   *
   * The cycle guard and the memo mirror `collectCommitRequirements` in push.ts
   * rather than introducing a second walker; push has walked this chain for as
   * long as it has ordered publication leaf-first.
   */
  const walk = async (
    repository: string,
    prefix: string,
    beforeCommit: string | undefined,
    commit: string,
    parentMainPins: ReadonlyMap<string, string> | undefined,
    /**
     * When present, every child classified at THIS rung is appended here.
     * Supplied only by the Ahead descent below, so the root rung -- whose
     * children each emit their own settlement row -- journals nothing extra.
     */
    descentSink?: SuperMergeDescentChildResult[],
  ): Promise<void> => {
    const key = `${repository}\0${commit}`
    if (completed.has(key)) return
    if (visiting.has(key)) {
      throw new Error(`recursive gitlink cycle at ${prefix === "" ? "." : prefix} ${commit}`)
    }
    visiting.add(key)
    const nested = prefix !== ""
    const before = new Map(
      beforeCommit === undefined
        ? []
        : (await readCommitSubmodules(git, repository, beforeCommit)).map(
            (entry) => [entry.path, entry.target] as const,
          ),
    )
    const entries = await readCommitSubmodules(git, repository, commit)
    // THE ROOT'S CHILD MAINS ARE FETCHED TOGETHER, AT MOST FOUR AT A TIME (25303 f2).
    // One sequential fetch per owned child cost 4-6 s per compose on the garage
    // (15 children, twice per merge). Each child fetches into its own store, so
    // the fetches cannot interfere. Every outcome is kept and consumed below in
    // entry order, so a failed fetch throws at the same child it always did.
    // Nested rungs are rare (one Ahead parent) and keep the sequential fetch.
    const prefetched = new Map<string, { ok: true; main: SubmoduleMain } | { ok: false; error: unknown }>()
    const predecessor = knownMains?.predecessor
    if (!nested && predecessor === undefined) {
      const owned = entries.filter(
        (entry) =>
          !isSubmoduleExcluded(entry.path, excludedSubmodules) &&
          entry.url !== undefined &&
          sameHostedOwner(rootRemote, entry.url),
      )
      const outcomes = await mapInOrder(owned, MAIN_FETCH_CONCURRENCY, (entry) => {
        const cached = knownMains?.known.get(entry.path)
        if (cached !== undefined) return Promise.resolve({ ok: true as const, main: cached })
        return fetchSubmoduleMain(
          git,
          repository,
          stores.get(entry.path) ?? join(repository, entry.path),
          entry,
          timeoutMs,
          noFetch && before.get(entry.path) === entry.target,
          unboundedLocalMain,
          report,
          mainRefreshMaxAgeMs,
        ).then(
          (main) => {
            knownMains?.known.set(entry.path, main)
            return { ok: true as const, main }
          },
          (error: unknown) => ({ ok: false as const, error }),
        )
      })
      owned.forEach((entry, index) => prefetched.set(entry.path, outcomes[index] as (typeof outcomes)[number]))
    }
    for (const entry of entries) {
      const path = nested ? `${prefix}/${entry.path}` : entry.path
      if (!nested && isSubmoduleExcluded(path, excludedSubmodules)) {
        plans.push({
          path,
          recordedPin: entry.target,
          mainPin: entry.target,
          state: "as-written",
          changedByMerge: false,
        })
        continue
      }
      const submodule = nested
        ? await discoverRepository(git, join(repository, entry.path), "discover-nested-submodule", true)
        : (stores.get(path) ?? join(repository, entry.path))
      const recordedBefore = before.get(entry.path)
      const recorded = recordedBefore ?? entry.target
      const changedByMerge = recordedBefore !== entry.target
      // A checkout plan is settled against the ROOT index and worktree, so only
      // the root's own gitlinks can have one -- for the same reason a nested
      // raise cannot be applied.
      /** Journal this child's classification when the caller asked for one. */
      const recordDescent = (state: SuperMergeDescentChildResult["state"]): void => {
        descentSink?.push({ path, target: entry.target, state })
      }
      const settleCheckout = (index: string): void => {
        if (nested || recordedBefore === undefined) return
        checkouts.set(path, { path, recorded, index })
      }
      if (entry.url === undefined) {
        throw new Error(
          `Gitlink ${path}@${entry.target} has no declared .gitmodules URL; declare its remote before merging.`,
        )
      }
      if (!sameHostedOwner(rootRemote, entry.url)) {
        if (predecessor !== undefined && changedByMerge) throw missingPredecessorMain(predecessor.head, path)
        if (changedByMerge) settleCheckout(entry.target)
        recordDescent("as-written")
        plans.push({ path, recordedPin: entry.target, mainPin: entry.target, state: "as-written", changedByMerge })
        continue
      }
      // The superproject is the PARENT, not the root: `submodule.<name>.branch`
      // for a nested gitlink is declared in its parent component, not in km.
      const fetched = prefetched.get(entry.path)
      if (fetched?.ok === false) throw fetched.error
      const publishedRef = knownMains?.published
      const parentPublished = nested && publishedRef !== undefined ? parentMainPins?.get(entry.path) : undefined
      const published =
        parentPublished === undefined
          ? undefined
          : await publishedSubmoduleMain(git, repository, submodule, entry, parentPublished, timeoutMs)
      if (publishedRef !== undefined && parentPublished !== undefined && published === undefined) {
        const line =
          `git-super merge: could not resolve ${path} at ${parentPublished} locally from its parent pin for ${publishedRef}. ` +
          `Falling back to the configured main at ${entry.url}. If that read fails, restore the exact commit and its ` +
          `history in ${submodule} from a verified local component store, then retry this merge.\n`
        if (report === undefined) process.stderr.write(line)
        else report(line)
      }
      const read =
        predecessor === undefined
          ? (fetched?.main ??
            published ??
            (await fetchSubmoduleMain(
              git,
              repository,
              submodule,
              entry,
              timeoutMs,
              noFetch && !changedByMerge,
              unboundedLocalMain,
              report,
              mainRefreshMaxAgeMs,
            )))
          : await frozenPredecessorMain(git, repository, submodule, entry, path, predecessor)
      if (read === undefined) {
        if (predecessor !== undefined && changedByMerge) throw missingPredecessorMain(predecessor.head, path)
        recordDescent("as-written")
        plans.push({ path, recordedPin: entry.target, mainPin: entry.target, state: "as-written", changedByMerge })
        continue
      }
      mains.set(path, read)
      const main = read.oid
      if (entry.target === main) {
        // EQUAL to its own main, and still checked for a lowering (@cto N1).
        // A nested pin equal to its own main can fail to descend from what the
        // parent's main records for it -- but only when that parent main
        // already pins an off-main child, which is the hand-push shape the
        // universal check exists for. Leaving the check out of this branch
        // would make it absent in precisely the case it was written for.
        //
        // It runs per RUNG rather than once above, because DIVERGED must be
        // decided first and suppress it: re-recording a gitlink cannot cure a
        // commit that is off its own main.
        if (nested && parentMainPins !== undefined) {
          await refuseNestedLowering(submodule, path, entry, prefix, parentMainPins)
        }
        if (changedByMerge) settleCheckout(entry.target)
        // RECORDED AFTER THE LOWERING CHECK, not before: a refusal throws out of
        // the walk, and a journal claiming a clean Equal for a rung that refused
        // would be worse than no journal at all. This is the one classification
        // that pushes no settlement row, so without this line the descent leaves
        // no trace in the output at all.
        recordDescent("equal")
        if (read.unboundedLocalMain) {
          unboundedLocalMains.push({ path, pin: entry.target, store: read.store ?? submodule })
        }
        if (read.reused !== undefined) reusedMains.push({ path, pin: entry.target, ...read.reused })
        continue
      }
      // THE CANDIDATE PIN HAS TO BE HERE BEFORE ANYTHING COMPARES IT. Compose opens
      // the worktree at the TARGET sha and populates reference stores for TARGET
      // pins only, and the fetch above brings `+refs/heads/main` and nothing else.
      // So a CREATE-ONLY pin — a new commit in a submodule, which is every real fix
      // in one — is simply absent, and the containment check below dies with exit
      // 128 "Not a valid commit name" for a commit that IS published. `submit`
      // publishes it as `refs/git-super/pins/<sha>`; nothing on this path asked.
      //
      // The ADDED-submodule branch above has done this since it was written; only
      // the EXISTING one was missing it.
      // A FETCH THAT CANNOT SUCCEED IS A MISS, NOT AN ERROR, AND THE DIFFERENCE IS
      // WHO OWNS THE FAILURE. `ensureCommitObject` throws when the object cannot be
      // had; letting that throw escape re-owns a condition that was always the
      // SUBMITTER's. Before this fetch existed, an unfetchable candidate pin
      // surfaced as the `is-ancestor` exit 128 below and the queue failed the
      // change — its author fixes their pin and everyone else keeps merging. A
      // throw here instead STICKS the queue: one bad pin from one seat stops the
      // line for the whole fleet.
      //
      // So the fetch is best-effort by construction. It is here to make a pin that
      // IS publishable readable; a pin that is not stays exactly as unreadable as
      // it was, and the containment check below reports it the way it always did.
      // `tests/../gitlink.test.ts` in the yrd consumer is the acceptance, and it is
      // what caught this — git-super's own suite cannot see the ownership question
      // because ownership is decided one layer up.
      try {
        await ensureCommitObject({
          repository: submodule,
          remote: entry.url,
          commit: entry.target,
          timeoutMs,
          git,
          anchor: retainPins,
        })
      } catch {
        // silent-fallback-allow: and ONLY here. The next line re-asks the same
        // question against the same store and answers it loudly either way, so
        // nothing is lost — the object is either readable now or it is reported
        // missing by the check that has always reported it. Throwing instead
        // STICKS the queue: one bad pin from one seat stops the line for the
        // whole fleet, which is why this fetch is best-effort by construction.
      }
      const ancestryArgs = ["merge-base", "--is-ancestor", entry.target, main]
      const ancestry = await run(git, submodule, ancestryArgs, timeoutMs)
      if (ancestry.code === 0) {
        // BEHIND its own main. At the root this is raised to main. Nested, it is
        // recorded as it stands -- a parent may legitimately pin an older child
        // -- and only checked for going backwards.
        if (!nested) {
          settleCheckout(main)
          plans.push({
            path,
            recordedPin: entry.target,
            mainPin: main,
            state: "raised",
            changedByMerge,
            ...(read.store === undefined ? {} : { store: read.store }),
          })
          continue
        }
        if (parentMainPins !== undefined) await refuseNestedLowering(submodule, path, entry, prefix, parentMainPins)
        recordDescent("kept-behind")
        plans.push({
          path,
          recordedPin: entry.target,
          mainPin: main,
          state: "kept-behind",
          changedByMerge,
          ...(read.store === undefined ? {} : { store: read.store }),
        })
        continue
      }
      if (ancestry.code === 1) {
        const reverseArgs = ["merge-base", "--is-ancestor", main, entry.target]
        const reverse = await run(git, submodule, reverseArgs, timeoutMs)
        if (reverse.code !== 0 && reverse.code !== 1) {
          throw operationError(submodule, "prove-gitlink-ahead", reverseArgs, reverse)
        }
        const state = reverse.code === 0 ? "kept-ahead" : "left-off-main"
        // DIVERGED IS DECIDED BEFORE LOWERING AND SUPPRESSES IT. The caller turns
        // a changed `left-off-main` into the D1 refusal.
        if (state === "kept-ahead" && nested && parentMainPins !== undefined) {
          await refuseNestedLowering(submodule, path, entry, prefix, parentMainPins)
        }
        if (changedByMerge) settleCheckout(entry.target)
        recordDescent(state)
        plans.push({
          path,
          recordedPin: entry.target,
          mainPin: main,
          state,
          changedByMerge,
          ...(read.store === undefined ? {} : { store: read.store }),
        })
        if (state === "kept-ahead") {
          const mainPins = new Map(
            (await readCommitSubmodules(git, submodule, main)).map((child) => [child.path, child.target] as const),
          )
          // The row is pushed BEFORE the walk and filled by it, so a parent's
          // row precedes the rows of the parents found beneath it. Appending
          // afterwards would invert that and read as leaf-first, which is the
          // opposite of how the walk actually proceeded.
          //
          // KNOWN LIMIT, stated rather than implied: a refusal anywhere below
          // throws out of `planGitlinks`, and the caller turns that into a
          // failed result carrying no plan at all -- so the journal is lost with
          // everything else on exactly the runs where it would say the most.
          // Carrying partial evidence through the failure path is a separate
          // change to the failure shape, not something to smuggle in here.
          const children: SuperMergeDescentChildResult[] = []
          descents.push({ parent: path, parentTarget: entry.target, children })
          await walk(submodule, path, recordedBefore, entry.target, mainPins, children)
        }
        continue
      }
      throw operationError(submodule, "prove-gitlink-on-main", ancestryArgs, ancestry)
    }
    visiting.delete(key)
    completed.add(key)
  }

  await walk(root, "", head, tree, undefined)
  return {
    added: [...added],
    settlements: plans,
    checkouts: [...checkouts.values()],
    stores,
    descents,
    mains,
    unboundedLocalMains,
    reusedMains,
  }
}

/**
 * NAME THE OBJECT AND THE STORE WHEN A NATIVE APPLY CALLS A SUBMODULE CORRUPT (27268).
 *
 * `merge-tree` never reads submodule interiors, so a wrong-store gitlink can pass
 * the preflight probe and fail only when Git applies the merge. Git then reports
 * the submodule as "repository corrupt" and names no owner, which leaves the
 * caller nothing to act on. Every component store this merge planned over is
 * asked whether it holds the named object: the stores that hold it, and the one
 * Git could not read it in, are the whole diagnosis. The raw Git failure stays in
 * the message as evidence; the subject and the remedy name the owner.
 */
async function applyPhaseUnreadable(
  git: GitProcess,
  root: string,
  tree: string,
  args: readonly string[],
  result: GitProcessResult,
  timeoutMs: number,
): Promise<GitResultDetail | undefined> {
  const text = `${result.stdout}\n${result.stderr}`
  const unreadable = /(?:^|\n)error: Could not read ([0-9a-f]{40,64})(?:\r?$|\s)/iu.exec(text)?.[1]
  if (unreadable === undefined) return undefined
  const submodule = /failed to merge submodule (.+?) \(repository corrupt\)/u.exec(text)?.[1]?.trim()
  if (submodule === undefined || submodule === "") return undefined
  const paths = [...new Set([...(await readCommitSubmodules(git, root, tree)).map((entry) => entry.path), submodule])]
  const common = (
    await required(git, root, ["rev-parse", "--git-common-dir"], "locate-submodule-stores", timeoutMs)
  ).trim()
  const commonDir = resolve(root, common)
  const holders: string[] = []
  const unproven: string[] = []
  for (const path of paths) {
    let held = false
    let unanswered: string | undefined
    for (const candidate of [join(commonDir, "modules", path), join(root, path)]) {
      // A candidate that is not on disk is no store and cannot hold the object: that is a
      // filesystem fact, not a Git answer we failed to get. Only an EXISTING store that
      // will not answer counts as unproven evidence below.
      if (!existsSync(candidate)) continue
      const probe = await run(git, candidate, ["cat-file", "-e", `${unreadable}^{commit}`], timeoutMs)
      if (probe.code === 0 && probe.failure === undefined) {
        held = true
        break
      }
      // 27315's rule, applied to this census: only Git's own proven-absent answer may be read
      // as "not this store". A timeout, transport failure, or a store Git cannot open (a corrupt
      // object included) proves NOTHING, and dropping it is what let an unavailable query be
      // reported as proved absence or as sole ownership (27268 review F1).
      if (!ownershipAbsenceProven(probe)) unanswered = candidate
    }
    if (held) holders.push(path)
    // An unanswerable candidate stays evidence EVEN WHEN another candidate for the same path
    // holds the object: the census is still incomplete, and the singular result below must say so.
    if (unanswered !== undefined) unproven.push(unanswered)
  }
  const owning = holders.filter((path) => path !== submodule)
  const store = join(commonDir, "modules", submodule)
  const censusComplete = unproven.length === 0
  const remedy = !censusComplete
    ? `${unreadable} ${
        owning.length === 0 ? "was not found in any store that answered" : `is readable in ${owning.join(", ")}`
      }, but ${unproven.join(", ")} did not answer a cat-file probe (a timeout, transport failure, or a store Git cannot read), so ownership is NOT proven. ` +
      `Repair or re-probe ${unproven.join(", ")}, then rerun the same git super merge command.`
    : owning.length === 1
      ? `${unreadable} is readable in the ${owning[0]} store but not in the ${submodule} store; repair the ${submodule} store or re-cut that gitlink, then rerun the same git super merge command.`
      : owning.length === 0
        ? `${unreadable} is readable in no component store this merge planned over; restore the object, then rerun the same git super merge command.`
        : `${unreadable} is readable in more than one component store (${owning.join(", ")}); resolve the ownership, then rerun the same git super merge command.`
  return resultDetailFromGit(
    "submodule-object-unreadable-in-store",
    "apply-merge",
    root,
    args,
    result,
    `Merge cannot read ${unreadable} in the ${submodule} store${
      !censusComplete
        ? owning.length === 0
          ? `; no store that answered holds it, but ${unproven.join(", ")} could not be probed`
          : `; ${owning.join(", ")} holds it, but ${unproven.join(", ")} could not be probed, so ownership is not proven`
        : owning.length === 1
          ? `; ${owning[0]} holds it`
          : owning.length === 0
            ? "; no planned component store holds it"
            : `; ${owning.join(", ")} hold it`
    }.`,
    `git -C ${shellQuote(store)} cat-file -t ${unreadable}`,
    remedy,
    "the submodule writer",
    { paths: [submodule, ...unproven], objectIds: [unreadable] },
  )
}

async function mergeApplicationFailure(
  git: GitProcess,
  root: string,
  head: string,
  target: string,
  args: readonly string[],
  result: GitProcessResult,
  timeoutMs: number,
): Promise<SuperMergeResult> {
  const observed = await run(git, root, ["rev-parse", "HEAD^{commit}"], timeoutMs)
  const status = await run(git, root, ["status", "--porcelain=v1", "--untracked-files=all"], timeoutMs)
  const changed =
    observed.code !== 0 || observed.stdout.trim() !== head || status.code !== 0 || status.stdout.trim() !== ""
  const detail = resultDetailFromGit(
    changed ? "merge-application-partial" : "merge-application-failed",
    "apply-merge",
    root,
    args,
    result,
    changed
      ? `Git did not complete merge ${target}, and the checkout no longer matches its preflight state.`
      : `Git refused merge ${target}; HEAD, index, and worktree remain unchanged.`,
    `git -C ${root} status --short`,
    changed
      ? "Inspect and preserve the partial checkout before deciding whether a retry is safe."
      : "Resolve the reported Git condition, then rerun the same git super merge command.",
    "the caller",
    { objectIds: [head, target] },
  )
  const commit = observed.code === 0 && observed.stdout.trim() !== head ? observed.stdout.trim() : undefined
  return changed ? partial(root, commit, [], detail) : failed(root, [], detail)
}

/** At most this many child mains are fetched at once; the cap push's plan reads use. */
const MAIN_FETCH_CONCURRENCY = 4
const MINUTE_MS = 60_000
const MAIN_REFRESH_TTL_MINUTES = 10
const MAIN_REFRESH_MESSAGE = "git-super component-main refresh"

/** A child main as read from its remote: which remote, which branch, and the commit it named. */
type SubmoduleMain = Readonly<{
  remote: string
  sourceUrl: string
  destination: string
  oid: string
  predecessor?: string
  store?: string
  unboundedLocalMain?: boolean
  /** Set when the read reused a recent refresh stamp instead of fetching. */
  reused?: Readonly<{ ageSeconds: number; maxAgeSeconds: number }>
}>

type CheckedPredecessor = Readonly<{
  head: string
  children: ReadonlyMap<string, FrozenPushIntent["children"][number]>
  replay?: true
}>

type MergeMains = Readonly<{
  known: Map<string, SubmoduleMain>
  predecessor?: CheckedPredecessor
  /**
   * The remote-tracking ref this merge's target names (42806): its gitlinks are the component mains, read from local
   * objects, and a composed child is retained in its own store for submit to publish, never pushed by the merge.
   */
  published?: string
}>

function missingPredecessorMain(head: string, path: string): Error {
  const resultDetail = obviousDetail(
    "merge-train-predecessor-mismatch",
    `@gate/merge-train-predecessor-mismatch: checked predecessor ${head} has no matching frozen child publication for ${path}.`,
    `Read the frozen push intent of ${head} for ${path}.`,
    "Compose this change in a new round on published main.",
    "the caller",
    { phase: "train-component-base", paths: [path], objectIds: [head] },
  )
  return Object.assign(new Error(resultDetail.message), { resultDetail })
}

async function frozenPredecessorMain(
  git: GitProcess,
  superproject: string,
  component: string,
  entry: CommitSubmodule,
  path: string,
  predecessor: CheckedPredecessor,
): Promise<SubmoduleMain | undefined> {
  const child = predecessor.children.get(path)
  if (child?.publication === undefined || entry.url === undefined || !sameHostedRepository(child.remote, entry.url)) {
    if (predecessor.replay) throw replayInputMissing(path, "matching frozen child publication")
    return undefined
  }
  const publication = child.publication
  let destination = publication.destination
  try {
    destination = `refs/heads/${await resolveSubmoduleBranch(git, superproject, component, entry, child.remote, { localOnly: true })}`
  } catch (error) {
    // No local branch selection means the frozen destination is the only answer.
    const detail = (error as { resultDetail?: GitResultDetail }).resultDetail
    if (detail?.code !== "submodule-branch-not-local") throw error
  }
  if (destination !== publication.destination) {
    if (predecessor.replay) throw replayInputMissing(path, "matching frozen destination")
    return undefined
  }
  const expected = publication.expectedDestination
  if (predecessor.replay && expected.state !== "oid") throw replayInputMissing(path, "expectedDestination.oid")
  if (predecessor.replay && expected.state === "oid") {
    const input = await git.run({ repo: component, args: ["cat-file", "-e", `${expected.oid}^{commit}`] })
    if (input.code !== 0) {
      throw replayInputMissing(
        path,
        `expectedDestination.oid ${expected.oid}: ${input.stderr.trim() || input.failure || input.code}`,
      )
    }
  }
  return {
    remote: "origin",
    sourceUrl: child.remote,
    destination,
    oid: predecessor.replay && expected.state === "oid" ? expected.oid : publication.source,
    predecessor: predecessor.head,
  }
}

function replayInputMissing(path: string, field: string): Error {
  const detail = obviousDetail(
    "replay-input-missing",
    `@gate/git-super-replay-input: replay-input-missing ${path} ${field}`,
    "Read the original merge's frozen inputs and retained local objects.",
    "Keep the original merge held until its exact input is available.",
    "the replay caller",
    { phase: "replay-input", paths: [path] },
  )
  return Object.assign(new Error(detail.message), { resultDetail: detail })
}

/** The proof may create objects and a private index; it cannot contact a remote or move a ref. */
function replayGit(process: GitProcess): GitProcess {
  const reads = new Set([
    "rev-parse",
    "show",
    "status",
    "diff",
    "diff-tree",
    "ls-tree",
    "ls-files",
    "merge-base",
    "merge-tree",
    "rev-list",
    "log",
    "cat-file",
    "for-each-ref",
    "check-ref-format",
    "check-attr",
    "hash-object",
    "commit-tree",
    "interpret-trailers",
    "var",
  ])
  return {
    async run(request) {
      let at = 0
      while (true) {
        if (request.args[at] === "-c") at += 2
        else if (["--literal-pathspecs", "--no-optional-locks", "--no-pager"].includes(request.args[at] ?? "")) at++
        else break
      }
      const verb = request.args[at]
      const args = request.args.slice(at + 1)
      const permitted =
        verb !== undefined &&
        (reads.has(verb) ||
          (verb === "config" && args.some((arg) => ["--get", "--get-all", "--get-regexp", "--list"].includes(arg))) ||
          (verb === "remote" && args[0] === "get-url") ||
          (verb === "symbolic-ref" &&
            !args.some((arg) => arg === "--delete" || arg === "-d") &&
            args.filter((arg) => !arg.startsWith("-")).length === 1) ||
          (["read-tree", "update-index", "write-tree"].includes(verb) && request.env?.GIT_INDEX_FILE !== undefined))
      if (!permitted) {
        throw new Error(`@gate/git-super-replay-offline: replay cannot execute git ${request.args.join(" ")}`)
      }
      if (verb === "merge-tree") {
        const drivers = await process.run({
          ...request,
          args: [...request.args.slice(0, at), "config", "--get-regexp", "^merge\\..*\\.driver$"],
        })
        if (drivers.code !== 1 || drivers.stdout.trim() !== "") {
          const reason =
            drivers.code === 0
              ? `configured merge driver ${drivers.stdout.trim().split(/\s/u)[0]}`
              : `merge driver read failed: ${drivers.stderr.trim() || drivers.failure || drivers.code}`
          throw new Error(`@gate/git-super-replay-offline: ${reason} in ${request.repo}`)
        }
      }
      return process.run({ ...request, env: { ...request.env, GIT_OPTIONAL_LOCKS: "0" } })
    },
  }
}

type AlternateResolution = Readonly<{ oid: string; store: string }>

async function resolveSubmoduleMainFromAlternates(
  git: GitProcess,
  superproject: string,
  submodule: string,
  entry: CommitSubmodule,
  branch: string,
  timeoutMs: number,
): Promise<AlternateResolution | undefined> {
  const candidateDirs: string[] = []

  // 1. Alternates from superproject (the authoritative reference store, e.g. /hh/dev)
  const superGitdirRes = await run(git, superproject, ["rev-parse", "--git-dir"], timeoutMs)
  if (superGitdirRes.code === 0 && superGitdirRes.stdout.trim().length > 0) {
    const rawSuperGitdir = superGitdirRes.stdout.trim()
    const superGitdir = isAbsolute(rawSuperGitdir) ? rawSuperGitdir : resolve(superproject, rawSuperGitdir)
    const altFile = join(superGitdir, "objects", "info", "alternates")
    if (existsSync(altFile)) {
      const lines = readFileSync(altFile, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
      for (const line of lines) {
        const resolvedObjDir = isAbsolute(line) ? line : resolve(superGitdir, "objects", line)
        const refSuperGitDir = dirname(resolvedObjDir)
        const refSuperRoot = dirname(refSuperGitDir)
        candidateDirs.push(join(refSuperRoot, entry.path))
        candidateDirs.push(join(refSuperGitDir, "modules", entry.path))
      }
    }
  }

  // 2. Alternates from submodule itself
  const subGitdirRes = await run(git, submodule, ["rev-parse", "--git-dir"], timeoutMs)
  if (subGitdirRes.code === 0 && subGitdirRes.stdout.trim().length > 0) {
    const rawSubGitdir = subGitdirRes.stdout.trim()
    const subGitdir = isAbsolute(rawSubGitdir) ? rawSubGitdir : resolve(submodule, rawSubGitdir)
    const altFile = join(subGitdir, "objects", "info", "alternates")
    if (existsSync(altFile)) {
      const lines = readFileSync(altFile, "utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
      for (const line of lines) {
        const resolvedObjDir = isAbsolute(line) ? line : resolve(subGitdir, "objects", line)
        candidateDirs.push(dirname(resolvedObjDir))
      }
    }
  }

  const ref = `refs/remotes/origin/${branch}`
  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue
    const res = await run(git, dir, ["rev-parse", "--verify", `${ref}^{commit}`], timeoutMs)
    if (res.code === 0 && res.stdout.trim().length > 0) {
      const oid = res.stdout.trim()
      const cat = await run(git, submodule, ["cat-file", "-e", `${oid}^{commit}`], timeoutMs)
      if (cat.code === 0) {
        return { oid, store: dir }
      }
    }
  }
  return undefined
}

/** A child main as the local stores hold it: the branch, its owner store, the origin check and the ref read. */
type LocalSubmoduleMain = Readonly<{
  branch: string
  ref: string
  alternate: AlternateResolution | undefined
  owner: string
  /** The owner's configured `remote.origin.url`. */
  origin: string
  sameOrigin: boolean
  source: string
  resolveArgs: readonly string[]
  resolved: GitProcessResult
}>

/**
 * Resolve a child's main from the local stores, the one way a merge does, without fetching. `fetchSubmoduleMain`
 * decides from this whether to refresh; `localMainsAtPin` answers from it alone (29560).
 */
async function readLocalSubmoduleMain(
  git: GitProcess,
  superproject: string,
  submodule: string,
  entry: CommitSubmodule,
  timeoutMs: number,
  localOnly = false,
): Promise<LocalSubmoduleMain> {
  if (entry.url === undefined) throw new Error(`Submodule ${entry.path} has no declared URL while reading its main`)
  const branch = await resolveSubmoduleBranch(
    { run: (request) => git.run({ ...request, timeoutMs }) },
    superproject,
    submodule,
    entry,
    entry.url,
    { localOnly },
  )
  const { path, target: pin } = entry
  const ref = `refs/remotes/origin/${branch}`
  // Borrowed checkouts copy tracking refs, but a copy is not a remote
  // observation. Read and refresh the validated persistent owner first.
  const alternate = await resolveSubmoduleMainFromAlternates(git, superproject, submodule, entry, branch, timeoutMs)
  // THE OWNER MUST BE ITS OWN REPOSITORY BEFORE THE REFRESH WRITES INTO IT (27179).
  // Without a validated alternate store the owner is the child's path. An
  // uninitialized gitlink is an empty directory there, so Git discovery answers
  // with the superproject: the refresh fetch then force-updated the ROOT's
  // refs/remotes/origin/main to the child's main (shared main, 2026-10-02 13:15
  // and 14:54, one component). Refuse as gitlink-store-absent instead. A child
  // read through an alternate store (a checkout-free parent, 26996) keeps
  // reaching its own nested-store repair.
  if (alternate === undefined) await discoverRepository(git, submodule, "read-submodule-main", true)
  const owner = alternate?.store ?? submodule
  const originArgs = ["config", "--get", "remote.origin.url"]
  const originRead = await run(git, owner, originArgs, timeoutMs)
  if (originRead.code !== 0) throw submoduleMainError(owner, path, pin, originArgs, originRead)
  const origin = originRead.stdout.trim()
  const sameOrigin = sameHostedRepository(origin, entry.url)
  const source = sameOrigin ? origin : entry.url
  const resolveArgs = ["rev-parse", `${ref}^{commit}`]
  const resolved = await run(git, owner, resolveArgs, timeoutMs)
  return { branch, ref, alternate, owner, origin, sameOrigin, source, resolveArgs, resolved }
}

/**
 * COMPONENT MAIN AS THE PUBLISHED SUPERPROJECT RECORDS IT (42806).
 *
 * A catch-up merges the superproject's own remote-tracking main (`git super merge origin/main`). Each owned
 * gitlink that commit records is its component's main as the queue landed it, and the queue's checkout put the
 * objects in the local stores. So that pin IS component main for this merge, read with no remote asked: a seat
 * reaches no component remote (its Git refuses GitHub), and a store's own `refs/remotes/origin/<branch>` is only
 * as fresh as the last refresh that could reach one (hab1: days behind main's pin).
 *
 * `undefined` sends the path down the ordinary read, which reports its own failure: a component with no store of
 * its own here, a branch only the remote can name, or a pin this store does not hold.
 */
async function publishedSubmoduleMain(
  git: GitProcess,
  superproject: string,
  submodule: string,
  entry: CommitSubmodule,
  oid: string,
  timeoutMs: number,
): Promise<SubmoduleMain | undefined> {
  // A gitlink with no checkout here (one the target adds) has no store to read; the ordinary read prepares it.
  if (entry.url === undefined || !existsSync(submodule)) return undefined
  let store: string
  let branch: string
  try {
    store = await discoverRepository(git, submodule, "read-submodule-main", true)
    branch = await resolveSubmoduleBranch(
      { run: (request) => git.run({ ...request, timeoutMs }) },
      superproject,
      store,
      entry,
      entry.url,
      { localOnly: true },
    )
  } catch (error) {
    const code = (error as { resultDetail?: { code?: unknown } }).resultDetail?.code
    if (code === "gitlink-store-absent" || code === "submodule-branch-not-local") return undefined
    throw error
  }
  const visible = await run(git, store, ["cat-file", "-e", `${oid}^{commit}`], timeoutMs)
  if (visible.code !== 0) return undefined
  return { remote: "origin", sourceUrl: entry.url, destination: `refs/heads/${branch}`, oid }
}

/**
 * The superproject's published main, when `commit` names it: `refs/remotes/<remote>/<main>`, where main is the branch
 * `refs/remotes/<remote>/HEAD` points to, or `main` when that is unset (42930). Any other ref, a remote task branch
 * included, is not a publication, nor is a commit named any other way (an object id, a local branch); their merge
 * reads component mains from their remotes as before.
 */
async function publishedMergeTarget(
  git: GitProcess,
  root: string,
  commit: string,
  timeoutMs: number,
): Promise<string | undefined> {
  const named = await run(git, root, ["rev-parse", "--symbolic-full-name", commit], timeoutMs)
  const ref = named.code === 0 ? named.stdout.trim() : ""
  const remote = /^refs\/remotes\/([^/]+)\//.exec(ref)?.[1]
  if (remote === undefined) return undefined
  const head = await run(git, root, ["symbolic-ref", "-q", `refs/remotes/${remote}/HEAD`], timeoutMs)
  const main = head.code === 0 && head.stdout.trim() !== "" ? head.stdout.trim() : `refs/remotes/${remote}/main`
  return ref === main ? ref : undefined
}

/**
 * Read owned component mains from the published target's gitlinks (42806). Freezing the push also traverses the
 * children of a parent the merge plan settles at main, so capture the published nested pins too (43806).
 */
async function seedPublishedMains(
  git: GitProcess,
  root: string,
  ref: string,
  target: string,
  known: Map<string, SubmoduleMain>,
  excludedSubmodules: readonly string[],
  timeoutMs: number,
  report: ((line: string) => void) | undefined,
): Promise<void> {
  const rootEntries = await readCommitSubmodules(git, root, target)
  if (rootEntries.length === 0) return
  const rootRemote = await rootPushIdentity(git, root)
  const fromRemote: string[] = []
  let rootCount = 0
  let nestedCount = 0
  const seed = async (parent: string, prefix: string, entries: readonly CommitSubmodule[]): Promise<void> => {
    for (const entry of entries) {
      const path = prefix === "" ? entry.path : `${prefix}/${entry.path}`
      if (isSubmoduleExcluded(path, excludedSubmodules)) continue
      if (entry.url === undefined || !sameHostedOwner(rootRemote, entry.url)) continue
      const child = join(parent, entry.path)
      const main = await publishedSubmoduleMain(git, parent, child, entry, entry.target, timeoutMs)
      if (main === undefined) {
        fromRemote.push(path)
        continue
      }
      known.set(path, main)
      if (prefix === "") rootCount++
      else nestedCount++
      await seed(child, path, await readCommitSubmodules(git, child, main.oid))
    }
  }
  await seed(root, "", rootEntries)
  const line =
    `git-super merge: component main read from ${ref} ${target.slice(0, 12)} gitlinks for ${String(rootCount)} ` +
    `root component(s)` +
    (nestedCount === 0 ? "" : ` and ${String(nestedCount)} nested component(s)`) +
    (fromRemote.length === 0 ? "" : `; read from their remotes: ${fromRemote.join(", ")}`) +
    "\n"
  if (report === undefined) process.stderr.write(line)
  else report(line)
}

async function fetchSubmoduleMain(
  git: GitProcess,
  superproject: string,
  submodule: string,
  entry: CommitSubmodule,
  timeoutMs: number,
  noFetch?: boolean,
  unboundedLocalMain?: boolean,
  report?: (line: string) => void,
  maxAgeMs: number = MINUTE_MS * MAIN_REFRESH_TTL_MINUTES,
): Promise<SubmoduleMain> {
  const local = await readLocalSubmoduleMain(git, superproject, submodule, entry, timeoutMs)
  const { branch, ref, alternate, owner, origin, sameOrigin, source, resolveArgs } = local
  const { path, target: pin } = entry
  const refreshMessage = `${MAIN_REFRESH_MESSAGE} ${source}`
  let resolved = local.resolved
  if (resolved.code !== 0 && noFetch) throw submoduleMainError(owner, path, pin, resolveArgs, resolved)
  const warn = (operation: string, evidence: string): void => {
    const line = `git-super merge: ${path} refresh cache in ${owner}: ${operation}; ${evidence.trim().replaceAll(/\s+/gu, " ")}; treating observation as expired\n`
    if (report === undefined) process.stderr.write(line)
    else report(line)
  }
  if (!sameOrigin) {
    warn(
      "origin identity mismatch",
      `configured origin ${origin}; declared URL ${entry.url}; fetching declared repository`,
    )
  }
  let fresh = false
  let usedUnboundedLocalMain = false
  let reused: SubmoduleMain["reused"]
  if (noFetch && unboundedLocalMain && sameOrigin && resolved.code === 0 && resolved.stdout.trim() === pin) {
    const visibilityArgs = ["cat-file", "-e", `${pin}^{commit}`]
    const visible = await run(git, submodule, visibilityArgs, timeoutMs)
    if (visible.code !== 0) throw submoduleMainError(submodule, path, pin, visibilityArgs, visible)
    fresh = true
    usedUnboundedLocalMain = true
  }
  if (!fresh && noFetch && sameOrigin && resolved.code === 0 && resolved.stdout.trim() === pin) {
    const observation = await run(
      git,
      owner,
      [
        "reflog",
        "show",
        "-1",
        "--format=%H%x00%gD%x00%gs",
        "--date=raw",
        `--grep-reflog=^${MAIN_REFRESH_MESSAGE}`,
        ref,
      ],
      timeoutMs,
    )
    if (observation.code !== 0) {
      warn("cannot read named refresh entry", observation.stderr || `git exited ${observation.code}`)
    } else if (observation.stdout.trim() !== "") {
      const [oid, selector, message] = observation.stdout.trim().split("\0")
      const timestamp = selector?.match(/@\{(\d+) [+-]\d{4}\}$/u)?.[1]
      if (oid === undefined || !OBJECT_ID.test(oid) || timestamp === undefined) {
        warn("invalid named refresh entry", observation.stdout)
      } else {
        const age = Date.now() - Number(timestamp) * 1000
        if (!Number.isFinite(age) || age < 0) warn("invalid refresh clock", selector ?? "")
        else {
          fresh = message === refreshMessage && oid === resolved.stdout.trim() && age < maxAgeMs
          if (fresh) reused = { ageSeconds: Math.round(age / 1000), maxAgeSeconds: Math.round(maxAgeMs / 1000) }
        }
      }
    }
  }
  if (!fresh) {
    const fetchArgs = ["fetch", "--no-tags", source, `+refs/heads/${branch}:refs/remotes/origin/${branch}`]
    // Yrd's round Trace2 asks Git to record this per-process tag, so its receipt can
    // distinguish the component-main refresh from every later SSH read. Scope the
    // tag to this fetch: other Git commands in the plan are beyond refresh.
    const fetched = await git.run({
      repo: owner,
      args: fetchArgs,
      timeoutMs,
      env: { GIT_SUPER_PHASE: "refresh" },
    })
    if (fetched.code !== 0) throw submoduleMainError(owner, path, pin, fetchArgs, fetched)
    resolved = await run(git, owner, resolveArgs, timeoutMs)
    if (resolved.code !== 0) throw submoduleMainError(owner, path, pin, resolveArgs, resolved)
    const oid = resolved.stdout.trim()
    const visibilityArgs = ["cat-file", "-e", `${oid}^{commit}`]
    const visible = await run(git, submodule, visibilityArgs, timeoutMs)
    if (visible.code !== 0) throw submoduleMainError(submodule, path, pin, visibilityArgs, visible)
    const stamp = await run(git, owner, ["reflog", "write", ref, oid, oid, refreshMessage], timeoutMs)
    if (stamp.code !== 0) warn("cannot record successful refresh", stamp.stderr || `git exited ${stamp.code}`)
  }
  if (resolved.code !== 0) throw submoduleMainError(owner, path, pin, resolveArgs, resolved)
  return {
    remote: "origin",
    sourceUrl: source,
    destination: `refs/heads/${branch}`,
    oid: resolved.stdout.trim(),
    ...(alternate === undefined ? {} : { store: owner }),
    ...(usedUnboundedLocalMain ? { unboundedLocalMain: true } : {}),
    ...(reused === undefined ? {} : { reused }),
  }
}

/**
 * One answer of `localMainsAtPin`: whether the path's local main is its pin, and why. `error` is true when the query
 * could not read the local state at all (not a root gitlink, an unreadable main ref, a failed Git call), and false
 * when it read it and declined: the main is another commit, the store's origin is another repository, or the
 * component declares no branch a local read could use. A caller keeps every declined path; an error is worth a
 * warning, because a query that fails for every path quietly restores the full cost (29560, @cto 7015ba5e).
 */
export type LocalMainAtPin = Readonly<{ path: string; atPin: boolean; error: boolean; reason: string }>

/**
 * Which of `paths`, root gitlinks of `commit` in `repository`, have a local component main equal to their pin,
 * resolved exactly as a merge that does not fetch resolves it (`readLocalSubmoduleMain`). It never fetches and never
 * writes.
 *
 * A merge leaves such a gitlink where it is, because its main is the pin and there is nothing to raise. Every other
 * answer is `atPin: false` with its reason: a main ahead or behind, another origin, no readable main or store, or a
 * path that is not a root gitlink. A caller that leaves out only `atPin` paths therefore keeps every other component
 * as it is today (29560, @cto 0a2690f0: absent never reads as zero).
 */
export async function localMainsAtPin(
  options: Readonly<{
    repository: string
    commit: string
    paths: readonly string[]
    process?: GitProcess
    timeoutMs?: number
  }>,
): Promise<readonly LocalMainAtPin[]> {
  if (options.paths.length === 0) return []
  const git = options.process ?? createLocalGitProcess()
  const timeoutMs = options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS
  const read = await readCommitSubmodules(git, options.repository, options.commit)
  if (!Array.isArray(read)) {
    throw new Error(`git-super: ${options.commit} submodules read as a selection, expected a list`)
  }
  const byPath = new Map(read.map((entry) => [entry.path, entry]))
  const answers: LocalMainAtPin[] = []
  for (const path of options.paths) {
    const entry = byPath.get(path)
    if (entry === undefined) {
      answers.push({ path, atPin: false, error: true, reason: `not a root gitlink at ${options.commit}` })
      continue
    }
    try {
      const local = await readLocalSubmoduleMain(
        git,
        options.repository,
        join(options.repository, path),
        entry,
        timeoutMs,
        true,
      )
      const seen = local.resolved.stdout.trim()
      if (!local.sameOrigin) {
        answers.push({
          path,
          atPin: false,
          error: false,
          reason: `origin ${local.origin} in ${local.owner} is not the declared ${entry.url ?? "(no url)"}`,
        })
      } else if (local.resolved.code !== 0) {
        const said = local.resolved.stderr.trim() || `git exited ${String(local.resolved.code)}`
        answers.push({
          path,
          atPin: false,
          error: true,
          reason: `${local.ref} is unreadable in ${local.owner}: ${said}`,
        })
      } else if (seen !== entry.target) {
        answers.push({
          path,
          atPin: false,
          error: false,
          reason: `${local.ref} in ${local.owner} is ${seen}, not the pin ${entry.target}`,
        })
      } else {
        answers.push({ path, atPin: true, error: false, reason: `${local.ref} in ${local.owner} is the pin` })
      }
    } catch (error) {
      // The one refusal that is a decline, not a failure: a branch only the remote can name, which this never asks.
      const code = (error as { resultDetail?: { code?: unknown } }).resultDetail?.code
      answers.push({
        path,
        atPin: false,
        error: code !== "submodule-branch-not-local",
        reason: error instanceof Error ? error.message : String(error),
      })
    }
  }
  return answers
}

function submoduleMainError(
  submodule: string,
  path: string,
  pin: string,
  args: readonly string[],
  result: GitProcessResult,
): Error & Readonly<{ resultDetail: GitResultDetail }> {
  return operationError(
    submodule,
    "read-submodule-main",
    args,
    result,
    obviousDetail(
      "submodule-main-unreadable",
      `Submodule main for ${path} could not be read while inspecting gitlink ${pin}.`,
      `git -C ${submodule} ${args.join(" ")}`,
      `Repair access to the configured submodule branch named in the Git command, then rerun the same git super merge command.`,
      "the submodule writer",
      { paths: [path], objectIds: [pin], phase: "read-submodule-main" },
    ),
  )
}

function obviousDetail(
  code: string,
  subject: string,
  evidence: string,
  next: string,
  owner: string | undefined,
  extra: Partial<GitResultDetail> = {},
): GitResultDetail {
  return {
    code,
    phase: extra.phase ?? "preflight",
    message: `${code}: ${subject}; evidence: ${evidence}; next: ${next}${owner === undefined ? "" : `; owner: ${owner}`}`,
    subject,
    evidence,
    next,
    ...(owner === undefined ? {} : { owner }),
    remedy: next,
    ...extra,
  }
}

function resultDetailFromGit(
  code: string,
  phase: string,
  repository: string,
  args: readonly string[],
  result: GitProcessResult,
  subject?: string,
  evidence?: string,
  next?: string,
  owner?: string,
  extra: Partial<GitResultDetail> = {},
): GitResultDetail {
  const gitMessage = result.timedOut
    ? `git ${args.join(" ")} timed out in ${repository}`
    : `git ${args.join(" ")} failed in ${repository} (exit ${result.code})${result.stderr ? `: ${result.stderr}` : ""}`
  const detail = obviousDetail(
    code,
    subject ?? gitMessage,
    evidence ?? `git -C ${repository} ${args.join(" ")}`,
    next ?? "Resolve the reported Git condition, then rerun the same git super merge command.",
    owner ?? "the caller",
    { ...extra, phase },
  )
  return subject === undefined ? detail : { ...detail, message: `${detail.message}; git: ${gitMessage}` }
}

function operationError(
  repository: string,
  phase: string,
  args: readonly string[],
  result: GitProcessResult,
  detail?: GitResultDetail,
): Error & Readonly<{ resultDetail: GitResultDetail }> {
  const resultDetail = detail ?? resultDetailFromGit("git-failed", phase, repository, args, result)
  return Object.assign(new Error(resultDetail.message), { resultDetail })
}

function resultError(error: unknown, phase: string): GitResultDetail {
  if (typeof error === "object" && error !== null && "resultDetail" in error) {
    return (error as { resultDetail: GitResultDetail }).resultDetail
  }
  if (error instanceof Error && error.message.includes("worktree mutation lock is busy")) {
    return obviousDetail(
      "mutation-lock-busy",
      error.message,
      "the repository-scoped writer lock",
      "Wait for the named holder to finish, then rerun the same git super merge command.",
      "the current lock holder",
      { phase: "acquire-mutation-lock" },
    )
  }
  return obviousDetail(
    "unexpected-error",
    error instanceof Error ? error.message : String(error),
    phase,
    "Inspect the named phase and retry only after its underlying condition is understood.",
    "the caller",
    { phase },
  )
}

function failed(
  root: string,
  gitlinks: readonly SuperMergeGitlinkResult[],
  detail: GitResultDetail,
  checkouts: readonly SuperMergeCheckoutResult[] = [],
): SuperMergeResult {
  return {
    state: "failed",
    partial: false,
    detail,
    gitlinks,
    ...(checkouts.length === 0 ? {} : { checkouts }),
    repositories: [{ repository: root, state: "failed", detail, refs: [] }],
  }
}

function partial(
  root: string,
  commit: string | undefined,
  gitlinks: readonly SuperMergeGitlinkResult[],
  detail: GitResultDetail,
  checkouts: readonly SuperMergeCheckoutResult[] = [],
): SuperMergeResult {
  const repository: GitSuperRepositoryResult = { repository: root, state: "updated", detail, refs: [] }
  return {
    state: "failed",
    partial: true,
    detail,
    ...(commit === undefined ? {} : { commit }),
    gitlinks,
    ...(checkouts.length === 0 ? {} : { checkouts }),
    repositories: [repository],
  }
}

async function run(
  git: GitProcess,
  repository: string,
  args: readonly string[],
  timeoutMs: number,
  stdin?: string,
): Promise<GitProcessResult> {
  return git.run({ repo: repository, args, timeoutMs, ...(stdin === undefined ? {} : { stdin }) })
}

async function required(
  git: GitProcess,
  repository: string,
  args: readonly string[],
  phase: string,
  timeoutMs: number,
  stdin?: string,
): Promise<string> {
  const result = await run(git, repository, args, timeoutMs, stdin)
  if (result.code !== 0 || result.timedOut || result.failure !== undefined) {
    throw operationError(repository, phase, args, result)
  }
  return result.stdout.trim()
}

async function lockDirectory(git: GitProcess, repository: string, timeoutMs: number): Promise<string> {
  const commonDir = await required(
    git,
    repository,
    ["rev-parse", "--git-common-dir"],
    "locate-mutation-lock",
    timeoutMs,
  )
  const root = isAbsolute(commonDir) ? commonDir : resolve(repository, commonDir)
  return join(root, "yrd-worktree-mutations")
}
