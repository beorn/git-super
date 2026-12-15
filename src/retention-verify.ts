import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  statfsSync,
  mkdirSync,
  openSync,
  readSync,
  copyFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import { createHash } from "node:crypto"
import { fileURLToPath } from "node:url"
import {
  certificateEstate,
  digestDirectory,
  emitCertificate,
  RETENTION_CERTIFICATE_SCHEMA,
} from "./retention-certificate.ts"
import {
  defaultGitRun,
  defaultGitStream,
  scanContentRoots,
  scanContents,
  type ComponentContents,
  type ComponentIdentity,
  type ComponentRoots,
  type ContentRootsScan,
  type ContentsBounds,
  type ContentsScan,
  type GitRun,
  type GitStreamFactory,
  type RefObservationRow,
  type RefObservations,
  refObservationKey,
} from "./retention-contents.ts"
import {
  componentHeads,
  proveRemoteRedundancy,
  scanCustody,
  type CustodyBounds,
  type CustodyIndexScope,
  type CustodyRunScope,
  type MissingComponentLoss,
  type RemoteRedundancyProof,
  type WitnessIdentity,
} from "./retention-custody.ts"
import { scanEstate, type EstateScan, type EstateScanBounds } from "./retention-estate.ts"
import { RETENTION_STREAM_RSS_BOUND_BYTES, type SidecarRef } from "./retention-stream.ts"
import { readRetentionAudits, matchRetentionAudit, type RetentionAuditBinding } from "./retention-audit-record.ts"
import {
  canonicalProspectivePath,
  checkRemovalExecution,
  manifest,
  metadataFileDigest,
  rebuildRetainedCopyProof,
  type ManifestEntry,
  type RetentionAttribution,
  type StoreCustody,
} from "./worktree-removal.ts"
import { mapInOrder } from "./map-in-order.ts"
import { retentionDiscardDigest, retentionDiscardMismatch, type RetentionDiscard } from "./retention-discard.ts"
import {
  describeVerdict,
  nothingUnpublished,
  type NothingUnpublishedVerdict,
  type PredicateGit,
} from "./nothing-unpublished.ts"

/** The emitting tool's own name and version, read loudly (an unreadable package.json is fatal). */
const RETENTION_PACKAGE = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  name?: unknown
  version?: unknown
}
const RETENTION_TOOL = {
  name: typeof RETENTION_PACKAGE.name === "string" ? RETENTION_PACKAGE.name : "git-super",
  version: typeof RETENTION_PACKAGE.version === "string" ? RETENTION_PACKAGE.version : "unknown",
}

/** The audit requires actual package provenance; the shared codec validates its required version. */
export function retentionAuditTool(): Readonly<{ name: string; version: string }> {
  if (typeof RETENTION_PACKAGE.name !== "string" || typeof RETENTION_PACKAGE.version !== "string") {
    throw new Error(
      `required retention tool name/version is absent from ${fileURLToPath(new URL("../package.json", import.meta.url))}`,
    )
  }
  return { name: RETENTION_PACKAGE.name, version: RETENTION_PACKAGE.version }
}

/**
 * Read-only verification of one retained GitSuper entry (a direct child of a declared
 * `retained-modules` root). The result is EVIDENCE, never removal authority: only a later,
 * separately-gated final boundary under a namespace-admission barrier may authorize removal.
 *
 * Gates 1-6 (#27443(b) contract): identity/eligibility, full copy-to-manifest comparison with a
 * non-object metadata sidecar, the complete estate/reverse-dependency snapshot, per-component
 * candidate contents, positive surviving custody, and the preliminary certificate. A `candidate`
 * verdict requires gates 1-5 to pass and gate 6 to emit; it is still preliminary proof only.
 */

export type RetentionGateId =
  | "identity-eligibility"
  | "copy-manifest"
  | "estate-inventory"
  | "candidate-contents"
  | "positive-custody"
  | "certificate"

export type RetentionGateStatus = "pass" | "blocked" | "unknown"

export type RetentionGateResult = Readonly<{
  gate: RetentionGateId
  status: RetentionGateStatus
  message: string
  path?: string
  remedy?: string
  /**
   * 34127 (@cto 2026-11-26): milliseconds this pass spent reaching this gate's verdict, measured from the previous
   * verdict (or the pass start). Gates run in order and every push ends one, so the span is that gate's own cost.
   * Absent on a gate the pass never reached, which is not the same answer as zero.
   */
  ms?: number
}>

/**
 * `discard-candidate` (34787): every gate passed except positive custody, which stays blocked, and the caller's
 * disposition names exactly that loss. Only a retire given that disposition acts on it; every other caller keeps it.
 */
export type RetentionVerifyVerdict = "candidate" | "discard-candidate" | "blocked" | "unknown"

/** 34787: the loss a matching discard disposition accepts; reported apart from witnessed custody, never as it. */
export type RetentionExplicitLoss = Readonly<{
  dispositionSha256: string
  missingCount: number
  missingSidecarSha256: string
  loss: readonly MissingComponentLoss[]
  reason: string
  attribution: RetentionAttribution
}>

export type RetentionVerifyResult = Readonly<{
  schema: string
  verdict: RetentionVerifyVerdict
  entry: string
  root: string
  entryDevIno?: string | undefined
  rootDevIno?: string | undefined
  head?: string | undefined
  createdAt?: string | undefined
  retainUntil?: string | undefined
  clock: string
  manifestSha256?: string | undefined
  artifactDir?: string | undefined
  gates: readonly RetentionGateResult[]
  reasons: readonly string[]
  estate?: EstateScan | undefined
  contents?: readonly (ComponentContents | ComponentRoots)[] | undefined
  /** Inclusive wall-clock cost of named Git operations and the witness-store walk. */
  operations?: Readonly<Record<string, number>>
  workload?: RetainedObjectWorkload
  witnesses?: readonly WitnessIdentity[] | undefined
  /**
   * 37792 (@cto 1a773179): present when gate 5 proved every component redundant against one timestamped live remote
   * snapshot per component, so no witness store was read. Per component: the remote, the snapshot time, and every
   * non-remote ref tip with the advertised ref that reaches it.
   */
  redundancy?: readonly Readonly<{ component: string; proof: RemoteRedundancyProof }>[] | undefined
  /**
   * 34787 (@cto 34787-component-retention-ruling correction 4): when gate 5 blocks, the exact un-witnessed set: its
   * count, the complete sidecar (path and sha256), and per component the count by type and the commit roots. An owner
   * discard binds to this; it is evidence, never removal authority.
   */
  custody?:
    | Readonly<{ missingCount: number; missingSidecar?: SidecarRef | undefined; loss: readonly MissingComponentLoss[] }>
    | undefined
  /**
   * 34127 (@cto 536e2c15): stores recorded by this pass's inventory that were gone, or no longer a git repository,
   * when gate 5 read them. Present only on a gate-5 `unknown`, and the reason a caller may re-inventory and re-evaluate
   * rather than treat the entry as unprovable. Never set when custody was actually decided (`pass` or `blocked`).
   */
  vanishedAtRead?: readonly string[] | undefined
  explicitLoss?: RetentionExplicitLoss | undefined
  /**
   * #44485 (@cto 9463d1c2): set only in a quick-only pass whose fast path did not prove the entry. `unproven`: every
   * read answered and a tip is on none of the advertised refs. `undecided`: something was not read. Neither is deleted.
   */
  quickCheck?: "unproven" | "undecided" | undefined
  /**
   * #38246 (@cto 2026-11-24T21:28Z): the cheap gate's answer for this entry, present whenever a retirement batch
   * asked it. `published` means every head is on a remote-tracking ref and no store the entry holds has a stash or a
   * note, so the content and custody gates were not paid for; `unpublished` and `unknown` fall through to the full
   * gates exactly as before. `ms` is this entry's own cost, which is what the batch's budget is spent on.
   */
  cheapGate?:
    | Readonly<{
        state: NothingUnpublishedVerdict["state"]
        reason: string
        heads: readonly string[]
        provedBy: readonly string[]
        ms: number
      }>
    | undefined
  certificate?:
    | Readonly<{ path: string; digest: string; commonArtifactDir: string; warnings?: readonly string[] }>
    | undefined
  audit?: Readonly<{ path: string; sha256: string }> | undefined
  wrapperRecords?: readonly RetentionAuditBinding[] | undefined
  staleAudits?: readonly Readonly<{ path: string; reason: string }>[] | undefined
  coverage: Readonly<{
    declaredNamespaceRoots: readonly string[]
    witnessStores: readonly string[]
    excluded: readonly string[]
  }>
}>

export type RetainedObjectWorkload =
  | Readonly<{ objectCount: number; packBytes: number }>
  | Readonly<{ unavailable: string }>

/**
 * The contract's finite bound on the NON-OBJECT metadata one entry may carry (refs/reflogs/
 * pseudo-refs/index/config and other manifest files outside `objects/**`): 256 MiB per entry in the
 * initial pass. A bound is not permission to truncate — exceeding it is `unknown`, never a partial
 * bundle.
 */
export type NonObjectMetadataBounds = Readonly<{ maxBytes: number }>
export const DEFAULT_NON_OBJECT_METADATA_BOUNDS: NonObjectMetadataBounds = { maxBytes: 256 * 1024 * 1024 }

export type RetentionVerifyBounds = Readonly<{
  estate?: EstateScanBounds
  contents?: ContentsBounds
  custody?: CustodyBounds
  metadata?: NonObjectMetadataBounds
}>

export type RetentionVerifyOptions = Readonly<{
  entry: string
  /** The caller-declared, canonical `retained-modules` root; `entry` must be one direct child. */
  root: string
  /**
   * Managed roots whose Git object stores, alternates declarations and borrower registries make up
   * the estate `N` for gates 3-5. Empty means the inventory cannot be proven complete.
   */
  namespaceRoots?: readonly string[]
  /**
   * External, caller-owned pass directory (outside `E` and outside the retention root) for the
   * gate 2 non-object metadata sidecar and the gate 6 certificate. Absent means neither can be
   * produced, so gates 2 and 6 report `unknown`.
   */
  artifactDir?: string
  /** Native shared evidence namespace; the emitter derives its standalone default when absent. */
  commonArtifactDir?: string
  /**
   * TEST SEAM ONLY. The production CLI never sets this; a unit test that must build its fixture under
   * the OS temporary directory sets it so gates 1-6 stay reachable. Without it, an `artifactDir`
   * under `tmpdir()` is `unknown`: no path in /tmp is durable evidence (#27443(b) gate 6).
   */
  allowTemporaryArtifactDir?: boolean
  clock?: Date
  bounds?: RetentionVerifyBounds
  /** Injected git runner and monotonic clock for tests; real runs use the clean-child defaults. */
  gitRun?: GitRun
  /** Injected line stream for the large object ledgers; tests use it to fake a capped or large run. */
  gitStream?: GitStreamFactory
  monotonic?: () => number
  /**
   * #35047: absolute proof deadline in the `monotonic` clock domain (Date.now by default). Copy verification and the
   * contents and custody scans report `unknown` when a proof runs out of time.
   */
  deadline?: number
  /**
   * 37792 (@cto 78e96f64): the published branch this environment's components are proven against. Set, gate 5 may
   * prove a component by ancestry of a tip its witness store's remote answered for in this same run; absent, gate 5
   * keeps the witness and patch proofs exactly as before, so every existing caller is unchanged.
   */
  readonly custodyTargetBranch?: string
  /**
   * 37792 (@cto 93f4ba37): one run's shared witness-store verdicts. A batch passes one scope to every entry so a store
   * is identified and fscked once per run rather than once per entry.
   */
  readonly custodyRunScope?: CustodyRunScope
  /**
   * 37792 (@cto 1a773179): set false to force the witness walk. The redundancy fast path is the default because a copy
   * whose every non-remote ref tip a live advertisement reaches needs no witness; a caller that needs a witness — or a
   * case that proves the walk's own bounds — turns it off. The production CLI never sets it.
   */
  readonly remoteRedundancy?: boolean | undefined
  /**
   * #44485 (@cto 9463d1c2, 6fc31882): the quick-first pass. An entry whose redundancy fast path is not proven is kept by
   * name and never walked: the walk costs 25 to 45 minutes a store, and the quick pass spends its budget on the stores
   * the fast path proves in seconds. Refused with `remoteRedundancy: false` or a discard, which leave no fast path.
   */
  readonly quickOnly?: boolean | undefined
  /**
   * 37792 (@cto c1f3a921): the custody scan's own phase timings (connectivity, ref graph, certificates), handed up so
   * a batch receipt can separate a cold store's fsck from its ordered ref walk instead of reporting one proof total.
   */
  readonly custodyPhases?: (name: string, ms: number) => void
  /**
   * 34127 (@cto e8f6c3b5): this entry's own time, as boundaries in the monotonic clock: `enter` when a phase starts
   * and `end` when it stops, both as elapsed-ms-since-entry-start. A phase cut by the deadline has already emitted
   * its `enter`, so a starved entry names the phase it died in instead of reporting silence.
   *
   * Phases in order: setup (gates 1-4), child (gate 5, including the custody walk's own witnessFsck / refGraph /
   * witnessCertificates), drain (result assembly), receipt (the certificate write at its call site).
   *
   * 34127 (@cto turn60): the custody walk's nested phases also arrive as `spend`, carrying the measured duration of the
   * operation itself rather than a window. Their windows nest (`witnessFsck` stays open under `refGraph`), so only the
   * operation duration can be added up without charging one phase's time to another.
   *
   * 34127 (@cto turn58): `claimsPhase: false` marks work that began AFTER the deadline was already observed passed.
   * Its spend is still reported, but it must not name the cut: the phase the entry died in is the last one that was
   * live when it entered, never the cleanup that ran after the walk gave up.
   */
  readonly entryTimings?: (
    event: Readonly<{ kind: "enter" | "end" | "spend"; phase: string; ms: number; claimsPhase?: boolean }>,
  ) => void
  /**
   * #38246 (@cto 2026-11-24T21:28Z): a retirement batch asks the cheap gate first; `true` demands the full gates 2-6
   * even when that gate answers `published`. For a caller or a case that proves the full path itself — the production
   * CLI never sets it.
   */
  fullProof?: boolean
  /**
   * #42533 (@cto c9569057 condition 1): every entry this run may retire, in this chunk or any other. None of them is
   * ever a custody witness: two retained copies could otherwise vouch for each other in different chunks, and only the
   * order of the chunks would stop both going. They are dropped from the candidates before the walk.
   */
  witnessExclusion?: readonly string[]
  /**
   * 34787: an explicit discard of exactly the loss gate 5 finds. It never passes gate 5; a match makes the verdict
   * `discard-candidate` and the loss is reported as `explicitLoss`. A mismatch keeps the entry and names the field.
   */
  discard?: RetentionDiscard
}>

export const GATE_ORDER: readonly RetentionGateId[] = [
  "identity-eligibility",
  "copy-manifest",
  "estate-inventory",
  "candidate-contents",
  "positive-custody",
  "certificate",
]

function devIno(path: string): string | undefined {
  const stats = lstatSync(path)
  return `${stats.dev}:${stats.ino}`
}

function refusal(
  gate: RetentionGateId,
  message: string,
  extra?: { path?: string; remedy?: string },
): RetentionGateResult {
  return { gate, status: "blocked", message, ...extra }
}

function incomplete(
  gate: RetentionGateId,
  message: string,
  extra?: { path?: string; remedy?: string },
): RetentionGateResult {
  return { gate, status: "unknown", message, ...extra }
}

function evidence(path: string): string {
  const bytes = readFileSync(path, "utf8")
  const parsed: unknown = JSON.parse(bytes)
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a retention manifest object`)
  }
  return bytes
}

type RetainedManifest = Readonly<{
  path: string
  head: string
  modules: string
  retained: string | null
  manifest: string
  createdAt: string
  retainUntil: string
  files: Readonly<Record<string, string>>
  entries: Readonly<Record<string, ManifestEntry>>
  externalObjectStores: readonly Readonly<{ path: string; declaration: string; target: string }>[]
}>

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((entry) => typeof entry === "string")
}

/**
 * A field that is ABSENT is a proof we cannot complete (`unknown`) — an entry written by an
 * earlier GitSuper predates the field. A field that is PRESENT but malformed is a violated
 * condition (`blocked`). The distinction is reader-facing only; both preserve the entry.
 */
class RetainedCopyDeadlineError extends Error {}

class ManifestShapeError extends Error {
  readonly kind: "absent" | "invalid"
  constructor(message: string, kind: "absent" | "invalid") {
    super(message)
    this.kind = kind
  }
}

function parseManifestValue(value: Record<string, unknown>, source: string, legacy = false): RetainedManifest {
  const require = (field: string, valid: boolean): void => {
    if (!(field in value)) throw new ManifestShapeError(`${source} does not record '${field}'`, "absent")
    if (!valid) throw new ManifestShapeError(`${source} records an invalid '${field}' field`, "invalid")
  }
  require("path", typeof value.path === "string" && isAbsolute(value.path))
  require("head", typeof value.head === "string" && value.head !== "")
  if (!legacy) require("repositories", isStringArray(value.repositories))
  require("modules", typeof value.modules === "string" && isAbsolute(value.modules))
  require("retained", value.retained === null || (typeof value.retained === "string" && isAbsolute(value.retained)))
  require("manifest", typeof value.manifest === "string" && isAbsolute(value.manifest))
  require("createdAt", typeof value.createdAt === "string" && !Number.isNaN(Date.parse(value.createdAt)))
  require("retainUntil", typeof value.retainUntil === "string" && !Number.isNaN(Date.parse(value.retainUntil)))
  if (!legacy) {
    require("writerLocks", Array.isArray(value.writerLocks))
    require("createdWriterLocks", Array.isArray(value.createdWriterLocks))
    require("notCompared", Array.isArray(value.notCompared))
  }
  require("files", typeof value.files === "object" && value.files !== null && !Array.isArray(value.files))
  require("entries", typeof value.entries === "object" && value.entries !== null && !Array.isArray(value.entries))
  require("externalObjectStores", Array.isArray(value.externalObjectStores))
  return value as unknown as RetainedManifest
}

function parseManifest(bytes: string, source: string): RetainedManifest {
  return parseManifestValue(JSON.parse(bytes) as Record<string, unknown>, source)
}

/** The expected copy transform: an `objects-link` declaration in the copy is the recorded canonical target. */
function expectedCopy(entries: Readonly<Record<string, ManifestEntry>>): Readonly<Record<string, ManifestEntry>> {
  return Object.fromEntries(
    Object.entries(entries).map(([key, entry]) => [
      key,
      entry.kind === "objects-link" ? { ...entry, declaration: entry.target } : entry,
    ]),
  )
}

function firstDifference(
  expected: Readonly<Record<string, unknown>>,
  actual: Readonly<Record<string, unknown>>,
): string | undefined {
  const keys = [...new Set([...Object.keys(expected), ...Object.keys(actual)])].sort()
  return keys.find((key) => JSON.stringify(expected[key]) !== JSON.stringify(actual[key]))
}

/** Each alternates line the estate excluded, by store file, line and reason, in a stable order (#33010). */
function excludedAlternates(estate: EstateScan | undefined): string[] {
  return (estate?.danglingAlternates ?? [])
    .map((line) => `${line.alternatesFile}: ${line.line} (dangling: ${line.target} does not exist)`)
    .sort()
}

function inside(parent: string, path: string): boolean {
  const part = relative(resolve(parent), resolve(path))
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

/**
 * #44485: `inside(root, path)` for any of `roots`, by walking the path's parents through a Set. The witness filter
 * asked every estate object directory (about 298k on hab1) against every member a run retires, once per entry: fine
 * at 20 members, a CPU loop past its budget at the quick pass's 14,571 (measured 2026-12-15: 65% of a profiled run).
 */
function insideAny(roots: readonly string[]): (path: string) => boolean {
  const resolved = new Set(roots.map((root) => resolve(root)))
  return (path: string): boolean => {
    for (let current = resolve(path); ; ) {
      if (resolved.has(current)) return true
      const parent = dirname(current)
      if (parent === current) return false
      current = parent
    }
  }
}

/** Count stored records from the proof's existing manifest, without walking the object graph or its alternates. */
function readObjectWorkload(root: string, entries: Readonly<Record<string, ManifestEntry>>): RetainedObjectWorkload {
  let objectCount = 0
  let packBytes = 0
  const header = Buffer.alloc(12)
  try {
    for (const [path, entry] of Object.entries(entries)) {
      if (entry.kind !== "file") continue
      if (/(?:^|\/)objects\/[\da-f]{2}\/(?:[\da-f]{38}|[\da-f]{62})$/u.test(path)) objectCount++
      if (!/(?:^|\/)objects\/pack\/pack-(?:[\da-f]{40}|[\da-f]{64})\.pack$/u.test(path)) continue
      const pack = realpathSync(join(root, path))
      if (!inside(root, pack)) throw new Error(`pack is outside the retained copy: ${path}`)
      const fd = openSync(pack, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const stat = fstatSync(fd)
        if (!stat.isFile() || readSync(fd, header, 0, header.length, 0) !== header.length) {
          throw new Error(`pack header is unreadable: ${path}`)
        }
        const version = header.readUInt32BE(4)
        if (header.toString("ascii", 0, 4) !== "PACK" || (version !== 2 && version !== 3)) {
          throw new Error(`pack header is invalid: ${path}`)
        }
        objectCount += header.readUInt32BE(8)
        packBytes += stat.size
      } finally {
        closeSync(fd)
      }
    }
  } catch (error) {
    return { unavailable: error instanceof Error ? error.message : String(error) }
  }
  return { objectCount, packBytes }
}

function proofOperation(args: readonly string[]): string | undefined {
  // Git's global -c and -C options consume the next argument. Other options here use --option=value.
  let index = 0
  for (const arg of args) {
    if (index > 0) {
      index--
      continue
    }
    if (arg === "-c" || arg === "-C") {
      index = 1
      continue
    }
    if (arg.startsWith("-")) continue
    switch (arg) {
      case "rev-parse":
        return "revParse"
      case "rev-list":
      case "merge-base":
        return "reachability"
      case "ls-remote":
      case "fetch":
        return "originLookup"
      default:
        return undefined
    }
  }
  return undefined
}

export async function verifyRetainedEntry(options: RetentionVerifyOptions): Promise<RetentionVerifyResult> {
  return evaluateRetainedEntry(options)
}

/** Retention-family internal path: the audit supplies its once-held census, never a public options injection. */
export async function inspectRetainedEntryForAudit(
  options: RetentionVerifyOptions,
  estate: EstateScan,
): Promise<RetentionVerifyResult> {
  return evaluateRetainedEntry(options, { audit: true, estate })
}

/**
 * Retention-family internal path for a retirement batch (#33010, @cto dc77f630): one entry's gates against the
 * batch's ONE shared estate scan. `estate` is this entry's view of it (survivors into this entry only). Every batch
 * member is excluded from the custody witnesses, so two members never vouch for each other, and none of the audit
 * leniencies apply: a legacy or manifest-less entry stays as kept as an ordinary verify keeps it. `index` is the
 * batch's witness index for this proof phase (#35062): every member of one phase joins the same build.
 */
export async function inspectRetainedEntryInBatch(
  options: RetentionVerifyOptions,
  estate: EstateScan,
  batch: readonly string[],
  index?: CustodyIndexScope,
): Promise<RetentionVerifyResult> {
  return evaluateRetainedEntry(options, { audit: false, estate, batch, ...(index === undefined ? {} : { index }) })
}

type EvaluationContext =
  | Readonly<{ audit: true; estate: EstateScan }>
  | Readonly<{ audit: false; estate: EstateScan; batch: readonly string[]; index?: CustodyIndexScope }>

/**
 * 37792 (@cto 78e96f64 part 1): every component's heads as one census for the ancestry proof. The entry's own copy is
 * the store the environment held, so a head it names is a head this environment can lose. A component that answers
 * unreadable is kept out of the census and named in `unreadable`: an unreadable head is never proven away.
 */
async function componentHeadCensus(
  copyRoot: string,
  components: readonly ComponentIdentity[],
  options: RetentionVerifyOptions,
  refObservations: RefObservations,
): Promise<
  Readonly<{
    heads: Readonly<Record<string, readonly string[]>>
    unreadable: readonly string[]
    /** 37792 (@cto 8c9ba37e): fetched refs the ancestry proof does not treat as heads, by namespace. */
    fetched: readonly Readonly<{ namespace: string; count: number }>[]
  }>
> {
  const run = options.gitRun ?? defaultGitRun
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY
  const heads: Record<string, readonly string[]> = {}
  const unreadable: string[] = []
  const fetched = new Map<string, number>()
  for (const component of components) {
    const gitDir = component.gitDir ?? join(copyRoot, component.component)
    try {
      // 37792 (@cto turn44): the census measures its OWN stage, so it takes the pass's injected clock rather than
      // reading Date.now behind the fixture's back.
      const found = await componentHeads(run, gitDir, deadline, options.monotonic ?? Date.now, {
        observations: refObservations,
        key: refObservationKey(copyRoot, gitDir),
      })
      if (found.heads.length > 0) heads[component.component] = found.heads
      for (const excluded of found.fetched) {
        fetched.set(excluded.namespace, (fetched.get(excluded.namespace) ?? 0) + excluded.count)
      }
    } catch (error) {
      unreadable.push(`${component.component}: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return {
    heads,
    unreadable,
    fetched: [...fetched]
      .map(([namespace, count]) => ({ namespace, count }))
      .sort((a, b) => (a.namespace < b.namespace ? -1 : 1)),
  }
}

/** #42533 (@cto a62754b1): how many of one entry's components gate 5 proves at once. */
export const REDUNDANCY_READ_CONCURRENCY = 8

/**
 * 37792 (@cto 1a773179): prove EVERY component's copy redundant against one timestamped live remote snapshot per
 * remote. The proofs come back only when every component proved; one unproven component returns `unproven` with that
 * component's reason, and the entry then keeps exactly the witness walk it had before.
 */
export async function redundancyCensus(
  copyRoot: string,
  components: readonly ComponentIdentity[],
  options: Pick<RetentionVerifyOptions, "gitRun" | "deadline" | "monotonic" | "custodyRunScope"> &
    Readonly<{ wallClock?: () => number }>,
  refObservations: RefObservations,
): Promise<
  | Readonly<{
      status: "redundant"
      proofs: readonly Readonly<{ component: string; proof: RemoteRedundancyProof }>[]
      detail: string
    }>
  | Readonly<{ status: "unproven"; detail: string; unreached?: true }>
> {
  if (components.length === 0) return { status: "unproven", detail: "the entry names no component" }
  const run = options.gitRun ?? defaultGitRun
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY
  const clock = options.monotonic ?? Date.now
  const remaining = (): number => deadline - clock()
  // #42533 (@cto a62754b1): the components' proofs are independent (each its own store and remote), so they run
  // REDUNDANCY_READ_CONCURRENCY at a time. Every proof finishes before this returns, so no read overlaps a delete;
  // all or refuse: the first component in entry order that is not proven refuses the entry, and no partial set passes.
  const outcomes = await mapInOrder(components, REDUNDANCY_READ_CONCURRENCY, (component) =>
    proveRemoteRedundancy({
      copyRoot,
      component,
      run,
      remaining,
      observations: refObservations,
      ...(options.custodyRunScope === undefined ? {} : { scope: options.custodyRunScope }),
      clock,
      ...(options.wallClock === undefined ? {} : { wallClock: options.wallClock }),
    }),
  )
  const proofs: Array<Readonly<{ component: string; proof: RemoteRedundancyProof }>> = []
  for (const [index, outcome] of outcomes.entries()) {
    if (outcome.status !== "redundant") {
      return outcome.unreached === true
        ? { status: "unproven", detail: outcome.detail, unreached: true }
        : { status: "unproven", detail: outcome.detail }
    }
    proofs.push({ component: (components[index] as ComponentContents).component, proof: outcome.proof })
  }
  return {
    status: "redundant",
    proofs,
    detail: `every non-remote ref tip reached by one timestamped live remote advertisement per component (${proofs
      .map(
        (entry) =>
          `${entry.component}: ${entry.proof.remote} at ${entry.proof.snapshotAt} (read in ${String(Math.round(entry.proof.snapshotMs))} ms), ${String(entry.proof.reached.length)} ref tip(s) of ${String(entry.proof.advertisedRefs)} advertised`,
      )
      .join("; ")}); no witness store was read`,
  }
}

/** A `GitRun` as the predicate's one-call-per-directory reader: a non-zero exit is an error, never an empty answer. */
function predicateGit(run: GitRun): PredicateGit {
  return {
    text: async (cwd, args) => {
      const result = await run(["-C", cwd, ...args], { timeoutMs: PREDICATE_GIT_TIMEOUT_MS })
      if (result.code !== 0) {
        throw new Error(
          `git ${args.join(" ")} in ${cwd} exited ${String(result.code)}: ${result.stderr.trim() || "no stderr"}`,
        )
      }
      return result.stdout
    },
  }
}

/** A hung cheap read would cost the batch its whole budget, so each call carries this bound and answers `unknown`. */
const PREDICATE_GIT_TIMEOUT_MS = 60_000

/**
 * The wrapper directory holds exactly its manifest, the audits that matched it and its copied modules; anything else
 * is a file removal would delete with no record of it. One implementation, used by gate 2 and by the cheap gate.
 */
function wrapperTopLevelRefusal(
  entryReal: string,
  proof: RetainedManifest,
  audits: ReturnType<typeof readRetentionAudits>,
): RetentionGateResult | undefined {
  const expectedTop = [
    ...(proof.retained === null ? ["manifest.json"] : ["manifest.json", "modules"]),
    ...audits.map((audit) => basename(audit.binding.path)),
  ].sort()
  const actualTop = readdirSync(entryReal).sort()
  if (JSON.stringify(actualTop) === JSON.stringify(expectedTop)) return undefined
  return refusal(
    "copy-manifest",
    `wrapper ${entryReal} holds [${actualTop.join(", ")}]; expected [${expectedTop.join(", ")}]`,
    {
      path: entryReal,
      remedy: "Remove unexplained wrapper files, or preserve the entry and investigate.",
    },
  )
}

async function evaluateRetainedEntry(
  input: RetentionVerifyOptions,
  context?: EvaluationContext,
): Promise<RetentionVerifyResult> {
  const emit = input.entryTimings
  const gitRun = input.gitRun ?? defaultGitRun
  const gitStream = input.gitStream ?? defaultGitStream
  const operations: Record<string, number> = {}
  const recordOperation = (name: string, ms: number): void => {
    operations[name] = (operations[name] ?? 0) + ms
  }
  const spent = (name: string, started: number) => recordOperation(name, performance.now() - started)
  const options: RetentionVerifyOptions =
    emit === undefined
      ? input
      : {
          ...input,
          gitRun: async (args, settings) => {
            const phase = proofOperation(args)
            if (phase === undefined) return gitRun(args, settings)
            const started = performance.now()
            try {
              return await gitRun(args, settings)
            } finally {
              spent(phase, started)
            }
          },
          gitStream: (args, settings) => {
            const phase = proofOperation(args)
            if (phase === undefined) return gitStream(args, settings)
            const started = performance.now()
            const child = gitStream(args, settings)
            const record = () => spent(phase, started)
            void child.outcome.then(record, record)
            return child
          },
        }
  const auditContext = context?.audit === true
  const clock = options.clock ?? new Date()
  const monotonic = options.monotonic ?? Date.now
  const startedAt = monotonic()
  const elapsed = (): number => monotonic() - startedAt
  // 34127 (@cto e8f6c3b5): the phase this entry is inside. Emitted on entry, so a deadline cut that never returns
  // still leaves the caller the last phase entered.
  // 34127 (@cto turn58): a pass can carry nested intervals at once (the custody walk opens its own phases inside
  // `child`), so every interval still open is closed here and not only the last one named. A phase that begins AFTER
  // the deadline was already observed passed is measured but never claims the cut for itself: the cut stays on the
  // operation that was live when it happened, not on the cleanup that ran afterwards.
  let currentPhase = "setup"
  const openPhases = new Set<string>([currentPhase])
  const deadlinePassed = (): boolean => options.deadline !== undefined && monotonic() >= options.deadline
  const enterPhase = (phase: string, claimsPhase: boolean = !deadlinePassed()): void => {
    if (openPhases.delete(currentPhase)) {
      options.entryTimings?.({ kind: "end", phase: currentPhase, ms: elapsed() })
    }
    currentPhase = phase
    openPhases.add(phase)
    options.entryTimings?.({ kind: "enter", phase, ms: elapsed(), claimsPhase })
  }
  options.entryTimings?.({ kind: "enter", phase: currentPhase, ms: 0, claimsPhase: !deadlinePassed() })
  const gates: RetentionGateResult[] = []
  // 34127 (@cto 2026-11-26): the boundary the next gate's cost is measured from, so a slow gate is named by the run's
  // own receipt instead of found by hand afterwards.
  let gateBoundary = startedAt
  const reasons: string[] = []
  const declaredNamespaceRoots = [...(options.namespaceRoots ?? [])]
  const result: {
    entry: string
    root: string
    entryDevIno?: string | undefined
    rootDevIno?: string | undefined
    head?: string | undefined
    createdAt?: string | undefined
    retainUntil?: string | undefined
    manifestSha256?: string | undefined
    artifactDir?: string | undefined
    estate?: EstateScan | undefined
    contents?: readonly (ComponentContents | ComponentRoots)[] | undefined
    witnesses?: readonly WitnessIdentity[] | undefined
    redundancy?: RetentionVerifyResult["redundancy"]
    custody?: RetentionVerifyResult["custody"]
    vanishedAtRead?: RetentionVerifyResult["vanishedAtRead"]
    explicitLoss?: RetentionExplicitLoss | undefined
    cheapGate?: RetentionVerifyResult["cheapGate"]
    quickCheck?: RetentionVerifyResult["quickCheck"]
    certificate?:
      | Readonly<{ path: string; digest: string; commonArtifactDir: string; warnings?: readonly string[] }>
      | undefined
    audit?: Readonly<{ path: string; sha256: string }> | undefined
    wrapperRecords?: readonly RetentionAuditBinding[] | undefined
    staleAudits?: readonly Readonly<{ path: string; reason: string }>[] | undefined
  } = { entry: resolve(options.entry), root: resolve(options.root) }
  if (context !== undefined) result.estate = context.estate
  let witnessStores: readonly string[] = []
  // 37854 (@cto turn46-ref-observations): ONE raw ref enumeration per copy and worktree Git directory for this pass.
  // Contents pays it and the head census reuses it. A batch supplies its own per-phase scope, so the held pass reads
  // refs that moved again; a standalone verify is its own phase and gets the same treatment.
  const refObservations: RefObservations =
    options.custodyRunScope?.refObservations ?? new Map<string, readonly RefObservationRow[]>()

  // #38246: set only by the cheap gate, which proves a batch entry needs no copy without paying for the content
  // gates. It never relaxes a gate that ran; it is how the pass says the gates it skipped were not needed.
  let cheapPass = false

  const push = (gate: RetentionGateResult): void => {
    const now = monotonic()
    gates.push({ ...gate, ms: Math.max(0, now - gateBoundary) })
    gateBoundary = now
    if (gate.status !== "pass") {
      reasons.push(`gate ${GATE_ORDER.indexOf(gate.gate) + 1} ${gate.gate}: ${gate.message}`)
    }
  }

  let workload: (() => RetainedObjectWorkload) | undefined
  const finish = (): RetentionVerifyResult => {
    // 34127 (@cto turn58): close every interval the pass opened, so an exception or an early refusal cannot leave a
    // phase's spend stranded on the frame that unwound it.
    for (const phase of openPhases) {
      options.entryTimings?.({ kind: "end", phase, ms: elapsed() })
    }
    openPhases.clear()
    const ordered = GATE_ORDER.map((gate) => {
      const found = gates.find((entry) => entry.gate === gate)
      if (found !== undefined) return found
      return incomplete(gate, "not evaluated: an earlier gate ended the pass before this one ran")
    })
    const discardOnly =
      result.explicitLoss !== undefined &&
      ordered.every((gate) => gate.status === "pass" || (gate.gate === "positive-custody" && gate.status === "blocked"))
    const verdict: RetentionVerifyVerdict = discardOnly
      ? "discard-candidate"
      : ordered.some((gate) => gate.status === "blocked")
        ? "blocked"
        : cheapPass
          ? "candidate"
          : ordered.some((gate) => gate.status === "unknown")
            ? "unknown"
            : "candidate"
    const measuredWorkload = workload?.()
    return {
      schema: RETENTION_CERTIFICATE_SCHEMA,
      verdict,
      ...result,
      clock: clock.toISOString(),
      gates: ordered,
      reasons,
      ...(Object.keys(operations).length === 0 ? {} : { operations }),
      ...(measuredWorkload === undefined ? {} : { workload: measuredWorkload }),
      coverage: { declaredNamespaceRoots, witnessStores, excluded: excludedAlternates(result.estate) },
    }
  }

  // ---- Gate 1: identity and eligibility -------------------------------------------------
  let entryReal: string
  let manifestPath: string
  let proof: RetainedManifest
  let legacy = false
  let audits: ReturnType<typeof readRetentionAudits> = []
  try {
    const rootReal = realpathSync(result.root)
    result.root = rootReal
    entryReal = realpathSync(result.entry)
    result.entry = entryReal
    if (dirname(entryReal) !== rootReal) {
      push(
        refusal("identity-eligibility", `${entryReal} is not a direct child of declared root ${rootReal}`, {
          path: entryReal,
          remedy: `Declare the immediate parent of ${basename(entryReal)} as --root, or verify the entry itself.`,
        }),
      )
      return finish()
    }
    const entryStat = lstatSync(entryReal)
    if (!entryStat.isDirectory() || entryStat.isSymbolicLink()) {
      push(
        refusal("identity-eligibility", `${entryReal} is not a plain directory`, {
          path: entryReal,
          remedy: "A retained entry must be one direct, owned directory that is not a link.",
        }),
      )
      return finish()
    }
    result.rootDevIno = devIno(rootReal)
    result.entryDevIno = devIno(entryReal)
    manifestPath = join(entryReal, "manifest.json")
    const manifestStat = lstatSync(manifestPath)
    if (!manifestStat.isFile() || manifestStat.isSymbolicLink()) {
      push(
        refusal("identity-eligibility", `${manifestPath} is not a regular file`, {
          path: manifestPath,
          remedy: "Restore the retention manifest; an entry without one is not verifiable.",
        }),
      )
      return finish()
    }
    audits = readRetentionAudits(entryReal, manifestPath, GATE_ORDER)
    if (audits.length > 0) result.wrapperRecords = audits.map((audit) => audit.binding)
    try {
      proof = parseManifest(evidence(manifestPath), manifestPath)
    } catch (error) {
      if (!(error instanceof ManifestShapeError) || error.kind !== "absent" || (!auditContext && audits.length === 0)) {
        throw error
      }
      const mapped = rebuildRetainedCopyProof(entryReal, rootReal)
      if (typeof mapped === "string") {
        throw new ManifestShapeError(mapped, mapped.startsWith("incomplete-proof:") ? "absent" : "invalid")
      }
      proof = {
        ...parseManifestValue(mapped.stored, manifestPath, true),
        retained: mapped.retained,
        manifest: mapped.manifest,
      }
      legacy = true
    }
    result.manifestSha256 = await metadataFileDigest(manifestPath)
    result.head = proof.head
    result.createdAt = proof.createdAt
    result.retainUntil = proof.retainUntil
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const absentProof = error instanceof ManifestShapeError && error.kind === "absent"
    push(
      absentProof
        ? incomplete("identity-eligibility", message, {
            path: result.entry,
            remedy:
              "Keep the original manifest unchanged; a native retention audit in the declared live grant window must establish its legacy evidence.",
          })
        : refusal("identity-eligibility", message, {
            path: result.entry,
            remedy: "Confirm the entry path and its manifest; an unreadable proof cannot be completed.",
          }),
    )
    return finish()
  }

  if (proof.manifest !== manifestPath) {
    push(
      refusal("identity-eligibility", `manifest records ${proof.manifest}, not ${manifestPath}`, {
        path: manifestPath,
        remedy: "The entry's proof does not describe this directory; preserve it and investigate.",
      }),
    )
    return finish()
  }
  const expectedCopyRoot = join(entryReal, "modules")
  if (proof.retained !== null && proof.retained !== expectedCopyRoot) {
    push(
      refusal(
        "identity-eligibility",
        `manifest records retained copy ${proof.retained}, expected ${expectedCopyRoot}`,
        {
          path: expectedCopyRoot,
          remedy: "An unsupported retained-copy shape; preserve the entry and investigate.",
        },
      ),
    )
    return finish()
  }
  const retainUntil = new Date(proof.retainUntil)
  if (!(clock.getTime() > retainUntil.getTime())) {
    push(
      refusal(
        "identity-eligibility",
        `retainUntil ${proof.retainUntil} has not passed (clock ${clock.toISOString()})`,
        {
          path: manifestPath,
          remedy: "Eligibility requires now > retainUntil; retry after the retention floor.",
        },
      ),
    )
    return finish()
  }
  push({
    gate: "identity-eligibility",
    status: "pass",
    message: `entry ${entryReal} is a direct child of ${result.root}; retainUntil ${proof.retainUntil} has passed`,
    path: manifestPath,
  })
  if (emit !== undefined) {
    workload = () => {
      const started = performance.now()
      const measured = readObjectWorkload(expectedCopyRoot, proof.entries)
      spent("objectWorkload", started)
      return measured
    }
  }

  // ---- #38246: the cheap gate, retirement batches only ----------------------------------
  // #38198 measured the sweep spending its whole proof budget (960 s) on about seven entries while roughly 230 copies a
  // day were created; #38246 is the other side of that trade. Before the byte-evidence and custody gates, ask the same
  // predicate the creation path asks: is every head in this copy already on a remote-tracking ref, and does no store it
  // holds have a stash or a note? A positive answer means the copy holds nothing unique, so those gates buy nothing and
  // are not paid for. `unpublished` and `unknown` fall through to the full gates exactly as before, which keeps the
  // byte-evidence path for every store the predicate cannot read. One answer, one implementation: the rule itself lives
  // in nothing-unpublished.ts with its tests, not here.
  // #33010 (@cto 5d68de61): the cheap gate answers "nothing unpublished", never "nothing borrows this". A survivor that
  // borrows into the entry, an estate the scan could not prove, or a store of its own whose alternates name a path that
  // is gone (a broken store is never retired), sends it to the full gates, where gate 3 keeps it.
  if (
    context !== undefined &&
    !context.audit &&
    !legacy &&
    options.fullProof !== true &&
    proof.retained !== null &&
    context.estate.status === "pass" &&
    !context.estate.danglingAlternates.some((line) => inside(entryReal, line.store))
  ) {
    const cheapStarted = monotonic()
    const verdict = await nothingUnpublished({
      git: predicateGit(options.gitRun ?? defaultGitRun),
      modulesRoot: proof.retained,
      checkWorktree: false,
      // #38246 (@cto 2026-11-24T22:12Z): a copy's refs/remotes are the snapshot retention wrote; a branch deleted or
      // force-moved since still reads as published there. Each proving ref must still be advertised, and reach the
      // head, or the entry takes the full gates.
      confirmRemoteRefs: true,
    })
    result.cheapGate = {
      state: verdict.state,
      reason: verdict.state === "published" ? describeVerdict(entryReal, verdict, false) : verdict.reason,
      heads: verdict.heads,
      provedBy: verdict.state === "published" ? verdict.provedBy : [],
      ms: Math.round(monotonic() - cheapStarted),
    }
    if (verdict.state === "published") {
      // The wrapper's own top level is nearly free to read and is the one thing the predicate never looks at: a file
      // beside the manifest would be deleted with no record of it. Gate 2 owns that check, so it keeps it here too.
      const wrongTopLevel = wrapperTopLevelRefusal(entryReal, proof, audits)
      if (wrongTopLevel !== undefined) {
        push(wrongTopLevel)
        return finish()
      }
      cheapPass = true
      const cheapReason = result.cheapGate?.reason ?? "the cheap gate passed"
      for (const gate of GATE_ORDER.slice(1)) gates.push(incomplete(gate, `not evaluated: ${cheapReason}`))
      reasons.push(`gates 2-6 skipped: ${cheapReason}`)
      return finish()
    }
  }

  if (legacy) {
    const estate =
      context?.estate ?? (await scanEstate(declaredNamespaceRoots, [entryReal], options.bounds?.estate, monotonic))
    result.estate = estate
    const matching = matchRetentionAudit(audits, readFileSync(manifestPath), estate)
    if (matching.stale.length > 0) result.staleAudits = matching.stale
    if (matching.selected !== undefined) {
      result.audit = { path: matching.selected.binding.path, sha256: matching.selected.binding.sha256 }
    } else if (!auditContext) {
      push(
        incomplete(
          "estate-inventory",
          `no native audit matches the current original manifest and complete estate for ${entryReal}`,
          {
            path: manifestPath,
            remedy:
              "Keep the entry; run the native audit immediately before retirement in the same per-row live grant window.",
          },
        ),
      )
      return finish()
    }
  }

  // ---- Gate 2: full copy-to-manifest comparison + non-object metadata sidecar -----------
  let metadataBundleDigest: string | undefined
  let sidecarDir: string | undefined
  const copyDeadline = options.deadline
  const copyExecution =
    copyDeadline === undefined || copyDeadline === Number.POSITIVE_INFINITY
      ? undefined
      : {
          remainingMs: () => {
            const remaining = copyDeadline - monotonic()
            if (remaining <= 0) {
              throw new RetainedCopyDeadlineError(
                "shared proof deadline is exhausted while verifying the retained copy",
              )
            }
            return remaining
          },
        }
  try {
    checkRemovalExecution(copyExecution)
    const wrongTopLevel = wrapperTopLevelRefusal(entryReal, proof, audits)
    if (wrongTopLevel !== undefined) {
      push(wrongTopLevel)
      return finish()
    }
    if (proof.retained === null) {
      push({
        gate: "copy-manifest",
        status: "pass",
        message: "entry recorded no copied Git stores; the wrapper holds the manifest alone",
        path: manifestPath,
      })
    } else {
      const custody: StoreCustody = {
        // The original common dir is not recorded. Every external target is re-proved below by
        // comparison against the recorded declaration, which is stronger than rechecking custody.
        common: sep,
        checkout: proof.path,
        gitDir: dirname(proof.modules),
        modules: expectedCopyRoot,
      }
      const actual = await manifest(expectedCopyRoot, custody, true, false, copyExecution)
      checkRemovalExecution(copyExecution)
      const expectedEntries = expectedCopy(proof.entries)
      const differingEntry = firstDifference(expectedEntries, actual.entries)
      if (differingEntry !== undefined) {
        push(
          refusal("copy-manifest", `copied store differs from the manifest at '${differingEntry}'`, {
            path: join(expectedCopyRoot, differingEntry),
            remedy: "Preserve the entry: its bytes no longer match the proof taken at retention.",
          }),
        )
        return finish()
      }
      checkRemovalExecution(copyExecution)
      const differingFile = firstDifference(proof.files, actual.files)
      if (differingFile !== undefined) {
        push(
          refusal("copy-manifest", `copied file digest differs from the manifest at '${differingFile}'`, {
            path: join(expectedCopyRoot, differingFile),
            remedy: "Preserve the entry: its bytes no longer match the proof taken at retention.",
          }),
        )
        return finish()
      }
      for (const store of proof.externalObjectStores) {
        checkRemovalExecution(copyExecution)
        const link = join(expectedCopyRoot, store.path)
        const stats = lstatSync(link)
        if (!stats.isSymbolicLink()) {
          push(
            refusal("copy-manifest", `${link} is not the recorded objects link`, {
              path: link,
              remedy: "Preserve the entry: an external object store link changed shape.",
            }),
          )
          return finish()
        }
        const target = realpathSync(link)
        if (target !== realpathSync(store.target)) {
          push(
            refusal("copy-manifest", `${link} points at ${target}, not the recorded ${store.target}`, {
              path: link,
              remedy: "Preserve the entry: a borrowed store is no longer the one the proof recorded.",
            }),
          )
          return finish()
        }
      }
      // Outside E: a byte-exact bundle of the NON-OBJECT metadata (refs/reflogs/pseudo-refs/
      // index/config and other manifest files outside objects/**), with a free-space check and a
      // read-back hash. Git objects are never copied as a replacement.
      if (options.artifactDir === undefined) {
        push(
          incomplete(
            "copy-manifest",
            "no --artifact-dir was supplied, so the non-object metadata sidecar cannot be written",
            {
              path: entryReal,
              remedy: "Supply an external, caller-owned --artifact-dir outside the retention root and entry.",
            },
          ),
        )
        return finish()
      }
      let artifactDir: string
      try {
        artifactDir = canonicalProspectivePath(options.artifactDir)
      } catch (error) {
        push(
          incomplete(
            "copy-manifest",
            `pass artifact ${options.artifactDir} cannot resolve its existing ancestor: ${error instanceof Error ? error.message : String(error)}`,
            {
              path: options.artifactDir,
              remedy: "Supply an external artifact path with an accessible, resolvable ancestor.",
            },
          ),
        )
        return finish()
      }
      if (inside(entryReal, artifactDir) || inside(result.root, artifactDir)) {
        push(
          refusal("copy-manifest", `pass artifact ${artifactDir} is inside the retention custody ${result.root}`, {
            path: artifactDir,
            remedy: "Choose a pass directory outside the declared retention root and the entry.",
          }),
        )
        return finish()
      }
      // Contract gate 6: no path in /tmp (the OS temporary directory) is durable evidence.
      const temporaryRoots = new Set<string>([resolve(tmpdir())])
      try {
        temporaryRoots.add(realpathSync(tmpdir()))
      } catch {
        // silent-fallback-allow: the raw tmpdir() is already in the set, so an unresolvable symlink target only means the real path adds no second root
      }
      if (options.allowTemporaryArtifactDir !== true && [...temporaryRoots].some((root) => inside(root, artifactDir))) {
        push(
          incomplete(
            "copy-manifest",
            `pass artifact ${artifactDir} is inside the OS temporary directory; a temporary path is not durable evidence`,
            {
              path: artifactDir,
              remedy: "Choose an external, non-temporary --artifact-dir; /tmp never serves as durable evidence.",
            },
          ),
        )
        return finish()
      }
      result.artifactDir = artifactDir
      const bundle = canonicalProspectivePath(join(artifactDir, "metadata"))
      sidecarDir = canonicalProspectivePath(join(artifactDir, "sidecars"))
      const nonObject = Object.keys(expectedEntries)
        .filter((key) => !key.split("/").includes("objects"))
        .sort()
      const metadataFiles = nonObject.flatMap((key) => {
        const want = actual.entries[key]
        return want?.kind === "file"
          ? [
              {
                source: join(expectedCopyRoot, key),
                target: canonicalProspectivePath(join(bundle, key)),
                sha256: want.sha256,
              },
            ]
          : []
      })
      if (legacy && result.audit !== undefined) {
        const audit = result.audit
        const originalDigest = await metadataFileDigest(manifestPath, copyExecution)
        if (originalDigest !== result.manifestSha256) {
          throw new Error(`original manifest ${manifestPath} changed before its external preservation`)
        }
        const originalRelative = "retention-evidence/manifest.json"
        const auditRelative = `retention-evidence/${basename(audit.path)}`
        const preservation = [
          {
            source: manifestPath,
            target: canonicalProspectivePath(join(bundle, originalRelative)),
            sha256: originalDigest,
          },
          { source: audit.path, target: canonicalProspectivePath(join(bundle, auditRelative)), sha256: audit.sha256 },
        ]
        const occupied = new Set(metadataFiles.map((file) => file.target))
        for (const file of preservation) {
          if (occupied.has(file.target)) {
            throw new Error(
              `legacy evidence ${file.source} would overwrite metadata at ${file.target}; entry preserved`,
            )
          }
          occupied.add(file.target)
          metadataFiles.push(file)
        }
        const originalIdentity = lstatSync(manifestPath)
        result.wrapperRecords = [
          ...audits.map(({ binding }) =>
            binding.path === audit.path ? { ...binding, metadataPath: auditRelative } : binding,
          ),
          {
            path: manifestPath,
            sha256: originalDigest,
            devIno: `${originalIdentity.dev}:${originalIdentity.ino}`,
            metadataPath: originalRelative,
          },
        ]
        result.audit = { path: auditRelative, sha256: audit.sha256 }
      }
      // Preflight the exact write set before creating even the artifact directory.
      // Metadata writes below iterate this same list; sidecars keep this canonical directory.
      const destinations = [
        bundle,
        sidecarDir,
        canonicalProspectivePath(join(artifactDir, "retirement-certificate.json")),
        ...metadataFiles.map((file) => file.target),
      ]
      for (const destination of destinations) {
        if (inside(entryReal, destination) || inside(result.root, destination)) {
          push(
            refusal(
              "copy-manifest",
              `pass artifact destination ${destination} is inside the retention custody ${result.root}`,
              {
                path: destination,
                remedy: "Choose artifact destinations outside the declared retention root and entry.",
              },
            ),
          )
          return finish()
        }
      }
      checkRemovalExecution(copyExecution)
      try {
        mkdirSync(artifactDir, { recursive: true })
        mkdirSync(bundle, { recursive: true })
      } catch (error) {
        push(
          incomplete(
            "copy-manifest",
            `pass artifact ${artifactDir} cannot be created: ${error instanceof Error ? error.message : String(error)}`,
            {
              path: artifactDir,
              remedy: "Choose a writable, external pass directory outside the retention custody.",
            },
          ),
        )
        return finish()
      }
      const bytes = metadataFiles.reduce((total, file) => total + statSync(file.source).size, 0)
      // Contract: at most 256 MiB of non-object metadata per entry in the initial pass. Over the
      // bound is `unknown` naming the observed bytes and the cap, never a truncated bundle.
      const metadataBounds = options.bounds?.metadata ?? DEFAULT_NON_OBJECT_METADATA_BOUNDS
      if (bytes > metadataBounds.maxBytes) {
        push(
          incomplete(
            "copy-manifest",
            `non-object metadata is ${bytes} byte(s), over the ${metadataBounds.maxBytes} byte bound for one entry`,
            {
              path: entryReal,
              remedy: "Preserve the entry and investigate; the per-entry metadata bound is not permission to truncate.",
            },
          ),
        )
        return finish()
      }
      const free = statfsSync(artifactDir)
      const available = Number(free.bavail) * Number(free.bsize)
      if (available < bytes) {
        push(
          refusal("copy-manifest", `pass artifact ${artifactDir} has ${available} bytes free, needs ${bytes}`, {
            path: artifactDir,
            remedy: "Choose a pass directory with room for the byte-exact non-object metadata bundle.",
          }),
        )
        return finish()
      }
      for (const { source, target, sha256 } of metadataFiles) {
        checkRemovalExecution(copyExecution)
        mkdirSync(dirname(target), { recursive: true })
        copyFileSync(source, target)
        checkRemovalExecution(copyExecution)
        if (createHash("sha256").update(readFileSync(target)).digest("hex") !== sha256) {
          push(
            refusal("copy-manifest", `metadata bundle ${target} read-back does not match manifest ${sha256}`, {
              path: target,
              remedy: "Preserve the entry and investigate the pass directory; the sidecar is not byte-exact.",
            }),
          )
          return finish()
        }
      }
      checkRemovalExecution(copyExecution)
      metadataBundleDigest = digestDirectory(bundle)
      checkRemovalExecution(copyExecution)
      push({
        gate: "copy-manifest",
        status: "pass",
        message: `copied stores match the manifest (${Object.keys(expectedEntries).length} entries, ${proof.externalObjectStores.length} external stores); ${nonObject.length} non-object path(s) bundled (${metadataBundleDigest.slice(0, 16)})`,
        path: expectedCopyRoot,
      })
    }
  } catch (error) {
    const path = proof.retained ?? entryReal
    push(
      error instanceof RetainedCopyDeadlineError
        ? incomplete("copy-manifest", error.message, { path })
        : refusal("copy-manifest", error instanceof Error ? error.message : String(error), {
            path,
            remedy: "An unreadable or changed copy cannot be proven; preserve the entry and investigate.",
          }),
    )
    return finish()
  }

  // ---- Gate 3: complete estate and reverse dependency snapshot --------------------------
  if (declaredNamespaceRoots.length === 0) {
    push(
      incomplete(
        "estate-inventory",
        "no managed-namespace root was declared, so the inventory cannot be proven complete",
        {
          remedy:
            "Declare every managed retention root, common dir, worktree/bay/landing and private projection with --namespace.",
        },
      ),
    )
    return finish()
  }
  const removalSet = context?.audit === false ? context.batch.map((member) => resolve(member)) : [entryReal]
  if (!removalSet.includes(entryReal)) {
    throw new Error(`batch removal set does not name its own entry ${entryReal}`)
  }
  const estate =
    result.estate ?? (await scanEstate(declaredNamespaceRoots, [entryReal], options.bounds?.estate, monotonic))
  result.estate = estate
  // A store holding a dangling alternates line is broken (#33010): it is never a custody witness (dropping a
  // witness can only keep more), and a candidate holding one is never retired.
  const broken = new Set(estate.danglingAlternates.map((line) => line.store))
  // In a batch every member is removed, so none of them may witness another's custody; nor may any entry this run
  // retires in another chunk (#42533, @cto c9569057 condition 1).
  const notWitness = insideAny([...removalSet, ...(options.witnessExclusion ?? [])])
  witnessStores = estate.objectDirs.filter((path) => !notWitness(path) && !broken.has(path))
  const ownDangling = estate.danglingAlternates.filter((line) => inside(entryReal, line.store))
  const firstOwn = ownDangling[0]
  if (firstOwn !== undefined) {
    push(
      refusal(
        "estate-inventory",
        `candidate store ${firstOwn.store} is broken: alternates line ${firstOwn.line} names ${firstOwn.target}, which does not exist (${ownDangling.length} such line(s)); a broken store is never retired`,
        {
          path: firstOwn.alternatesFile,
          remedy: "Keep the entry: the objects that line named are already gone, so its own contents cannot be proven.",
        },
      ),
    )
    return finish()
  }
  if (estate.status !== "pass") {
    push(
      estate.status === "blocked"
        ? refusal("estate-inventory", estate.detail, {
            remedy: "A survivor borrows into the removal set; keep the entry and investigate the borrower.",
          })
        : incomplete("estate-inventory", estate.detail, {
            remedy: "Complete the managed-namespace inventory; an unproven estate preserves the entry.",
          }),
    )
    return finish()
  }
  for (const store of proof.externalObjectStores) {
    const target = realpathSync(store.target)
    const covered =
      estate.objectDirs.includes(target) ||
      estate.borrowers.some((borrower) => borrower.target === target) ||
      witnessStores.includes(target)
    if (!covered) {
      push(
        incomplete(
          "estate-inventory",
          `declared external store ${store.target} was not reached by the declared namespace`,
          {
            path: store.target,
            remedy: "Declare the owner root of every external store this entry borrows from.",
          },
        ),
      )
      return finish()
    }
  }
  push({
    gate: "estate-inventory",
    status: "pass",
    message: `${estate.detail}; ${estate.roots.length} declared root(s), ${estate.registries.length} borrower registry(ies)`,
    path: entryReal,
  })

  // ---- Gate 4: candidate Git contents ---------------------------------------------------
  // Gate 2 has already proved the artifact directory writable, external and non-temporary; the
  // content-addressed sidecars live beside its metadata bundle, never under E or R.
  if (result.artifactDir === undefined || sidecarDir === undefined) {
    push(
      incomplete("candidate-contents", "no artifact directory is available for the content-addressed sidecars", {
        remedy: "Supply an external, caller-owned --artifact-dir outside the retention custody.",
      }),
    )
    return finish()
  }
  const contentsOptions = {
    sidecarDir,
    ...(options.gitRun === undefined ? {} : { run: options.gitRun }),
    ...(options.gitStream === undefined ? {} : { stream: options.gitStream }),
    ...(options.bounds?.contents === undefined ? {} : { bounds: options.bounds.contents }),
    // 37792 (@cto turn44): the entry's own deadline reaches the contents scan. Without it a spent grant still paid a
    // full per-component contents read, and only the head census noticed the deadline had already passed.
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    // 37854 (@cto turn46-ref-observations): contents lists each copy's refs into this pass's scope; the head census
    // then reuses that complete raw list instead of paying a second whole-store listing per component.
    refObservations,
    clock: monotonic,
  }
  // #42533 (@cto 4210a511): when gate 5 may take the redundancy fast path, the full object ledger decides nothing
  // there (84 of 84 live certificates took it), so gate 4 checks only that every root is present. The ledger is built
  // below only if gate 5 falls to the witness walk, which reads the at-risk set.
  const fastPathPossible = options.discard === undefined && options.remoteRedundancy !== false
  if (options.quickOnly === true && !fastPathPossible) {
    throw new Error(
      "a quick-only pass needs the redundancy fast path: it cannot run with a discard or with remoteRedundancy off",
    )
  }
  const contents: ContentsScan | ContentRootsScan = fastPathPossible
    ? await scanContentRoots(expectedCopyRoot, proof.entries, [entryReal], contentsOptions)
    : await scanContents(expectedCopyRoot, proof.entries, [entryReal], contentsOptions)
  let certificateComponents: readonly (ComponentContents | ComponentRoots)[] = contents.components
  result.contents = contents.components
  if (contents.status !== "pass") {
    push(
      contents.status === "blocked"
        ? refusal("candidate-contents", contents.detail, {
            path: expectedCopyRoot,
            remedy: "A named root OID is missing from the entry's own store; keep the entry.",
          })
        : incomplete("candidate-contents", contents.detail, {
            path: expectedCopyRoot,
            remedy: "Complete the per-component object ledger; an unproven contents set preserves the entry.",
          }),
    )
    return finish()
  }
  push({
    gate: "candidate-contents",
    status: "pass",
    message: contents.detail,
    path: expectedCopyRoot,
  })

  // ---- Gate 5: positive surviving custody ----------------------------------------------
  // 34127 (@cto e8f6c3b5): setup ends here; everything the custody stage spawns is child execution.
  enterPhase("child")
  // 37792 (@cto 1a773179): the gate-5 facts the certificate names, from the witness walk or from a redundancy proof.
  // A redundancy proof reads no witness store, so its witness count is honestly zero.
  let custodyFacts: Readonly<{
    witnessCount: number
    witnessSidecar?: SidecarRef | undefined
    missingSidecar?: SidecarRef | undefined
  }> = { witnessCount: 0 }
  // 37792 (@cto 1a773179): a redundant copy is one whose every NON-remote ref tip a TIMESTAMPED LIVE remote
  // advertisement reaches: the durable copy is then the remote itself, and no witness store has to reproduce it.
  // Only an entry whose EVERY component proves redundant takes this path; one unproven component keeps the witness
  // walk for the whole entry, and `redundancyNote` names what the fast path could not prove.
  // A census that throws fails this pass before any certificate is written, so it never reaches delete: only a
  // `redundant` answer takes the fast path, and every other answer keeps the witness walk.
  const redundantCustody =
    options.discard !== undefined
      ? ({ status: "unproven", detail: "a discard disposition was supplied, so the witness walk decides" } as const)
      : options.remoteRedundancy === false
        ? ({ status: "unproven", detail: "the caller forced the witness walk" } as const)
        : await redundancyCensus(
            expectedCopyRoot,
            contents.components,
            options.clock === undefined ? options : { ...options, wallClock: () => (options.clock as Date).getTime() },
            refObservations,
          )
  const redundancyNote =
    redundantCustody.status === "redundant"
      ? ""
      : `redundancy fast path unproven, witness walk kept: ${redundantCustody.detail}`
  if (redundantCustody.status === "redundant") {
    result.witnesses = []
    result.redundancy = redundantCustody.proofs
    push({
      gate: "positive-custody",
      status: "pass",
      message: redundantCustody.detail,
      path: expectedCopyRoot,
    })
  } else if (options.quickOnly === true) {
    // #44485 (@cto 9463d1c2): the quick-first pass never walks. The entry is kept by name with the fast path's answer,
    // and a later night's walk (or a quick pass after a push) decides it.
    const quickCheck = "unreached" in redundantCustody && redundantCustody.unreached === true ? "unproven" : "undecided"
    result.quickCheck = quickCheck
    push(
      incomplete(
        "positive-custody",
        `quick check ${quickCheck}, witness walk not attempted in the quick-first pass: ${redundantCustody.detail}`,
        {
          path: expectedCopyRoot,
          remedy: "Kept. The nightly walk pass, or a later quick pass once the tip is pushed, decides this entry.",
        },
      ),
    )
    return finish()
  } else {
    // 37792 (@cto 78e96f64 part 1): the heads each component's store holds, so the existing 37455-A ancestry proof runs
    // on this route too. A component whose heads cannot be read keeps the witness proof and is named, never dropped.
    // #42533: the witness walk reads the at-risk set, so the object ledger is built here when gate 4 skipped it.
    const ledger: ContentsScan = contents.components.every((component) => component.ledger === "built")
      ? {
          status: contents.status,
          detail: contents.detail,
          components: contents.components as readonly ComponentContents[],
        }
      : await scanContents(expectedCopyRoot, proof.entries, [entryReal], contentsOptions)
    if (ledger.status !== "pass") {
      const detail = `the object ledger the witness walk reads could not be built: ${ledger.detail}`
      push(
        ledger.status === "blocked"
          ? refusal("positive-custody", detail, {
              path: expectedCopyRoot,
              remedy: "A named root OID is missing from the entry's own store; keep the entry.",
            })
          : incomplete("positive-custody", detail, {
              path: expectedCopyRoot,
              remedy: "Complete the per-component object ledger; an unproven contents set preserves the entry.",
            }),
      )
      return finish()
    }
    certificateComponents = ledger.components
    result.contents = ledger.components
    const headsCensus = await componentHeadCensus(expectedCopyRoot, ledger.components, options, refObservations)
    const custody = await scanCustody(expectedCopyRoot, ledger.components, witnessStores, removalSet, {
      sidecarDir,
      // 38234 (@cto b0d99f29): `removalSet` is the whole batch when this proof is a batch member, but only a witness
      // that borrows into THIS entry's own removal refuses the entry; a borrow into another member's store is a
      // non-witness for that one record.
      ownRemoval: [entryReal],
      ...(options.gitRun === undefined ? {} : { run: options.gitRun }),
      ...(options.gitStream === undefined ? {} : { stream: options.gitStream }),
      ...(options.bounds?.custody === undefined ? {} : { bounds: options.bounds.custody }),
      ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
      ...(context?.audit === false && context.index !== undefined ? { indexScope: context.index } : {}),
      ...(options.custodyTargetBranch === undefined
        ? {}
        : { witnessPolicy: { targetBranch: options.custodyTargetBranch } }),
      // #42533: witnessStores comes from scanEstate's walk (canonical, unique object directories, no symlink followed),
      // so the scan need not resolve ~284k candidates it will never read.
      witnessStoresAreCanonical: true,
      ...(Object.keys(headsCensus.heads).length === 0 ? {} : { environmentHeads: headsCensus.heads }),
      ...(options.custodyRunScope === undefined ? {} : { runScope: options.custodyRunScope }),
      // 34127: the custody walk's own phases join the entry's boundary stream, so a cut inside one is attributed to it.
      // The existing phase log still receives its (name, ms) pair unchanged.
      ...(options.custodyPhases === undefined && options.entryTimings === undefined
        ? {}
        : {
            onPhase: (name: string, ms: number) => {
              options.custodyPhases?.(name, ms)
            },
            ...(options.entryTimings === undefined
              ? {}
              : {
                  onPhaseEnter: (name: string) =>
                    options.entryTimings?.({
                      kind: "enter",
                      phase: name,
                      ms: elapsed(),
                      claimsPhase: !deadlinePassed(),
                    }),
                  // 34127 (@cto turn60): only the operations' real durations are added up. The fsck window stays open
                  // under the graph walk, so window arithmetic would charge the graph time to fsck.
                  onPhaseSpend: (name: string, ms: number) => {
                    if (name === "witnessWalk") recordOperation(name, ms)
                    else options.entryTimings?.({ kind: "spend", phase: name, ms })
                  },
                }),
          }),
      clock: monotonic,
    })
    // 37792 (@cto 1a773179): the certificate names these facts whichever way gate 5 was decided.
    custodyFacts = {
      witnessCount: custody.witnessCount,
      ...(custody.witnessSidecar === undefined ? {} : { witnessSidecar: custody.witnessSidecar }),
      ...(custody.missingSidecar === undefined ? {} : { missingSidecar: custody.missingSidecar }),
    }
    result.witnesses = custody.witnesses
    enterPhase("drain")
    // 37792 (@cto 8c9ba37e): fetched-copy refs are not heads the ancestry proof must satisfy, and they are counted in
    // the receipt by namespace, never dropped in silence.
    // 37792 (@cto 8c9ba37e): fetched-copy refs are not heads the ancestry proof must satisfy, and an unreadable head
    // keeps the witness proof rather than narrowing it. Both are named in the receipt, never dropped in silence.
    const censusNotes = [
      redundancyNote,
      headsCensus.fetched.length === 0
        ? ""
        : `fetched-copy refs excluded from the head set: ${headsCensus.fetched
            .map((excluded) => `${excluded.namespace} ${String(excluded.count)}`)
            .join(", ")}`,
      headsCensus.unreadable.length === 0
        ? ""
        : `head census unreadable, witness proof kept: ${headsCensus.unreadable.join("; ")}`,
    ].filter((note) => note !== "")
    // 34127 (@cto 536e2c15): name a moving-estate race so the caller can re-inventory instead of reading it as unprovable.
    if (custody.status === "unknown" && custody.vanishedAtRead !== undefined) {
      result.vanishedAtRead = custody.vanishedAtRead
    }
    const custodyDetail = censusNotes.length === 0 ? custody.detail : `${custody.detail}; ${censusNotes.join("; ")}`
    if (custody.status === "blocked") {
      result.custody = {
        missingCount: custody.missingCount,
        ...(custody.missingSidecar === undefined ? {} : { missingSidecar: custody.missingSidecar }),
        loss: custody.loss ?? [],
      }
    }
    if (custody.status === "blocked" && options.discard !== undefined) {
      const discard = options.discard
      const mismatch = retentionDiscardMismatch(discard, {
        entry: entryReal,
        entryDevIno: result.entryDevIno,
        manifestSha256: result.manifestSha256,
        missingCount: custody.missingCount,
        missingSidecarSha256: custody.missingSidecar?.sha256,
        loss: custody.loss ?? [],
      })
      if (mismatch !== undefined || custody.missingSidecar === undefined) {
        push(
          refusal(
            "positive-custody",
            `${custodyDetail}; the discard disposition does not name this loss: ${mismatch ?? "no missing-object list was written"}`,
            {
              path: expectedCopyRoot,
              remedy: "Keep the entry; preview the discard again and record a new decision for the loss observed now.",
            },
          ),
        )
        return finish()
      }
      const dispositionSha256 = retentionDiscardDigest(discard)
      result.explicitLoss = {
        dispositionSha256,
        missingCount: custody.missingCount,
        missingSidecarSha256: custody.missingSidecar.sha256,
        loss: custody.loss ?? [],
        reason: discard.reason,
        attribution: discard.attribution,
      }
      // Gate 5 stays blocked: no witness exists. The pass continues so every later gate still runs.
      push(
        refusal(
          "positive-custody",
          `${custodyDetail}; explicit loss accepted by discard disposition ${dispositionSha256}, no witness claimed`,
          { path: expectedCopyRoot, remedy: "Only a retire given this exact disposition removes the entry." },
        ),
      )
    } else if (custody.status !== "pass") {
      push(
        custody.status === "blocked"
          ? refusal("positive-custody", custodyDetail, {
              path: expectedCopyRoot,
              remedy: "No durable witness holds an at-risk object; the entry preserves the last copy.",
            })
          : incomplete("positive-custody", custodyDetail, {
              path: expectedCopyRoot,
              remedy: "Prove custody from a durable survivor ref in a clean, empty-of-R store.",
            }),
      )
      return finish()
    } else {
      push({
        gate: "positive-custody",
        status: "pass",
        message: custodyDetail,
        path: expectedCopyRoot,
      })
    }
  }

  // ---- Gate 6: preliminary certificate -------------------------------------------------
  if (options.artifactDir === undefined || result.artifactDir === undefined) {
    push(
      incomplete("certificate", "no --artifact-dir was supplied, so no preliminary certificate can be emitted", {
        remedy: "Supply an external, caller-owned --artifact-dir for the content-addressed certificate.",
      }),
    )
    return finish()
  }
  const certificate = {
    schema: RETENTION_CERTIFICATE_SCHEMA,
    schemaId: "hab-sandbox/retained-modules-retirement/1",
    verdict: result.explicitLoss === undefined ? "candidate" : "discard-candidate",
    ...(result.explicitLoss === undefined ? {} : { explicitLoss: result.explicitLoss }),
    entry: entryReal,
    removal: removalSet,
    root: result.root,
    clock: clock.toISOString(),
    retainUntil: proof.retainUntil,
    entryDevIno: result.entryDevIno,
    rootDevIno: result.rootDevIno,
    head: proof.head,
    manifestSha256: result.manifestSha256,
    ...(result.audit === undefined ? {} : { audit: result.audit }),
    ...(result.wrapperRecords === undefined ? {} : { wrapperRecords: result.wrapperRecords }),
    metadataBundleDigest,
    // #42533 (@cto 4210a511): a fast-path pass built no ledger, so it prints none: counts of an unread ledger would
    // read as "nothing at risk". Both forms carry the missing roots and the roots digest the held pass compares.
    components: certificateComponents.map((component) =>
      component.ledger === "not-built"
        ? {
            component: component.component,
            ledger: "not built: redundancy proved on the fast path",
            missingRoots: component.missingRoots,
            rootsDigest: component.rootsDigest,
          }
        : {
            component: component.component,
            effective: component.effective,
            independent: component.independent,
            atRisk: component.atRisk,
            atRiskDigest: component.atRiskSidecar.sha256,
            atRiskSidecar: component.atRiskSidecar.path,
            missingRoots: component.missingRoots,
            ...(component.missingRootsSidecar === undefined
              ? {}
              : { missingRootsSidecar: component.missingRootsSidecar.path }),
            rootsDigest: component.rootsDigest,
          },
    ),
    estate: certificateEstate(estate),
    witnesses: result.witnesses ?? [],
    witnessCount: custodyFacts.witnessCount,
    ...(result.redundancy === undefined ? {} : { redundancy: result.redundancy }),
    ...(custodyFacts.witnessSidecar === undefined ? {} : { witnessSidecar: custodyFacts.witnessSidecar.path }),
    ...(custodyFacts.missingSidecar === undefined ? {} : { missingSidecar: custodyFacts.missingSidecar.path }),
    tool: RETENTION_TOOL,
    bounds: {
      estate: options.bounds?.estate ?? null,
      contents: options.bounds?.contents ?? null,
      custody: options.bounds?.custody ?? null,
      metadata: options.bounds?.metadata ?? null,
      // The named memory budget the streamed object-set passes were built against; recorded so the
      // certificate names the bound a later reader can re-check, not just the OID caps.
      stream: { rssBoundBytes: RETENTION_STREAM_RSS_BOUND_BYTES },
    },
    elapsedMs: monotonic() - startedAt,
    coverage: {
      declaredNamespaceRoots,
      witnessStores,
      excluded: excludedAlternates(estate),
      artifactDir: result.artifactDir,
    },
  }
  // 34127 (@cto turn58): the certificate write is measured where it happens, so its cost is a real span in the receipt
  // and not a clamped remainder; an entry that never reaches here simply has no receipt span.
  enterPhase("receipt")
  const emission = await emitCertificate(
    { ...certificate, certificateSchema: RETENTION_CERTIFICATE_SCHEMA },
    result.artifactDir,
    options.commonArtifactDir,
  )
  if (
    emission.status !== "pass" ||
    emission.path === undefined ||
    emission.digest === undefined ||
    emission.commonArtifactDir === undefined
  ) {
    push(
      incomplete("certificate", emission.detail, {
        path: result.artifactDir,
        remedy: "Choose a writable pass directory outside the retention custody.",
      }),
    )
    return finish()
  }
  result.certificate = {
    path: emission.path,
    digest: emission.digest,
    commonArtifactDir: emission.commonArtifactDir,
    ...(emission.warnings === undefined ? {} : { warnings: emission.warnings }),
  }
  push({
    gate: "certificate",
    status: "pass",
    message: emission.detail,
    path: emission.path,
  })
  return finish()
}

/**
 * The reusable final-boundary predicate. Removal is authorized only when a full pass proves
 * `candidate` AND the namespace-admission barrier and composed locks have been held through
 * revalidation. This cut does not implement that boundary, so it refuses by construction.
 */
export function retentionRemovalBoundary(result: RetentionVerifyResult): Readonly<{
  authorized: false
  verdict: RetentionVerifyVerdict
  reason: string
}> {
  return {
    authorized: false,
    verdict: result.verdict,
    reason:
      result.verdict === "candidate"
        ? "a candidate result is preliminary evidence only; the namespace-admission barrier and composed locks are not implemented"
        : `verdict ${result.verdict} preserves the entry`,
  }
}
