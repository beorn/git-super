import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs"
import { createHash, randomUUID } from "node:crypto"
import { spawnSync } from "node:child_process"
import { setTimeout as delay } from "node:timers/promises"
import { appendFile, link, lstat, readFile, rm, rmdir, writeFile } from "node:fs/promises"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { fileURLToPath } from "node:url"
import { tmpdir } from "node:os"
import * as removely from "removely"
import type { PathHolderCensus } from "removely"
import { acquireExclusive, DEFAULT_MUTATION_LOCK_WAIT_MS, type WriterLock } from "./exclusive.ts"
import {
  acquireRemovalWriterLeases,
  assertExcludedRemovalCustody,
  assertRetainRoot,
  inspectRemovalStatusWithGit,
  prepareRemovalBorrowers,
  prepareWorktreeModulesRetention,
  readStoredManifest,
  rehomeBorrowers,
  checkRemovalExecution,
  notRetainedRemovalProof,
  retainedCopyOf,
  deleteStagedTree,
  type ComponentCustodyProof,
  WALK_NOT_RUN,
  type RemovalExecution,
  type RetentionPublicationDecision,
  type WorktreeRemovalProof,
  type WorktreeRetention,
} from "./worktree-removal.ts"
export { inspectRemovalStatus, inspectRemovalStatusWithGit, type PathCustodyOptions } from "./worktree-removal.ts"
import { compactRetainedModules, type CompactionResult } from "./retention-compact.ts"
import {
  describeVerdict,
  fetchRemotesIn,
  nothingUnpublished,
  type NothingUnpublishedVerdict,
} from "./nothing-unpublished.ts"
import { cleanGitEnvironment, cleanGitRepositoryEnvironment, probeRepository } from "./git.ts"
import { createLocalGitProcess, type GitProcess, type GitProcessResult } from "./process.ts"
import {
  readReflogEntries,
  scanContents,
  type ComponentGitSource,
  type GitRun,
  type GitRunOptions,
  type GitRunResult,
  type GitStreamFactory,
} from "./retention-contents.ts"
import {
  componentHeads,
  custodyIdentityError,
  isPolicyRef,
  scanCustody,
  type CustodyTarget,
  type WitnessIdentity,
} from "./retention-custody.ts"

/** Kept on this module's surface: the 37455-A head census moved to the custody module (37792) but its callers did not. */
export { componentHeads }
import { alternateEntries, alternatesLineage } from "./alternates.ts"
import { createProgressReporter } from "./progress.ts"
import {
  fileRefDeleteRequest,
  packedRefsLockRefusal,
  type RefDeleteCustody,
  type RefDeleteEnvLink,
} from "./ref-delete-requests.ts"
import { shellQuote } from "./shell-command.ts"
import { WORKTREE_COMMIT_REF_PREFIX } from "./archive-ref.ts"
import { describeKeptCommit, keepComponentCommits } from "./keep-commits.ts"
import { removalWork, type RemovalWorkCheck } from "./removal-work.ts"
import { materializeSubmodulesWithProcess } from "./submodules.ts"
import type { IgnoredAllowlist, SuperStatusResult } from "./status.ts"
import { driveAsync, statusWithGit } from "./status-traversal.ts"
import { removalBorrowers } from "./worktree-administration.ts"
import {
  assertModuleRefsRecoverable,
  describeModuleStores,
  inspectDestroyedModuleStores,
  inspectModuleStores,
  type ModuleStore,
} from "./module-store-custody.ts"

export type GitResult = Readonly<{ code: number; stdout: string; stderr: string }>
export type Git = ReturnType<typeof createGit>

type NestedCheckout = NonNullable<WorktreeRemovalProof["nestedCheckouts"]>[number]
type NestedCheckoutIdentity = Pick<NestedCheckout, "path" | "component" | "sha" | "insideRoot">

const { inspectPathHolderCensus, isStrictlyInside } = removely
// The standalone package still pins Removely 0.5. Incomplete reads remain a refusal there.
const explainIncompleteCensus =
  "explainIncompleteCensus" in removely
    ? (removely.explainIncompleteCensus as (census: PathHolderCensus) => {
        exempted: readonly string[]
        unexplained: readonly { pid?: number; cause: string }[]
      })
    : undefined

async function inspectNestedCheckoutHolders(
  candidates: readonly NestedCheckoutIdentity[],
  execution: RemovalExecution,
) {
  const observations: NestedCheckout[] = []
  const refusals: string[] = []
  for (const candidate of candidates) {
    checkRemovalExecution(execution)
    const censusAt = new Date().toISOString()
    let refusal: string | undefined
    const census = await inspectPathHolderCensus(candidate.path, {
      scope: "same-uid",
      ...(execution.signal === undefined ? {} : { signal: execution.signal }),
      ...(execution.remainingMs === undefined ? {} : { deadlineMs: Math.min(2_000, execution.remainingMs()) }),
    }).catch((error: unknown) => {
      refusal = `census incomplete (${error instanceof Error ? error.message : String(error)})`
      return undefined
    })
    checkRemovalExecution(execution)
    const scopeExclusions = ["other hosts and containers", "processes entering after the census"]
    if (census?.coverage.platform === "linux") {
      scopeExclusions.push(`other-UID processes: ${census.coverage.processes.excluded}, not inspected`)
      if (!census.coverage.complete) {
        const explanation = explainIncompleteCensus?.(census)
        const unexplained = explanation?.unexplained ?? census.coverage.unreadable ?? []
        scopeExclusions.push(...(explanation?.exempted ?? []))
        if (explanation === undefined || unexplained.length > 0) {
          const pids = unexplained.flatMap(({ pid }) => (pid === undefined ? [] : [pid]))
          refusal =
            pids.length > 0
              ? `census incomplete: ${pids.length} ${pids.length === 1 ? "PID" : "PIDs"} unreadable (${pids.join(", ")})`
              : "census incomplete"
          if (explanation === undefined) refusal += ": this Removely version cannot explain census gaps"
          else if (pids.length === 0) refusal += `: ${explanation.unexplained.map(({ cause }) => cause).join(", ")}`
        }
      }
    }
    if (refusal !== undefined) refusals.push(`${candidate.path}: ${refusal}; checkout kept`)
    const holders: NestedCheckout["holders"][number][] = []
    for (const holder of census?.holders ?? []) {
      if (holder.target !== candidate.path && !isStrictlyInside(holder.target, candidate.path)) continue
      const kind =
        holder.source === "cwd"
          ? "cwd"
          : holder.source === "fd/maps"
            ? "map"
            : holder.source.startsWith("fd/")
              ? "fd"
              : undefined
      if (kind === undefined || holders.some((row) => row.pid === holder.pid && row.kind === kind)) continue
      holders.push({ pid: holder.pid, kind })
      refusals.push(`${candidate.path}: pid ${holder.pid} holds ${kind}; checkout kept`)
    }
    observations.push({
      ...candidate,
      disposition: "refused",
      holders,
      censusAt,
      scopeExclusions,
      ...(refusal === undefined ? {} : { refusal }),
    })
  }
  return { observations, refusals }
}

type AdminRecoveryFile = Readonly<{ path: string; content: string }>
type AdminRecoveryReport = Readonly<{
  state: "admin-incomplete" | "complete"
  path: string
  head: string
  writes: readonly AdminRecoveryFile[]
  applied: boolean
  status?: string
}>
type AdminRecovery = Readonly<{
  retained: string
  taskRef: string
  apply?: boolean
  report: (proof: AdminRecoveryReport) => unknown
}>

async function readAdminFile(path: string): Promise<string | undefined> {
  try {
    if (!(await lstat(path)).isFile()) throw new Error(`worktree administration file '${path}' is not a regular file`)
    return (await readFile(path, "utf8")).replace(/\r?\n$/u, "")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
    throw error
  }
}

async function planAdminRecovery(git: Git, repo: string, common: string, path: string, repair: AdminRecovery) {
  const checkout = realpathSync(path)
  if (checkout !== resolve(path)) throw new Error(`worktree '${path}' is redirected`)
  const gitfile = join(checkout, ".git")
  const pointer = /^gitdir: ([^\r\n]+)$/u.exec((await readAdminFile(gitfile)) ?? "")?.[1]
  if (pointer === undefined) throw new Error(`worktree '${checkout}' has no readable gitfile`)
  const admin = resolve(checkout, pointer)
  if (dirname(admin) !== join(common, "worktrees") || realpathSync(admin) !== admin) {
    throw new Error(`worktree '${checkout}' points outside the owning administration: '${admin}'`)
  }
  const backlink = await readAdminFile(join(admin, "gitdir"))
  if (backlink === undefined || resolve(admin, backlink) !== gitfile) {
    throw new Error(`worktree administration '${admin}' does not point back to '${gitfile}'`)
  }
  const stored = readStoredManifest(repair.retained)
  if (!stored.ok) throw new Error(`cannot restore '${checkout}' from retained manifest: ${stored.reason}`)
  const head = stored.manifest.head
  if (stored.manifest.path !== checkout || typeof head !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) {
    throw new Error(`retained manifest in '${repair.retained}' does not identify '${checkout}' and its commit`)
  }
  if (!repair.taskRef.startsWith("refs/heads/")) throw new Error(`recovery needs a full task branch ref`)
  await git.text(repo, ["check-ref-format", repair.taskRef])
  if ((await git.text(repo, ["rev-parse", "--verify", `${repair.taskRef}^{commit}`])) !== head) {
    throw new Error(`retained manifest head ${head} disagrees with task ref '${repair.taskRef}'`)
  }
  const otherHolder = (await listWorktrees(git, repo)).find(
    (row) => row.branch === repair.taskRef && row.path !== checkout,
  )
  if (otherHolder !== undefined) {
    throw new Error(`task ref '${repair.taskRef}' is already checked out in '${otherHolder.path}'`)
  }
  const commonFile = join(admin, "commondir")
  const headFile = join(admin, "HEAD")
  const previousCommon = await readAdminFile(commonFile)
  const previousHead = await readAdminFile(headFile)
  if (previousCommon !== undefined && (previousCommon === "" || resolve(admin, previousCommon) !== common)) {
    throw new Error(`existing '${commonFile}' does not identify the owning repository '${common}'`)
  }
  if (previousHead !== undefined && previousHead !== head && previousHead !== `ref: ${repair.taskRef}`) {
    throw new Error(`existing '${headFile}' disagrees with retained manifest head ${head}`)
  }
  const writes: AdminRecoveryFile[] = []
  if (previousCommon === undefined) writes.push({ path: commonFile, content: `${common}\n` })
  if (previousHead === undefined) writes.push({ path: headFile, content: `ref: ${repair.taskRef}\n` })
  return { path: checkout, head, writes }
}

export type ComponentCustodyPolicy = Readonly<{
  primaryRoot: string
  targetBranch: string
  /**
   * `false` leaves out the walk over every commit of every component, and keeps the census, the freshness check and the
   * leases. With its list the walk doesn't finish within its two minutes on our folders (#48698); #48697 replaces it.
   */
  walk?: false
}>

/**
 * #40856: a local-only route promises no network access, and the component-custody proof reads each component
 * remote advertisement to compute freshness. Those cannot both be true, so the pair is refused by name before any
 * Git or lease. A dry run is a local-only route (a preview must not reach a remote), so it is refused too rather than
 * silently dropping the custody request.
 */
export function assertLocalOnlyExcludesComponentCustody(
  localOnlyRoute: boolean,
  componentCustody: ComponentCustodyPolicy | undefined,
): void {
  if (!localOnlyRoute || componentCustody === undefined) return
  throw new Error(
    "worktree removal refused: a local-only route (--local-only, or a --dry-run, which implies it) cannot also ask for component custody - custody freshness reads each component remote advertisement, which a local-only route promises never to contact; run the custody proof without a local-only route, or drop componentCustody. Nothing was read or changed.",
  )
}

export type ComponentCustodyRefusal = Readonly<{
  status: "blocked" | "unknown"
  component: string
  source: string
  detail: string
  oid?: string
  /** Present only when status === "blocked" and pre-proof and post-proof freshness reads agreed. */
  fingerprint?: string
}>
export type ComponentCustodyFreshness =
  | Readonly<{ status: "ok"; fingerprint: string }>
  | Readonly<{ status: "unknown"; source: string; detail: string }>

// 3: Gate 4 roots exclude refs/remotes/**, logs/refs/remotes/** and FETCH_HEAD (#31771), so every refusal
// stored under the old roots is proved again.
export const CUSTODY_FRESHNESS_SCHEMA_VERSION = 3

export type CustodyFreshnessInputId =
  | "schemaVersion"
  | "policy.targetBranch"
  | "census.fingerprint"
  | "witness.scope"
  | "witness.objectFormat"
  | "witness.shallow"
  | "witness.alternatesContent"
  | "witness.refs"
  | "component.head"
  | "component.refs"
  | "component.reflogs"
  | "component.pseudoRefs"
  | "component.indexStat"
  | "component.alternatesContent"
  | "component.privateObjectStore"

export const CUSTODY_FRESHNESS_INPUT_SPEC: readonly Readonly<{
  input: CustodyFreshnessInputId
  reason: string
}>[] = Object.freeze([
  {
    input: "schemaVersion",
    reason:
      "bumping the freshness schema version deterministically invalidates every stored custody refusal fingerprint",
  },
  {
    input: "policy.targetBranch",
    reason:
      "the target branch selects which surviving primary branch and remote-tracking ref can witness component commits",
  },
  {
    input: "census.fingerprint",
    reason:
      "the component population, Git-store identities, alternates closure, witness stores, and external owners define the proof boundary",
  },
  {
    input: "witness.scope",
    reason:
      "a blocked refusal on component C scopes witnessStores to C's primary witness store W(C) from census.witnessStoreByComponent (while a '.' refusal retains the full witness set); a later W(C') change for C' != C can only add a refusal (making the named component stale, never the blocked outcome)",
  },
  {
    input: "witness.objectFormat",
    reason: "Gate 5 requires each witness store to match the candidate component object format",
  },
  {
    input: "witness.shallow",
    reason: "Gate 5 refuses a shallow witness repository because its reachable graph is incomplete",
  },
  {
    input: "witness.alternatesContent",
    reason:
      "changes to a witness store's objects/info/alternates change its transitive object closure and removal-set disjointness",
  },
  {
    input: "witness.refs",
    reason:
      "changes to refs/heads/<targetBranch>, refs/remotes/origin/<targetBranch>, or primary pin refs in a witness store can publish or unpublish a blocked commit",
  },
  {
    input: "component.head",
    reason: "HEAD is a Gate 4 root OID whose commit must be witnessed in the surviving primary store",
  },
  {
    input: "component.refs",
    reason: "every ref in a candidate component outside refs/remotes/** is a Gate 4 root OID",
  },
  {
    input: "component.reflogs",
    reason: "every reflog oldOid/newOid outside logs/refs/remotes/** in a candidate component is a Gate 4 root OID",
  },
  {
    input: "component.pseudoRefs",
    reason:
      "ORIG_HEAD, MERGE_HEAD, CHERRY_PICK_HEAD, REBASE_HEAD, BISECT_HEAD, and BISECT_LOG in a candidate component are Gate 4 root OIDs; FETCH_HEAD is not a root but stays a freshness input",
  },
  {
    input: "component.indexStat",
    reason: "the candidate component index holds Gate 4 stage root OIDs",
  },
  {
    input: "component.alternatesContent",
    reason: "a candidate component's objects/info/alternates changes its effective commit inventory",
  },
  {
    input: "component.privateObjectStore",
    reason:
      "packs and loose objects in a private component-owned object store (excluded when shared with other worktrees) can introduce or remove dangling commits",
  },
])

export type CustodyFreshnessMaterial = Readonly<{
  schemaVersion: number
  targetBranch: string
  censusFingerprint: string
  witnessStores: readonly Readonly<{
    store: string
    objectFormat: string
    shallow: string
    alternatesContent: string | null
    refs: readonly string[]
  }>[]
  components: readonly Readonly<{
    component: string
    gitDir: string
    objectDirectory: string
    head: string | null
    refs: readonly string[]
    reflogs: readonly Readonly<{ path: string; sha256: string }>[]
    pseudoRefs: readonly Readonly<{ name: string; oids: readonly string[] }>[]
    indexStat: string
    alternatesContent: string | null
    privateObjectStore: Readonly<{
      packs: readonly string[]
      looseObjects: readonly string[]
    }> | null
  }>[]
}>

export function hashCustodyFreshnessMaterial(material: CustodyFreshnessMaterial): string {
  return createHash("sha256").update(JSON.stringify(material)).digest("hex")
}

/**
 * Scope a collected CustodyFreshnessMaterial to the witness store W(C) of the blocked component C (#31206, @cto 27873fd8).
 *
 * Soundness: the custody loop runs scanCustody(path, [component], [W(component)]) per component and breaks at the
 * first failure. A blocked refusal on C is therefore a function of censusFingerprint, every candidate component's
 * own material (head, refs, reflogs, pseudoRefs, indexStat, alternatesContent, privateObjectStore), and W(C)'s refs;
 * W(C') for C' != C enters only other components' scans, so with those inputs unchanged the full proof cannot pass.
 * Two consequences: (1) a later W(C') change for C' != C can only add a refusal (the named component may then be
 * stale, the blocked outcome is not), and (2) a "." refusal (recensus, root-reference integrity, inventory) keeps
 * the full witness set.
 */
export function scopeCustodyFreshnessMaterial(
  material: CustodyFreshnessMaterial,
  witnessStoreByComponent: readonly Readonly<{ component: string; store: string }>[],
  component?: string,
):
  | Readonly<{ status: "ok"; material: CustodyFreshnessMaterial; fingerprint: string }>
  | Readonly<{ status: "unknown"; source: string; detail: string }> {
  if (component === undefined || component === ".") {
    return {
      status: "ok",
      material,
      fingerprint: hashCustodyFreshnessMaterial(material),
    }
  }
  const store = witnessStoreByComponent.find((entry) => entry.component === component)?.store
  const witnessEntry = store === undefined ? undefined : material.witnessStores.find((entry) => entry.store === store)
  if (store === undefined || witnessEntry === undefined) {
    return {
      status: "unknown",
      source: "persistent primary object store",
      detail: `no exact primary witness store was resolved for component ${component}`,
    }
  }
  const scopedMaterial: CustodyFreshnessMaterial = {
    ...material,
    witnessStores: [witnessEntry],
  }
  return {
    status: "ok",
    material: scopedMaterial,
    fingerprint: hashCustodyFreshnessMaterial(scopedMaterial),
  }
}
const COMPONENT_QUERY_MAX_BYTES = 64 * 1024 * 1024
const COMPONENT_QUERY_MAX_LINES = 1_000_000
// A hard aggregate stream byte bound keeps a huge object graph from consuming unbounded disk.
const COMPONENT_STREAM_MAX_BYTES = 512 * 1024 * 1024
const COMPONENT_STREAM_MAX_LINES = 20_000_000

function incompleteSelectedRun(message: string, timedOut = false): GitRunResult {
  return { code: 1, stdout: "", stderr: message, ...(timedOut ? { timedOut: true } : {}) }
}

/** A fail-closed, selected GitProcess adapter for Gate 4/5; every answer is bounded. */
export function selectedCustodyAdapters(
  gitProcess: GitProcess,
  repo: string,
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  deadline: number,
): Readonly<{ run: GitRun; stream: GitStreamFactory }> {
  const baseEnv = {
    ...cleanGitRepositoryEnvironment(environment),
    GIT_NO_REPLACE_OBJECTS: "1",
    GIT_NO_LAZY_FETCH: "1",
    GIT_OPTIONAL_LOCKS: "0",
  }
  const remaining = (): number => deadline - Date.now()
  const stream: GitStreamFactory = (args, streamOptions = {}) => {
    const left = remaining()
    if (left <= 0) throw new Error("component custody proof deadline is exhausted")
    if (gitProcess.stream === undefined) {
      throw new Error("selected Git process does not support bounded output streaming")
    }
    if (streamOptions.stdin !== undefined && gitProcess.streamsInput !== true) {
      throw new Error(
        `selected Git process can't hand input to a streamed read, so nothing was read: git ${args.join(" ")}`,
      )
    }
    const selectedSignal = streamOptions.signal ?? signal
    return gitProcess.stream({
      repo,
      args,
      env: {
        ...baseEnv,
        ...streamOptions.env,
        GIT_NO_REPLACE_OBJECTS: "1",
        GIT_NO_LAZY_FETCH: "1",
        GIT_OPTIONAL_LOCKS: "0",
      },
      ...(selectedSignal === undefined ? {} : { signal: selectedSignal }),
      timeoutMs: Math.min(streamOptions.timeoutMs ?? Number.POSITIVE_INFINITY, left),
      maxBytes: Math.min(streamOptions.maxBytes ?? COMPONENT_STREAM_MAX_BYTES, COMPONENT_STREAM_MAX_BYTES),
      maxLines: Math.min(streamOptions.maxLines ?? COMPONENT_STREAM_MAX_LINES, COMPONENT_STREAM_MAX_LINES),
      ...(streamOptions.framing === undefined ? {} : { framing: streamOptions.framing }),
      ...(streamOptions.onQueueHighWater === undefined ? {} : { onQueueHighWater: streamOptions.onQueueHighWater }),
      ...(streamOptions.stdin === undefined ? {} : { stdin: streamOptions.stdin }),
    })
  }
  const run: GitRun = async (args, options: GitRunOptions = {}) => {
    const left = remaining()
    if (left <= 0) return incompleteSelectedRun("component custody proof deadline is exhausted", true)
    if (gitProcess.stream === undefined) {
      return incompleteSelectedRun("selected Git process does not support bounded output streaming")
    }
    // Only existing NUL-producing query verbs opt in. Stop at the path separator:
    // a filename named -z or --null must never select a different protocol.
    let commandIndex = 0
    while (commandIndex < args.length) {
      const argument = args[commandIndex]
      if (argument === undefined || !argument.startsWith("-")) break
      commandIndex += ["-C", "-c", "--git-dir", "--work-tree"].includes(argument) ? 2 : 1
    }
    const pathSeparator = args.indexOf("--", commandIndex)
    const queryOptions = args.slice(commandIndex + 1, pathSeparator === -1 ? undefined : pathSeparator)
    const nul =
      ["ls-files", "ls-tree", "config", "worktree", "status", "diff"].includes(args[commandIndex] ?? "") &&
      queryOptions.some((arg) => arg === "-z" || arg === "--null")
    let bounded
    try {
      bounded = stream(args, {
        ...(nul ? { framing: "nul" } : {}),
        ...(options.env === undefined ? {} : { env: options.env }),
        ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
        maxBytes: COMPONENT_QUERY_MAX_BYTES,
        maxLines: COMPONENT_QUERY_MAX_LINES,
      })
    } catch (error) {
      return incompleteSelectedRun(
        `selected bounded Git query could not start: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const lines: string[] = []
    let bytes = 0
    let outputExceeded = false
    let streamFailure: string | undefined
    try {
      for await (const line of bounded.lines) {
        bytes += Buffer.byteLength(line, "utf8") + (nul ? 0 : 1)
        if (bytes > COMPONENT_QUERY_MAX_BYTES || lines.length >= COMPONENT_QUERY_MAX_LINES) {
          outputExceeded = true
          continue
        }
        lines.push(line)
      }
    } catch (error) {
      streamFailure = `selected bounded Git query stream failed: ${String(error)}`
    }
    const outcome = await bounded.outcome
    if (streamFailure !== undefined) return incompleteSelectedRun(streamFailure)
    if (Date.now() >= deadline) return incompleteSelectedRun("component custody proof deadline is exhausted", true)
    if (outcome.timedOut || outcome.capped || outputExceeded) {
      return incompleteSelectedRun(
        outcome.timedOut
          ? `selected Git query timed out: ${outcome.stderr}`
          : `selected Git query exceeded its output cap: repository=${JSON.stringify(repo)} argv=${JSON.stringify(["git", "-C", repo, ...args])}: ${outcome.stderr}`,
        outcome.timedOut,
      )
    }
    if (outcome.code === 0 && outcome.stderr !== "") {
      return incompleteSelectedRun(`selected Git query wrote stderr: ${outcome.stderr}`)
    }
    return {
      code: outcome.code ?? 1,
      stdout: lines.join(nul ? "" : "\n"),
      stderr: outcome.stderr,
    }
  }
  return { run, stream }
}

type ComponentIdentity = Readonly<{
  component: string
  gitDir: string
  commonDir: string
  objectDirectory: string
  workTree: string
}>

type ComponentCensus = Readonly<{
  sources: readonly ComponentGitSource[]
  identities: readonly ComponentIdentity[]
  witnessStores: readonly string[]
  witnessStoreByComponent: readonly Readonly<{ component: string; store: string }>[]
  alternateStores: readonly string[]
  externalOwners: readonly string[]
  removal: readonly string[]
  fingerprint: string
}>

async function buildComponentCensus(
  input: Readonly<{
    git: Git
    adapters: Readonly<{ run: GitRun; stream: GitStreamFactory }>
    repo: string
    worktree: string
    rootGitDir: string
    excludedSubmodules: readonly string[]
    policy: ComponentCustodyPolicy
    deadline: number
  }>,
): Promise<ComponentCensus> {
  const remaining = (): number => {
    const left = input.deadline - Date.now()
    if (left <= 0) throw custodyIdentityError("shared proof deadline is exhausted")
    return left
  }
  const query = async (cwd: string, args: readonly string[]): Promise<string> => {
    const result = await input.adapters.run(["-C", cwd, ...args])
    if (result.code !== 0) {
      throw custodyIdentityError(`${cwd}: ${result.stderr.trim() || `git ${args.join(" ")} failed`}`)
    }
    remaining()
    return result.stdout.trim()
  }
  const boundedGit: Pick<Git, "run"> = {
    run: async (cwd, args, allowFailure = false, _timeoutMs, options) => {
      const result = await input.adapters.run(["-C", cwd, ...args], {
        timeoutMs: remaining(),
        ...(options?.env === undefined ? {} : { env: options.env }),
      })
      if (
        result.timedOut === true ||
        result.stderr.startsWith("selected ") ||
        result.stderr.startsWith("component custody proof deadline")
      ) {
        throw custodyIdentityError(`${cwd}: ${result.stderr || "selected Git query did not complete"}`)
      }
      if (!allowFailure && result.code !== 0) {
        throw custodyIdentityError(`${cwd}: ${result.stderr.trim() || `git ${args.join(" ")} exited ${result.code}`}`)
      }
      return result
    },
  }
  const canonical = (value: string, label: string): string => {
    try {
      return realpathSync(value)
    } catch (error) {
      throw custodyIdentityError(
        `${label} ${value} is missing or redirected: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  const removal = [canonical(input.worktree, "removal checkout"), canonical(input.rootGitDir, "removal Git directory")]
  const withinRemoval = (path: string): boolean =>
    removal.some((root) => {
      const part = relative(root, path)
      return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
    })
  const branch = await input.adapters.run(["check-ref-format", "--branch", input.policy.targetBranch])
  if (branch.code !== 0) {
    throw custodyIdentityError(`target branch ${JSON.stringify(input.policy.targetBranch)} is invalid`)
  }
  const status = await statusWithGit(
    { repo: input.worktree, excludedSubmodules: input.excludedSubmodules },
    boundedGit,
    remaining(),
  )
  if (status.uninitializedSubmodules.length > 0 || status.submoduleProblems.length > 0) {
    throw custodyIdentityError(
      [
        ...status.uninitializedSubmodules.map((component) => `${component}: submodule checkout is uninitialized`),
        ...status.submoduleProblems.map((entry) => `${entry.path}: ${entry.kind}: ${entry.reason}`),
      ].join("; "),
    )
  }
  const unaccounted = status.notCompared
  if (unaccounted.length > 0) {
    throw custodyIdentityError(unaccounted.map((entry) => `${entry.path}: ${entry.message}`).join("; "))
  }
  const primaryStatus = await statusWithGit(
    { repo: input.policy.primaryRoot, excludedSubmodules: input.excludedSubmodules },
    boundedGit,
    remaining(),
  )
  if (primaryStatus.uninitializedSubmodules.length > 0 || primaryStatus.submoduleProblems.length > 0) {
    throw custodyIdentityError(
      `persistent primary: ${[
        ...primaryStatus.uninitializedSubmodules.map(
          (component) => `${component}: submodule checkout is uninitialized`,
        ),
        ...primaryStatus.submoduleProblems.map((entry) => `${entry.path}: ${entry.kind}: ${entry.reason}`),
      ].join("; ")}`,
    )
  }
  const primaryUnaccounted = primaryStatus.notCompared
  if (primaryUnaccounted.length > 0) {
    throw custodyIdentityError(
      `persistent primary: ${primaryUnaccounted.map((entry) => `${entry.path}: ${entry.message}`).join("; ")}`,
    )
  }
  const primaryRepositories = new Map<string, string>([
    [".", canonical(input.policy.primaryRoot, "persistent primary root")],
  ])
  for (const entry of primaryStatus.consultedRepositories) {
    if (entry.path !== ".") {
      primaryRepositories.set(entry.path, canonical(entry.root, `primary component ${entry.path}`))
    }
  }
  const repositories = [
    { component: ".", root: canonical(input.worktree, "removal checkout") },
    ...status.consultedRepositories
      .filter((entry) => entry.path !== ".")
      .map((entry) => ({ component: entry.path, root: canonical(entry.root, `component ${entry.path}`) })),
  ]
  const identities: ComponentIdentity[] = []
  const sources: ComponentGitSource[] = []
  const objectOwners = new Map<string, string>()
  const witnessStores = new Set<string>()
  const witnessStoreByComponent: { component: string; store: string }[] = []
  const externalOwners = new Set<string>()
  const registerObjectOwner = (objectDirectory: string, commonDir: string, component: string): void => {
    const prior = objectOwners.get(objectDirectory)
    if (prior !== undefined && prior !== commonDir) {
      throw custodyIdentityError(
        `${component}: object directory ${objectDirectory} has ambiguous Git owners ${prior} and ${commonDir}`,
      )
    }
    objectOwners.set(objectDirectory, commonDir)
  }
  for (const repository of repositories) {
    remaining()
    const workTree = canonical(
      await query(repository.root, ["rev-parse", "--show-toplevel"]),
      `${repository.component} worktree`,
    )
    if (workTree !== repository.root) {
      throw custodyIdentityError(`${repository.component}: declared root ${repository.root} resolves to ${workTree}`)
    }
    const gitDir = canonical(
      await query(workTree, ["rev-parse", "--absolute-git-dir"]),
      `${repository.component} gitdir`,
    )
    const commonDir = canonical(
      await query(workTree, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      `${repository.component} common-dir`,
    )
    const objectDirectory = canonical(
      await query(workTree, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      `${repository.component} object directory`,
    )
    if (!statSync(objectDirectory).isDirectory()) {
      throw custodyIdentityError(`${repository.component}: Git object directory ${objectDirectory} is not a directory`)
    }
    registerObjectOwner(objectDirectory, commonDir, repository.component)
    if (!withinRemoval(commonDir)) externalOwners.add(commonDir)
    const source: ComponentGitSource = { component: repository.component, gitDir, workTree }
    sources.push(source)
    identities.push({ ...source, commonDir, objectDirectory })

    const registrations = parseRegisteredWorktrees(await query(commonDir, ["worktree", "list", "--porcelain", "-z"]))
    if (registrations.length === 0) {
      throw custodyIdentityError(`${repository.component}: ${commonDir} has no native worktree registration`)
    }
    // The source is a linked registration of its own store as often as it is the primary one, so rows
    // before it are compared too. A row whose directory is gone cannot be this source -- the source is
    // the checkout this census resolved above -- and skipping it must not be silent: canonical() wrapped
    // its ENOENT into a custody refusal, so one dead row aborted the whole lookup (34326). A row that
    // fails for any other reason is unproven I/O about a registration and refuses by name below.
    const vanishedSourceRegistrations: string[] = []
    const sourceRegistered = registrations.some((entry) => {
      let registeredPath: string
      try {
        registeredPath = realpathSync(entry.path)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT") {
          vanishedSourceRegistrations.push(entry.path)
          return false
        }
        throw custodyIdentityError(
          `${repository.component}: source registration ${entry.path} could not be read (${
            code ?? (error instanceof Error ? error.message : String(error))
          })`,
        )
      }
      return (
        registeredPath === workTree ||
        (repository.component !== "." && gitDir === commonDir && registeredPath === commonDir)
      )
    })
    if (!sourceRegistered) {
      throw custodyIdentityError(
        `${repository.component}: source ${workTree} has no exact native registration in ${commonDir}` +
          (vanishedSourceRegistrations.length === 0
            ? ""
            : `; ${vanishedSourceRegistrations.length} registration(s) name a directory that is gone and could not be compared (${vanishedSourceRegistrations
                .map((path) => JSON.stringify(path))
                .join(", ")})`),
      )
    }
    const selectedPrimary = primaryRepositories.get(repository.component)
    if (selectedPrimary === undefined) {
      throw custodyIdentityError(`${repository.component}: primary registration is missing`)
    }
    const primaryPath = resolve(selectedPrimary)
    if (withinRemoval(primaryPath)) {
      throw custodyIdentityError(`${repository.component}: primary ${primaryPath} is in the removal set`)
    }
    const primaryGitDir = canonical(
      await query(primaryPath, ["rev-parse", "--absolute-git-dir"]),
      `${repository.component} primary gitdir`,
    )
    const primaryCommon = canonical(
      await query(primaryPath, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      `${repository.component} primary common-dir`,
    )
    const primaryObjects = canonical(
      await query(primaryPath, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      `${repository.component} primary object directory`,
    )
    if (!statSync(primaryObjects).isDirectory()) {
      throw custodyIdentityError(
        `${repository.component}: persistent primary object directory ${primaryObjects} is not a directory`,
      )
    }
    const primaryRegistrations = parseRegisteredWorktrees(
      await query(primaryCommon, ["worktree", "list", "--porcelain", "-z"]),
    )
    // Only the FIRST native registration decides primary identity here; every later row is a linked
    // worktree whose own removal is judged where it is removed. Canonicalising all of them made one
    // dead linked registration (a /tmp tree whose directory is gone) abort custody for the whole
    // component, so no close in it could ever be certified (34326). A primary that cannot resolve
    // still refuses, by name, exactly as before.
    const [firstPrimaryRegistration] = primaryRegistrations
    const firstRegisteredPath =
      firstPrimaryRegistration === undefined
        ? undefined
        : canonical(firstPrimaryRegistration.path, `${repository.component} primary registration`)
    const primaryRegistrationIdentity =
      repository.component !== "." && primaryGitDir === primaryCommon ? primaryCommon : primaryPath
    if (firstRegisteredPath !== primaryRegistrationIdentity) {
      throw custodyIdentityError(
        `${repository.component}: persistent primary ${primaryPath} is not the first native registration in ${primaryCommon}`,
      )
    }
    if (repository.component === "." && (primaryCommon !== commonDir || primaryObjects !== objectDirectory)) {
      throw custodyIdentityError(
        `root persistent primary ${primaryPath} has Git identity ${primaryCommon}/${primaryObjects}, expected source root identity ${commonDir}/${objectDirectory}`,
      )
    }
    if (repository.component === "." && (withinRemoval(commonDir) || withinRemoval(objectDirectory))) {
      throw custodyIdentityError(
        `root persistent primary ${primaryPath} shares Git stores with the removal set: ${commonDir}/${objectDirectory}`,
      )
    }
    registerObjectOwner(primaryObjects, primaryCommon, `${repository.component} primary ${primaryGitDir}`)
    witnessStores.add(primaryObjects)
    witnessStoreByComponent.push({ component: repository.component, store: primaryObjects })
    if (!withinRemoval(primaryCommon)) externalOwners.add(primaryCommon)
  }
  const alternateStores = new Set<string>()
  const queue = [...new Set([...identities.map((entry) => entry.objectDirectory), ...witnessStores])]
  for (let index = 0; index < queue.length; index += 1) {
    remaining()
    const store = queue[index]
    if (store === undefined) continue
    const alternateFile = join(store, "info", "alternates")
    if (!existsSync(alternateFile)) continue
    const metadata = lstatSync(alternateFile)
    if (!metadata.isFile() || realpathSync(alternateFile) !== alternateFile) {
      throw custodyIdentityError(`alternate declaration ${alternateFile} is redirected or not a file`)
    }
    for (const target of alternateEntries(readFileSync(alternateFile, "utf8"), store)) {
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        throw custodyIdentityError(`${store}: alternate object store ${target} is missing or not a directory`)
      }
      const canonicalTarget = realpathSync(target)
      const owner = objectOwners.get(canonicalTarget)
      if (owner === undefined) {
        throw custodyIdentityError(`${store}: alternate ${canonicalTarget} has no exact consulted Git owner`)
      }
      if (!alternateStores.has(canonicalTarget)) {
        alternateStores.add(canonicalTarget)
        queue.push(canonicalTarget)
      }
      if (!withinRemoval(owner)) externalOwners.add(owner)
    }
  }
  // The shared traversal is also the canonical cycle/dedup check used by retention.
  await alternatesLineage([...identities.map((entry) => entry.objectDirectory), ...witnessStores], "")
  // Excluding root commits from the component ledger does not exempt the
  // surviving root store from depending on a store that removal destroys.
  const rootObjects = identities[0]?.objectDirectory
  if (rootObjects === undefined) {
    throw custodyIdentityError("root persistent primary object store is missing from the census")
  }
  const rootAlternates = await alternatesLineage([rootObjects], rootObjects, {
    allowedObjects: new Set(objectOwners.keys()),
  })
  for (const store of rootAlternates) {
    if (withinRemoval(store)) {
      throw custodyIdentityError(`root persistent primary alternate ${store} is inside the removal set`)
    }
  }
  const fingerprintValue = JSON.stringify({
    sources: identities.map(({ component, gitDir, commonDir, objectDirectory, workTree }) => ({
      component,
      gitDir,
      commonDir,
      objectDirectory,
      workTree,
    })),
    witnesses: [...witnessStores].sort(),
    witnessStoreByComponent: [...witnessStoreByComponent].sort((left, right) =>
      left.component.localeCompare(right.component),
    ),
    alternates: [...alternateStores].sort(),
    externalOwners: [...externalOwners].sort(),
  })
  return {
    sources,
    identities,
    witnessStores: [...witnessStores].sort(),
    witnessStoreByComponent: [...witnessStoreByComponent].sort((left, right) =>
      left.component.localeCompare(right.component),
    ),
    alternateStores: [...alternateStores].sort(),
    externalOwners: [...externalOwners].sort(),
    removal,
    fingerprint: createHash("sha256").update(fingerprintValue).digest("hex"),
  }
}

const FRESHNESS_PSEUDO_REFS = [
  "FETCH_HEAD",
  "ORIG_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REBASE_HEAD",
  "BISECT_HEAD",
  "BISECT_LOG",
] as const
const FRESHNESS_HEX40 = /^[0-9a-f]{40}$/u

function isFreshnessWitnessRef(ref: string, tip: string, targetBranch: string): boolean {
  if (ref === `refs/remotes/origin/${targetBranch}`) return true
  return isPolicyRef(ref, tip, targetBranch)
}

function collectReflogFiles(dir: string, found: string[] = []): string[] {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) collectReflogFiles(path, found)
    else if (entry.isFile()) found.push(path)
  }
  return found
}

type ComputedCustodyFreshness =
  | Readonly<{ status: "ok"; fingerprint: string; material: CustodyFreshnessMaterial }>
  | Readonly<{ status: "unknown"; source: string; detail: string }>

async function computeCustodyFreshness(
  input: Readonly<{
    adapters: Readonly<{ run: GitRun; stream: GitStreamFactory }>
    census: ComponentCensus
    policy: ComponentCustodyPolicy
    deadline: number
  }>,
): Promise<ComputedCustodyFreshness> {
  let currentSource = "component custody freshness"
  const fail: (source: string, message: string) => never = (source, message) => {
    currentSource = source
    throw new Error(message)
  }
  const remaining = (): number => {
    const left = input.deadline - Date.now()
    if (left <= 0) fail(currentSource, "shared proof deadline is exhausted")
    return left
  }
  const runGit = async (args: readonly string[], source: string, allowFailure = false): Promise<GitRunResult> => {
    currentSource = source
    const result = await input.adapters.run(["--no-optional-locks", "--no-replace-objects", ...args], {
      timeoutMs: remaining(),
    })
    if (
      result.timedOut === true ||
      result.stderr.startsWith("selected ") ||
      result.stderr.startsWith("component custody proof deadline")
    ) {
      fail(source, result.stderr.trim() || "selected Git query did not complete")
    }
    if (result.code === 0 && result.stderr.trim() !== "") {
      fail(source, `exited 0 with unexpected stderr: ${result.stderr.trim()}`)
    }
    if (!allowFailure && result.code !== 0) {
      fail(source, result.stderr.trim() || `git ${args.join(" ")} exited ${result.code}`)
    }
    remaining()
    return result
  }
  const readAlternatesFile = (objectDir: string, source: string): string | null => {
    currentSource = source
    const file = join(objectDir, "info", "alternates")
    if (!existsSync(file)) return null
    const metadata = lstatSync(file)
    if (!metadata.isFile() || realpathSync(file) !== file) {
      fail(source, `alternate declaration ${file} is redirected or not a file`)
    }
    return readFileSync(file, "utf8")
  }
  const withinRemoval = (path: string): boolean =>
    input.census.removal.some((root) => {
      const part = relative(root, path)
      return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
    })

  try {
    const witnessStores: CustodyFreshnessMaterial["witnessStores"][number][] = []
    for (const store of [...input.census.witnessStores].sort()) {
      remaining()
      const witnessGitDir = dirname(store)
      const formatResult = await runGit(
        [`--git-dir=${witnessGitDir}`, "rev-parse", "--show-object-format"],
        `witness object format ${witnessGitDir}`,
      )
      const objectFormat = formatResult.stdout.trim()
      if (objectFormat !== "sha1" && objectFormat !== "sha256") {
        fail(`witness object format ${witnessGitDir}`, `unsupported object format '${objectFormat}'`)
      }
      const shallowResult = await runGit(
        [`--git-dir=${witnessGitDir}`, "rev-parse", "--is-shallow-repository"],
        `witness shallow state ${witnessGitDir}`,
      )
      const shallow = shallowResult.stdout.trim()
      if (shallow !== "true" && shallow !== "false") {
        fail(`witness shallow state ${witnessGitDir}`, `unexpected shallow answer '${shallow}'`)
      }
      const alternatesContent = readAlternatesFile(store, `witness alternates ${store}`)
      const refsResult = await runGit(
        [`--git-dir=${witnessGitDir}`, "for-each-ref", "--format=%(refname)%09%(objectname)%09%(objecttype)"],
        `witness refs ${witnessGitDir}`,
      )
      const refs: string[] = []
      for (const row of refsResult.stdout.split("\n")) {
        if (row === "") continue
        const fields = row.split("\t")
        const [ref, tip, objectType] = fields
        if (
          fields.length !== 3 ||
          ref === undefined ||
          tip === undefined ||
          objectType === undefined ||
          !FRESHNESS_HEX40.test(tip) ||
          !["commit", "tag", "tree", "blob"].includes(objectType)
        ) {
          fail(`witness refs ${witnessGitDir}`, `malformed for-each-ref row: ${row.slice(0, 120)}`)
        }
        if (isFreshnessWitnessRef(ref, tip, input.policy.targetBranch)) {
          refs.push(`${ref}\t${tip}\t${objectType}`)
        }
      }
      refs.sort()
      witnessStores.push({
        store,
        objectFormat,
        shallow,
        alternatesContent,
        refs,
      })
    }

    const components: CustodyFreshnessMaterial["components"][number][] = []
    const candidateIdentities = input.census.identities
      .filter((entry) => entry.component !== ".")
      .sort((left, right) => left.component.localeCompare(right.component))
    for (const identity of candidateIdentities) {
      remaining()
      const headSource = `component HEAD ${identity.component}`
      const headResult = await runGit([`--git-dir=${identity.gitDir}`, "rev-parse", "HEAD"], headSource, true)
      let head: string | null = null
      if (headResult.code === 0) {
        const oid = headResult.stdout.trim()
        if (!FRESHNESS_HEX40.test(oid)) fail(headSource, `invalid HEAD OID '${oid}'`)
        head = oid
      } else if (!/unknown revision|Needed a single revision|ambiguous argument/u.test(headResult.stderr)) {
        fail(headSource, headResult.stderr.trim() || "rev-parse HEAD failed")
      }

      const refsSource = `component refs ${identity.component}`
      const refsResult = await runGit(
        [`--git-dir=${identity.gitDir}`, "for-each-ref", "--format=%(refname)%09%(objectname)%09%(symref)"],
        refsSource,
      )
      const refs: string[] = []
      for (const row of refsResult.stdout.split("\n")) {
        if (row === "") continue
        const [ref, tip] = row.split("\t")
        if (ref === undefined || tip === undefined || !FRESHNESS_HEX40.test(tip)) {
          fail(refsSource, `malformed for-each-ref row: ${row.slice(0, 120)}`)
        }
        refs.push(row)
      }
      refs.sort()

      const reflogsSource = `component reflogs ${identity.component}`
      currentSource = reflogsSource
      const logsDir = join(identity.gitDir, "logs")
      const reflogs: { path: string; sha256: string }[] = []
      if (existsSync(logsDir)) {
        const files = collectReflogFiles(logsDir).sort()
        for (const file of files) {
          remaining()
          for (const _entry of readReflogEntries(file)) {
            // Validates every record via the shared reflog decoder.
          }
          const content = readFileSync(file, "utf8")
          reflogs.push({
            path: relative(identity.gitDir, file).split(sep).join("/"),
            sha256: createHash("sha256").update(content).digest("hex"),
          })
        }
      }

      const pseudoSource = `component pseudo-refs ${identity.component}`
      currentSource = pseudoSource
      const pseudoRefs: { name: string; oids: readonly string[] }[] = []
      for (const name of FRESHNESS_PSEUDO_REFS) {
        const path = join(identity.gitDir, name)
        if (!existsSync(path)) continue
        const metadata = lstatSync(path)
        if (!metadata.isFile()) fail(pseudoSource, `pseudo-ref ${path} is not a regular file`)
        const content = readFileSync(path, "utf8")
        const found = (content.match(/[0-9a-f]{40}/gu) ?? []).filter((oid) => FRESHNESS_HEX40.test(oid))
        if (found.length === 0 && content.trim() !== "") {
          fail(pseudoSource, `pseudo-ref ${path} holds no object id`)
        }
        pseudoRefs.push({ name, oids: found })
      }

      const indexSource = `component index ${identity.component}`
      currentSource = indexSource
      const indexPath = join(identity.gitDir, "index")
      let indexStat = "absent"
      if (existsSync(indexPath)) {
        const stat = statSync(indexPath, { bigint: true })
        indexStat = `${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`
      }

      const alternatesContent = readAlternatesFile(
        identity.objectDirectory,
        `component alternates ${identity.component}`,
      )

      const privateStore =
        withinRemoval(identity.objectDirectory) &&
        identity.commonDir === identity.gitDir &&
        !input.census.witnessStores.includes(identity.objectDirectory) &&
        !input.census.externalOwners.includes(identity.commonDir)
      let privateObjectStore: { packs: readonly string[]; looseObjects: readonly string[] } | null = null
      if (privateStore) {
        const storeSource = `component private object store ${identity.component}`
        currentSource = storeSource
        const packs: string[] = []
        const packDir = join(identity.objectDirectory, "pack")
        if (existsSync(packDir)) {
          for (const entry of readdirSync(packDir, { withFileTypes: true })) {
            if (!entry.isFile()) continue
            const stat = statSync(join(packDir, entry.name))
            packs.push(`${entry.name}:${stat.size}`)
          }
          packs.sort()
        }
        const looseObjects: string[] = []
        for (const entry of readdirSync(identity.objectDirectory, { withFileTypes: true })) {
          if (!entry.isDirectory() || !/^[0-9a-f]{2}$/u.test(entry.name)) continue
          remaining()
          const fanoutDir = join(identity.objectDirectory, entry.name)
          for (const obj of readdirSync(fanoutDir, { withFileTypes: true })) {
            if (!obj.isFile()) continue
            looseObjects.push(`${entry.name}/${obj.name}`)
          }
        }
        looseObjects.sort()
        privateObjectStore = { packs, looseObjects }
      }

      components.push({
        component: identity.component,
        gitDir: identity.gitDir,
        objectDirectory: identity.objectDirectory,
        head,
        refs,
        reflogs,
        pseudoRefs,
        indexStat,
        alternatesContent,
        privateObjectStore,
      })
    }

    const material: CustodyFreshnessMaterial = {
      schemaVersion: CUSTODY_FRESHNESS_SCHEMA_VERSION,
      targetBranch: input.policy.targetBranch,
      censusFingerprint: input.census.fingerprint,
      witnessStores,
      components,
    }
    return { status: "ok", fingerprint: hashCustodyFreshnessMaterial(material), material }
  } catch (error) {
    return {
      status: "unknown",
      source: currentSource,
      detail: error instanceof Error ? error.message : String(error),
    }
  }
}

export type GitWorktreeStoreOptions = Readonly<{
  repo: string
  /**
   * The ONE injected Git capability. Required, and that is the point: while
   * three capability fields coexisted, "none supplied" and "two supplied" were
   * both representable and both had to be rejected at run time. One required
   * field makes each unrepresentable instead of merely detected.
   */
  gitProcess: GitProcess
  env?: NodeJS.ProcessEnv
  signal?: AbortSignal
  /** Remaining allowance from the caller's existing clock; creates no native timer. */
  remainingMs?: () => number
  timeouts?: Partial<GitWorktreeTimeouts>
  /**
   * Reports writer-lock contention, and the module stores a removal archives or releases, without writing to
   * stderr from the library. One exception (30580): with no sink, a module-store ARCHIVE line goes to stderr,
   * because it is how a human finds work moved to `refs/archive/...`. A value-less release is ordinary
   * deletion and reaches only a caller that passes this sink.
   */
  report?: (line: string) => void
}>

export type GitWorktreeTimeouts = Readonly<{
  operation: number
  cleanup: number
  mutationLock: number
  /**
   * The per-command budget while a worktree's submodules are materialized (a `git checkout --detach` per submodule
   * in its own store). A landing tree is materialized while the host is busy by definition, and at load 67 a single
   * vendored submodule checkout outlived the 30 s operation bound every run, so a landing looked stuck while its
   * tree was still being built (2026-11-25, dev-rev/current 40 min behind main). It shares the load-sized bound the
   * cleanup path already carries; a timeout inside it names itself as load-bound (see `adaptGitProcess`).
   */
  materialize: number
}>

export type WorktreeHookPolicy = "inherit" | "quarantine"

export type WorktreeInspection = Readonly<{
  registered: boolean
  head?: string
  detached?: boolean
  locked?: string
}>

export type RegisteredWorktree = Readonly<{
  path: string
  head?: string
  /** Full local ref when this worktree has a branch checked out. */
  branch?: string
  detached: boolean
  locked?: string
  prunable?: string
}>

/** A rebase or bisect owns a branch even when Git's worktree porcelain says detached.
 * Shared with branch-triage; the operation's own state is the authority.
 */
export function worktreeOperationBranch(worktreePath: string): Readonly<{ branch: string; operation: string }> | null {
  const dotGit = join(worktreePath, ".git")
  if (!existsSync(dotGit)) return null
  let gitDir = dotGit
  if (!statSync(dotGit).isDirectory()) {
    const declaration = /^gitdir:\s*(.+)$/mu.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim()
    if (declaration === undefined || declaration === "") {
      throw new Error(`cannot read worktree operation at ${worktreePath}: ${dotGit} has no gitdir declaration`)
    }
    gitDir = isAbsolute(declaration) ? declaration : resolve(worktreePath, declaration)
  }
  for (const source of [
    { file: "rebase-merge/head-name", operation: "rebase-merge" },
    { file: "rebase-apply/head-name", operation: "rebase-apply" },
    { file: "BISECT_START", operation: "bisect" },
  ]) {
    const path = join(gitDir, source.file)
    if (!existsSync(path)) continue
    const branch = readFileSync(path, "utf8")
      .trim()
      .replace(/^refs\/heads\//u, "")
    if (branch === "") throw new Error(`cannot identify the branch held by ${source.operation}: ${path} is empty`)
    return { branch, operation: source.operation }
  }
  return null
}

export type WorktreeAdd = Readonly<{ hooks?: WorktreeHookPolicy; lockReason?: string; operation?: string }> &
  (
    | Readonly<{ kind: "branch"; path: string; branch: string }>
    | Readonly<{ kind: "new-branch"; path: string; branch: string; ref: string }>
    | Readonly<{ kind: "reset-branch"; path: string; branch: string; ref: string }>
    | Readonly<{ kind: "ref"; path: string; ref: string }>
    | Readonly<{ kind: "detached"; path: string; ref: string; noCheckout?: boolean }>
  )

const GIT_TIMEOUT_MS = 30_000
/** Worktree removal is correctness-critical and can exceed an interactive timeout under host load. */
const GIT_CLEANUP_TIMEOUT_MS = 120_000
/** Submodule materialization is load-bound like removal: a busy host must not read as a broken landing tree. */
const GIT_MATERIALIZE_TIMEOUT_MS = 120_000

export type LocalGitWorktreeStoreOptions = Omit<GitWorktreeStoreOptions, "gitProcess">

/**
 * Read-only check under the removal writer lease. It must respect cancellation
 * and must never call back into Git Super while the lease is held.
 */
export type StagedWorktreeCheck = (
  stagedPath: string,
  signal: AbortSignal,
) => Promise<Readonly<{ ok: true } | { ok: false; reason: string }>>

async function checkStagedWorktree(
  check: StagedWorktreeCheck,
  path: string,
  execution: RemovalExecution,
): Promise<void> {
  checkRemovalExecution(execution)
  const timeoutMs = Math.min(10_000, execution.remainingMs?.() ?? 10_000)
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`staged worktree check has no remaining time at '${path}'`)
  }
  const controller = new AbortController()
  const signal =
    execution.signal === undefined ? controller.signal : AbortSignal.any([execution.signal, controller.signal])
  const timeout = delay(timeoutMs, undefined, { signal }).then(() => {
    const reason = new Error(`staged worktree check timed out at '${path}'`)
    controller.abort(reason)
    throw reason
  })
  try {
    const result = await Promise.race([Promise.resolve().then(() => check(path, signal)), timeout])
    signal.throwIfAborted()
    checkRemovalExecution(execution)
    if (!result.ok) throw new Error(`staged worktree check refused '${path}': ${result.reason}`)
  } finally {
    controller.abort()
  }
}

export type LocalGitWorktreeMutation =
  | Readonly<{ kind: "add-detached"; repo: string; path: string; ref: string; operation?: string }>
  | Readonly<{ kind: "remove"; repo: string; path: string; operation?: string; unlock?: boolean }>

export type LocalGitWorktreeMutationResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>

/** Standard local-process adapter; hosts add policy, never another Git mutation runner. */
export function createLocalGitWorktreeStore(options: LocalGitWorktreeStoreOptions): GitWorktreeStore {
  return createGitWorktreeStore({
    ...options,
    gitProcess: createLocalGitProcess(options.env),
  })
}

/** Synchronous host seam for callers whose public transaction is intentionally synchronous. */
export function runLocalGitWorktreeMutationSync(request: LocalGitWorktreeMutation): LocalGitWorktreeMutationResult {
  const child = spawnSync(
    process.execPath,
    [fileURLToPath(new URL("./worktree-runner.ts", import.meta.url)), JSON.stringify(request)],
    { encoding: "utf8", env: cleanGitEnvironment(process.env) },
  )
  return {
    exitCode: child.status ?? 1,
    stdout: child.stdout ?? "",
    stderr: child.stderr ?? child.error?.message ?? "git-super worktree runner failed",
  }
}

/**
 * The one Git VIEW: ergonomics over the one transport, and the only place
 * allowed to hold them. Exported so no caller has to hand-roll a rival — six
 * independently-declared git surfaces is how this codebase learned that a
 * private convenience wrapper is just a transport with a smaller blast radius.
 */
export function createGit(
  process: GitProcess,
  environment: NodeJS.ProcessEnv,
  operationTimeoutMs: number,
  signal?: AbortSignal,
) {
  const env = cleanGitEnvironment(environment)
  /**
   * Why the call did not SETTLE, or undefined when git actually answered.
   *
   * "git exited non-zero" is an answer. "git never finished" is not, and the
   * two must never collapse into one another — that collapse is what turns a
   * stalled repository into a clean-looking result.
   *
   * A timeout NAMES ITS BOUND, and a generic transport `failure` string must
   * not mask it: "timed out" without the limit that produced it sends the
   * reader hunting for a hang that was in fact a configured ceiling, and seven
   * suites across four packages assert the `timed out after <n>ms` shape.
   */
  const unsettledReason = (result: GitProcessResult, timeoutMs: number): string | undefined => {
    if (result.stalled === true) return "stalled"
    if (result.timedOut === true) {
      // Keeps the asserted `timed out after <n>ms` shape, and says what a timeout here IS: these mutations run while
      // the host is busy by construction (2026-11-25: one submodule checkout outlived its bound at load 67, and a
      // landing tree still being built read as a stuck landing).
      return (
        `timed out after ${String(timeoutMs)}ms - the host was under load and the operation was still running: ` +
        `a LOAD-BOUND timeout, not a broken tree; retry once the load falls`
      )
    }
    return result.failure ?? result.signal ?? undefined
  }

  const run = async (
    repo: string,
    args: readonly string[],
    allowFailure = false,
    timeoutMs = operationTimeoutMs,
    options?: Readonly<{ env?: NodeJS.ProcessEnv; stdin?: string }>,
  ): Promise<GitResult> => {
    const result = await process.run({
      repo,
      args,
      env: options?.env === undefined ? env : { ...env, ...options.env },
      ...(signal === undefined ? {} : { signal }),
      ...(options?.stdin === undefined ? {} : { stdin: options.stdin }),
      timeoutMs,
    })
    const unsettled = unsettledReason(result, timeoutMs)
    if (unsettled !== undefined) {
      const message = `git ${args.join(" ")} ${unsettled} in ${repo}`
      // A failed transport is never an exit-code answer, even for optional reads.
      throw new Error(message)
    }
    if (!allowFailure && result.code !== 0) {
      throw new Error(result.stderr.trim() || result.stdout.trim() || `git ${args.join(" ")} exited ${result.code}`)
    }
    return { code: result.code, stdout: result.stdout, stderr: result.stderr }
  }
  const mutateConfig = async (repo: string, args: readonly string[]): Promise<GitResult> => {
    let result: GitResult | undefined
    for (let attempt = 1; attempt <= 20; attempt += 1) {
      result = await run(repo, args, true)
      if (result.code === 0 || !result.stderr.includes("could not lock config file")) return result
      await delay(attempt * 5)
    }
    if (result === undefined) throw new Error("git-super: Git config retry did not run")
    return result
  }
  const commit = async (repo: string, ref: string): Promise<string> =>
    text(repo, ["rev-parse", "--verify", `${ref}^{commit}`])

  /**
   * Read a VALUE out of git: trimmed stdout, throwing when git says no.
   *
   * The trim belongs to the CALL, not to a whole Git surface. Hoisting it to
   * the surface is what produced two "identical" `{code, stdout, stderr}`
   * transports that silently disagreed — one of them feeding a sha straight
   * into `reset --hard`, where a trailing newline breaks the reset. Ask for
   * `text` when you want a sha or a config value; ask for `run` when you want
   * a payload (a diff, a porcelain status) that must survive verbatim.
   */
  const text = async (repo: string, args: readonly string[], timeoutMs?: number): Promise<string> =>
    (await run(repo, args, false, timeoutMs)).stdout.trim()

  /**
   * Same, but a non-zero exit yields undefined instead of throwing — for the
   * questions where "cannot answer" is a real answer rather than a fault (an
   * unreadable submodule object, a ref that is simply absent).
   */
  const optionalText = async (
    repo: string,
    args: readonly string[],
    timeoutMs = operationTimeoutMs,
  ): Promise<string | undefined> => {
    const result = await process.run({ repo, args, env, ...(signal === undefined ? {} : { signal }), timeoutMs })
    // A TIMEOUT IS NOT AN ANSWER, so it stays fatal here. Mapping every
    // non-zero outcome to undefined would conflate "no such ref" with "the
    // repository is unreachable" and with "git never finished asking",
    // quietly downgrading a stalled repository into a clean-looking sweep.
    const unsettled = unsettledReason(result, timeoutMs)
    if (unsettled !== undefined) throw new Error(`git ${args.join(" ")} ${unsettled} in ${repo}`)
    return result.code === 0 ? result.stdout.trim() : undefined
  }

  return Object.freeze({ run, mutateConfig, commit, text, optionalText })
}

async function localConfig(git: Git, repo: string, key: string): Promise<string | undefined> {
  const configured = await git.run(repo, ["config", "--local", "--get", key], true)
  if (configured.code === 1) return undefined
  if (configured.code !== 0) throw new Error(configured.stderr.trim() || `could not inspect shared ${key} config`)
  return configured.stdout.trim()
}

async function localBool(git: Git, repo: string, key: string): Promise<boolean | undefined> {
  const configured = await git.run(repo, ["config", "--local", "--get", "--type=bool", key], true)
  if (configured.code === 1) return undefined
  if (configured.code !== 0) throw new Error(configured.stderr.trim() || `could not inspect shared ${key} config`)
  return configured.stdout.trim() === "true"
}

async function removeLegacySharedPushDefault(git: Git, repo: string): Promise<void> {
  const configured = await localConfig(git, repo, "remote.pushDefault")
  if (configured !== "bay") return
  const removed = await git.mutateConfig(repo, ["config", "--local", "--unset-all", "remote.pushDefault"])
  if (removed.code === 0) return
  if ((await localConfig(git, repo, "remote.pushDefault")) !== "bay") return
  throw new Error(
    removed.stderr.trim() ||
      "could not remove legacy shared remote.pushDefault=bay; run 'git config --local --unset-all remote.pushDefault'",
  )
}

async function relocateSharedWorktree(git: Git, repo: string, worktree: string): Promise<void> {
  if (worktree === "") throw new Error("Git core.worktree is empty")
  const moved = await git.mutateConfig(repo, ["config", "--worktree", "core.worktree", worktree])
  if (moved.code !== 0) throw new Error(moved.stderr || "could not set primary worktree config")
  const removed = await git.mutateConfig(repo, ["config", "--local", "--unset-all", "core.worktree"])
  if (removed.code === 0) return
  if ((await localConfig(git, repo, "core.worktree")) !== undefined) {
    throw new Error(removed.stderr || "could not remove shared core.worktree config")
  }
}

async function relocateSharedBare(git: Git, repo: string): Promise<void> {
  // With extensions.worktreeConfig enabled, a shared core.bare=true poisons every linked worktree.
  // Scope the known non-bare primary worktree explicitly, then remove the inherited shared value.
  if ((await localBool(git, repo, "core.bare")) !== true) return
  const scoped = await git.mutateConfig(repo, ["config", "--worktree", "core.bare", "false"])
  if (scoped.code !== 0) throw new Error(scoped.stderr || "could not scope core.bare to the main worktree")
  const removed = await git.mutateConfig(repo, ["config", "--local", "--unset-all", "core.bare"])
  if (removed.code === 0) return
  if ((await localBool(git, repo, "core.bare")) !== undefined) {
    throw new Error(removed.stderr || "could not remove shared core.bare config")
  }
}

/**
 * The superproject checkout whose MAIN worktree owns this repository's store, or undefined. A submodule checked
 * out in a superproject's main worktree keeps its store under the superproject's common `modules/` — shared by
 * every reader of that checkout, and read-only to a sandboxed seat — while a submodule of a linked worktree has a
 * store of its own under that worktree's git dir.
 */
async function mainWorktreeSuperproject(git: Git, repo: string): Promise<string | undefined> {
  const superproject = (await git.run(repo, ["rev-parse", "--show-superproject-working-tree"], true)).stdout.trim()
  if (superproject === "") return undefined
  const [gitDir, commonDir] = (
    await git.run(superproject, ["rev-parse", "--path-format=absolute", "--git-dir", "--git-common-dir"])
  ).stdout
    .trim()
    .split(/\r?\n/u)
  if (gitDir === undefined || commonDir === undefined || gitDir === "" || commonDir === "") {
    throw new Error(`git-super: cannot read the git dirs of superproject ${superproject} of ${repo}`)
  }
  return gitDir === commonDir ? superproject : undefined
}

async function prepareWorktreeConfig(git: Git, repo: string, required: boolean): Promise<void> {
  const worktree = await localConfig(git, repo, "core.worktree")
  if (worktree === undefined && !required) return
  const enabledAlready = (await localBool(git, repo, "extensions.worktreeConfig")) === true
  const bare = (await localBool(git, repo, "core.bare")) === true
  if (enabledAlready && !bare && worktree === undefined) return
  // hh#44466: this is a migration of the repository's SHARED config. In a submodule of a superproject's main
  // worktree that config belongs to the superproject's store, and a slot's open must never rewrite it (the 15:13
  // move of ag's core.worktree, 2a-measure writer a). Refuse by name, with the one-time migration its owner runs.
  const superproject = await mainWorktreeSuperproject(git, repo)
  if (superproject !== undefined) {
    const steps = [
      ...(enabledAlready ? [] : [`git -C ${repo} config extensions.worktreeConfig true`]),
      ...(bare
        ? [`git -C ${repo} config --worktree core.bare false`, `git -C ${repo} config --unset-all core.bare`]
        : []),
      ...(worktree === undefined
        ? []
        : [
            `git -C ${repo} config --worktree core.worktree ${worktree}`,
            `git -C ${repo} config --local --unset-all core.worktree`,
          ]),
    ]
    throw new Error(
      `git-super: ${repo} is a submodule of ${superproject}'s main worktree, so its config is the superproject's ` +
        `shared module store; adding worktrees here needs a per-worktree config migration that a worktree's open ` +
        `must not make there. Open the worktree from ${superproject} instead, or have that store's owner migrate it ` +
        `once: ${steps.join(" && ")}`,
    )
  }
  if (!enabledAlready) {
    const enabled = await git.mutateConfig(repo, ["config", "extensions.worktreeConfig", "true"])
    if (enabled.code !== 0) throw new Error(enabled.stderr || "could not enable worktree config")
  }
  await relocateSharedBare(git, repo)
  if (worktree !== undefined) await relocateSharedWorktree(git, repo, worktree)
}

async function healPoisonedWorktreeConfig(git: Git, repo: string): Promise<void> {
  if (!(await poisonedWorktreeConfigNeedsHealing(git, repo))) return
  await relocateSharedBare(git, repo)
}

async function poisonedWorktreeConfigNeedsHealing(git: Git, repo: string): Promise<boolean> {
  if ((await localBool(git, repo, "extensions.worktreeConfig")) !== true) return false
  return (await localBool(git, repo, "core.bare")) === true
}

async function ignoreInRepositoryRoot(git: Git, repo: string, root: string): Promise<void> {
  const local = relative(repo, root)
  if (local === "" || local === ".." || local.startsWith(`..${sep}`) || isAbsolute(local)) return
  const normalized = local.split(sep).join("/")
  if (/\r|\n/u.test(normalized)) throw new Error("configured worktree root contains a newline")
  const ignored = await git.run(repo, ["check-ignore", "--quiet", "--no-index", "--", normalized], true)
  if (ignored.code === 0) return
  if (ignored.code !== 1) throw new Error(ignored.stderr || `git check-ignore exited ${ignored.code}`)
  const exclude = (
    await git.run(repo, ["rev-parse", "--path-format=absolute", "--git-path", "info/exclude"])
  ).stdout.trim()
  if (exclude === "") throw new Error("git rev-parse returned an empty exclude path")
  const escaped = normalized.replace(/([\\[\]*?!#])/gu, "\\$1")
  await appendFile(exclude, `\n/${escaped}/\n`, { encoding: "utf8", mode: 0o600 })
}

export function createGitWorktreeStore(options: GitWorktreeStoreOptions) {
  const repo = resolve(options.repo)
  const timeouts: GitWorktreeTimeouts = {
    operation: options.timeouts?.operation ?? GIT_TIMEOUT_MS,
    cleanup: options.timeouts?.cleanup ?? GIT_CLEANUP_TIMEOUT_MS,
    mutationLock: options.timeouts?.mutationLock ?? DEFAULT_MUTATION_LOCK_WAIT_MS,
    materialize: options.timeouts?.materialize ?? GIT_MATERIALIZE_TIMEOUT_MS,
  }
  // Still checked at run time: TypeScript cannot speak for a JavaScript caller,
  // and a missing capability must fail here rather than as a null dereference
  // several frames deeper.
  if (options.gitProcess === undefined) {
    throw new Error("git-super: Git worktree capability requires one injected GitProcess")
  }
  const git = createGit(options.gitProcess, options.env ?? process.env, timeouts.operation, options.signal)
  /** `strict` refuses a read that Git warned about; otherwise the check compares the warnings. */
  const checkWorkAt = (work: RemovalWorkCheck, path: string, signal: AbortSignal, strict: boolean) => {
    const deadline = Date.now() + timeouts.operation
    return work.check(
      path,
      (cwd) =>
        !strict || options.gitProcess.stream === undefined
          ? (args, runOptions) =>
              git.run(cwd, args, false, timeouts.operation, { env: { GIT_OPTIONAL_LOCKS: "0", ...runOptions?.env } })
          : selectedCustodyAdapters(options.gitProcess, cwd, options.env ?? process.env, signal, deadline).run,
      signal,
    )
  }
  const ignoredReadSignal = () => {
    const timeout = Math.min(timeouts.operation, options.remainingMs?.() ?? timeouts.operation)
    if (!Number.isFinite(timeout) || timeout <= 0) throw new Error("ignored output read has no remaining time")
    const signal = AbortSignal.timeout(Math.ceil(timeout))
    return options.signal === undefined ? signal : AbortSignal.any([signal, options.signal])
  }
  const configuredProcess = (hooks?: WorktreeHookPolicy, defaultTimeoutMs?: number): GitProcess => ({
    async run(request) {
      const result = await git.run(
        request.repo,
        withHookPolicy(request.args, hooks),
        true,
        request.timeoutMs ?? defaultTimeoutMs,
        {
          ...(request.stdin === undefined ? {} : { stdin: request.stdin }),
          ...(request.env === undefined ? {} : { env: request.env }),
        },
      )
      return { code: result.code, stdout: result.stdout, stderr: result.stderr }
    },
  })
  const assertRemovalRoot = async (path: string) => {
    const discovered = await git.text(path, ["rev-parse", "--show-toplevel"])
    const prefix = await git.text(path, ["rev-parse", "--show-prefix"])
    const identity = probeRepository(discovered, prefix)
    if (identity.kind === "absent") {
      throw new Error(
        `${path} is not a worktree root; its git dir resolves to the parent repository ${identity.discovered}`,
      )
    }
  }
  // The existing value population is checked before custody rehome or destruction. A positive count keeps
  // the whole store for its owner's value call; ADR 0018 forbids the old automatic archive-then-delete cure.
  // Both removal and destroyed recovery use this boundary; prune delegates to destroyed recovery.
  const preserveModuleStoreValueBeforeDelete = (stores: readonly ModuleStore[]) => {
    const value = stores.find((store) => store.valueCommits > 0)
    if (value !== undefined) {
      throw new Error(
        `${describeModuleStores([value]).join("")}; worktree preserved. Owner value call: land, keep one real branch, or recorded delete.`,
      )
    }
    for (const store of stores) {
      const line = `${describeModuleStores([store]).join("")}\n`
      if (options.report !== undefined) options.report(line)
    }
  }
  /** The commit a worktree stands on without a branch, when no branch, server branch, tag or archive ref holds it. */
  const unheldHead = async (repository: string, adminDir: string): Promise<string | undefined> => {
    const head = (await readFile(join(adminDir, "HEAD"), "utf8")).trim()
    if (head.startsWith("ref: ")) return undefined
    const unheld = await git.run(repository, [
      "rev-list",
      "-n",
      "1",
      head,
      "--not",
      "--branches",
      "--remotes",
      "--tags",
      "--glob=refs/archive/*",
    ])
    return unheld.stdout.trim() === "" ? undefined : head
  }
  const keepUnheldCommits = async (
    commonDir: string,
    adminDir: string,
    path: string,
    copied: boolean,
  ): Promise<void> => {
    const head = await unheldHead(commonDir, adminDir)
    if (head !== undefined) await git.run(commonDir, ["update-ref", `${WORKTREE_COMMIT_REF_PREFIX}/${head}`, head])
    for (const kept of [
      ...(head === undefined ? [] : [{ repository: repo, commit: head }]),
      ...(await keepComponentCommits(git, adminDir, commonDir, copied)),
    ]) {
      options.report?.(describeKeptCommit(path, kept))
    }
  }
  const prepareRemoval = async (path: string, excludedSubmodules?: readonly string[], retained = false) => {
    await assertRemovalRoot(path)
    const gitDir = realpathSync(await git.text(path, ["rev-parse", "--absolute-git-dir"]))
    const common = realpathSync(await git.text(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
    const custody = await assertExcludedRemovalCustody(
      git,
      configuredProcess(),
      path,
      gitDir,
      common,
      excludedSubmodules,
      options.report,
    )
    if (custody.notCompared.some((entry) => entry.reason !== "excluded")) {
      return {
        gitDir,
        rehome: undefined,
        notCompared: custody.notCompared,
        stores: [],
        recheckIncompleteBorrowers: custody.recheckIncompleteBorrowers,
      }
    }
    // Every destructive removal walks the slot's own `modules/` inventory, whether or not any submodule is
    // excluded: a store no HEAD declaration names is destroyed with the slot, so positive value preserves it.
    // A retained removal copies the whole store population, so nothing is destroyed by it.
    const stores = retained
      ? []
      : (
          await driveAsync(
            inspectModuleStores(path, gitDir, custody.excludedStores, custody.unclaimedExclusions),
            git,
            timeouts.operation,
          )
        ).stores
    const rehome = await prepareRemovalBorrowers(git, path, common, gitDir, custody, excludedSubmodules)
    return {
      gitDir,
      rehome,
      notCompared: [...custody.notCompared, ...rehome.notCompared],
      stores,
      recheckIncompleteBorrowers: custody.recheckIncompleteBorrowers,
    }
  }
  /**
   * #37579 (@cto ruling B): a component worktree registered under this worktree's admin dir may keep its
   * checkout outside the directory being removed. Native removal deletes the admin dir, so such a checkout is
   * left with a .git pointing at a gitdir that no longer exists and git can never clean it up again.
   * Each one is either removed here, through its own component store, or it blocks the whole removal by name.
   */
  const nestedComponentCheckouts = async (path: string, gitDir: string) => {
    const modules = join(gitDir, "modules")
    const root = realpathSync(path)
    const roots: string[] = []
    const walk = (directory: string, depth: number) => {
      if (depth > 8 || !existsSync(directory)) return
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name === "worktrees") continue
        const child = join(directory, entry.name)
        if (existsSync(join(child, "worktrees"))) roots.push(child)
        walk(child, depth + 1)
      }
    }
    walk(modules, 0)
    const checkouts: Array<NestedCheckoutIdentity & { store: string; reason?: string }> = []
    for (const store of roots) {
      const worktrees = join(store, "worktrees")
      for (const entry of readdirSync(worktrees, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue
        const pointer = join(worktrees, entry.name, "gitdir")
        if (!existsSync(pointer)) continue
        const gitfile = readFileSync(pointer, "utf8").trim()
        if (gitfile === "" || !isAbsolute(gitfile)) continue
        if (!existsSync(gitfile)) continue
        const checkout = realpathSync(dirname(gitfile))
        if (checkout === root || isStrictlyInside(checkout, root)) continue
        const component = relative(modules, store).split(`${sep}modules${sep}`).join(sep)
        // The checkout's HEAD lives in <store>/worktrees/<entry>/HEAD, never in the store's own HEAD: reading
        // the store would compare the main worktree's commit and let a detached, unreachable tip through.
        const head = await git.text(checkout, ["rev-parse", "HEAD"]).catch(() => "")
        const status = await git
          .text(checkout, ["status", "--porcelain", "--untracked-files=all"])
          .catch((cause: unknown) => `ERR ${String(cause)}`)
        const refs = await git
          .text(store, [
            "--git-dir=" + store,
            "for-each-ref",
            "--format=%(objectname)",
            "refs/heads",
            "refs/remotes",
            "refs/tags",
          ])
          .catch(() => "")
        let contained = false
        for (const tip of refs
          .split("\n")
          .map((line) => line.trim())
          .filter((line) => line !== "")) {
          const ancestry = await git
            .run(store, ["--git-dir=" + store, "merge-base", "--is-ancestor", head, tip])
            .catch(() => ({ code: 1 }))
          if (ancestry.code === 0) {
            contained = true
            break
          }
        }
        const reason = status.startsWith("ERR ")
          ? `status unreadable: ${status.slice(4)}`
          : status.trim() !== ""
            ? "dirty or untracked work"
            : head === ""
              ? "HEAD unreadable"
              : !contained
                ? "HEAD is not reachable from a ref this component store keeps"
                : undefined
        checkouts.push({
          path: checkout,
          store,
          component,
          sha: head,
          insideRoot: false,
          ...(reason === undefined ? {} : { reason }),
        })
      }
    }
    return checkouts
  }

  // Reuse removal's consulted population: native children can belong to independent
  // stores even though their checkouts die with the root directory.
  const captureLinkedChildren = async (path: string, rootGitDir: string, excluded: readonly string[]) => {
    const within = (parent: string, child: string) => {
      const local = relative(parent, child)
      return local === "" || (local !== ".." && !local.startsWith(`..${sep}`) && !isAbsolute(local))
    }
    const children: Array<{
      path: string
      common: string
      admin: string
      pointer: string
      primary: string
      branch?: string
      tip?: string
    }> = []
    for (const entry of (await statusWithGit({ repo: path, excludedSubmodules: excluded }, git, timeouts.operation))
      .consultedRepositories) {
      if (entry.path === ".") continue
      const child = realpathSync(entry.root)
      if (!within(path, child) || child === path) continue
      const admin = realpathSync(await git.text(child, ["rev-parse", "--absolute-git-dir"]))
      const common = realpathSync(await git.text(child, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
      if (admin === common || within(path, common) || within(rootGitDir, common)) continue
      const rows = await listWorktrees(git, common)
      const registered = rows.find((row) => row.path === child)
      const primaryRow = rows[0]
      if (registered === undefined || primaryRow === undefined) {
        throw new Error(`linked child ${child} has no exact native registration in ${common}`)
      }
      // A bare store appears as its own worktree-list row. It is a valid
      // independent primary for recovery, but has no worktree top-level.
      const primary =
        primaryRow.path === common
          ? common
          : realpathSync(await git.text(primaryRow.path, ["rev-parse", "--show-toplevel"]))
      if (within(path, primary) || within(rootGitDir, primary)) continue
      if (realpathSync(await git.text(primary, ["rev-parse", "--absolute-git-dir"])) !== common) {
        throw new Error(`linked child ${child} has no independent primary for ${common}`)
      }
      const pointer = resolve(admin, (await readFile(join(admin, "gitdir"), "utf8")).trim())
      if (pointer !== join(child, ".git")) {
        throw new Error(`linked child ${child} has mismatched administration backpointer ${pointer}`)
      }
      children.push({
        path: child,
        common,
        admin,
        pointer,
        primary,
        ...(registered.branch === undefined ? {} : { branch: registered.branch }),
        ...(registered.head === undefined ? {} : { tip: registered.head }),
      })
    }
    return children.sort((a, b) => b.path.length - a.path.length)
  }
  const acquireMutationLock = async (dir: string, holder: string): Promise<WriterLock> => {
    const progress = createProgressReporter(
      options.report,
      (owner) => `git-super worktree: waiting for writer lock held by ${owner}\n`,
    )
    try {
      return await acquireExclusive(
        dir,
        {
          timeoutMs: timeouts.mutationLock,
          onContended: progress.phase,
        },
        holder,
      )
    } finally {
      progress.cancel()
    }
  }
  const runWithMutationLock = async <Result>(
    dir: string,
    holder: string,
    operation: () => Promise<Result>,
  ): Promise<Result> => {
    const lease = await acquireMutationLock(dir, holder)
    try {
      return await operation()
    } finally {
      lease.release()
    }
  }
  let mutations: Promise<string> | undefined
  const mutationLock = (): Promise<string> => {
    mutations ??= (async () => {
      const needsConfigHealing = await poisonedWorktreeConfigNeedsHealing(git, repo)
      const commonDir = (await git.run(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim()
      if (commonDir === "") throw new Error("git rev-parse returned an empty common directory")
      const dir = join(commonDir, "yrd-worktree-mutations")
      if (needsConfigHealing) {
        await runWithMutationLock(dir, "worktree configuration repair", () => healPoisonedWorktreeConfig(git, repo))
      }
      return dir
    })()
    return mutations
  }
  const mutate = async <Result>(holder: string, operation: () => Promise<Result>): Promise<Result> =>
    runWithMutationLock(await mutationLock(), holder, operation)

  /**
   * Why a worktree still holds this branch NAME, or undefined when none does.
   * One predicate for both the retirement write and its dry run (28989): a dry
   * run that disagreed with the write would be worse than no dry run at all.
   */
  const branchHolder = async (branch: string): Promise<string | undefined> => {
    const ref = `refs/heads/${branch}`
    for (const row of await listWorktrees(git, repo)) {
      const operation = row.branch === undefined ? worktreeOperationBranch(row.path) : null
      if (row.branch === ref || operation?.branch === branch) {
        return `branch ${branch} is ${
          operation === null ? "checked out" : `held by ${operation.operation}`
        } at ${row.path}; keep it until the worktree releases it`
      }
    }
    return undefined
  }

  const detachAt = async (path: string, expectedTip: string, expectedBranch: string) => {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(expectedTip)) {
      throw new Error(`worktree ${path}: expected a full SHA1 or SHA256 tip, got ${JSON.stringify(expectedTip)}`)
    }
    const target = realpathSync(path)
    const registered = await listWorktrees(git, repo)
    let exact = registered.some((row) => row.path === target)
    if (!exact) {
      // Absorbed submodules register their primary administration directory, not their checkout.
      const common = realpathSync(
        (await git.run(target, ["rev-parse", "--path-format=absolute", "--git-common-dir"])).stdout.trim(),
      )
      const directory = realpathSync((await git.run(target, ["rev-parse", "--absolute-git-dir"])).stdout.trim())
      const toplevel = realpathSync((await git.run(target, ["rev-parse", "--show-toplevel"])).stdout.trim())
      exact = directory === common && toplevel === target && registered.some((row) => row.path === common)
    }
    if (!exact) throw new Error(`worktree ${path}: no exact registration in ${repo}; refusing to detach HEAD`)
    const symbolic = await git.run(target, ["symbolic-ref", "--quiet", "--no-recurse", "HEAD"], true)
    if (symbolic.code !== 0) {
      throw new Error(`worktree ${path}: HEAD is not a readable symbolic reference: ${symbolic.stderr.trim()}`)
    }
    const branch = symbolic.stdout.trim()
    if (!branch.startsWith("refs/heads/")) {
      throw new Error(`worktree ${path}: HEAD references ${branch}, expected refs/heads/<branch>`)
    }
    await git.run(target, ["check-ref-format", branch])
    if (branch !== expectedBranch) {
      throw new Error(`worktree ${path}: HEAD references ${branch}, expected ${expectedBranch}`)
    }
    const tip = await git.commit(target, branch)
    if (tip !== expectedTip) {
      throw new Error(`worktree ${path}: branch ${branch} tip moved from ${expectedTip} to ${tip}`)
    }
    // The expected old OID also refuses a branch that advances after the read above.
    await git.run(target, ["update-ref", "--no-deref", "HEAD", expectedTip, expectedTip])
    return { branch, tip: expectedTip }
  }

  return Object.freeze({
    repo,
    git,
    branchHolder,
    async ready(): Promise<void> {
      await mutationLock()
    },
    async removeLegacySharedPushDefault(): Promise<void> {
      if ((await localConfig(git, repo, "remote.pushDefault")) !== "bay") return
      await mutate("Bay legacy push configuration cleanup", () => removeLegacySharedPushDefault(git, repo))
    },
    async prepareRoot(root: string, required = false): Promise<void> {
      await mutate(`prepare worktree root ${resolve(root)}`, async () => {
        await git.run(repo, ["rev-parse", "--show-toplevel"])
        await ignoreInRepositoryRoot(git, repo, resolve(root))
        await prepareWorktreeConfig(git, repo, required)
      })
    },
    async add(input: WorktreeAdd): Promise<void> {
      await mutate(input.operation ?? `worktree add ${input.path}`, async () => {
        if (existsSync(input.path)) {
          throw new Error(`workspace path '${input.path}' already exists; inspect or remove it explicitly`)
        }
        const addArgs =
          input.kind === "branch"
            ? ["worktree", "add", input.path, input.branch]
            : input.kind === "new-branch"
              ? ["worktree", "add", "-b", input.branch, input.path, input.ref]
              : input.kind === "reset-branch"
                ? ["worktree", "add", "-B", input.branch, input.path, input.ref]
                : input.kind === "detached"
                  ? ["worktree", "add", "--detach", input.path, input.ref]
                  : ["worktree", "add", input.path, input.ref]
        const insertion = addArgs.indexOf("add") + 1
        addArgs.splice(
          insertion,
          0,
          ...(input.lockReason === undefined ? [] : ["--lock", "--reason", input.lockReason]),
          ...(input.kind === "detached" && input.noCheckout === true ? ["--no-checkout"] : []),
        )
        await git.run(repo, withHookPolicy(addArgs, input.hooks))
      })
    },
    async materializeSubmodules(
      path: string,
      materializeOptions: Readonly<{
        force?: boolean
        hooks?: WorktreeHookPolicy
        /** Literal root-relative paths left empty and uninitialized: no init, store or gitfile. */
        excludedSubmodules?: readonly string[]
        /**
         * Directories left out of a component's fresh checkout (sparse, set before its first checkout), keyed by the
         * component's root-relative path; the same rule `worktree add --omit` applies. hh#37605: landing trees omit
         * a 6.2 GB content component.
         */
        checkoutOmissions?: ReadonlyMap<string, readonly string[]>
      }> = {},
    ): Promise<void> {
      const materializeProcess = configuredProcess(materializeOptions.hooks)
      const result = await materializeSubmodulesWithProcess(
        materializeProcess,
        {
          worktree: path,
          referenceWorktree: repo,
          ...(materializeOptions.force === true ? { force: true } : {}),
          ...(materializeOptions.excludedSubmodules === undefined
            ? {}
            : { excludedSubmodules: materializeOptions.excludedSubmodules }),
          ...(materializeOptions.checkoutOmissions === undefined
            ? {}
            : { checkoutOmissions: materializeOptions.checkoutOmissions }),
        },
        { timeoutMs: timeouts.materialize },
      )
      if (result.code !== 0) {
        throw new Error(result.stderr || result.stdout || "could not materialize worktree submodules")
      }
    },
    async lock(path: string, reason: string): Promise<void> {
      await mutate(`worktree lock ${path}`, () => git.run(repo, ["worktree", "lock", "--reason", reason, path]))
    },
    async unlock(path: string): Promise<void> {
      await mutate(`worktree unlock ${path}`, () => unlockWorktree(git, repo, path))
    },
    /**
     * Release the exact full local branch without changing files, index, leases or worktree locks.
     * W1: the mutation lock excludes cooperating store writers, but raw external Git can switch HEAD's
     * symref to another branch at the same OID after this read. The old-OID update rejects an advanced
     * tip, not that same-OID symref race; callers must exclude external checkout writers.
     */
    async detachAt(
      path: string,
      expectedTip: string,
      expectedBranch: string,
    ): Promise<Readonly<{ branch: string; tip: string }>> {
      return mutate(`detach worktree ${path}`, () => detachAt(path, expectedTip, expectedBranch))
    },
    /** Refuse an ignored path before a caller runs its declared teardown. */
    async assertNoIgnoredPayload(path: string, derivable?: IgnoredAllowlist): Promise<void> {
      await assertRemovalRoot(path)
      const signal = ignoredReadSignal()
      const work = await removalWork(path, git, timeouts.operation, {
        refuseIgnored: true,
        ...(derivable === undefined ? {} : { derivable }),
      })
      await checkWorkAt(work, path, signal, true)
    },
    async remove(
      path: string,
      removeOptions: Readonly<{
        operation?: string
        unlock?: boolean
        retention?: WorktreeRetention
        excludedSubmodules?: readonly string[]
        noRehome?: boolean
        preserved?: readonly string[]
        componentCustody?: ComponentCustodyPolicy
        /** #37579: report the nested component worktree lists and stop before any removal. */
        dryRun?: boolean
        /**
         * Make no network access while the retention proof runs (no `fetch`, no `ls-remote`): the environment is then
         * never proved published, so the retained copy is written. A dry run always sets this, because a preview must
         * not mutate the repository or reach a remote.
         */
        localOnly?: boolean
        /** Caller policy, under removal leases before custody changes and again immediately before staging. */
        beforeRemove?: (target: RegisteredWorktree) => Promise<void>
        /** Bounded caller check between staging and native removal; a refusal restores the stage. */
        checkStagedWorktree?: StagedWorktreeCheck
        /** Keep ignored payload through admission and native staging. */
        keepIgnoredPayload?: boolean
        /** With keepIgnoredPayload: ignored paths whose loss is not a loss, so they do not keep the worktree. */
        derivable?: IgnoredAllowlist
        throwaway?: boolean
      }> = {},
    ): Promise<
      | void
      | Readonly<{ borrowers: readonly string[] }>
      | Readonly<{ compaction: CompactionResult }>
      | Readonly<{ remainder: readonly string[]; compaction?: CompactionResult }>
      | Readonly<{ custodyRefusal: ComponentCustodyRefusal }>
    > {
      assertLocalOnlyExcludesComponentCustody(
        removeOptions.localOnly === true || removeOptions.dryRun === true,
        removeOptions.componentCustody,
      )
      const execution = { signal: options.signal, remainingMs: options.remainingMs }
      checkRemovalExecution(execution)
      await assertRemovalRoot(path)
      if (removeOptions.retention !== undefined) assertRetainRoot(removeOptions.retention.root)
      if (removeOptions.componentCustody !== undefined && removeOptions.retention === undefined) {
        throw new Error("component custody requires the existing retention proof on worktree removal")
      }
      let work: RemovalWorkCheck | undefined
      let workUnread: unknown
      if (removeOptions.dryRun !== true && removeOptions.throwaway !== true) {
        try {
          work = await removalWork(path, git, timeouts.operation, {
            ...(removeOptions.keepIgnoredPayload === true ? { refuseIgnored: true } : {}),
            ...(removeOptions.derivable === undefined ? {} : { derivable: removeOptions.derivable }),
            ...(removeOptions.excludedSubmodules === undefined
              ? {}
              : { excludedSubmodules: removeOptions.excludedSubmodules }),
          })
          await checkWorkAt(work, path, ignoredReadSignal(), removeOptions.keepIgnoredPayload === true)
        } catch (error) {
          if (removeOptions.keepIgnoredPayload === true) throw error
          // The admission below says better what is wrong with this worktree; only one that it admits stops on this.
          work = undefined
          workUnread = error
        }
      }
      const checkWork = async (at: string, signal: AbortSignal) => {
        if (removeOptions.throwaway === true) return
        if (work === undefined) {
          const why = workUnread instanceof Error ? workUnread.message : String(workUnread)
          throw new Error(`${path}: its work could not be read before the removal (${why}); worktree kept`, {
            cause: workUnread,
          })
        }
        await checkWorkAt(work, at, signal, removeOptions.keepIgnoredPayload === true)
      }
      // #38198: before writing the retained copy, ask whether it would hold anything that exists nowhere else. Only a
      // positive `published` answer skips the copy; `unpublished` and every broken read (`unknown`: a failed fetch, no
      // remote-tracking refs, an unreadable submodule) retain exactly as before, because a predicate that guessed on a
      // failed read would delete the one copy of somebody's work. The fetch runs here, before the root writer lease, so
      // network time never blocks other root writers; every verdict is logged so a skipped copy is never silent.
      let retentionVerdict: NothingUnpublishedVerdict | undefined
      let retentionOverrideReason: string | undefined
      if (removeOptions.retention !== undefined) {
        // #38246: the module stores are read too, because removal deletes them with the slot whether or not a
        // submodule checkout names them. Git resolves the per-worktree modules root, so a slot's own stores count.
        const modulesRoot = (
          await git.text(path, ["rev-parse", "--path-format=absolute", "--git-path", "modules"])
        ).trim()
        retentionVerdict = await nothingUnpublished({
          git,
          path,
          checkWorktree: true,
          ...(modulesRoot === "" ? {} : { modulesRoot }),
          ...(removeOptions.localOnly === true || removeOptions.dryRun === true
            ? { localOnly: true }
            : { refreshRemotes: fetchRemotesIn(git, path) }),
        })
      }
      let retentionSkip =
        retentionVerdict?.state === "published"
          ? {
              reason: `every head is on ${retentionVerdict.provedBy.join(", ") || "a remote ref"} and the worktree is clean`,
              provedBy: retentionVerdict.provedBy,
            }
          : undefined
      // The selected checkout can be the removal target. Its registry outlives it.
      const removalRepo = await git.text(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"])
      const admitCaller = async () => {
        checkRemovalExecution(execution)
        if (removeOptions.beforeRemove === undefined) return
        const target = (await listWorktrees(git, removalRepo)).find((row) => row.path === resolve(path))
        if (target === undefined) throw new Error(`${path}: worktree is no longer registered; caller admission refused`)
        await removeOptions.beforeRemove(target)
        checkRemovalExecution(execution)
        const current = (await listWorktrees(git, removalRepo)).find((row) => row.path === target.path)
        if (
          current === undefined ||
          current.head !== target.head ||
          current.branch !== target.branch ||
          current.detached !== target.detached ||
          current.locked !== target.locked
        ) {
          throw new Error(`${path}: native target changed during caller admission; worktree kept`)
        }
      }
      let stagingPath: string | undefined
      let stagingProof: string | undefined
      let nativeRemovalVerified = false
      let stagingRemainder = false
      let borrowed: Readonly<{ borrowers: readonly string[] }> | undefined
      let removalProof: WorktreeRemovalProof | undefined
      let nestedProofBase: WorktreeRemovalProof | undefined
      let nestedObservations: NestedCheckout[] = []
      let componentCustodyProof: ComponentCustodyProof | typeof WALK_NOT_RUN | undefined
      let compaction: CompactionResult | undefined
      let children: Awaited<ReturnType<typeof captureLinkedChildren>> = []
      let custodyRefusal: ComponentCustodyRefusal | undefined
      const mutationDirectory = await mutationLock()
      const holder = removeOptions.operation ?? `worktree remove ${path}`
      let mutationLease: WriterLock | undefined = await acquireMutationLock(mutationDirectory, holder)
      const phaseOrigin = Date.now()
      let heldFrom = phaseOrigin
      const phases: Record<string, number> = {}
      const markPhase = (name: string, started: number) => {
        phases[name] = Date.now() - started
      }
      const releaseMutation = () => {
        if (mutationLease === undefined) return
        const heldMs = Date.now() - heldFrom
        phases.globalWriterHeld = (phases.globalWriterHeld ?? 0) + heldMs
        const interval =
          phases.unlockedProof === undefined ? "globalWriterHeldBeforeProof" : "globalWriterHeldAfterProof"
        phases[interval] = (phases[interval] ?? 0) + heldMs
        const lease = mutationLease
        mutationLease = undefined
        lease.release()
      }
      const reportNestedProof = async () => {
        const proof = removalProof ?? nestedProofBase
        if (proof === undefined || nestedObservations.length === 0) return
        const nestedCheckouts = nestedObservations
        removalProof = { ...proof, nestedCheckouts }
        if (proof.retention?.kind === "retained") {
          const manifestPath = proof.retention.manifest
          await mutate(`record nested checkout removal for ${path}`, async () => {
            const stored = readStoredManifest(dirname(manifestPath))
            if (!stored.ok) throw new Error(`retired worktree ${path}: ${stored.reason}`)
            if (stored.manifest.path !== resolve(path) || stored.manifest.head !== proof.head) {
              throw new Error(`retired worktree ${path}: retained proof identity changed at ${manifestPath}`)
            }
            const nextManifest = join(dirname(manifestPath), `manifest.${randomUUID()}.json.tmp`)
            await writeFile(nextManifest, `${JSON.stringify({ ...stored.manifest, nestedCheckouts }, null, 2)}\n`, {
              flag: "wx",
            })
            renameSync(nextManifest, manifestPath)
          })
        }
        await Promise.resolve(removeOptions.retention?.report(removalProof))
      }
      const removeWithOwnerLeases = async () => {
        if (removeOptions.retention !== undefined && removeOptions.unlock === true) {
          throw new Error(`retained worktree removal cannot unlock ${path}; resolve its holder first`)
        }
        const mustStage = removeOptions.checkStagedWorktree !== undefined || removeOptions.keepIgnoredPayload === true
        const stagedCheck: StagedWorktreeCheck = async (stagedPath, stagedSignal) => {
          await checkWork(stagedPath, stagedSignal)
          return removeOptions.checkStagedWorktree?.(stagedPath, stagedSignal) ?? { ok: true }
        }
        const prepareStarted = Date.now()
        // A skipped retained copy destroys the module stores with the slot, so it needs the same inventory and
        // ref-recoverability proof a plain removal gets.
        let retentionCopy = removeOptions.retention !== undefined && retentionSkip === undefined
        const prepared = await prepareRemoval(path, removeOptions.excludedSubmodules, retentionCopy)
        const { gitDir, rehome, notCompared } = prepared
        let stores = prepared.stores
        if (notCompared.some((entry) => entry.reason !== "excluded")) {
          throw Object.assign(
            new Error(
              `worktree removal refused: ${notCompared
                .filter((entry) => entry.reason !== "excluded")
                .map((entry) => entry.message)
                .join("; ")}`,
            ),
            { notCompared },
          )
        }
        if (rehome === undefined) throw new Error(`worktree ${path} has no prepared borrower custody`)
        markPhase("prepareRemoval", prepareStarted)
        // #37970: a slot's module stores die with it, so every ref they keep is proven recoverable first. A caller
        // that already owns the decision — component custody, or retention keeping a copy — is not second-guessed.
        if (removeOptions.componentCustody === undefined && !retentionCopy) {
          const recoverableStarted = Date.now()
          try {
            await driveAsync(assertModuleRefsRecoverable(path, gitDir), git, timeouts.operation)
          } catch (error) {
            if (retentionSkip === undefined) throw error
            // #38198: every HEAD is published and the worktree is clean, but a module store still keeps refs that die
            // with the slot. The copy is the only thing that keeps them, so the predicate cannot skip it: retain, and
            // say why the cheaper path was refused rather than silently destroying the refs.
            const overrideMessage = error instanceof Error ? error.message : String(error)
            retentionOverrideReason = overrideMessage
            options.report?.(`${path}: retained copy kept — ${overrideMessage}\n`)
            retentionSkip = undefined
            // Retention copies every store, so the value-preservation pass a plain removal runs must not also run.
            stores = []
            retentionCopy = true
          }
          markPhase("moduleStoreRecoverability", recoverableStarted)
        }
        const publicationDecision: RetentionPublicationDecision | undefined =
          retentionVerdict === undefined
            ? undefined
            : retentionVerdict.state === "published"
              ? {
                  state: "published",
                  heads: [...retentionVerdict.heads],
                  provedBy: [...retentionVerdict.provedBy],
                  ...(retentionOverrideReason !== undefined && retentionOverrideReason.trim() !== ""
                    ? { overrideReason: retentionOverrideReason.trim() }
                    : {}),
                }
              : {
                  state: retentionVerdict.state,
                  heads: [...retentionVerdict.heads],
                  reason: retentionVerdict.reason,
                }
        // The copy this removal will actually write, or undefined when none is needed: the sites below pass this
        // binding, so "retention was requested" and "a copy will be written" can never drift apart again.
        const retention = removeOptions.retention !== undefined && retentionCopy ? removeOptions.retention : undefined
        if (removeOptions.dryRun !== true) {
          const preserveStarted = Date.now()
          preserveModuleStoreValueBeforeDelete(stores)
          markPhase("preserveModuleStoreValue", preserveStarted)
        }
        // #37579: decide every nested component checkout before anything is destroyed.
        const nestedStarted = Date.now()
        // The caller's root liveness check already covers checkouts inside that directory.
        const nested = await nestedComponentCheckouts(path, gitDir)
        for (const entry of nested) {
          options.report?.(
            `${entry.path}: ${entry.reason === undefined ? "will remove (clean, contained)" : `blocks (${entry.reason})`}\n`,
          )
        }
        const blocking = nested.flatMap((entry) =>
          entry.reason === undefined ? [] : [`${entry.path} (${entry.reason})`],
        )
        const { observations, refusals } =
          removeOptions.dryRun === true
            ? { observations: [], refusals: [] }
            : await inspectNestedCheckoutHolders(
                nested.map(({ path, component, sha, insideRoot }) => ({ path, component, sha, insideRoot })),
                execution,
              )
        nestedObservations = observations
        if (removeOptions.retention !== undefined && observations.length > 0) {
          nestedProofBase = {
            path,
            head: await git.commit(path, "HEAD"),
            repositories: [],
            modules: join(gitDir, "modules"),
            retained: null,
            createdAt: new Date().toISOString(),
            writerLocks: [],
            createdWriterLocks: [],
            notCompared,
          }
        }
        if (blocking.length > 0 || refusals.length > 0) {
          throw new Error(
            `worktree ${path} removal refused: nested component worktree(s) cannot be removed safely — ${[...blocking, ...refusals].join("; ")}; the worktree is preserved.`,
          )
        }
        const removedNested: string[] = []
        if (nested.length > 0) {
          if (removeOptions.dryRun !== true) await admitCaller()
          prepared.recheckIncompleteBorrowers(nested.map(({ path: checkoutPath }) => checkoutPath))
        }
        if (removeOptions.dryRun === true) return
        if (nested.length > 0) {
          await checkWork(path, ignoredReadSignal())
          if (removeOptions.throwaway !== true) await keepUnheldCommits(removalRepo, gitDir, path, false)
        }
        for (const entry of nested) {
          checkRemovalExecution(execution)
          // A component whose own checkout carries initialized submodules (km and its vendors) makes plain
          // `git worktree remove` refuse with "working trees containing submodules cannot be moved or removed".
          // Every entry here is already proven clean and contained above, so --force bypasses only that rule;
          // without it a landing with materialized components leaks forever (37970, 95283a71).
          const step = await git.run(entry.store, [
            "--git-dir=" + entry.store,
            "worktree",
            "remove",
            "--force",
            entry.path,
          ])
          if (step.code !== 0) {
            throw new Error(
              `worktree ${path} removal stopped: nested component worktree ${entry.path} could not be removed ` +
                `(${step.stderr.trim() || step.stdout.trim() || `git exit ${step.code}`}); removed so far: ` +
                `${removedNested.length === 0 ? "none" : removedNested.join(", ")}; remaining: ` +
                `${nested
                  .slice(nested.indexOf(entry))
                  .map((row) => row.path)
                  .join(", ")}; the worktree is preserved.`,
            )
          }
          nestedObservations = nestedObservations.map((row) =>
            row.path === entry.path ? { ...row, disposition: "deleted" } : row,
          )
          removedNested.push(entry.path)
          work?.forget(entry.path)
          options.report?.(`${entry.path}: removed (clean, contained)\n`)
        }
        markPhase("nestedComponentWorktrees", nestedStarted)
        const proofDeadline = Date.now() + timeouts.cleanup
        const adapters =
          removeOptions.componentCustody === undefined
            ? undefined
            : selectedCustodyAdapters(
                options.gitProcess,
                repo,
                options.env ?? process.env,
                options.signal,
                proofDeadline,
              )
        let initialCensus: ComponentCensus | undefined
        if (removeOptions.componentCustody !== undefined && adapters !== undefined) {
          try {
            initialCensus = await buildComponentCensus({
              git,
              adapters,
              repo,
              worktree: path,
              rootGitDir: gitDir,
              excludedSubmodules: removeOptions.excludedSubmodules ?? [],
              policy: removeOptions.componentCustody,
              deadline: proofDeadline,
            })
          } catch (error) {
            custodyRefusal = {
              status: "unknown",
              component: ".",
              source: "recursive component census",
              detail: error instanceof Error ? error.message : String(error),
            }
            return
          }
        }
        let writerLeases: ReturnType<typeof acquireRemovalWriterLeases>
        try {
          writerLeases = acquireRemovalWriterLeases(gitDir, undefined, {
            ...(initialCensus === undefined ? {} : { additionalGitDirs: initialCensus.externalOwners }),
            skip: [join(mutationDirectory, "writer.lock")],
          })
        } catch (error) {
          if (removeOptions.componentCustody !== undefined) {
            const detail = error instanceof Error ? error.message : String(error)
            const queriedOwner = initialCensus?.externalOwners.find((owner) =>
              detail.includes(join(owner, "yrd-worktree-mutations", "writer.lock")),
            )
            custodyRefusal = {
              status: "unknown",
              component: ".",
              source: queriedOwner === undefined ? "removal writer lease" : `writer lease owner ${queriedOwner}`,
              detail,
            }
            return
          }
          throw error
        }
        const resolvedPath = resolve(path)
        let preparedRetention: Awaited<ReturnType<typeof prepareWorktreeModulesRetention>> | undefined
        try {
          if (nested.length === 0) await admitCaller()
          if (removeOptions.componentCustody !== undefined && adapters !== undefined && initialCensus !== undefined) {
            let sidecarDir: string | undefined
            try {
              const confirmedCensus = await buildComponentCensus({
                git,
                adapters,
                repo,
                worktree: path,
                rootGitDir: gitDir,
                excludedSubmodules: removeOptions.excludedSubmodules ?? [],
                policy: removeOptions.componentCustody,
                deadline: proofDeadline,
              })
              if (confirmedCensus.fingerprint !== initialCensus.fingerprint) {
                custodyRefusal = {
                  status: "unknown",
                  component: ".",
                  source: "component identity recensus",
                  detail:
                    "component population, Git-store identities, alternates, primary witnesses, or lease owners changed after acquiring writer leases",
                }
              } else {
                const preFreshness = await computeCustodyFreshness({
                  adapters,
                  census: confirmedCensus,
                  policy: removeOptions.componentCustody,
                  deadline: proofDeadline,
                })
                if (preFreshness.status !== "ok") {
                  throw new Error(`${preFreshness.source}: ${preFreshness.detail}`)
                }
                // Keep every source/witness owner lease, but let unrelated root writers proceed during proof.
                // Shared-store packing and retained-entry retirement use these same owner leases.
                releaseMutation()
                const proofStarted = Date.now()
                const proofSidecarDir = mkdtempSync(join(tmpdir(), "git-super-component-custody-"))
                sidecarDir = proofSidecarDir
                const sidecarReal = realpathSync(proofSidecarDir)
                if (
                  [
                    ...initialCensus.removal,
                    ...initialCensus.identities.flatMap((entry) => [
                      entry.gitDir,
                      entry.commonDir,
                      entry.objectDirectory,
                    ]),
                    ...initialCensus.witnessStores,
                    ...initialCensus.alternateStores,
                    ...initialCensus.externalOwners,
                    realpathSync(removeOptions.componentCustody.primaryRoot),
                  ].some((root) => {
                    const part = relative(root, sidecarReal)
                    return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
                  })
                ) {
                  throw new Error(
                    `temporary proof sidecar ${sidecarReal} is inside a source, witness, or removal store`,
                  )
                }
                const ledgerSources = initialCensus.sources.filter((source) => source.component !== ".")
                const walk = removeOptions.componentCustody.walk !== false
                if (!walk) {
                  componentCustodyProof = WALK_NOT_RUN
                  options.report?.(`${path}: commits in components not compared one by one: ${WALK_NOT_RUN} (#48698)\n`)
                }
                const contents =
                  ledgerSources.length === 0 || !walk
                    ? undefined
                    : await scanContents(path, {}, initialCensus.removal, {
                        sidecarDir: proofSidecarDir,
                        sources: ledgerSources,
                        sourceMode: "complete-commit",
                        run: adapters.run,
                        stream: adapters.stream,
                        deadline: proofDeadline,
                      })
                if (contents !== undefined && contents.status !== "pass") {
                  const first = contents.components.find((entry) => entry.missingRoots > 0)
                  custodyRefusal = {
                    status: contents.status,
                    component: first?.component ?? ".",
                    source: contents.status === "blocked" ? "root-reference integrity" : "effective commit inventory",
                    detail: contents.detail,
                    ...(first?.missingRootsSample[0] === undefined ? {} : { oid: first.missingRootsSample[0] }),
                  }
                } else {
                  const contentComponents = contents?.components ?? []
                  const witnesses: WitnessIdentity[] = []
                  const rebased: Array<
                    Readonly<{ component: string; oid: string; landedOid: string; ref: string; tip: string }>
                  > = []
                  const reachability: Array<
                    Readonly<{ component: string; heads: readonly string[]; store: string; tip: string }>
                  > = []
                  const witnessKeys = new Set<string>()
                  let witnessCount = 0
                  let custodyFailure: ComponentCustodyRefusal | undefined
                  for (const component of contentComponents) {
                    const store = initialCensus.witnessStoreByComponent.find(
                      (entry) => entry.component === component.component,
                    )?.store
                    if (store === undefined) {
                      custodyFailure = {
                        status: "unknown",
                        component: component.component,
                        source: "persistent primary object store",
                        detail: `no exact primary witness store was resolved for component ${component.component}`,
                      }
                      break
                    }
                    // 37455-A (@cto 29f8631c): the heads this environment holds for the component — the gitlink's
                    // checkout HEAD plus its local branch tips — are checked against the published target branch
                    // before any patch stream is read. Unreadable heads stay unknown, so the scan refuses rather than
                    // guessing; no heads at all keeps the witness proof this close always had.
                    const componentIdentity = initialCensus.identities.find(
                      (entry) => entry.component === component.component,
                    )
                    if (componentIdentity === undefined) {
                      custodyFailure = {
                        status: "unknown",
                        component: component.component,
                        source: "component head ancestry",
                        detail: `no census identity was resolved for component ${component.component}`,
                      }
                      break
                    }
                    const heads = (await componentHeads(adapters.run, componentIdentity.gitDir, proofDeadline)).heads
                    const custody = await scanCustody(path, [component], [store], initialCensus.removal, {
                      sidecarDir: proofSidecarDir,
                      run: adapters.run,
                      stream: adapters.stream,
                      deadline: proofDeadline,
                      witnessPolicy: { targetBranch: removeOptions.componentCustody.targetBranch },
                      ...(heads.length === 0 ? {} : { environmentHeads: { [component.component]: heads } }),
                      onPhase: (name, ms) => {
                        phases[name] = (phases[name] ?? 0) + ms
                      },
                    })
                    if (custody.status !== "pass") {
                      const first: CustodyTarget | undefined = custody.missing[0]
                      custodyFailure = {
                        status: custody.status,
                        component: first?.component ?? component.component,
                        source: first?.source ?? "surviving primary Git graph",
                        detail: custody.detail,
                        ...(first === undefined ? {} : { oid: first.oid }),
                      }
                      break
                    }
                    witnessCount += custody.witnessCount
                    rebased.push(...(custody.rebased ?? []))
                    reachability.push(...(custody.reachability ?? []))
                    for (const witness of custody.witnesses) {
                      const key = `${witness.store}\0${witness.ref}\0${witness.tip}`
                      if (witnessKeys.has(key)) continue
                      witnessKeys.add(key)
                      witnesses.push(witness)
                    }
                  }
                  if (custodyFailure !== undefined) {
                    custodyRefusal = custodyFailure
                  } else if (walk) {
                    const sourceSummary = initialCensus.identities.map(
                      ({ component, gitDir: sourceGitDir, commonDir, objectDirectory }) => ({
                        component,
                        gitDir: sourceGitDir,
                        commonDir,
                        objectDirectory,
                      }),
                    )
                    const atRiskDigest = contentComponents
                      .map(
                        (entry) =>
                          `${entry.component}\t${entry.gitDir ?? ""}\t${entry.atRisk}\t${entry.atRiskSidecar.sha256}`,
                      )
                      .join("\n")
                    const digest = createHash("sha256")
                      .update(
                        JSON.stringify({
                          targetBranch: removeOptions.componentCustody.targetBranch,
                          sources: sourceSummary,
                          atRiskDigest,
                          witnesses,
                          rebased,
                          reachability,
                          witnessCount,
                        }),
                      )
                      .digest("hex")
                    componentCustodyProof = {
                      targetBranch: removeOptions.componentCustody.targetBranch,
                      sources: sourceSummary,
                      witnesses,
                      rebased,
                      ...(reachability.length === 0 ? {} : { reachability }),
                      componentCount: contentComponents.length,
                      effectiveCommitCount: contentComponents.reduce((count, entry) => count + entry.atRisk, 0),
                      witnessCount,
                      digest,
                      elapsedMs: Date.now() + timeouts.cleanup - proofDeadline,
                    }
                  }
                }
                if (custodyRefusal === undefined && retention !== undefined) {
                  if (retentionVerdict !== undefined && retentionVerdict.state !== "published") {
                    options.report?.(`${path}: ${describeVerdict(path, retentionVerdict)}\n`)
                  }
                  mutationLease = await acquireMutationLock(mutationDirectory, holder)
                  heldFrom = Date.now()
                  const preparationStarted = Date.now()
                  preparedRetention = await prepareWorktreeModulesRetention(
                    git,
                    repo,
                    path,
                    retention,
                    (repository, target) => inspectWorktree(git, repository, target),
                    writerLeases.proof,
                    writerLeases.created,
                    removeOptions.noRehome === true ? () => [] : rehome.run,
                    removeOptions.excludedSubmodules,
                    notCompared,
                    undefined,
                    undefined,
                    undefined,
                    removeOptions.preserved,
                    undefined,
                    componentCustodyProof,
                    {
                      unpublished: true,
                      execution,
                      ...(publicationDecision === undefined ? {} : { publicationDecision }),
                    },
                  )
                  markPhase("retainedPreparation", preparationStarted)
                  releaseMutation()
                  await preparedRetention.verify()
                }
                markPhase("unlockedProof", proofStarted)
                let postFreshness: ComputedCustodyFreshness | undefined
                if (custodyRefusal?.status !== "unknown") {
                  mutationLease = await acquireMutationLock(mutationDirectory, holder)
                  heldFrom = Date.now()
                  const mutationCensus = await buildComponentCensus({
                    git,
                    adapters,
                    repo,
                    worktree: path,
                    rootGitDir: gitDir,
                    excludedSubmodules: removeOptions.excludedSubmodules ?? [],
                    policy: removeOptions.componentCustody,
                    deadline: proofDeadline,
                  })
                  if (mutationCensus.fingerprint !== confirmedCensus.fingerprint) {
                    throw new Error(
                      `${path}: component identities changed during unlocked custody proof; worktree kept`,
                    )
                  }
                  postFreshness = await computeCustodyFreshness({
                    adapters,
                    census: mutationCensus,
                    policy: removeOptions.componentCustody,
                    deadline: proofDeadline,
                  })
                  if (postFreshness.status !== "ok") {
                    throw new Error(`${postFreshness.source}: ${postFreshness.detail}`)
                  }
                  if (
                    JSON.stringify(preFreshness.material.components) !==
                    JSON.stringify(postFreshness.material.components)
                  ) {
                    // Name the component that moved, and the exact object it gained when one was added to a private
                    // store: a change found here is often what a head-ancestry proof did not have to read, and a bare
                    // "." would leave its owner without the commit to inspect (37455-A).
                    const index = postFreshness.material.components.findIndex(
                      (entry, position) =>
                        JSON.stringify(entry) !== JSON.stringify(preFreshness.material.components[position]),
                    )
                    const before = preFreshness.material.components[index]
                    const after = postFreshness.material.components[index]
                    const added = (after?.privateObjectStore?.looseObjects ?? []).filter(
                      (object) => !(before?.privateObjectStore?.looseObjects ?? []).includes(object),
                    )
                    const oid = added[0]?.replace("/", "").slice(0, 64)
                    const changed = new Error(
                      `${path}: component ${after?.component ?? "."} changed during unlocked custody proof${oid === undefined ? "" : `; it gained ${oid}`}; worktree kept`,
                    )
                    Object.assign(changed, {
                      ...(after?.component === undefined ? {} : { component: after.component }),
                      ...(oid === undefined || !/^[0-9a-f]{40,64}$/u.test(oid) ? {} : { oid }),
                    })
                    throw changed
                  }
                  for (const before of preFreshness.material.witnessStores) {
                    const after = postFreshness.material.witnessStores.find((entry) => entry.store === before.store)
                    if (after === undefined) {
                      throw new Error(`${before.store}: witness store disappeared during custody proof; worktree kept`)
                    }
                    const { refs: beforeRefs, ...beforeIdentity } = before
                    const { refs: afterRefs, ...afterIdentity } = after
                    if (JSON.stringify(beforeIdentity) !== JSON.stringify(afterIdentity)) {
                      throw new Error(`${before.store}: witness identity changed during custody proof; worktree kept`)
                    }
                    const currentRefs = new Map(
                      afterRefs.map((row) => {
                        const [ref, tip] = row.split("\t")
                        return [ref, tip] as const
                      }),
                    )
                    // A ref can advance after preFreshness and be read at that newer tip by custody proof.
                    // Keep the gap's starting tips and every actual witness tip used between scans.
                    const used = (
                      componentCustodyProof === undefined || componentCustodyProof === WALK_NOT_RUN
                        ? []
                        : componentCustodyProof.witnesses
                    ).filter((witness) => witness.store === before.store)
                    const proofRefs = new Set([
                      ...beforeRefs.map((row) => row.split("\t").slice(0, 2).join("\t")),
                      ...used.map((witness) => `${witness.ref}\t${witness.tip}`),
                    ])
                    for (const row of proofRefs) {
                      const [ref, tip] = row.split("\t")
                      if (ref === undefined || tip === undefined) {
                        throw new Error(`${before.store}: malformed proof-time witness ref ${row}; worktree kept`)
                      }
                      const current = currentRefs.get(ref)
                      if (current === undefined) {
                        throw new Error(
                          `${before.store}: witness ${ref} was removed during custody proof; worktree kept`,
                        )
                      }
                      if (current === tip) continue
                      const forward = await adapters.run([
                        "--no-optional-locks",
                        "--no-replace-objects",
                        `--git-dir=${dirname(before.store)}`,
                        "merge-base",
                        "--is-ancestor",
                        tip,
                        current,
                      ])
                      if (forward.code !== 0 || forward.timedOut === true || forward.stderr.trim() !== "") {
                        throw new Error(
                          `${before.store}: witness ${ref} did not fast-forward from ${tip} to ${current}; worktree kept: ${forward.stderr.trim()}`,
                        )
                      }
                    }
                  }
                }
                if (
                  custodyRefusal !== undefined &&
                  custodyRefusal.status === "blocked" &&
                  postFreshness?.status === "ok"
                ) {
                  if (preFreshness.fingerprint === postFreshness.fingerprint) {
                    const scoped = scopeCustodyFreshnessMaterial(
                      postFreshness.material,
                      confirmedCensus.witnessStoreByComponent,
                      custodyRefusal.component,
                    )
                    if (scoped.status === "ok") {
                      custodyRefusal = { ...custodyRefusal, fingerprint: scoped.fingerprint }
                    }
                  }
                }
              }
            } catch (error) {
              const prior = custodyRefusal
              const named = error as { component?: string; oid?: string } | undefined
              const oid = prior?.oid ?? named?.oid
              custodyRefusal = {
                status: "unknown",
                component: prior?.component ?? named?.component ?? ".",
                source: "component custody proof",
                detail: `${prior?.detail ? `${prior.detail}; ` : ""}${error instanceof Error ? error.message : String(error)}`,
                ...(oid === undefined ? {} : { oid }),
              }
            } finally {
              if (sidecarDir !== undefined) {
                try {
                  rmSync(sidecarDir, { recursive: true })
                } catch (error) {
                  custodyRefusal = {
                    status: "unknown",
                    component: ".",
                    source: "proof sidecar cleanup",
                    detail: `${custodyRefusal?.detail ? `${custodyRefusal.detail}; ` : ""}could not remove invocation sidecar ${sidecarDir}: ${error instanceof Error ? error.message : String(error)}`,
                  }
                }
              }
            }
            if (custodyRefusal !== undefined) return
          }
          if (retention !== undefined && preparedRetention === undefined) {
            // An already-borrowed lender must refuse before creating any retained directory.
            // Check again below after preparation, since other root writers may add borrowers meanwhile.
            if (removeOptions.noRehome === true) {
              const borrowers = await rehome.inspect()
              if (borrowers.length > 0) {
                borrowed = { borrowers }
                return
              }
            }
            // Fail-safe: a broken read (a failed fetch, no remote-tracking refs) or unpublished state retains, and says
            // so. Logged only once the removal is really going to write the copy, so a refusal before this line stays
            // silent.
            if (retentionVerdict !== undefined && retentionVerdict.state !== "published") {
              options.report?.(`${path}: ${describeVerdict(path, retentionVerdict)}\n`)
            }
            // Donor-dependent copying/normalization stays under the root writer.
            const preparationStarted = Date.now()
            preparedRetention = await prepareWorktreeModulesRetention(
              git,
              repo,
              path,
              retention,
              (repository, target) => inspectWorktree(git, repository, target),
              writerLeases.proof,
              writerLeases.created,
              removeOptions.noRehome === true ? () => [] : rehome.run,
              removeOptions.excludedSubmodules,
              notCompared,
              undefined,
              undefined,
              undefined,
              removeOptions.preserved,
              undefined,
              componentCustodyProof,
              {
                unpublished: true,
                execution,
                ...(publicationDecision === undefined ? {} : { publicationDecision }),
              },
            )
            markPhase("retainedPreparation", preparationStarted)
            releaseMutation()
            const proofStarted = Date.now()
            try {
              await preparedRetention.verify()
            } finally {
              markPhase("unlockedProof", proofStarted)
            }
            mutationLease = await acquireMutationLock(mutationDirectory, holder)
            heldFrom = Date.now()
          }
          // Shared mutation must never proceed without reacquiring the root writer after custody proof.
          if (mutationLease === undefined) throw new Error(`${path}: root writer lease is not held before removal`)
          prepared.recheckIncompleteBorrowers()
          if (removeOptions.noRehome === true) {
            const borrowers = await rehome.inspect()
            if (borrowers.length > 0) {
              borrowed = { borrowers }
              return
            }
          }
          if (preparedRetention !== undefined) {
            const retainedCopyStarted = Date.now()
            removalProof = await preparedRetention.complete()
            phases.retainedCopy = Date.now() - retainedCopyStarted
          } else {
            if (removeOptions.unlock === true) await unlockWorktree(git, repo, path)
            const rehomed = removeOptions.noRehome !== true ? await rehome.run() : []
            // #38198: the caller asked for `--retain` and the predicate proved no copy is needed. The proof still
            // reaches the caller with `retention: { kind: "not-retained" }`, so the absence of a copy is a recorded
            // fact with its evidence rather than a missing manifest.
            if (retentionSkip !== undefined && removeOptions.retention !== undefined) {
              if (retentionVerdict !== undefined) {
                options.report?.(`${path}: ${describeVerdict(path, retentionVerdict)}\n`)
              }
              removalProof = notRetainedRemovalProof({
                path,
                head: await git.commit(path, "HEAD"),
                modules: join(gitDir, "modules"),
                rehomedBorrowers: rehomed,
                writerLocks: writerLeases.proof,
                createdWriterLocks: writerLeases.created,
                notCompared,
                reason: retentionSkip.reason,
                provedBy: retentionSkip.provedBy,
                ...(publicationDecision === undefined ? {} : { publicationDecision }),
                ...(componentCustodyProof === undefined ? {} : { componentCustody: componentCustodyProof }),
                ...(removeOptions.retention.attribution === undefined
                  ? {}
                  : { attribution: removeOptions.retention.attribution }),
              })
              await Promise.resolve(removeOptions.retention.report(removalProof))
            }
          }
          children = await captureLinkedChildren(resolvedPath, gitDir, removeOptions.excludedSubmodules ?? [])
          // Retention verification releases the root writer. A checkout added or moved while it was released
          // has no admission evidence from the earlier census, so keep the root and its administration intact.
          const [lateOutside] = await nestedComponentCheckouts(resolvedPath, gitDir)
          if (lateOutside !== undefined) {
            throw new Error(
              `${lateOutside.path}: outside nested checkout registered after holder census; root worktree kept`,
            )
          }
          await admitCaller()
          prepared.recheckIncompleteBorrowers()

          // Target-only two-phase removal (#27551, CTO ruling beadc3d2):
          // Phase 1 (under mutation lock):
          // Rename the worktree directory to <parent>/.trash/<uuid> on the same filesystem.
          // Leave a stub at the original path holding only its .git gitlink file.
          // Run existing `git worktree remove --force <path>` + verification.
          // An unguarded removal can fall back to in-lock removal on EXDEV.
          const parentDir = dirname(resolvedPath)
          const trashDir = join(parentDir, ".trash")
          const targetStaging = join(trashDir, randomUUID())
          const gitlinkPath = join(resolvedPath, ".git")

          if (existsSync(gitlinkPath)) {
            try {
              mkdirSync(trashDir, { recursive: true })
              renameSync(resolvedPath, targetStaging)
              // Ownership changes at rename, even if creating the Git stub fails.
              stagingPath = targetStaging
              mkdirSync(resolvedPath, { recursive: true })
              copyFileSync(join(targetStaging, ".git"), gitlinkPath)
            } catch (stageError) {
              if (
                !mustStage &&
                stagingPath === undefined &&
                stageError !== null &&
                typeof stageError === "object" &&
                "code" in stageError &&
                stageError.code === "EXDEV"
              ) {
                console.warn(
                  `git-super: worktree removal staging rename across devices failed (EXDEV); falling back to in-lock removal for '${path}'`,
                )
              } else {
                if (mustStage) {
                  throw new Error(`could not stage worktree '${path}': ${String(stageError)}`, { cause: stageError })
                }
                throw stageError
              }
            }
          }

          if (stagingPath === undefined && mustStage) {
            throw new Error(`could not stage worktree '${path}': the .git link is missing`)
          }
          // Staged, nobody finds the folder at its place any more. Only across devices it's read where it stands.
          await checkStagedWorktree(stagedCheck, stagingPath ?? resolvedPath, execution)
          if (removeOptions.throwaway !== true) {
            const keepStarted = Date.now()
            await keepUnheldCommits(removalRepo, gitDir, path, preparedRetention !== undefined)
            markPhase("keepCommits", keepStarted)
          }

          const removeStarted = Date.now()
          await git.run(removalRepo, ["worktree", "remove", "--force", path], false, timeouts.cleanup)
          if (existsSync(path) || (await inspectWorktree(git, removalRepo, path)).registered) {
            throw new Error(`git reported success but did not fully remove worktree '${path}'`)
          }
          nativeRemovalVerified = true
          markPhase("gitWorktreeRemove", removeStarted)
          if (stagingPath !== undefined) {
            const proof = `${stagingPath}.native-removed.json`
            try {
              const { dev, ino } = lstatSync(stagingPath, { bigint: true })
              // The sibling survives a partial phase-two walk. A failed native reply
              // still takes the restore path above this boundary and creates no proof.
              // No fsync is needed for safety: missing or torn proof keeps the stage.
              writeFileSync(
                proof,
                JSON.stringify({ path: resolvedPath, gitDir, device: String(dev), inode: String(ino) }) + "\n",
                { flag: "wx", mode: 0o600 },
              )
              stagingProof = proof
            } catch (error) {
              console.warn(`git-super: could not record verified staged removal at '${proof}': ${String(error)}`)
            }
          }
        } catch (error) {
          if (stagingPath !== undefined && existsSync(stagingPath)) {
            let retainedStaging = stagingPath
            try {
              if (existsSync(resolvedPath)) {
                // Only remove our Git stub. Unexpected contents block restoration
                // rather than being recursively deleted with the original error.
                rmSync(join(resolvedPath, ".git"), { force: true })
                rmdirSync(resolvedPath)
              }
              renameSync(stagingPath, resolvedPath)
              stagingPath = undefined
            } catch (restoreError) {
              // The staging directory survives as the recovery record. Mark it so the clean-root
              // sweep preserves it even after the admin entry is pruned: the sweep keys on this
              // marker (#28800), and an unmarked directory is reclaimed as ordinary leftover trash
              // once quiescent and holder-free (#28906).
              let markerNote = ""
              try {
                writeFileSync(join(retainedStaging, ".restore-failed"), `restore-failed\ntarget ${resolvedPath}\n`)
              } catch (markerError) {
                const detail = markerError instanceof Error ? markerError.message : String(markerError)
                // The in-directory marker failed, so fall back to the sweep's other recogniser --
                // the '.restore-failed' name suffix -- and keep the retained record recoverable
                // instead of letting it be reclaimed as leftover trash (#28906 REVISE).
                const suffixedStaging = `${retainedStaging}.restore-failed`
                try {
                  renameSync(retainedStaging, suffixedStaging)
                  retainedStaging = suffixedStaging
                  markerNote = `; the in-directory marker could not be written (${detail}), so the retained record is marked by its '.restore-failed' name suffix`
                } catch (fallbackError) {
                  const fallbackDetail = fallbackError instanceof Error ? fallbackError.message : String(fallbackError)
                  markerNote = `; the recovery record is UNMARKED, so the clean-root sweep will reclaim it as leftover (marker write failed: ${detail}; '.restore-failed' name-suffix fallback failed: ${fallbackDetail})`
                  console.warn(
                    `git-super: failed to mark retained restore-failed record in '${retainedStaging}': ${detail}; name-suffix fallback failed: ${fallbackDetail}`,
                  )
                }
              }
              throw writerLeases.refusal(
                new Error(
                  `worktree removal failed: ${error instanceof Error ? error.message : String(error)}; restoration to '${resolvedPath}' failed: ${restoreError instanceof Error ? restoreError.message : String(restoreError)}; contents retained at '${retainedStaging}'${markerNote}`,
                  { cause: new AggregateError([error, restoreError], "worktree removal and restoration failed") },
                ),
              )
            }
          }
          throw writerLeases.refusal(error)
        } finally {
          try {
            preparedRetention?.discard()
          } finally {
            writerLeases.release()
          }
        }
      }
      try {
        try {
          await removeWithOwnerLeases()
        } finally {
          releaseMutation()
          if (process.env.GIT_SUPER_REMOVAL_PHASES === "1") {
            console.error(
              `git-super removal phases ${JSON.stringify({ path, phases, totalMs: Date.now() - phaseOrigin })}`,
            )
          }
        }
      } catch (error) {
        try {
          await reportNestedProof()
        } catch (proofError) {
          throw new AggregateError(
            [error, proofError],
            `${String(error)}; nested removal proof failed: ${String(proofError)}`,
          )
        }
        throw error
      }

      // This fact crosses the no-restoration boundary. A sink failure here cannot enter the staging restore catch.
      if (nativeRemovalVerified) {
        const pending = [removalProof?.retained, stagingPath].filter((entry): entry is string => entry != null)
        options.report?.(
          `${path}: native removal verified; ${pending.length === 0 ? "no compaction/staging work remains" : `compaction/staging work remains at ${pending.join(", ")}`}`,
        )
      }
      try {
        // After native --force: pack-refs + drop remote reflogs on the retained copy, then rewrite
        // the proof so gate 2 still matches. Compaction must not throw: --force already succeeded,
        // so a throw would record a failed close for a worktree that is gone (R2). On failure every
        // ref value stays intact, the proof is not rewritten (later retention verify refuses), and
        // the copy is never deleted.
        // The union, not a bare `retained` string, says whether a copy exists: compaction rewrites that copy's
        // manifest, so it must name the one the retention preparation actually wrote (#38198).
        if (removalProof?.retention?.kind === "retained") {
          options.report?.(`${path}: retained compaction in flight at ${removalProof.retained}`)
          compaction = await compactRetainedModules(retainedCopyOf(removalProof), {
            common: removalRepo,
            preState: { kind: "in-run" },
            gitProcess: options.gitProcess,
            execution,
          })
        }
      } finally {
        // Phase 2 (outside mutation lock):
        // Join each staged leaf operation in this caller, outside the mutation lock.
        if (stagingPath !== undefined) {
          try {
            options.report?.(
              `${path}: staging deletion in flight at ${stagingPath}; individual leaf operations awaited`,
            )
            await deleteStagedTree(stagingPath, execution)
            if (stagingProof !== undefined) {
              checkRemovalExecution(execution)
              await rm(stagingProof, { force: true })
            }
            try {
              checkRemovalExecution(execution)
              await rmdir(dirname(stagingPath))
            } catch (error) {
              // Other removals may still own entries in the shared staging directory.
              if (
                error === null ||
                typeof error !== "object" ||
                !("code" in error) ||
                (error.code !== "ENOTEMPTY" && error.code !== "EEXIST")
              ) {
                console.warn(
                  `git-super: failed to remove staging parent '${dirname(stagingPath)}': ${error instanceof Error ? error.message : String(error)}`,
                )
              }
            }
          } catch (error) {
            stagingRemainder = true
            console.warn(
              `git-super: failed to delete staged worktree directory '${stagingPath}': ${error instanceof Error ? error.message : String(error)}`,
            )
          }
          if (stagingRemainder) {
            options.report?.(`${path}: removed-with-remainder; staged work remains at ${stagingPath}`)
          }
        }
      }
      await reportNestedProof()
      if (custodyRefusal !== undefined) return { custodyRefusal }
      if (borrowed !== undefined) return borrowed
      const failures: Error[] = []
      for (const child of children) {
        try {
          // Any new contents belong to the next owner, even if the old pointer was reused.
          await lstat(child.path).then(
            () => {
              throw new Error("checkout path survives or was rebound; left untouched")
            },
            (error: NodeJS.ErrnoException) => {
              if (error.code !== "ENOENT") throw error
            },
          )
          if (
            realpathSync(child.common) !== child.common ||
            realpathSync(await git.text(child.primary, ["rev-parse", "--absolute-git-dir"])) !== child.common
          ) {
            throw new Error("independent primary store changed since capture")
          }
          const current = (await listWorktrees(git, child.common)).find((row) => row.path === child.path)
          if (current === undefined) continue
          if (
            current.branch !== child.branch ||
            current.head !== child.tip ||
            resolve(child.admin, (await readFile(join(child.admin, "gitdir"), "utf8")).trim()) !== child.pointer
          ) {
            throw new Error("native registration or administration identity changed since capture")
          }
          await createGitWorktreeStore({ ...options, repo: child.primary }).recoverDestroyed(child.path)
        } catch (cause) {
          let state: string
          try {
            state = (await listWorktrees(git, child.common)).some((row) => row.path === child.path)
              ? "registration kept"
              : "registration removed; cleanup incomplete"
          } catch (inspectionError) {
            state = `registration state unreadable: ${String(inspectionError)}`
          }
          failures.push(
            new Error(
              `root removed; child ${child.path} ${state}: ${String(cause)}; inspect ${child.common} and retry createGitWorktreeStore({ repo: ${JSON.stringify(child.primary)}, gitProcess }).recoverDestroyed(${JSON.stringify(child.path)})`,
              { cause },
            ),
          )
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, failures.map((error) => error.message).join("; "))
      if (nativeRemovalVerified) {
        if (compaction?.status === "failed") {
          options.report?.(
            `${path}: removed-with-remainder; retained compaction remains at ${compaction.child}; failed step ${compaction.step}`,
          )
        } else if (!stagingRemainder) {
          options.report?.(`${path}: native removal and remainder cleanup completed at this later point`)
        }
      }
      if (stagingRemainder && stagingPath !== undefined) {
        return { remainder: [stagingPath], ...(compaction === undefined ? {} : { compaction }) }
      }
      if (compaction !== undefined) return { compaction }
      return undefined
    },
    /**
     * Recover every registration git would prune through `recoverDestroyed`, so each one's module stores are
     * judged and their value archived before the registration goes (30616). A raw `git worktree prune` never
     * runs: it deletes a registration's `modules/` stores unread. git still decides what is prunable, by a dry
     * run that honours `expire`; that also names an administration directory with no gitdir file, which
     * `worktree list` omits. `recoverDestroyed` archives module stores but not the slot's own HEAD, so a detached
     * HEAD no ref holds keeps its registration. A registration that cannot be recovered keeps its stores and is
     * named in the throw, after every other one is handled.
     */
    async prune(pruneOptions: Readonly<{ expire?: string; operation?: string }> = {}): Promise<void> {
      const operation = pruneOptions.operation ?? "worktree prune"
      // git localizes these lines; C keeps them parseable.
      const listed = await git.run(
        repo,
        [
          "worktree",
          "prune",
          "--dry-run",
          "--verbose",
          ...(pruneOptions.expire === undefined ? [] : ["--expire", pruneOptions.expire]),
        ],
        false,
        undefined,
        { env: { LC_ALL: "C" } },
      )
      const candidates: { id: string; reason: string }[] = []
      const unreadable: string[] = []
      for (const line of [...listed.stdout.split("\n"), ...listed.stderr.split("\n")]) {
        if (line.trim() === "") continue
        const [, id, reason] = /^Removing worktrees\/(.+): (.+)$/u.exec(line.trim()) ?? []
        if (id === undefined || reason === undefined) unreadable.push(line)
        else candidates.push({ id, reason })
      }
      if (unreadable.length > 0) {
        throw new Error(
          `worktree prune: git's dry run printed ${String(unreadable.length)} line(s) that name no prunable registration (${unreadable.map((line) => JSON.stringify(line)).join(", ")}); nothing recovered`,
        )
      }
      const common = realpathSync(await git.text(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
      const recover = async (adminDir: string): Promise<void> => {
        let pointer: string
        try {
          pointer = (await readFile(join(adminDir, "gitdir"), "utf8")).trim()
        } catch (cause) {
          throw new Error(`its gitdir pointer is unreadable (${String(cause)}); its module stores are unjudged`, {
            cause,
          })
        }
        if (pointer === "") throw new Error("its gitdir pointer is empty; its module stores are unjudged")
        const path = dirname(resolve(adminDir, pointer))
        const head = await unheldHead(repo, adminDir)
        if (head !== undefined) {
          throw new Error(
            `worktree ${path}: detached HEAD ${head.slice(0, 12)} held by no ref (refs/heads, refs/remotes, refs/tags, refs/archive); archive it before pruning`,
          )
        }
        try {
          await createGitWorktreeStore(options).recoverDestroyed(path, `${operation}: recover ${path}`)
        } catch (cause) {
          throw new Error(`worktree ${path}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause })
        }
      }
      const failures: Error[] = []
      for (const { id, reason } of candidates) {
        const adminDir = join(common, "worktrees", id)
        try {
          await recover(adminDir)
        } catch (cause) {
          const message = cause instanceof Error ? cause.message : String(cause)
          failures.push(new Error(`registration ${adminDir} kept (${reason}): ${message}`, { cause }))
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, failures.map((error) => error.message).join("; "))
    },
    async inspect(path: string): Promise<WorktreeInspection> {
      return inspectWorktree(git, repo, path)
    },
    /** This read-only inventory is a snapshot, not permission: removal rechecks under its mutation lock. */
    async list(): Promise<readonly RegisteredWorktree[]> {
      return listWorktrees(git, repo)
    },
    /**
     * Remove only the literal local ref at its exact tip; pre-existing symbolic aliases are refused.
     * The existing worktree writer lock excludes a concurrent store.add; the ref transaction refuses a moved branch.
     * An optional verify line refuses unless that ref still holds that oid in the same transaction.
     * Callers own eligibility, attribution and journal policy. This never removes a worktree or remote ref.
     * beforeRemove rechecks caller authority under the acquired lock; throwing preserves the branch.
     * With `deferral`, a delete git refuses only because it may not create the common dir's `packed-refs.lock` (a
     * sandbox that keeps that directory read-only) is filed as a ref-delete request and reported `queued`: the branch
     * still exists, and a trusted drainer decides. A lock another git holds is waited for (git's own
     * `core.packedRefsTimeout`, half the operation bound), and still held after that it throws, as every other failure.
     * A deferral rests on the branch's environment (`env`), or on a ref `hold` writes to keep the tip before the
     * request is filed (hh#43896 2c): a hold that throws files nothing and keeps the branch.
     */
    async removeBranch(
      input: Readonly<{
        branch: string
        tip: string
        verify?: Readonly<{ ref: string; oid: string }>
        beforeRemove?: () => Promise<void>
        /** Preserve this exact attached checkout while retiring its branch; compensate on refusal. */
        retainedCheckout?: string
        deferral?: Readonly<
          { requester: string; reason: string } & (
            | { env: RefDeleteEnvLink }
            /** Writes a ref that keeps the tip and returns its name; runs only once git refused the lock. */
            | { hold: () => Promise<string> }
          )
        >
      }>,
    ): Promise<RemoveBranchOutcome> {
      return mutate(`retire branch ${input.branch}`, async (): Promise<RemoveBranchOutcome> => {
        const { branch, tip, verify } = input
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(tip)) {
          throw new Error(`branch ${branch}: expected a full SHA1 or SHA256 tip, got ${JSON.stringify(tip)}`)
        }
        await git.run(repo, ["check-ref-format", "--branch", branch])
        if (verify !== undefined) {
          if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(verify.oid)) {
            throw new Error(
              `branch ${branch}: verify ${verify.ref} needs a full oid, got ${JSON.stringify(verify.oid)}`,
            )
          }
          await git.run(repo, ["check-ref-format", verify.ref])
        }
        const ref = `refs/heads/${branch}`
        let detached = false
        try {
          if (input.retainedCheckout !== undefined) {
            await detachAt(input.retainedCheckout, tip, ref)
            detached = true
          }
          await input.beforeRemove?.()
          const held = await branchHolder(branch)
          if (held !== undefined) throw new Error(held)
          const symbolic = await git.run(repo, ["symbolic-ref", "--quiet", "--no-recurse", ref], true)
          if (symbolic.code === 0) {
            throw new Error(
              `branch ${branch}: symbolic reference to ${symbolic.stdout.trim()}; refusing branch removal; it is an alias, not a branch: run git symbolic-ref --delete ${shellQuote(ref)} to remove only the alias`,
            )
          }
          if (symbolic.code !== 1) {
            throw new Error(
              `branch ${branch}: symbolic reference inspection failed (exit ${symbolic.code}): ${symbolic.stderr.trim()}`,
            )
          }
          const verifyLine = verify === undefined ? "" : `verify ${verify.ref} ${verify.oid}\n`
          const deleted = await git.run(
            repo,
            [
              "-c",
              "core.fsync=loose-object,reference",
              "-c",
              "core.fsyncMethod=fsync",
              // @cto pmr-1211-H row 6: a packed-refs.lock a concurrent gc, pack-refs or delete holds is waited out by
              // git itself, inside this operation's own bound, so a brief hold never turns a delete into a request.
              "-c",
              `core.packedRefsTimeout=${Math.floor(timeouts.operation / 2)}`,
              "update-ref",
              "--stdin",
            ],
            true,
            timeouts.operation,
            // no-deref is per-command: keep verify unchanged and fence a ref rebound after the symbolic check.
            { stdin: `start\n${verifyLine}option no-deref\ndelete ${ref} ${tip}\nprepare\ncommit\n` },
          )
          if (deleted.code === 0) return { kind: "removed" }
          const store = dirname(await mutationLock())
          const lock = input.deferral === undefined ? undefined : packedRefsLockRefusal(deleted.stderr, store)
          if (input.deferral === undefined || lock === undefined) {
            const said =
              deleted.stderr.trim() || deleted.stdout.trim() || `git update-ref --stdin exited ${deleted.code}`
            throw new Error(
              /Unable to create '[^']*packed-refs\.lock': File exists/u.test(said)
                ? `${said}; branch ${branch} kept: another git still held packed-refs.lock after ` +
                    `${Math.floor(timeouts.operation / 2)}ms; retry once it ends, or remove the lock if no git runs`
                : said,
            )
          }
          const { requester, reason } = input.deferral
          const custody: RefDeleteCustody =
            "env" in input.deferral ? { env: input.deferral.env } : { held: await input.deferral.hold() }
          const filed = fileRefDeleteRequest({ ref, tip, store, requester, reason, ...custody })
          return {
            kind: "queued",
            request: filed.file,
            lock,
            alreadyStood: filed.alreadyStood,
            ...(custody.held === undefined ? {} : { held: custody.held }),
          }
        } catch (cause) {
          if (detached && input.retainedCheckout !== undefined) {
            try {
              await git.run(input.retainedCheckout, ["update-ref", "--stdin"], false, timeouts.operation, {
                stdin: `start\nsymref-update HEAD ${ref} oid ${tip}\nprepare\ncommit\n`,
              })
            } catch (restoreError) {
              throw new Error(
                `${String(cause)}; could not restore retained checkout ${input.retainedCheckout}: ${String(restoreError)}`,
                { cause },
              )
            }
          }
          throw cause
        }
      })
    },
    /**
     * This read-only inspection is a snapshot, not permission: remove rechecks admission under its mutation lock.
     * A removal refused by a non-excluded `notCompared` entry carries that refusal and inspects no `borrowers`.
     */
    async inspectRemoval(
      path: string,
      inspectOptions: Readonly<{ excludedSubmodules?: readonly string[] }> = {},
    ): Promise<
      Pick<SuperStatusResult, "records" | "notCompared" | "consultedRepositories" | "uninitializedSubmodules"> &
        Readonly<{ borrowers: readonly string[]; moduleStores: readonly ModuleStore[] }>
    > {
      const prepared = await prepareRemoval(path, inspectOptions.excludedSubmodules)
      const status = await inspectRemovalStatusWithGit(git, path, inspectOptions.excludedSubmodules)
      // 27811: prepareRemoval prepares no borrower custody exactly when a non-excluded entry already refuses removal,
      // and remove() reports that refusal before it needs custody. Inspection returns the same refusal, so its caller
      // sees what removal would say; a refused removal inspects no borrowers, so the list is empty beside that refusal.
      // Missing custody without such a refusal is an impossible state and stays loud.
      const refused = prepared.notCompared.some((entry) => entry.reason !== "excluded")
      if (prepared.rehome === undefined && !refused) {
        throw new Error(`worktree ${path} has no prepared borrower custody`)
      }
      return {
        borrowers: prepared.rehome === undefined ? [] : await prepared.rehome.inspect(),
        moduleStores: prepared.stores,
        records: status.records,
        notCompared: [...prepared.notCompared, ...status.notCompared],
        consultedRepositories: status.consultedRepositories,
        uninitializedSubmodules: status.uninitializedSubmodules,
      }
    },
    async inspectComponentCustodyFreshness(
      path: string,
      policy: ComponentCustodyPolicy,
      inspectOptions: Readonly<{ excludedSubmodules?: readonly string[]; component?: string }> = {},
    ): Promise<ComponentCustodyFreshness> {
      const proofDeadline = Date.now() + timeouts.cleanup
      const adapters = selectedCustodyAdapters(
        options.gitProcess,
        repo,
        options.env ?? process.env,
        options.signal,
        proofDeadline,
      )
      try {
        await assertRemovalRoot(path)
        const gitDir = realpathSync(await git.text(path, ["--no-optional-locks", "rev-parse", "--absolute-git-dir"]))
        const census = await buildComponentCensus({
          git,
          adapters,
          repo,
          worktree: path,
          rootGitDir: gitDir,
          excludedSubmodules: inspectOptions.excludedSubmodules ?? [],
          policy,
          deadline: proofDeadline,
        })
        const freshness = await computeCustodyFreshness({
          adapters,
          census,
          policy,
          deadline: proofDeadline,
        })
        if (freshness.status !== "ok") return freshness
        const scoped = scopeCustodyFreshnessMaterial(
          freshness.material,
          census.witnessStoreByComponent,
          inspectOptions.component,
        )
        if (scoped.status !== "ok") return scoped
        return { status: "ok", fingerprint: scoped.fingerprint }
      } catch (error) {
        return {
          status: "unknown",
          source: "recursive component census",
          detail: error instanceof Error ? error.message : String(error),
        }
      }
    },
    /** Retention records the destroyed checkout's own HEAD in its proof. Pool/candidate inputs are retained
     * by queue change records; a caller passing a seat environment must first hold its HEAD on its real
     * branch or in its owning tool's durable custody. Recovery never creates an archive ref. */
    async recoverDestroyed(
      path: string,
      operation = `recover destroyed worktree ${path}`,
      retention?: WorktreeRetention,
      adminRecovery?: AdminRecovery,
    ): Promise<void> {
      if (retention !== undefined) assertRetainRoot(retention.root)
      if (adminRecovery !== undefined) {
        if (retention !== undefined) throw new Error("admin repair cannot also retire the worktree's module stores")
        const apply = adminRecovery.apply === true
        const common = realpathSync(await git.text(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
        const recover = async (): Promise<void> => {
          const plan = await planAdminRecovery(git, repo, common, path, adminRecovery)
          const state = plan.writes.length === 0 ? "complete" : "admin-incomplete"
          if (!apply) {
            adminRecovery.report({ ...plan, state, applied: false })
            return
          }
          for (const file of plan.writes) {
            // Publish complete bytes without replacing an administration file that another writer restored.
            const stagingDirectory = mkdtempSync(join(dirname(file.path), "yrd-admin-recovery-"))
            const staged = join(stagingDirectory, "contents")
            try {
              await writeFile(staged, file.content, { flag: "wx" })
              await link(staged, file.path)
            } finally {
              await rm(staged, { force: true })
              await rmdir(stagingDirectory)
            }
          }
          if ((await git.text(plan.path, ["rev-parse", "--verify", "HEAD^{commit}"])) !== plan.head) {
            throw new Error(`restored worktree '${plan.path}' does not resolve retained HEAD ${plan.head}`)
          }
          if ((await git.text(plan.path, ["rev-parse", "--show-toplevel"])) !== plan.path) {
            throw new Error(`restored worktree '${plan.path}' resolves to a different checkout`)
          }
          let status: string
          try {
            status = await git.text(plan.path, ["--no-optional-locks", "status", "--porcelain"])
          } catch (cause) {
            const restored = plan.writes.map((file) => basename(file.path)).join(", ")
            const detail = cause instanceof Error ? cause.message : String(cause)
            throw new Error(
              `worktree administration verified at ${plan.head} in '${plan.path}'${restored ? `; restored ${restored}` : ""}; git status failed: ${detail}`,
              { cause },
            )
          }
          adminRecovery.report({ ...plan, state, applied: plan.writes.length > 0, status })
        }
        if (apply) await runWithMutationLock(join(common, "yrd-worktree-mutations"), operation, recover)
        else await recover()
        return
      }
      const mutationDirectory = await mutationLock()
      let mutationLease: WriterLock | undefined = await acquireMutationLock(mutationDirectory, operation)
      try {
        try {
          await lstat(join(path, ".git"))
          throw new Error(`yrd: refusing destroyed-worktree recovery while '${path}/.git' still exists`)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        }
        if (!(await inspectWorktree(git, repo, path)).registered) return
        const common = realpathSync(await git.text(repo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
        let directory: string | undefined
        const unreadable: string[] = []
        for (const candidate of removalBorrowers(common, common)) {
          const pointerPath = join(candidate.adminDir, "gitdir")
          let pointer: string
          try {
            pointer = (await readFile(pointerPath, "utf8")).trim()
          } catch (error) {
            unreadable.push(`${pointerPath}: ${String(error)}`)
            continue
          }
          if (resolve(dirname(pointer)) === resolve(path)) {
            directory = candidate.adminDir
            break
          }
        }
        if (directory === undefined) {
          throw new Error(
            `registered destroyed worktree '${path}' has no administration identity${unreadable.length === 0 ? "" : `; unreadable administration pointers: ${unreadable.join("; ")}`}`,
          )
        }
        const writerLeases = acquireRemovalWriterLeases(directory)
        let preparedRetention: Awaited<ReturnType<typeof prepareWorktreeModulesRetention>> | undefined
        let releasedHold: { head: string; pointer: string; body: Uint8Array } | undefined
        try {
          if (retention === undefined) {
            // Keep the same value inspection; unresolved value preserves the registration and all its stores.
            const { stores } = await driveAsync(inspectDestroyedModuleStores(directory), git, timeouts.operation)
            preserveModuleStoreValueBeforeDelete(stores)
            await rehomeBorrowers(common, directory, join(directory, "modules"))
          } else {
            const identity = await inspectWorktree(git, repo, path)
            const pointer = await readFile(join(directory, "gitdir"), "utf8")
            const lock = identity.locked === undefined ? undefined : await readFile(join(directory, "locked"))
            const head = await git.text(repo, ["--git-dir", directory, "rev-parse", "--verify", "HEAD^{commit}"])
            const assertRecoveryIdentity = async (adminDirectory: string): Promise<void> => {
              const current = await inspectWorktree(git, repo, path)
              if (
                !current.registered ||
                current.locked !== identity.locked ||
                (await readFile(join(adminDirectory, "gitdir"), "utf8")) !== pointer ||
                (await git.text(repo, ["--git-dir", adminDirectory, "rev-parse", "--verify", "HEAD^{commit}"])) !==
                  head ||
                (lock !== undefined && !lock.equals(await readFile(join(adminDirectory, "locked"))))
              ) {
                throw new Error(
                  `destroyed worktree ${path} identity or hold changed during retention; registration preserved`,
                )
              }
              try {
                lstatSync(path)
                throw new Error(
                  `destroyed worktree ${path} checkout reappeared during retention; checkout and registration preserved`,
                )
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
              }
            }
            preparedRetention = await prepareWorktreeModulesRetention(
              git,
              repo,
              path,
              retention,
              (repository, target) => inspectWorktree(git, repository, target),
              writerLeases.proof,
              writerLeases.created,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              undefined,
              { gitDir: directory, common, head },
            )
            mutationLease.release()
            mutationLease = undefined
            await preparedRetention.verify()
            mutationLease = await acquireMutationLock(mutationDirectory, operation)
            // Verification released the fleet writer. Reject a replacement before publishing custody;
            // the existing post-report check still fences callbacks before native removal.
            await assertRecoveryIdentity(directory)
            await preparedRetention.complete()
            await assertRecoveryIdentity(directory)
            if (lock !== undefined) {
              releasedHold = { head, pointer, body: lock }
              await unlockWorktree(git, repo, path)
            }
          }
          await keepUnheldCommits(common, directory, path, preparedRetention !== undefined)
          await git.run(repo, ["worktree", "remove", "--force", path], false, timeouts.cleanup)
          if ((await inspectWorktree(git, repo, path)).registered) {
            throw new Error(`yrd: destroyed worktree '${path}' survived explicit recovery`)
          }
        } catch (error) {
          if (releasedHold !== undefined) {
            try {
              const current = await inspectWorktree(git, repo, path)
              if (
                current.registered &&
                current.head === releasedHold.head &&
                (await readFile(join(directory, "gitdir"), "utf8")) === releasedHold.pointer
              ) {
                try {
                  // Restore the captured hold atomically; a replacement holder wins, never gets overwritten.
                  await writeFile(join(directory, "locked"), releasedHold.body, { flag: "wx" })
                } catch (restoreError) {
                  if ((restoreError as NodeJS.ErrnoException).code !== "EEXIST") throw restoreError
                  // EEXIST proves another hold is already present; preserve it and still report removal failure.
                }
              }
            } catch (restoreError) {
              throw writerLeases.refusal(
                new Error(`${String(error)}; original hold restoration failed: ${String(restoreError)}`, {
                  cause: error,
                }),
              )
            }
          }
          throw writerLeases.refusal(error)
        } finally {
          try {
            preparedRetention?.discard()
          } finally {
            writerLeases.release()
          }
        }
      } finally {
        mutationLease?.release()
      }
    },
  })
}

async function inspectWorktree(git: Git, repo: string, path: string): Promise<WorktreeInspection> {
  const row = (await listWorktrees(git, repo)).find((entry) => entry.path === resolve(path))
  if (row === undefined) return { registered: false }
  const { path: _path, branch: _branch, ...fields } = row
  return { registered: true, ...fields }
}

function parseRegisteredWorktrees(output: string): RegisteredWorktree[] {
  const rows: RegisteredWorktree[] = []
  for (const record of output.split("\0\0")) {
    if (record === "") continue
    const fields = record.split("\0").filter((field) => field !== "")
    const worktree = fields.find((field) => field.startsWith("worktree "))
    if (worktree === undefined || worktree === "worktree ") {
      throw new Error("git worktree list --porcelain -z returned a non-empty record without a worktree path")
    }
    const head = fields.find((field) => field.startsWith("HEAD "))?.slice("HEAD ".length)
    const branch = fields.find((field) => field.startsWith("branch "))?.slice("branch ".length)
    const locked = fields.find((field) => field === "locked" || field.startsWith("locked "))
    const prunable = fields.find((field) => field === "prunable" || field.startsWith("prunable "))
    rows.push({
      path: resolve(worktree.slice("worktree ".length)),
      ...(head === undefined ? {} : { head }),
      ...(branch === undefined ? {} : { branch }),
      detached: fields.includes("detached"),
      ...(locked === undefined ? {} : { locked: locked === "locked" ? "" : locked.slice("locked ".length) }),
      ...(prunable === undefined
        ? {}
        : { prunable: prunable === "prunable" ? "" : prunable.slice("prunable ".length) }),
    })
  }
  return rows
}

async function listWorktrees(git: Git, repo: string): Promise<RegisteredWorktree[]> {
  const listed = await git.run(repo, ["worktree", "list", "--porcelain", "-z"])
  return parseRegisteredWorktrees(listed.stdout)
}

/**
 * `queued`: the delete is filed at `request` for a trusted drainer, and the branch still exists; `held` names the ref the
 * deferral's hold wrote to keep the tip.
 */
export type RemoveBranchOutcome =
  | Readonly<{ kind: "removed" }>
  | Readonly<{ kind: "queued"; request: string; lock: string; alreadyStood: boolean; held?: string }>

export type GitWorktreeStore = Awaited<ReturnType<typeof createGitWorktreeStore>>

async function unlockWorktree(git: Git, repo: string, path: string): Promise<void> {
  const result = await git.run(repo, ["worktree", "unlock", path], true)
  if (result.code !== 0 && !/not locked/iu.test(result.stderr)) {
    throw new Error(result.stderr.trim() || `could not unlock worktree '${path}'`)
  }
}

function withHookPolicy(args: readonly string[], policy: WorktreeHookPolicy | undefined): string[] {
  return policy === "quarantine" ? ["-c", "core.hooksPath=/dev/null", ...args] : [...args]
}

/**
 * The private-store custody reader belongs to the same public surface as the removal it guards, so a caller
 * that removes a worktree WITHOUT the git-super primitive (a plain `rmSync`, a bare `git worktree prune`, the
 * `yrd env close` refusal, 27058) reaches the ONE implementation rather than writing a second one beside it.
 */
export {
  assertNoPrivateStore,
  PrivateStoreRefusalError,
  type PrivateStoreCustody,
  type PrivateStoreRefusal,
} from "./worktree-removal.ts"
