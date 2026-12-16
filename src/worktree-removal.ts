import { createHash, randomUUID } from "node:crypto"
import {
  cpSync,
  copyFileSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  type Dirent,
} from "node:fs"
import { lstat, open, readdir, readlink, realpath, rmdir, stat, unlink } from "node:fs/promises"
import {
  bumpWriterGeneration,
  createExclusive,
  DEFAULT_MUTATION_LOCK_WAIT_MS,
  reapStaleWriterLease,
  WRITER_GENERATION_FILE,
} from "./exclusive.ts"
import { tryAcquireFlock, type FlockHandle } from "@bearly/flock"
import { fileLockHolders, formatLockHolders } from "@bearly/flock/holders"
import { spawnNativeGitSync } from "./native-git.ts"
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path"
import {
  classifyExcludedPath,
  inspectExcludedCheckout,
  superStatus,
  type IgnoredAllowlist,
  type SuperStatusResult,
} from "./status.ts"
import { driveAsync, driveSync, statusWithGit, type Traversal } from "./status-traversal.ts"
import { readCommitSubmodules, readPrivateSubmodules, type SelectedCommitSubmodules } from "./commit-graph.ts"
import type { PrivateGitProjection } from "./private-git-projection.ts"
import { alternatesLineage, alternatesLineageSync } from "./alternates.ts"
import { storeRemote } from "./module-store-custody.ts"
import { awaitRetainedPreparations } from "./retained-preparation.ts"
import { validateExcludedSubmodules, withGitTimeout } from "./git.ts"
import type { GitProcess } from "./process.ts"
import type { ConsultedRepository, NotCompared } from "./diff.ts"
import type { Git, WorktreeInspection } from "./worktree.ts"
import { removalBorrowers, type RemovalBorrower } from "./worktree-administration.ts"
import { shellQuote } from "./shell-command.ts"

/** What a removal guard needs to know about the store it is about to destroy (28661). */
export type PrivateStoreCustody = Readonly<{
  /** Absolute Git dir of the worktree being removed; the store it may destroy lives at `<adminDir>/modules/<name>`. */
  adminDir: string
  /** The superproject whose commits carry the `.gitmodules` declarations. */
  repository: string
  /** The target worktree's own HEAD commit. */
  head: string
  /** Paths the caller has ALREADY taken custody of. A declared-private path here is the caller's proof, not an exemption. */
  excludedSubmodules?: readonly string[]
}>

/** One refused store, named so a caller can be told exactly which bytes were about to go. */
export type PrivateStoreRefusal = Readonly<{ name: string; path: string; head: string; store: string }>

/**
 * The refusal as a CLASS, so a caller can tell "these bytes must not be deleted" from "git failed" without
 * matching message text. A queue that has to discard a tree skips it, names it once and continues on a refusal;
 * anything else still stops the round. Same message, same named stores — only the type is new (@cto C4).
 */
export class PrivateStoreRefusalError extends Error {
  /**
   * The refused stores, structured. A caller that must NAME the route (yrd's env close, 27120) reads the
   * guard's own answer from here rather than re-deriving `modules/<name>` or parsing this message.
   */
  readonly refusals: readonly PrivateStoreRefusal[]
  constructor(message: string, refusals: readonly PrivateStoreRefusal[] = []) {
    super(message)
    this.name = "PrivateStoreRefusalError"
    this.refusals = refusals
  }
}

/**
 * The commits whose declaration decides whether a store inside `adminDir` is private: the target's own HEAD,
 * plus the repository's current `main` when it differs (chief custody ruling (b), 2026-10-11 — a store is
 * private for what it holds, not for how old the target's HEAD is). ONE function owns this key, so the ruling
 * can change without a second copy of it appearing beside the guard.
 */
async function privateDeclarationHeads(process: GitProcess, repository: string, head: string): Promise<string[]> {
  // `for-each-ref` exits 0 with EMPTY output when the ref is absent, so "no main here" is an answer this guard
  // can read without ever collapsing a broken transport into it. (`rev-parse --verify --quiet` exits 1, which a
  // seam may surface as either a code or a throw, and one of those two would have had to be guessed at.)
  const result = await process.run({
    repo: repository,
    args: ["for-each-ref", "--format=%(objectname)", "refs/heads/main"],
  })
  if (result.code !== 0) {
    throw new Error(
      `cannot read refs/heads/main in ${repository} before judging a private store: ${result.stderr.trim() || `exit ${result.code}`}`,
    )
  }
  const main = result.stdout.trim()
  const heads = [head]
  if (main !== "" && main !== head) heads.push(main)
  return heads
}

/**
 * Every declared-private store that EXISTS under one admin dir's `modules` tree, each with the section name
 * whose directory holds it. ONE reader (`readPrivateSubmodules`) keyed by the ONE declaration-head function, so
 * the refusal guard and the retention copy can never disagree about which directories are private.
 *
 * `excluded` is the CALLER's custody proof and is honoured only where the caller asked for it (the guard).
 * Retention passes none: a private store is NEVER copied into retained-modules, however its custody was proved
 * (@cto 2026-10-11; chief ruling c8a3b06d).
 */
async function privateStoresIn(
  process: GitProcess,
  repository: string,
  head: string,
  adminDir: string,
  excluded: ReadonlySet<string>,
): Promise<PrivateStoreRefusal[]> {
  const modules = join(adminDir, "modules")
  if (!present(modules)) return []
  const refusals: PrivateStoreRefusal[] = []
  for (const at of await privateDeclarationHeads(process, repository, head)) {
    for (const declared of await readPrivateSubmodules(process, repository, at)) {
      if (excluded.has(declared.path)) continue
      const store = join(modules, declared.name)
      if (!present(store)) continue
      if (refusals.some((entry) => entry.store === store)) continue
      refusals.push({ name: declared.name, path: declared.path, head: at, store })
    }
  }
  return refusals
}

/**
 * Refuse a removal whose target admin dir holds the Git store of a submodule a removal-visible declaration
 * calls private — unless the caller declared that path excluded.
 *
 * 28661. `assertExcludedRemovalCustody` returned early on an EMPTY exclusion list, so every caller naming no
 * exclusion took Git's plain removal and destroyed `<admin dir>/modules/<name>` without ever proving the
 * bytes inside it: bay cleanup, a reaper, a cleanup sweep, a hand run. The DECLARATION decides, never the
 * caller's list. A caller may ADD an exclusion — that is how custody is proved, and R2 then judges the store —
 * but it can never turn this refusal off by naming nothing.
 *
 * The guard reads declarations and EXISTENCE only: it never reads, copies, hashes or renames a byte inside the
 * store (27058; chief ruling c8a3b06d).
 */
export async function assertNoPrivateStore(process: GitProcess, custody: PrivateStoreCustody): Promise<void> {
  const refusals = await privateStoresIn(
    process,
    custody.repository,
    custody.head,
    custody.adminDir,
    new Set(custody.excludedSubmodules ?? []),
  )
  if (refusals.length === 0) return
  throw new PrivateStoreRefusalError(
    `git-super: worktree removal would destroy a private submodule store: ${refusals
      .map((entry) => `${entry.path} (section ${entry.name}) store ${entry.store}, declared private at ${entry.head}`)
      .join("; ")}; worktree preserved; take custody of each store first (the operator empties the checkout, runs ` +
      `'git super worktree private-store verify <store> --checkout <checkout>', then removes the store), then ` +
      `retry — or pass --exclude-submodule for a path whose custody you have already proved`,
    refusals,
  )
}

export type WorktreeRemovalProof = Readonly<{
  path: string
  head: string
  checkout?: "absent"
  repositories: readonly string[]
  modules: string
  retained: string | null
  createdAt: string
  /**
   * #38198 (@cto 2026-11-24T18:22Z): what the caller gets for its `--retain`. A discriminated union rather than
   * nullable fields, so every reader has to say what it does when no copy was written instead of printing an empty
   * path. `not-retained` is only ever the nothing-unpublished predicate's answer, with the refs that proved it; a
   * caller that passed no `--retain` produces no `retention` at all, which is a different fact and stays absent.
   */
  retention?: RetentionOutcome
  /**
   * #44723 (@cto a754cccb): the nothing-unpublished publication decision behind `--retain`, recorded on both
   * `retained` (including `manifest.json`) and `not-retained` close receipts.
   */
  publicationDecision?: RetentionPublicationDecision
  rehomedBorrowers?: readonly string[]
  writerLocks: readonly WriterLockProof[]
  createdWriterLocks: readonly WriterLockProof[]
  notCompared: readonly NotCompared[]
  nestedCheckouts?: readonly Readonly<{
    path: string
    component: string
    sha: string
    insideRoot: boolean
    disposition: "deleted" | "refused"
    holders: readonly Readonly<{ pid: number; kind: "cwd" | "fd" | "map" }>[]
    censusAt: string
    scopeExclusions: readonly string[]
    refusal?: string
  }>[]
  componentCustody?: ComponentCustodyProof
  /**
   * 34787 (@cto 34787-component-retention-ruling correction 3): each repository's HEAD in the verified snapshot the
   * copy was proved against (root first), so the selected root and component identities outlive the checkout.
   * Absent on manifests written before it.
   */
  repositoryHeads?: readonly Readonly<{ path: string; head: string }>[]
  /** 34787: the caller's opaque attribution, written as given; GitSuper never interprets it. */
  attribution?: RetentionAttribution
}>

export type RetentionOutcome =
  | Readonly<{ kind: "retained"; manifest: string; retainUntil: string }>
  | Readonly<{ kind: "not-retained"; reason: string; provedBy: readonly string[] }>

/**
 * #44723 (@cto a754cccb): publication verdict recorded on a close receipt. `overrideReason` is set only when a
 * `published` verdict was overridden by a downstream custody guard (such as `assertModuleRefsRecoverable`), and is
 * never an empty string.
 */
export type RetentionPublicationDecision =
  | Readonly<{
      state: "published"
      heads: readonly string[]
      provedBy: readonly string[]
      overrideReason?: string
    }>
  | Readonly<{
      state: "unpublished"
      heads: readonly string[]
      reason: string
    }>
  | Readonly<{
      state: "unknown"
      heads: readonly string[]
      reason: string
    }>

/**
 * The manifest path of the copy this proof retained (#38198). A proof that recorded no copy has no path: the union
 * makes "not retained" a shape rather than an empty string, so every reader that opens a manifest comes through here
 * and fails loudly instead of reading `""` (a bare `undefined` manifest would silently verify nothing).
 */
export function retainedManifestOf(proof: WorktreeRemovalProof): string {
  if (proof.retention?.kind !== "retained") {
    throw new Error(`${proof.path}: this removal proof records no retained copy`)
  }
  return proof.retention.manifest
}

/**
 * The same copy as a caller that must REWRITE its manifest consumes it (compaction). The proof keeps its union; this
 * adds the resolved path, so one adapter — not every call site — decides what a missing copy means.
 */
export function retainedCopyOf(proof: WorktreeRemovalProof): WorktreeRemovalProof & Readonly<{ manifest: string }> {
  return { ...proof, manifest: retainedManifestOf(proof) }
}

/**
 * The proof for a `--retain` the nothing-unpublished predicate proved unnecessary (#38198). No copy exists, so there is
 * no manifest and no retention window: the reason and the remote refs behind it ARE the record, and `retention` says
 * `not-retained` so nothing has to interpret an empty path as "nothing was kept".
 */
export function notRetainedRemovalProof(
  input: Readonly<{
    path: string
    head: string
    modules: string
    writerLocks: readonly WriterLockProof[]
    createdWriterLocks: readonly WriterLockProof[]
    notCompared: readonly NotCompared[]
    rehomedBorrowers?: readonly string[]
    reason: string
    provedBy: readonly string[]
    publicationDecision?: RetentionPublicationDecision
    componentCustody?: ComponentCustodyProof
    attribution?: RetentionAttribution
  }>,
): WorktreeRemovalProof {
  return {
    path: input.path,
    head: input.head,
    repositories: [],
    modules: input.modules,
    retained: null,
    createdAt: new Date().toISOString(),
    retention: { kind: "not-retained", reason: input.reason, provedBy: [...input.provedBy] },
    ...(input.publicationDecision === undefined ? {} : { publicationDecision: input.publicationDecision }),
    ...(input.rehomedBorrowers === undefined || input.rehomedBorrowers.length === 0
      ? {}
      : { rehomedBorrowers: input.rehomedBorrowers }),
    writerLocks: input.writerLocks,
    createdWriterLocks: input.createdWriterLocks,
    notCompared: input.notCompared,
    ...(input.componentCustody === undefined ? {} : { componentCustody: input.componentCustody }),
    ...(input.attribution === undefined ? {} : { attribution: checkRetentionAttribution(input.attribution) }),
  }
}

/**
 * 34787 (@cto 34787-component-retention-ruling correction 3): who and what a caller says a retention is for. Opaque to
 * GitSuper, which neither parses seat names nor issue paths: it only checks that each value is a string or null, and
 * records the object in the manifest as given (the caller owns attribution, as for archive refs).
 */
export type RetentionAttribution = Readonly<Record<string, string | null>>

/** 34787: refuse attribution that is not a flat object of string-or-null values, before any effect. */
export function checkRetentionAttribution(value: unknown): RetentionAttribution {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("retention attribution must be an object of string or null values")
  }
  for (const [key, entry] of Object.entries(value)) {
    if (entry !== null && typeof entry !== "string") {
      throw new Error(`retention attribution '${key}' must be a string or null, not ${typeof entry}`)
    }
  }
  return value as RetentionAttribution
}

export type ComponentCustodyProof = Readonly<{
  targetBranch: string
  sources: readonly Readonly<{ component: string; gitDir: string; commonDir: string; objectDirectory: string }>[]
  witnesses: readonly Readonly<{ store: string; ref: string; tip: string; graphDigest: string }>[]
  /**
   * Refused commits a rebase rewrote, each with the published commit whose stable patch-id matches.
   * A pass by patch-id is only auditable as a pair, so the receipt carries every pair that earned it.
   */
  rebased?: readonly Readonly<{ component: string; oid: string; landedOid: string; ref: string; tip: string }>[]
  /**
   * 37455-A: components whose custody was proven by head ancestry of the published target branch, with the exact
   * heads compared and the store/tip they were compared against, so a receipt can re-run the check.
   */
  reachability?: readonly Readonly<{ component: string; heads: readonly string[]; store: string; tip: string }>[]
  componentCount: number
  effectiveCommitCount: number
  witnessCount: number
  digest: string
  elapsedMs: number
}>

export type WriterLockProof = Readonly<{ path: string; body: string; lease: "free" }>

export type RemovalWriterLeases = Readonly<{
  proof: readonly WriterLockProof[]
  created: readonly WriterLockProof[]
  refusal: (error: unknown) => unknown
  release: () => void
}>

export type WorktreeRetention = Readonly<{
  root: string
  report: (proof: WorktreeRemovalProof) => unknown
  /** 34787: opaque caller attribution, recorded in the manifest as given (checkRetentionAttribution). */
  attribution?: RetentionAttribution
}>

function within(parent: string, path: string): boolean {
  const part = relative(parent, path)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

function toCanonical(path: string): string {
  try {
    return realpathSync(path)
  } catch {
    return resolve(path)
  }
}

/** Parent metadata must establish excluded custody before leases inspect any store. */
type RemovalParent = Readonly<{ adminDir: string; name: string; head: string; metadata: SelectedCommitSubmodules }>
type ExcludedRemovalCustody = Readonly<{
  notCompared: readonly NotCompared[]
  declaredPaths: readonly string[]
  /** Stores the caller has already taken custody of; the slot inventory never judges them. */
  excludedStores: readonly string[]
  /** Excluded paths with no declaration identity at HEAD and nothing on disk: a store here stays unclaimed. */
  unclaimedExclusions: readonly string[]
  borrowers: readonly RemovalParent[]
  recheckIncompleteBorrowers: (additionalRemovalRoots?: readonly string[]) => void
}>

export async function assertExcludedRemovalCustody(
  git: Git,
  process: GitProcess,
  requested: string,
  gitDir: string,
  commonDir: string,
  excludedSubmodules: readonly string[] = [],
  report?: (message: string) => void,
): Promise<ExcludedRemovalCustody> {
  validateExcludedSubmodules(excludedSubmodules)
  if (excludedSubmodules.length === 0) {
    return {
      notCompared: [],
      declaredPaths: [],
      excludedStores: [],
      unclaimedExclusions: [],
      borrowers: [],
      recheckIncompleteBorrowers: () => undefined,
    }
  }
  const checkout = realpathSync(requested)
  const parents: RemovalParent[] = []
  const candidates = removalBorrowers(commonDir, gitDir, true)
  const knownAdmins = new Map(candidates.map(({ adminDir }) => [adminDir, registrationIdentity(adminDir)]))
  const incomplete = checkIncompleteRemovalBorrowers([checkout], gitDir, commonDir, candidates, report)
  for (const candidate of [{ adminDir: gitDir, name: "target" }, ...candidates]) {
    if (incomplete.has(candidate.adminDir)) continue
    const parentProcess: GitProcess = {
      run: (request) =>
        process.run({ ...request, repo: checkout, args: ["--git-dir", candidate.adminDir, ...request.args] }),
    }
    const head = await git.text(checkout, ["--git-dir", candidate.adminDir, "rev-parse", "--verify", "HEAD"])
    const metadata = await readCommitSubmodules(parentProcess, checkout, head, { excludedSubmodules })
    parents.push({ ...candidate, head, metadata })
  }
  const notCompared: NotCompared[] = []
  const declaredPaths: string[] = []
  const excludedStores: string[] = []
  for (const path of new Set(excludedSubmodules)) {
    const { state, checkout: disk, unsafeAncestor } = inspectExcludedCheckout(checkout, path)
    const evidence = parents.map((parent) => {
      const selected = parent.metadata.selectedPaths.find((entry) => entry.path === path)
      if (selected === undefined) {
        throw new Error(`missing selected parent evidence for excluded ${path} at ${parent.head}`)
      }
      return { ...selected, repository: parent.adminDir, head: parent.head }
    })
    const exclusion = classifyExcludedPath(path, evidence, disk)
    const declared = exclusion.classification === "declared"
    const absent = exclusion.classification === "absent"
    if (!declared) {
      notCompared.push({
        path,
        reason: absent ? "excluded" : "inconsistent",
        message: absent
          ? `excluded ${path}: absent at HEAD and on disk, nothing to protect`
          : `excluded ${path}: inconsistent parent identity; ${evidence.map((entry) => `${entry.repository} HEAD ${entry.head}: tree ${entry.treeEntry?.mode ?? "absent"}, declarations ${entry.declarations.map(({ name }) => name).join(",") || "none"}`).join("; ")}; checkout ${disk}; preserve and resolve the disagreement before removal`,
        exclusion,
      })
      continue
    }
    if (unsafeAncestor !== undefined) {
      throw new Error(
        `excluded submodule ${path} has unsafe checkout ancestor ${unsafeAncestor}; worktree preserved; resolve that ancestor before retrying removal`,
      )
    }
    const declaration = evidence[0]?.declarations[0]
    if (declaration === undefined) throw new Error(`missing declared exclusion identity for ${path}`)
    validateExcludedSubmodules([declaration.name])
    if (state !== "absent" && state !== "empty") {
      throw new Error(
        `excluded submodule ${path} checkout is ${state}; worktree preserved; preserve its content and resolve its checkout before retrying removal`,
      )
    }
    const store = await git.text(checkout, [
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      `modules/${declaration.name}`,
    ])
    if (store === "" || !isAbsolute(store)) {
      throw new Error(
        `excluded submodule ${path} has an invalid parent-resolved store path ${JSON.stringify(store)}; inspect its declaration in parent ${checkout} before retrying removal`,
      )
    }
    if ((within(checkout, store) || within(gitDir, store)) && present(store)) {
      throw new Error(
        `excluded submodule ${path} (section ${declaration.name}) store ${store} is inside deletion custody ${checkout} or ${gitDir}; worktree preserved before store inspection; preserve the store outside both deletion paths before retrying removal`,
      )
    }
    notCompared.push({
      path,
      reason: "excluded",
      message: `excluded checkout is ${state}; not checked out, nothing to preserve in the checkout; Git store custody is reported separately`,
      exclusion,
    })
    excludedStores.push(store)
    declaredPaths.push(path)
  }
  return {
    notCompared,
    declaredPaths,
    excludedStores,
    unclaimedExclusions: notCompared
      .filter((entry) => entry.exclusion?.classification === "absent")
      .map((entry) => entry.path),
    borrowers: parents.filter((entry) => entry.name !== "target"),
    recheckIncompleteBorrowers(additionalRemovalRoots = []) {
      const current = removalBorrowers(commonDir, gitDir, true)
      for (const { adminDir } of current) {
        if (!present(join(adminDir, "HEAD"))) continue
        if (incomplete.has(adminDir)) {
          throw new Error(
            `worktree registration ${adminDir} gained a HEAD during removal; retry to check its borrower custody`,
          )
        }
        const previousIdentity = knownAdmins.get(adminDir)
        if (previousIdentity === undefined) {
          throw new Error(
            `worktree registration ${adminDir} appeared during removal; retry to check its borrower custody`,
          )
        }
        if (registrationIdentity(adminDir) !== previousIdentity) {
          throw new Error(
            `worktree registration ${adminDir} was replaced during removal; retry to check its borrower custody`,
          )
        }
      }
      const roots = [checkout, ...additionalRemovalRoots.map((root) => realpathSync(root))]
      for (const admin of checkIncompleteRemovalBorrowers(roots, gitDir, commonDir, current, report, incomplete)) {
        incomplete.add(admin)
      }
    },
  }
}

function registrationIdentity(admin: string): string {
  const { dev, ino, birthtimeNs } = lstatSync(admin, { bigint: true })
  return `${dev}:${ino}:${birthtimeNs}`
}

/** An incomplete registration may be skipped only after proving it cannot borrow from this removal. */
function checkIncompleteRemovalBorrowers(
  checkoutRoots: readonly string[],
  lender: string,
  common: string,
  candidates: readonly RemovalBorrower[],
  report?: (message: string) => void,
  previouslyReported?: ReadonlySet<string>,
): Set<string> {
  const incomplete = new Set<string>()
  for (const { adminDir } of candidates) {
    if (adminDir === lender || adminDir === common || present(join(adminDir, "HEAD"))) continue
    const checked = checkIncompleteBorrower(adminDir, checkoutRoots, lender, common)
    if (!previouslyReported?.has(adminDir)) {
      report?.(`skipped unrelated worktree registration ${adminDir} (missing HEAD); ${checked}`)
    }
    incomplete.add(adminDir)
  }
  return incomplete
}

function checkIncompleteBorrower(
  admin: string,
  checkoutRoots: readonly string[],
  lender: string,
  common: string,
): string {
  const pointer = join(admin, "gitdir")
  let recovery = `inspect ${pointer} for the worktree path and recover it with yrd env close`
  try {
    if (!lstatSync(pointer).isFile()) throw new Error(`not a regular pointer file: ${pointer}`)
    const target = resolve(admin, readFileSync(pointer, "utf8").trim())
    if (basename(target) === ".git") {
      recovery = `recover it with yrd env close ${shellQuote(dirname(target))}`
    }
  } catch (error) {
    recovery += ` (${String(error)})`
  }

  const modules = join(admin, "modules")
  const rootObjects = join(admin, "objects")
  try {
    const commonPointer = join(admin, "commondir")
    if (present(commonPointer)) {
      if (!lstatSync(commonPointer).isFile()) throw new Error(`unrecognized common directory pointer ${commonPointer}`)
      const declared = readFileSync(commonPointer, "utf8").replace(/[\r\n]+$/u, "")
      if (declared !== common && declared !== relative(admin, common)) {
        throw new Error(`unrecognized common directory ${declared} in ${commonPointer}`)
      }
    }

    const seeds = new Set<string>()
    const checkStore = (declared: string, canonical: string): void => {
      for (const path of [declared, canonical]) {
        if (checkoutRoots.some((root) => within(root, path)) || within(lender, path)) {
          throw new Error(`object store ${path} would be removed`)
        }
      }
      if (declared !== canonical) throw new Error(`redirected object store ${declared} resolves to ${canonical}`)
    }
    const addStore = (path: string): void => {
      const canonical = realpathSync(path)
      checkStore(path, canonical)
      if (!statSync(canonical).isDirectory()) throw new Error(`unrecognized object store ${path}`)
      seeds.add(canonical)
    }
    addStore(join(common, "objects"))
    if (present(rootObjects)) addStore(rootObjects)
    if (present(modules)) {
      if (!lstatSync(modules).isDirectory()) throw new Error(`unrecognized module directory ${modules}`)
      for (const entry of borrowerEntries(modules, undefined)) {
        const path = join(entry.parentPath, entry.name)
        if (entry.name === "objects") addStore(path)
        else if (entry.name === "commondir" || (entry.isSymbolicLink() && entry.name !== "alternates")) {
          throw new Error(`unrecognized module store layout at ${path}`)
        }
      }
    }
    const checked = new Set([...seeds].map((store) => join(store, "info", "alternates")))
    alternatesLineageSync([...seeds], "", undefined, {
      strictReads: true,
      onRead(file, content) {
        // Git gives whitespace and quoted entries pathname semantics that this metadata walk does not model.
        if (content.includes("\0") || content.includes("\ufffd")) {
          throw new Error(`unrecognized alternate encoding in ${file}`)
        }
        for (const line of content.split("\n")) {
          if (line.startsWith("#")) continue
          if (line !== line.trim() || line.startsWith('"')) {
            throw new Error(`unrecognized alternate entry in ${file}: ${JSON.stringify(line)}`)
          }
        }
      },
      onDeclaration: (_store, declared, canonical, raw) => {
        if (
          raw
            .trim()
            .replace(/^(?:\.\.?\/)+/u, "")
            .split("/")
            .includes("..")
        ) {
          throw new Error(`unrecognized traversal in alternate ${JSON.stringify(raw)}`)
        }
        checkStore(declared, canonical)
      },
      onEdge: (_store, target) => checked.add(join(target, "info", "alternates")),
      onDangling: (store, target) => {
        throw new Error(`${store} declares an unavailable alternate ${target}`)
      },
    })
    return `checked alternates at ${[...checked].join(", ") || "no object stores found"}; ${recovery}`
  } catch (error) {
    throw new Error(
      `worktree registration ${admin} is missing HEAD; cannot prove borrower custody: ${String(error)}; ${recovery}`,
      {
        cause: error,
      },
    )
  }
}

/**
 * Any live worktree in the superproject whose submodule alternates point into `lenderModules`
 * is dissociated using git repack -a -d while alternates still resolve, and its alternates are updated
 * before `lenderModules` is destroyed, preventing dangling alternates and silent object loss (hh 25908).
 *
 * If dissociation fails, throws before removing anything, naming the borrowers.
 */
export interface RehomeBorrowersOptions {
  readonly repackTimeoutMs?: number
  readonly spawn?: typeof spawnNativeGitSync
}

/** Protected roots are pruned before entry, including symlinks. */
function* borrowerEntries(root: string, excludedStores: RemovalBorrower["excludedStores"]): Generator<Dirent> {
  const dependencyStore = isGitDirectory(root, root, false)
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name)
    if (excludedStores?.some((excluded) => within(excluded.store, path))) continue
    // Only a recognized Git store gives these names their metadata meaning.
    // Namespace directories named refs/logs/hooks may contain real submodules.
    if (dependencyStore && entry.isDirectory() && ["refs", "logs", "hooks"].includes(entry.name)) continue
    yield entry
    if (!entry.isDirectory()) continue
    // A directory directly inside a Git objects directory is `info` (the only one that can hold an
    // `alternates` line), a pack directory, or a loose-object fan-out directory. This walk's own
    // `git repack -a -d` runs prune-packed over the same store and removes a loose object's emptied
    // fan-out directory while the generator is still enumerating the parent listing, so descending
    // into one scandirs a directory that has just vanished and aborts a removal the borrower can
    // already read through (hh 28572). Only `info` can carry a borrower marker, so the walk never
    // enters the others.
    if (basename(root) === "objects" && entry.name !== "info") continue
    yield* borrowerEntries(path, excludedStores)
  }
}

/** A compact age for a lock barrier: "12s", "5m08s", "3h04m", "2d11h". */
function formatLockAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000))
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h${String(minutes % 60).padStart(2, "0")}m`
  return `${Math.floor(hours / 24)}d${String(hours % 24).padStart(2, "0")}h`
}

/**
 * How old a `.lock` barrier is and whether the kernel reports any process still holding it. A lock
 * file left behind by a finished or killed writer has no holder at all, and a refusal that only says
 * "resolve its holder" sends its reader looking for one that does not exist (hh 28572).
 */
function describeLockBarrier(path: string, now = Date.now()): string {
  let age = "age unknown"
  try {
    const { mtimeMs } = statSync(path)
    age = `age ${formatLockAge(now - mtimeMs)} (mtime ${new Date(mtimeMs).toISOString()})`
  } catch {
    // silent-fallback-allow: this only enriches a refusal the caller is already raising for a `.lock`
    // entry it just listed. A file that vanished between that listing and this read has no age to
    // report, and the refusal still names its path; rethrowing would replace the real barrier report
    // with a worse stat error, and this text decides no removal.
  }
  const holders = fileLockHolders([path], { self: process.pid })
  if (holders.kind === "unknown") return `${age}; lock holders unreadable (${holders.reason})`
  const file = holders.files[0]
  if (file === undefined) return `${age}; lock holder unknown`
  if ("absent" in file) return `${age}; no lock holder (file absent)`
  if ("unreadable" in file) return `${age}; lock holders unreadable (${file.unreadable})`
  return file.locks.length === 0 ? `${age}; no lock holder (${file.id})` : `${age}; ${formatLockHolders(holders)}`
}

/** Resolve each public parent independently; current-worktree names cannot stand for another HEAD. */
export async function prepareRemovalBorrowers(
  git: Git,
  checkout: string,
  commonDir: string,
  lenderGitDir: string,
  custody: ExcludedRemovalCustody,
  excludedSubmodules: readonly string[] = [],
): Promise<
  Readonly<{
    run: () => Promise<readonly string[]>
    inspect: () => Promise<readonly string[]>
    notCompared: readonly NotCompared[]
  }>
> {
  const lenderModules = join(lenderGitDir, "modules")
  if (excludedSubmodules.length === 0) {
    return {
      run: async () => rehomeBorrowers(commonDir, lenderGitDir, lenderModules),
      inspect: async () =>
        rehomeBorrowerCandidates(
          commonDir,
          lenderGitDir,
          lenderModules,
          removalBorrowers(commonDir, lenderGitDir),
          undefined,
          "inspect",
        ),
      notCompared: [],
    }
  }
  if (custody.declaredPaths.length > 0 && present(join(commonDir, "git-super-retained-borrowers"))) {
    throw new Error(
      `worktree ${checkout} has retained borrower registrations with unresolved excluded-store identities for ${excludedSubmodules.map((path) => JSON.stringify(path)).join(", ")}; resolve their custody before removal`,
    )
  }
  const candidates: RemovalBorrower[] = []
  const notCompared: NotCompared[] = []
  for (const candidate of custody.borrowers) {
    const excludedStores: { path: string; store: string }[] = []
    for (const path of custody.declaredPaths) {
      const declaration = candidate.metadata.selectedPaths.find((entry) => entry.path === path)?.declarations[0]
      if (declaration === undefined) {
        throw new Error(
          `borrower ${candidate.name} at ${candidate.adminDir} has no parent metadata identity for excluded submodule ${path} at ${candidate.head}; resolve that identity before removal`,
        )
      }
      validateExcludedSubmodules([declaration.name])
      const store = await git.text(checkout, [
        "--git-dir",
        candidate.adminDir,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        `modules/${declaration.name}`,
      ])
      if (!isAbsolute(store) || !within(join(candidate.adminDir, "modules"), store)) {
        throw new Error(
          `borrower ${candidate.name} excluded submodule ${path} has invalid parent-resolved store ${JSON.stringify(store)}; resolve its metadata before removal`,
        )
      }
      if (present(lenderModules) && present(store)) {
        throw new Error(
          `excluded borrower ${candidate.name} submodule ${path} store ${store} cannot be proved independent of deletion custody ${lenderModules} without inspecting it; preserve or resolve that custody before removal`,
        )
      }
      excludedStores.push({ path, store })
      notCompared.push({
        path,
        reason: "excluded",
        message: present(store)
          ? `excluded borrower ${candidate.name} Git store ${store} preserved untouched outside deletion custody`
          : `excluded borrower ${candidate.name} parent-resolved Git store ${store} is absent; no store content inspected`,
      })
    }
    const includedStores: string[] = []
    for (const declaration of candidate.metadata.submodules) {
      validateExcludedSubmodules([declaration.name])
      const store = await git.text(checkout, [
        "--git-dir",
        candidate.adminDir,
        "rev-parse",
        "--path-format=absolute",
        "--git-path",
        `modules/${declaration.name}`,
      ])
      if (!isAbsolute(store) || !within(join(candidate.adminDir, "modules"), store)) {
        throw new Error(`borrower ${candidate.name} has invalid included store identity ${store}`)
      }
      includedStores.push(store)
    }
    candidates.push({ ...candidate, excludedStores, includedStores })
  }
  return {
    run: async () => rehomeBorrowerCandidates(commonDir, lenderGitDir, lenderModules, candidates),
    inspect: async () =>
      rehomeBorrowerCandidates(commonDir, lenderGitDir, lenderModules, candidates, undefined, "inspect"),
    notCompared,
  }
}

export async function rehomeBorrowers(
  commonDir: string,
  lenderGitDir: string,
  lenderModules: string,
  options?: RehomeBorrowersOptions,
): Promise<readonly string[]> {
  return rehomeBorrowerCandidates(
    commonDir,
    lenderGitDir,
    lenderModules,
    removalBorrowers(commonDir, lenderGitDir),
    options,
  )
}

async function rehomeBorrowerCandidates(
  commonDir: string,
  lenderGitDir: string,
  lenderModules: string,
  candidates: readonly RemovalBorrower[],
  options?: RehomeBorrowersOptions,
  policy: "inspect" | "rehome" = "rehome",
): Promise<readonly string[]> {
  await guardRetainedBorrowers(commonDir, lenderGitDir, policy)
  const hasLenderModules = present(lenderModules)
  const canonicalCommon = realpathSync(commonDir)

  const rehomedBorrowers = new Set<string>()

  for (const candidate of candidates) {
    const candidateModules = join(candidate.adminDir, "modules")
    if (!existsSync(candidateModules)) continue

    let borrowerIdentity = candidate.name
    try {
      const gitdirFile = join(candidate.adminDir, "gitdir")
      if (existsSync(gitdirFile)) {
        const text = readFileSync(gitdirFile, "utf8").trim()
        borrowerIdentity = dirname(text.replace(/^gitdir:\s*/u, ""))
      }
    } catch {
      // silent-fallback-allow: this only labels the borrower. An unreadable gitdir pointer leaves borrowerIdentity at
      // the candidate name, which names the re-homed borrower in the report and decides no removal (26031, @cto 4cec3231)
    }

    try {
      for (const includedStore of candidate.includedStores ?? [candidateModules]) {
        if (!existsSync(includedStore)) continue
        for (const entry of borrowerEntries(includedStore, candidate.excludedStores)) {
          if (entry.isSymbolicLink() && entry.name === "objects") {
            const objects = join(entry.parentPath, entry.name)
            let target: string
            try {
              target = realpathSync(objects)
              if (!statSync(target).isDirectory()) throw new Error("target is not a directory")
            } catch (error) {
              throw new Error(
                `borrower ${borrowerIdentity} has an unresolved objects link ${objects}; resolve it before removing ${lenderGitDir}`,
                { cause: error },
              )
            }
            if (!within(canonicalCommon, target)) {
              throw new Error(
                `borrower ${borrowerIdentity} objects link ${objects} targets ${target} outside common-store custody ${canonicalCommon}; resolve it before removing ${lenderGitDir}`,
              )
            }
            if (within(realpathSync(lenderGitDir), target)) {
              if (policy === "inspect") {
                rehomedBorrowers.add(borrowerIdentity)
                continue
              }
              throw new Error(
                `borrower ${borrowerIdentity} submodule ${relative(candidateModules, entry.parentPath)} still links objects ${objects} to ${target}; preserve its objects before removing ${lenderGitDir}`,
              )
            }
            continue
          }
          if (!hasLenderModules || !entry.isFile() || entry.name !== "alternates") continue
          const alternatesPath = join(entry.parentPath, entry.name)
          const objectsDir = dirname(entry.parentPath)
          const content = readFileSync(alternatesPath, "utf8")
          const lines = content
            .split(/\r?\n/u)
            .map((l) => l.trim())
            .filter((l) => l !== "" && !l.startsWith("#"))

          const hasLender = lines.some((line) => {
            const abs = isAbsolute(line) ? line : resolve(objectsDir, line)
            return within(lenderModules, toCanonical(abs))
          })
          if (!hasLender) continue

          rehomedBorrowers.add(borrowerIdentity)
          if (policy === "inspect") continue

          const subGitDir = dirname(objectsDir)
          const subRel = relative(candidateModules, subGitDir)
          const timeoutMs = options?.repackTimeoutMs ?? 120_000
          const runSpawn = options?.spawn ?? spawnNativeGitSync
          const repacked = runSpawn("git", ["--git-dir", subGitDir, "repack", "-a", "-d"], {
            encoding: "utf8",
            timeout: timeoutMs,
          })
          if (repacked.error || repacked.status !== 0) {
            const timeoutDetail =
              (repacked.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT"
                ? `timed out after ${timeoutMs / 1000}s bound`
                : undefined
            const detail =
              timeoutDetail ??
              (repacked.error?.message || repacked.stderr || repacked.stdout || `exit ${String(repacked.status)}`)
            throw new Error(
              `git repack -a -d failed for submodule ${subRel} in borrower ${borrowerIdentity}: ${detail}`,
            )
          }

          const updated = lines.filter((line) => {
            const abs = isAbsolute(line) ? line : resolve(objectsDir, line)
            return !within(lenderModules, toCanonical(abs))
          })

          const staged = `${alternatesPath}.rehome-${process.pid}`
          writeFileSync(staged, updated.length > 0 ? `${updated.join("\n")}\n` : "", "utf8")
          renameSync(staged, alternatesPath)
        }
      }
    } catch (error) {
      throw new Error(
        `worktree ${lenderGitDir} could not be removed: borrower ${borrowerIdentity} borrows submodule objects from it and could not be re-homed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
  }

  return [...rehomedBorrowers]
}

/**
 * Per-invocation bound for removal safety. A single `git` call that has not answered in 30 s is a hang, and
 * the async reaper runner bounded each status child at 30 s before the predicate was shared (28033). Callers
 * may pass a different bound; `undefined` leaves the walk unbounded.
 */
export const DEFAULT_REMOVAL_STATUS_TIMEOUT_MS = 30_000

/**
 * How long a retained copy stays eligible for a rebuild after its environment closes. It exists to bridge the
 * minutes-to-hours between a close and the moment its owner notices it needs the tree back, not to archive the env:
 * every store is a full 18-repository copy (mean 7.5 MB, ~230 closes a day on hab1), and past this window the
 * sweeper may retire it. Two days keeps a working-day-plus recovery margin at a quarter of the previous seven-day
 * steady state (34127).
 */
export const RETAINED_COPY_FLOOR_MS = 48 * 60 * 60 * 1000

/** Removal never treats an unreadable included repository as an absent population member. */
export function inspectRemovalStatus(
  path: string,
  excludedSubmodules: readonly string[] = [],
  timeoutMs: number | undefined = DEFAULT_REMOVAL_STATUS_TIMEOUT_MS,
  custody: PathCustodyOptions = {},
): SuperStatusResult {
  const status = withGitTimeout(timeoutMs, () =>
    superStatus({ repo: path, excludedSubmodules, readIgnored: custody.derivable !== undefined }),
  )
  return admitOnRemoteSelections(knownRemovalStatus(path, status), custody)
}

/** Internal supplied-port counterpart; public synchronous inspection retains its native driver. */
export async function inspectRemovalStatusWithGit(
  git: Git,
  path: string,
  excludedSubmodules: readonly string[] = [],
  custody: PathCustodyOptions = {},
): Promise<SuperStatusResult> {
  const status = knownRemovalStatus(
    path,
    await statusWithGit(
      { repo: path, excludedSubmodules, readIgnored: custody.derivable !== undefined },
      git,
      DEFAULT_REMOVAL_STATUS_TIMEOUT_MS,
    ),
  )
  return driveAsync(admitOnRemoteSelectionsTraversal(status, custody), git, DEFAULT_REMOVAL_STATUS_TIMEOUT_MS)
}

function knownRemovalStatus(path: string, status: SuperStatusResult): SuperStatusResult {
  if (status.submoduleProblems.length > 0) {
    throw new Error(
      `worktree ${path} has unknown submodule state: ${status.submoduleProblems.map((problem) => `${problem.path}: ${problem.reason}${problem.gitDir === undefined ? "" : ` (gitdir ${problem.gitDir})`}`).join("; ")}; preserve and resolve it before removal`,
    )
  }
  return status
}

function* gitText(repo: string, args: string[]): Traversal<{ code: number; stdout: string; stderr: string }> {
  const result = yield { cwd: repo, args }
  return { code: result.status, stdout: result.stdout, stderr: result.stderr.trim().replaceAll("\n", "; ") }
}

function* ancestorOf(repo: string, ancestor: string, descendant: string) {
  return yield* gitText(repo, ["merge-base", "--is-ancestor", ancestor, descendant])
}

/** A component checkout whose pins and local refs are on its remote default branch (31031). */
function* componentSelectionOnRemote(
  parent: string,
  path: string,
  store: string,
): Traversal<{ onRemote: true; headPin: string; indexPin: string } | { onRemote: false; reason: string }> {
  const porcelain = yield* gitText(store, ["--no-optional-locks", "status", "--porcelain", "--untracked-files=all"])
  if (porcelain.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read checkout status in ${store} (git exit ${porcelain.code}: ${porcelain.stderr}); inspect the checkout before removal`,
    }
  }
  if (porcelain.stdout.trim() !== "") {
    return {
      onRemote: false,
      reason: `${path}: checkout ${store} has uncommitted or untracked files; commit or preserve them before removal`,
    }
  }
  const gitDir = yield* gitText(store, ["rev-parse", "--absolute-git-dir"])
  if (gitDir.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read the Git directory of ${store} (git exit ${gitDir.code}: ${gitDir.stderr}); inspect the component store before removal`,
    }
  }
  const remote = yield* storeRemote(gitDir.stdout.trim())
  if (remote === undefined) {
    return {
      onRemote: false,
      reason: `${path}: component store ${store} has no remote; configure its component remote before removal`,
    }
  }
  const tracking = yield* gitText(store, ["symbolic-ref", "--quiet", `refs/remotes/${remote}/HEAD`])
  if (tracking.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: component remote ${remote} has no readable refs/remotes/${remote}/HEAD in ${store} (git exit ${tracking.code}: ${tracking.stderr}); set its remote default branch before removal`,
    }
  }
  const target = tracking.stdout.trim()
  const targetCommit = yield* gitText(store, ["rev-parse", "--verify", `${target}^{commit}`])
  if (targetCommit.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read remote target ${target} in ${store} (git exit ${targetCommit.code}: ${targetCommit.stderr}); fetch its component remote ${remote} before removal`,
    }
  }
  const targetOid = targetCommit.stdout.trim()
  const head = yield* gitText(store, ["rev-parse", "--verify", "HEAD^{commit}"])
  if (head.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read HEAD in ${store} (git exit ${head.code}: ${head.stderr}); inspect the component HEAD before removal`,
    }
  }
  const headAncestry = yield* ancestorOf(store, head.stdout.trim(), targetOid)
  if (headAncestry.code !== 0 && headAncestry.code !== 1) {
    return {
      onRemote: false,
      reason: `${path}: cannot compare HEAD ${head.stdout.trim()} against ${target} in ${store} (git exit ${headAncestry.code}: ${headAncestry.stderr}); inspect the component objects before removal`,
    }
  }
  if (headAncestry.code === 1) {
    return {
      onRemote: false,
      reason: `${path}: HEAD ${head.stdout.trim()} is not on ${target}; push it to the component remote ${remote} before removal`,
    }
  }
  const indexPin = yield* gitText(parent, ["rev-parse", "--verify", `:${path}`])
  const headPin = yield* gitText(parent, ["rev-parse", "--verify", `HEAD:${path}`])
  if (indexPin.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read the index gitlink in ${parent} (git exit ${indexPin.code}: ${indexPin.stderr}); inspect the parent index before removal`,
    }
  }
  if (headPin.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read the HEAD gitlink in ${parent} (git exit ${headPin.code}: ${headPin.stderr}); inspect the parent HEAD before removal`,
    }
  }
  const indexAncestry = yield* ancestorOf(store, indexPin.stdout.trim(), targetOid)
  if (indexAncestry.code !== 0 && indexAncestry.code !== 1) {
    return {
      onRemote: false,
      reason: `${path}: cannot compare index gitlink ${indexPin.stdout.trim()} against ${target} in ${store} (git exit ${indexAncestry.code}: ${indexAncestry.stderr}); inspect the component objects before removal`,
    }
  }
  if (indexAncestry.code === 1) {
    return {
      onRemote: false,
      reason: `${path}: index gitlink ${indexPin.stdout.trim()} is not on ${target}; push it to the component remote ${remote} before removal`,
    }
  }
  const pinAncestry = yield* ancestorOf(store, headPin.stdout.trim(), targetOid)
  if (pinAncestry.code !== 0 && pinAncestry.code !== 1) {
    return {
      onRemote: false,
      reason: `${path}: cannot compare HEAD gitlink ${headPin.stdout.trim()} against ${target} in ${store} (git exit ${pinAncestry.code}: ${pinAncestry.stderr}); inspect the component objects before removal`,
    }
  }
  if (pinAncestry.code === 1) {
    return {
      onRemote: false,
      reason: `${path}: HEAD gitlink ${headPin.stdout.trim()} is not on ${target}; push it to the component remote ${remote} before removal`,
    }
  }
  const refs = yield* gitText(store, ["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"])
  if (refs.code !== 0) {
    return {
      onRemote: false,
      reason: `${path}: cannot read local heads and tags in ${store} (git exit ${refs.code}: ${refs.stderr}); inspect the component refs before removal`,
    }
  }
  for (const line of refs.stdout.split("\n")) {
    if (line === "") continue
    const [ref, oid] = line.split(" ")
    if (ref === undefined || oid === undefined || oid === "") {
      return {
        onRemote: false,
        reason: `${path}: local ref listing in ${store} is unreadable (${JSON.stringify(line)}); inspect the component refs before removal`,
      }
    }
    const ancestry = yield* ancestorOf(store, oid, targetOid)
    if (ancestry.code !== 0 && ancestry.code !== 1) {
      return {
        onRemote: false,
        reason: `${path}: cannot compare local ref ${ref} at ${oid} against ${target} (${targetOid}) in ${store} (git exit ${ancestry.code}: ${ancestry.stderr}); inspect the component objects before removal`,
      }
    }
    if (ancestry.code === 1) {
      return {
        onRemote: false,
        reason: `${path}: local ref ${ref} at ${oid} is not on ${target} (${targetOid}); push it to the component remote ${remote}, or delete it by a recorded value call (finish or delete; no archive refs)`,
      }
    }
  }
  return { onRemote: true, headPin: headPin.stdout.trim(), indexPin: indexPin.stdout.trim() }
}

/** What a path-custody read proves beyond gitlink records: ignored entries and live refs/HEAD against the remote. */
export type PathCustodyOptions = Readonly<{ derivable?: IgnoredAllowlist }>

/** True when an ignored path is a build product the allowlist calls derivable (its loss is not a loss). */
function ignoredIsDerivable(path: string, allow: IgnoredAllowlist | undefined): boolean {
  if (allow === undefined) return false
  const normalized = path.replace(/\/+$/u, "")
  const underDir = (allow.dirs ?? []).some((dir) => {
    const base = dir.replace(/\/+$/u, "")
    return normalized === base || normalized.startsWith(`${base}/`)
  })
  return (
    underDir ||
    (allow.paths ?? []).includes(normalized) ||
    (allow.suffixes ?? []).some((suffix) => normalized.endsWith(suffix))
  )
}

/**
 * #44145: a worktree opened before a submodule was removed from the superproject keeps its old submodule checkout as
 * an untracked nested repository (`?? <path>/`). When the superproject history proves `<path>` was once a submodule
 * (`160000` gitlink), prove by content whether the leftover checkout is safe to discard: clean working tree,
 * readable remote-tracking refs, HEAD and every local branch reachable from those remote-tracking refs, and no stash.
 * Otherwise refuse and name exactly what is unique. Unrelated untracked nested repositories return
 * `not-removed-submodule` so they stay ordinary dirt.
 */
function* removedSubmoduleLeftoverOnRemote(
  parentRoot: string,
  relPath: string,
): Traversal<
  { kind: "not-removed-submodule" } | { kind: "closable"; head: string } | { kind: "refused"; reason: string }
> {
  const checkout = join(parentRoot, relPath)
  const dirStat = lstatSync(checkout, { throwIfNoEntry: false })
  if (dirStat === undefined || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return { kind: "not-removed-submodule" }
  }
  const gitMarker = lstatSync(join(checkout, ".git"), { throwIfNoEntry: false })
  if (gitMarker === undefined) {
    return { kind: "not-removed-submodule" }
  }
  const history = yield* gitText(parentRoot, [
    "--literal-pathspecs",
    "log",
    "-n",
    "1",
    "-m",
    "--diff-filter=D",
    "--raw",
    "--no-abbrev",
    "--format=",
    "--",
    relPath,
  ])
  if (history.code !== 0) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot read superproject history to verify removed submodule (git exit ${history.code}: ${history.stderr}); inspect before removal`,
    }
  }
  const wasSubmodule = history.stdout
    .split("\n")
    .some((line) => /^:160000 000000 [0-9a-f]+ 0+ D\t/u.test(line) && line.slice(line.indexOf("\t") + 1) === relPath)
  if (!wasSubmodule) {
    return { kind: "not-removed-submodule" }
  }
  const porcelain = yield* gitText(checkout, [
    "--no-optional-locks",
    "status",
    "--porcelain=v1",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ])
  if (porcelain.code !== 0) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot read leftover removed-submodule checkout status in ${checkout} (git exit ${porcelain.code}: ${porcelain.stderr}); inspect before removal`,
    }
  }
  const dirtyEntries = porcelain.stdout.split("\n").filter((line) => line.length > 0)
  if (dirtyEntries.length > 0) {
    const shown = dirtyEntries
      .slice(0, 5)
      .map((line) => line.trim())
      .join(", ")
    const more = dirtyEntries.length > 5 ? ` (+${String(dirtyEntries.length - 5)} more)` : ""
    return {
      kind: "refused",
      reason: `${relPath}: leftover removed-submodule checkout has uncommitted or untracked changes (${shown}${more})`,
    }
  }
  const remotes = yield* gitText(checkout, ["for-each-ref", "--format=%(refname)", "refs/remotes"])
  if (remotes.code !== 0) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot read remote-tracking refs in ${checkout} (git exit ${remotes.code}: ${remotes.stderr}); inspect before removal`,
    }
  }
  if (remotes.stdout.trim() === "") {
    return {
      kind: "refused",
      reason: `${relPath}: leftover removed-submodule checkout has no remote-tracking refs in ${checkout}; cannot prove commits are on its remote`,
    }
  }
  const head = yield* gitText(checkout, ["rev-parse", "--verify", "HEAD^{commit}"])
  if (head.code !== 0) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot read HEAD in ${checkout} (git exit ${head.code}: ${head.stderr}); inspect before removal`,
    }
  }
  const headSha = head.stdout.trim()
  const unpushedHead = yield* gitText(checkout, [
    "log",
    "--format=%h %s",
    "-n",
    "5",
    "HEAD",
    "--not",
    "--remotes",
    "--",
  ])
  if (unpushedHead.code !== 0) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot compare HEAD ${headSha.slice(0, 12)} against remote-tracking refs in ${checkout} (git exit ${unpushedHead.code}: ${unpushedHead.stderr}); inspect before removal`,
    }
  }
  const unpushedHeadLines = unpushedHead.stdout.split("\n").filter((line) => line.trim() !== "")
  if (unpushedHeadLines.length > 0) {
    return {
      kind: "refused",
      reason: `${relPath}: leftover removed-submodule checkout HEAD ${headSha.slice(0, 12)} has unpushed commit(s) not on any remote (${unpushedHeadLines.join("; ")})`,
    }
  }
  const branches = yield* gitText(checkout, ["for-each-ref", "--format=%(refname:short) %(objectname)", "refs/heads"])
  if (branches.code !== 0) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot read local branches in ${checkout} (git exit ${branches.code}: ${branches.stderr}); inspect before removal`,
    }
  }
  for (const line of branches.stdout.split("\n")) {
    if (line.trim() === "") continue
    const space = line.lastIndexOf(" ")
    const branchName = space < 0 ? "" : line.slice(0, space)
    const oid = space < 0 ? "" : line.slice(space + 1).trim()
    if (branchName === "" || oid === "") {
      return {
        kind: "refused",
        reason: `${relPath}: unreadable local branch entry ${JSON.stringify(line)} in ${checkout}; inspect before removal`,
      }
    }
    const unpushedBranch = yield* gitText(checkout, [
      "log",
      "--format=%h %s",
      "-n",
      "5",
      oid,
      "--not",
      "--remotes",
      "--",
    ])
    if (unpushedBranch.code !== 0) {
      return {
        kind: "refused",
        reason: `${relPath}: cannot compare local branch ${branchName} (${oid.slice(0, 12)}) against remote-tracking refs in ${checkout} (git exit ${unpushedBranch.code}: ${unpushedBranch.stderr}); inspect before removal`,
      }
    }
    const unpushedBranchLines = unpushedBranch.stdout.split("\n").filter((entry) => entry.trim() !== "")
    if (unpushedBranchLines.length > 0) {
      return {
        kind: "refused",
        reason: `${relPath}: leftover removed-submodule checkout local branch ${branchName} (${oid.slice(0, 12)}) has unpushed commit(s) not on any remote (${unpushedBranchLines.join("; ")})`,
      }
    }
  }
  const hasStash = yield* gitText(checkout, ["reflog", "exists", "refs/stash"])
  if (hasStash.code === 0) {
    const stashEntries = yield* gitText(checkout, ["reflog", "show", "--format=%h %gd %gs", "-n", "5", "refs/stash"])
    if (stashEntries.code !== 0) {
      return {
        kind: "refused",
        reason: `${relPath}: leftover removed-submodule checkout has an unreadable stash reflog in ${checkout} (git exit ${stashEntries.code}: ${stashEntries.stderr})`,
      }
    }
    const shown = stashEntries.stdout.split("\n").filter((line) => line.trim() !== "")
    return {
      kind: "refused",
      reason: `${relPath}: leftover removed-submodule checkout has stash entries (${shown.length === 0 ? "refs/stash" : shown.join("; ")})`,
    }
  }
  if (hasStash.code !== 1) {
    return {
      kind: "refused",
      reason: `${relPath}: cannot check refs/stash in ${checkout} (git exit ${hasStash.code}: ${hasStash.stderr}); inspect before removal`,
    }
  }
  return { kind: "closable", head: headSha }
}

/** Drop gitlink records that are on the component remote. They are class `on-remote`, not dirt (31031). */
export function admitOnRemoteSelections(
  status: SuperStatusResult,
  custody: PathCustodyOptions = {},
): SuperStatusResult {
  return driveSync(admitOnRemoteSelectionsTraversal(status, custody))
}

function* admitOnRemoteSelectionsTraversal(
  status: SuperStatusResult,
  custody: PathCustodyOptions = {},
): Traversal<SuperStatusResult> {
  const onRemote = [...(status.onRemote ?? [])]
  const offRemote: { record: string; reason: string }[] = []
  const records: string[] = []
  // #34883: the answer is the component's, not the record's, and each read is a synchronous `git status` of the
  // whole component. Read it once per component: per record, 19,459 dirty files held yrd's event loop ~5 min.
  const selections = new Map<
    string,
    ReturnType<typeof componentSelectionOnRemote> extends Traversal<infer T> ? T : never
  >()
  for (const record of status.records) {
    const path = record.slice(3)
    const component = status.consultedRepositories
      .filter((entry) => entry.path !== "." && (path === entry.path || path.startsWith(`${entry.path}/`)))
      .sort((left, right) => right.path.length - left.path.length)[0]
    const parent = status.consultedRepositories.find((entry) => entry.path === ".")
    if (component !== undefined && component.path !== "." && parent !== undefined) {
      let selection = selections.get(component.root)
      if (selection === undefined) {
        selection = yield* componentSelectionOnRemote(parent.root, component.path, component.root)
        selections.set(component.root, selection)
      }
      if (selection.onRemote) {
        // 33315: the receipt names the admitted pin move (committed -> staged), so it can be restored from it.
        const label = `on-remote ${component.path} ${selection.headPin} -> ${selection.indexPin}`
        if (!onRemote.includes(label)) onRemote.push(label)
        continue
      }
      offRemote.push({ record, reason: selection.reason })
    } else if (component === undefined && parent !== undefined && record.startsWith("?? ") && path.endsWith("/")) {
      const relPath = path.slice(0, -1)
      const leftover = yield* removedSubmoduleLeftoverOnRemote(parent.root, relPath)
      if (leftover.kind === "closable") {
        const label = `on-remote removed-submodule ${relPath} ${leftover.head}`
        if (!onRemote.includes(label)) onRemote.push(label)
        continue
      }
      if (leftover.kind === "refused") {
        offRemote.push({ record, reason: leftover.reason })
      }
    }
    records.push(record)
  }
  // #43883 (@cto 2026-12-10): the one path-custody read also carries what the gitlink records cannot see — ignored
  // entries (classified by the derivable allowlist), skip-worktree/assume-unchanged index flags, and live refs/HEAD
  // no remote-tracking ref contains. Returned as data, never a summary boolean. This is the data the dev updater's
  // stray-checkout retirement and every removal caller refuse on.
  const root = status.consultedRepositories.find((entry) => entry.path === ".")?.root
  let ignored: readonly Readonly<{ path: string; derivable: boolean }>[] | undefined
  if (root !== undefined && custody.derivable !== undefined) {
    // The records read above already asked git for the ignored entries in the same `status` call, so there
    // is no second scan: classify what it returned against the allowlist.
    ignored = (status.ignoredPaths ?? []).map((path) => ({
      path,
      derivable: ignoredIsDerivable(path, custody.derivable),
    }))
    const flagsRead = yield* gitText(root, ["--literal-pathspecs", "ls-files", "-v", "-z"])
    if (flagsRead.code !== 0) {
      offRemote.push({
        record: `index:${root}`,
        reason: `${root}: cannot read index flags (git exit ${flagsRead.code}: ${flagsRead.stderr}); preserve and resolve before removal`,
      })
    } else {
      for (const entry of flagsRead.stdout.split("\0").filter(Boolean)) {
        if (entry[0] !== "H") {
          offRemote.push({
            record: `index:${entry.slice(2)}`,
            reason: `${root} has a skip-worktree or assume-unchanged entry: ${entry.slice(2)}`,
          })
        }
      }
    }
    const allRefs = yield* gitText(root, ["rev-list", "--all", "HEAD", "--not", "--remotes", "--"])
    if (allRefs.code !== 0) {
      offRemote.push({
        record: `refs:${root}`,
        reason: `${root}: cannot read local refs against the remote (git exit ${allRefs.code}: ${allRefs.stderr}); preserve and resolve before removal`,
      })
    } else if (allRefs.stdout.trim() !== "") {
      offRemote.push({
        record: `refs:${root}`,
        reason: `${root} holds local commits (a ref or HEAD) its remote-tracking refs do not contain`,
      })
    }
  }
  const { offRemote: previousOffRemote, ignoredPaths: _ignoredPaths, ...unchanged } = status
  const unchangedAdmission =
    onRemote.length === (status.onRemote ?? []).length &&
    offRemote.length === 0 &&
    previousOffRemote === undefined &&
    ignored === undefined &&
    custody.derivable === undefined
  if (unchangedAdmission) {
    return status
  }
  return {
    ...unchanged,
    records,
    ...(onRemote.length > 0 ? { onRemote } : {}),
    ...(offRemote.length > 0 ? { offRemote } : {}),
    ...(ignored !== undefined ? { ignored } : {}),
    ...(custody.derivable !== undefined ? { derivable: custody.derivable } : {}),
  }
}

/** The consulted store that owns a status record: the deepest consulted prefix that contains it (29073). */
function storeOwningRecord(record: string, consulted: readonly ConsultedRepository[]): ConsultedRepository | undefined {
  return storeOwningPath(record.slice(3), consulted)
}

function storeOwningPath(path: string, consulted: readonly ConsultedRepository[]): ConsultedRepository | undefined {
  let owner = consulted.find((candidate) => candidate.path === ".")
  for (const candidate of consulted) {
    if (candidate.path === ".") continue
    if (path !== candidate.path && !path.startsWith(`${candidate.path}/`)) continue
    if (owner === undefined || candidate.path.length > owner.path.length) owner = candidate
  }
  return owner
}

/**
 * Admit one store's dirt ONLY against a preserved ref that resolves to a commit in that SAME store;
 * otherwise refuse exactly as before (29073, @cto ruling 2026-10-13). The dirt gate exists to say
 * "preserve before removal", so the acknowledgement is proof the preservation happened, never a
 * bypass and never a rewrite. Existence and store are verified here; byte equality between the ref
 * and the dirt is the caller's (yrd's) claim, because this gate builds no snapshot tree of a dirty
 * store. A ref in the wrong store, or a missing ref, admits nothing.
 *
 * A COMPONENT store is also admitted with no ref when it is proven on its target (30715, @cto ruling D
 * 2026-10-22, amending 29073): its records are then only the parent's gitlink move, which the parent's
 * own ref holds, and its commit is already on its remote's default branch.
 */
async function admitDirtyStore(
  git: Git,
  store: string,
  records: readonly string[],
  preserved: readonly string[],
  component: boolean,
  retainsStore: RetainsStore | undefined,
): Promise<void> {
  if (records.length === 0) return
  for (const ref of preserved) {
    const resolved = await git.optionalText(store, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
    if (resolved !== undefined && resolved !== "") return
  }
  // 34787 (@cto 34787-component-retention-ruling): with no component-custody proof requested, a component whose own
  // index and worktree are clean holds its selection in its HEAD. When its store is one the retained copy holds, or
  // one the removal never deletes, that copy (verified before any native mutation) or the store itself keeps the HEAD
  // and its history, so remote ancestry alone no longer blocks it. An embedded store the removal deletes and the copy
  // does not hold falls through to the on-target proof (peer @dev/5 r1). Its own changes still block.
  if (
    component &&
    retainsStore !== undefined &&
    !(await componentHasOwnChanges(git, store)) &&
    (await retainsStore(store))
  ) {
    return
  }
  const offTarget = component ? await componentOffTarget(git, store) : undefined
  if (component && offTarget === undefined) return
  throw new Error(
    `worktree ${store} is dirty: ${records.join("; ")}; ` +
      (offTarget === undefined ? "" : `it is not proven on its target: ${offTarget}; `) +
      `preserve its changes before removal, or admit them with --preserved <ref> naming a ref that resolves to a ` +
      `commit in this store`,
  )
}

/**
 * Why a component store is NOT proven on its target, or undefined when it is: its own index and worktree are
 * clean against HEAD, and HEAD is an ancestor of its remote's default-branch remote-tracking ref. A stale
 * tracking ref fails closed; the cure is to fetch the component.
 */
/**
 * 34787: whether a component checkout's store survives the removal: its absolute git dir lies in the set the retained
 * copy holds, or outside both the checkout and its admin dir, which the native removal deletes. Unreadable is false.
 */
type RetainsStore = (componentRoot: string) => Promise<boolean>

async function componentHasOwnChanges(git: Git, store: string): Promise<boolean> {
  const own = await git.run(store, [
    "--no-optional-locks",
    "status",
    "--porcelain",
    "--untracked-files=all",
    "--ignore-submodules=none",
  ])
  return own.stdout.trim() !== ""
}

async function componentOffTarget(git: Git, store: string): Promise<string | undefined> {
  if (await componentHasOwnChanges(git, store)) return "its own index or worktree has changes"
  const remote = await driveAsync(
    storeRemote(await git.text(store, ["rev-parse", "--absolute-git-dir"])),
    git,
    DEFAULT_REMOVAL_STATUS_TIMEOUT_MS,
  )
  if (remote === undefined) return "it has no remote"
  const defaultRef = `refs/remotes/${remote}/HEAD`
  const tracking = await git.run(store, ["symbolic-ref", "--quiet", defaultRef], true)
  if (tracking.code !== 0) {
    return `${defaultRef} names no default branch${tracking.stderr.trim() === "" ? "" : ` (${tracking.stderr.trim()})`}`
  }
  const target = tracking.stdout.trim()
  const head = await git.text(store, ["rev-parse", "--verify", "HEAD^{commit}"])
  const ancestry = await git.run(store, ["merge-base", "--is-ancestor", head, target], true)
  if (ancestry.code === 0) return undefined
  if (ancestry.code === 1) {
    return `its HEAD ${head} is not an ancestor of ${target} (fetch the component if that ref is stale)`
  }
  throw new Error(`worktree ${store}: cannot prove HEAD ${head} on ${target}: ${ancestry.stderr.trim()}`)
}

/** The existing status walker owns repository discovery; every native status is exact, including gitlink changes. */
async function cleanSnapshot(
  git: Git,
  path: string,
  inspect: (repository: string, path: string) => Promise<WorktreeInspection>,
  excludedSubmodules: readonly string[] = [],
  preserved: readonly string[] = [],
  /** 34787: with no component-custody proof requested, a clean moved selection whose store survives is admitted. */
  retainsStore?: RetainsStore,
): Promise<readonly Readonly<{ path: string; head: string }>[]> {
  const status = await inspectRemovalStatusWithGit(git, path, excludedSubmodules)
  // 29073: attribute every dirty record to the consulted store that owns it (the deepest consulted
  // prefix that contains it), then admit that store's dirt only with a preserved ref that resolves
  // to a commit in THAT store. The root's own records are admitted against the root store, each
  // component's against its own; a ref in the wrong store, or a missing ref, admits nothing. A component
  // store with no ref is admitted only by its on-target proof (30715).
  const dirtyByStore = new Map<string, { store: string; component: boolean; records: string[] }>()
  const own = (owner: ConsultedRepository | undefined, record: string): void => {
    const store = owner?.root ?? path
    const group = dirtyByStore.get(store) ?? {
      store,
      component: owner !== undefined && owner.path !== ".",
      records: [],
    }
    if (!group.records.includes(record)) group.records.push(record)
    dirtyByStore.set(store, group)
  }
  for (const record of status.records) own(storeOwningRecord(record, status.consultedRepositories), record)
  // 30715 (@cto 2026-10-22): a component's gitlink move is its PARENT's own work. The walker can expand it into
  // the component's records only, or into none (a move to an identical tree), so the parent's native status of
  // every component path is read here, owned by the parent store, and needs a preserved ref in that store.
  for (const component of status.consultedRepositories) {
    if (component.path === ".") continue
    const parent = storeOwningPath(
      component.path,
      status.consultedRepositories.filter((candidate) => candidate !== component),
    )
    const parentPath = parent === undefined || parent.path === "." ? "" : `${parent.path}/`
    const moved = await git.run(parent?.root ?? path, [
      "--no-optional-locks",
      "status",
      "--porcelain",
      "--ignore-submodules=dirty",
      "--",
      component.path.slice(parentPath.length),
    ])
    for (const line of moved.stdout.split("\n")) {
      if (line === "") continue
      const parentRoot = parent?.root ?? path
      if (
        retainsStore !== undefined &&
        !(await componentHasOwnChanges(git, component.root)) &&
        (await retainsStore(component.root))
      ) {
        continue
      }
      if (
        (
          await driveAsync(
            componentSelectionOnRemote(parentRoot, component.path, component.root),
            git,
            DEFAULT_REMOVAL_STATUS_TIMEOUT_MS,
          )
        ).onRemote
      ) {
        continue
      }
      own(parent, line)
    }
  }
  for (const group of dirtyByStore.values()) {
    await admitDirtyStore(git, group.store, group.records, preserved, group.component, retainsStore)
  }
  const snapshot: { path: string; head: string }[] = []
  for (const entry of status.consultedRepositories) {
    let state = await inspect(entry.root, entry.root)
    if (!state.registered) {
      // Git lists a primary clone with a separate gitdir at the gitdir path,
      // even though rev-parse --show-toplevel reports its actual checkout.
      const directory = realpathSync(await git.text(entry.root, ["rev-parse", "--absolute-git-dir"]))
      const common = realpathSync(
        await git.text(entry.root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      )
      if (directory === common) state = await inspect(entry.root, common)
    }
    if (!state.registered) {
      throw new Error(`worktree ${entry.root} is absent from its Git registration; inspect git worktree list`)
    }
    if (state.locked !== undefined) {
      throw new Error(`worktree ${entry.root} is locked: ${state.locked}; resolve its holder before removal`)
    }
    const prefix = relative(path, entry.root).split(sep).join("/")
    const localExclusions =
      prefix === ""
        ? excludedSubmodules
        : excludedSubmodules
            .filter((excluded) => excluded.startsWith(`${prefix}/`))
            .map((excluded) => excluded.slice(prefix.length + 1))
    const checked = await statusWithGit(
      { repo: entry.root, excludedSubmodules: localExclusions },
      git,
      DEFAULT_REMOVAL_STATUS_TIMEOUT_MS,
    )
    if (checked.submoduleProblems.length > 0) {
      throw new Error(
        `worktree ${entry.root} has unknown submodule state: ${checked.submoduleProblems.map((problem) => `${problem.path}: ${problem.reason}`).join("; ")}; preserve and resolve it before removal`,
      )
    }
    const head = await git.commit(entry.root, "HEAD")
    snapshot.push({ path: entry.root, head })
  }
  return snapshot
}

export type ExternalObjectStore = Readonly<{ path: string; declaration: string; target: string }>
export type ManifestEntry = Readonly<
  | { kind: "file"; sha256: string }
  | { kind: "objects-link"; declaration: string; target: string }
  | { kind: "symlink"; declaration: string }
>
export type StoreManifest = Readonly<{
  entries: Readonly<Record<string, ManifestEntry>>
  files: Readonly<Record<string, string>>
  externalObjectStores: readonly ExternalObjectStore[]
}>
export type StoreCustody = Readonly<{
  common: string
  checkout: string
  gitDir?: string
  modules: string
  removalRoots?: readonly string[]
}>

function isGitDirectory(owner: string, root: string, rootIsGitDir: boolean): boolean {
  if (!within(root, owner)) return false
  // Retained metadata roots lack the donor's Git-directory context flag.
  if (owner === root && rootIsGitDir) return true
  return (
    present(join(owner, "HEAD")) &&
    lstatSync(join(owner, "HEAD")).isFile() &&
    present(join(owner, "config")) &&
    lstatSync(join(owner, "config")).isFile() &&
    present(join(owner, "objects"))
  )
}

/** Only git-super's writer lock directly inside a Git directory is a lease; Git's other .lock files remain barriers. */
function isWriterLeasePath(path: string, root: string, rootIsGitDir: boolean): boolean {
  return (
    basename(path) === "writer.lock" &&
    basename(dirname(path)) === "yrd-worktree-mutations" &&
    isGitDirectory(dirname(dirname(path)), root, rootIsGitDir)
  )
}

/** Take every in-custody Git directory's writer lease; callers hold them through native removal. */
export function acquireRemovalWriterLeases(
  gitDir: string,
  onAcquired?: (path: string) => void,
  options: Readonly<{
    additionalGitDirs?: readonly string[]
    skip?: readonly string[]
    /** Retained metadata is certified: never create a lease file or its parent. */
    existingOnly?: boolean
    /** Called once per lease file reaped before it was taken; the caller reports it by name. */
    onReapedLease?: (path: string, detail: string) => void
    /** #45701: called once per lease taken, with the take count found beside it before this take counted itself. */
    onGeneration?: (path: string, found: number) => void
  }> = {},
): RemovalWriterLeases {
  const handles: FlockHandle[] = []
  const existingOnly = options.existingOnly === true
  // A retained modules root is a collection, not an implicit Git directory.
  const rootIsGitDir = !existingOnly
  const proof: WriterLockProof[] = []
  const created: WriterLockProof[] = []
  const createdPaths: string[] = []
  const refusal = (error: unknown): unknown =>
    createdPaths.length === 0
      ? error
      : new Error(
          `${error instanceof Error ? error.message : String(error)}; writer lock paths created by this removal (kept): ${createdPaths.join(", ")}`,
          { cause: error },
        )
  const release = () => {
    const failures: unknown[] = []
    for (const handle of handles.reverse()) {
      try {
        handle.release()
      } catch (error) {
        failures.push(error)
      }
    }
    handles.length = 0
    if (failures.length > 0) throw new AggregateError(failures, `could not release writer leases under ${gitDir}`)
  }
  try {
    const removalRoot = realpathSync(gitDir)
    const externalRoots = [...new Set((options.additionalGitDirs ?? []).map((root) => realpathSync(root)))]
      .filter((root) => root !== removalRoot)
      .sort()
    const skipped = new Set((options.skip ?? []).map((path) => resolve(path)))
    const entries = readdirSync(removalRoot, { recursive: true, withFileTypes: true })
    for (const entry of entries) {
      if (!entry.name.endsWith(".lock")) continue
      const path = join(entry.parentPath, entry.name)
      if (!entry.isFile() || !isWriterLeasePath(path, removalRoot, rootIsGitDir)) {
        throw new Error(`Git lock ${path} prevents worktree removal; resolve its holder (${describeLockBarrier(path)})`)
      }
    }
    const removalDirectories = [
      removalRoot,
      ...entries.filter((entry) => entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name)),
    ]
    const paths = removalDirectories
      .filter((directory) => isGitDirectory(directory, removalRoot, rootIsGitDir))
      .map((directory) => join(directory, "yrd-worktree-mutations", "writer.lock"))
    for (const owner of externalRoots) {
      if (!isGitDirectory(owner, owner, !existingOnly)) {
        throw new Error(`external writer lease owner is not a Git directory: ${owner}`)
      }
      paths.push(join(owner, "yrd-worktree-mutations", "writer.lock"))
    }
    const uniquePaths = [...new Set(paths)].filter((path) => !skipped.has(resolve(path)))
    const existing = uniquePaths.filter((path) => present(path)).sort()
    const absent = uniquePaths.filter((path) => !present(path)).sort()
    // Live retention takes existing leases before creating absent ones. Retirement only
    // opens existing paths, in stable order; a missing path stays a native ENOENT.
    const orderedPaths = existingOnly ? uniquePaths.sort() : [...existing, ...absent]
    for (const path of orderedPaths) {
      let before = present(path) ? lstatSync(path) : null
      let handle = tryAcquireFlock(
        path,
        existingOnly ? { create: false, createParent: false, noFollow: true } : undefined,
      )
      if (handle === null) {
        // #33010 (@cto 2026-11-25): a lease whose recorded pid is dead and which holds no flock is reaped by name,
        // then taken. Left in place it reads as "held" to every later caller — on 2026-11-25 one such file stopped
        // the retained-store drain for an hour.
        const reap = reapStaleWriterLease(path)
        if (reap.reaped) {
          options.onReapedLease?.(path, reap.detail)
          before = null
          createdPaths.push(path)
          handle = tryAcquireFlock(path, existingOnly ? { createParent: false, noFollow: true } : undefined)
        }
      }
      if (handle === null) {
        const note = readFileSync(path, "utf8")
        const holder =
          process.platform === "linux"
            ? formatLockHolders(fileLockHolders([path], { self: process.pid }))
            : "kernel holder lookup unavailable on this platform"
        throw new Error(`writer lease ${path} is held; ${holder}; body note (not authority): ${note}`)
      }
      handles.push(handle)
      if (before === null) createdPaths.push(path)
      onAcquired?.(path)
      const opened = fstatSync(handle.fd)
      const named = lstatSync(path)
      if (
        !named.isFile() ||
        (before !== null && (before.dev !== opened.dev || before.ino !== opened.ino)) ||
        named.dev !== opened.dev ||
        named.ino !== opened.ino
      ) {
        throw new Error(`writer lease ${path} changed identity during acquisition; worktree preserved`)
      }
      // #45701 (@cto c7db9a14): count this take while holding it, before anything is written under it. A lease inside the
      // removal root is deleted with it, so its count has no reader, and writing one there would change the copy its held
      // proof compares against the manifest; only the leases that outlive this removal count.
      if (!resolve(path).startsWith(`${removalRoot}${sep}`)) {
        options.onGeneration?.(path, bumpWriterGeneration(dirname(path)))
      }
      const entry: WriterLockProof = { path, body: readFileSync(handle.fd, "utf8"), lease: "free" }
      if (before === null) created.push(entry)
      else proof.push(entry)
    }
    return { proof, created, refusal, release }
  } catch (error) {
    try {
      release()
    } catch (releaseError) {
      throw new AggregateError(
        [error, releaseError],
        `writer lease acquisition and release both failed under ${gitDir}`,
      )
    }
    throw refusal(error)
  }
}

/** Inspect link identities without walking their objects; only common-store objects directories may be borrowed. */
// Callers forward their own optional options, so each field also takes an explicit undefined (exactOptionalPropertyTypes).
export type RemovalExecution = Readonly<{ signal?: AbortSignal | undefined; remainingMs?: (() => number) | undefined }>

export function checkRemovalExecution(execution?: RemovalExecution): void {
  execution?.signal?.throwIfAborted()
  const remaining = execution?.remainingMs?.()
  if (remaining !== undefined && (!Number.isFinite(remaining) || remaining <= 0)) {
    throw new Error("worktree removal work allowance exhausted or invalid; no further operation started")
  }
}

/** One awaited filesystem operation per leaf; never hide a subtree behind recursive rm. */
export async function deleteStagedTree(path: string, execution?: RemovalExecution): Promise<void> {
  checkRemovalExecution(execution)
  let entry: Awaited<ReturnType<typeof lstat>>
  try {
    entry = await lstat(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return
    throw error
  }
  if (entry.isDirectory() && !entry.isSymbolicLink()) {
    checkRemovalExecution(execution)
    for (const name of await readdir(path)) await deleteStagedTree(join(path, name), execution)
    checkRemovalExecution(execution)
    await rmdir(path)
  } else {
    checkRemovalExecution(execution)
    await unlink(path)
  }
}

export async function metadataFileDigest(path: string, execution?: RemovalExecution): Promise<string> {
  checkRemovalExecution(execution)
  const file = await open(path, "r")
  try {
    const hash = createHash("sha256")
    const buffer = Buffer.allocUnsafe(64 * 1024)
    for (;;) {
      checkRemovalExecution(execution)
      const { bytesRead } = await file.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
    checkRemovalExecution(execution)
    return hash.digest("hex")
  } finally {
    // Descriptor close settles an operation already started; cancellation never leaks its resource.
    await file.close()
  }
}

export async function manifest(
  root: string,
  custody: StoreCustody,
  hashFiles = true,
  workingTree = false,
  execution?: RemovalExecution,
): Promise<StoreManifest> {
  const removalRoots = custody.removalRoots ?? [
    custody.checkout,
    ...(custody.gitDir === undefined ? [] : [custody.gitDir]),
  ]
  const entries: Record<string, ManifestEntry> = {}
  const files: Record<string, string> = {}
  const externalObjectStores: ExternalObjectStore[] = []
  const visit = async (directory: string): Promise<void> => {
    checkRemovalExecution(execution)
    // #39592: sort directory entries by code-unit order so the first refusal is a function of the tree alone,
    // independent of filesystem readdir order or locale.
    const dirents = (await readdir(directory, { withFileTypes: true })).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of dirents) {
      checkRemovalExecution(execution)
      const path = join(directory, entry.name)
      const key = relative(root, path)
      const metadata = custody.gitDir !== undefined && within(custody.gitDir, path)
      if (
        (!workingTree || metadata) &&
        entry.name.endsWith(".lock") &&
        !isWriterLeasePath(path, workingTree ? (custody.gitDir ?? root) : root, workingTree || root === custody.gitDir)
      ) {
        throw new Error(`Git lock ${path} prevents worktree removal; resolve its holder (${describeLockBarrier(path)})`)
      }
      if (entry.isDirectory()) {
        await visit(path)
        continue
      }
      // #45701: the take count beside a writer lease is the lease's bookkeeping, not store content. Every lease take
      // moves it, retention's own takes on a retained copy it leases as an owner included, so a manifest that hashed it
      // would refuse that copy for good.
      if (entry.name === WRITER_GENERATION_FILE && basename(directory) === "yrd-worktree-mutations") continue
      if (entry.isSymbolicLink()) {
        if (workingTree && !metadata) {
          entries[key] = { kind: "symlink", declaration: await readlink(path) }
          continue
        }
        const modulePath = relative(custody.modules, path)
        if (!within(custody.modules, path) || entry.name !== "objects" || !modulePath.includes(sep)) {
          throw new Error(
            `Git metadata link ${path} is not a submodule objects directory; preserve and resolve it before removal`,
          )
        }
        const declaration = await readlink(path)
        let target: string
        try {
          checkRemovalExecution(execution)
          target = await realpath(path)
          checkRemovalExecution(execution)
          if (!(await stat(target)).isDirectory()) throw new Error("target is not a directory")
        } catch (error) {
          throw new Error(`Git objects link ${path} has an unavailable target ${declaration}; worktree preserved`, {
            cause: error,
          })
        }
        if (!within(custody.common, target) || removalRoots.some((boundary) => within(boundary, target))) {
          throw new Error(
            `Git objects link ${path} targets ${target} outside common-store custody or inside removal paths ${removalRoots.join(" or ")}; preserve its objects before removal`,
          )
        }
        entries[key] = { kind: "objects-link", declaration, target }
        externalObjectStores.push({ path: key, declaration, target })
        continue
      }
      if (!entry.isFile()) {
        throw new Error(`Git store ${path} is not a regular file; preserve and resolve it before removal`)
      }
      if (!hashFiles) continue
      const sha256 = await metadataFileDigest(path, execution)
      files[key] = sha256
      entries[key] = { kind: "file", sha256 }
    }
  }
  await visit(root)
  return {
    entries: Object.fromEntries(Object.entries(entries).sort(([a], [b]) => a.localeCompare(b))),
    files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    externalObjectStores: externalObjectStores.sort((a, b) => a.path.localeCompare(b.path)),
  }
}

function present(path: string): boolean {
  try {
    lstatSync(path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false
    throw error
  }
}

/**
 * #42853: a retain root is named, never invented. A path that still holds an unexpanded glob character, or that does
 * not exist, is refused before anything is read or written: creating it silently made a second, unswept store
 * (`hh-dev*main/retained-modules`, 6.5 GB). The store's owner creates it; yrd reports its own.
 */
export function assertRetainRoot(root: string): void {
  const remedy = "pass the store yrd reports (yrd env retained --json)"
  if (/[*?[]/u.test(root)) {
    throw new Error(
      `retain root ${root} holds an unexpanded glob character (* ? [): name the store exactly, or ${remedy}`,
    )
  }
  if (!existsSync(root)) throw new Error(`retain root ${root} does not exist: create it, or ${remedy}`)
}

/** Resolve the existing ancestor before a prospective directory creates any bytes. */
export function canonicalProspectivePath(path: string): string {
  const requested = resolve(path)
  let ancestor = requested
  while (true) {
    try {
      lstatSync(ancestor)
      break
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      const next = dirname(ancestor)
      if (next === ancestor) throw error
      ancestor = next
    }
  }
  return resolve(realpathSync(ancestor), relative(ancestor, requested))
}

/** A pointer per manifest avoids shared aggregate updates; publication occurs under the common writer lock. */
function registerRetainedBorrower(common: string, retained: string, manifestPath: string): void {
  const registry = join(common, "git-super-retained-borrowers")
  try {
    mkdirSync(registry, { recursive: true })
    if (!lstatSync(registry).isDirectory()) {
      throw new Error(`retained borrower registry ${registry} is not an owned directory; worktree preserved`)
    }
    const name = createHash("sha256").update(manifestPath).digest("hex")
    const staged = join(registry, `${name}.${randomUUID()}.tmp`)
    writeFileSync(staged, `${JSON.stringify({ retained, manifest: manifestPath })}\n`, { flag: "wx" })
    renameSync(staged, join(registry, `${name}.json`))
  } catch (error) {
    throw new Error(
      `retained borrower ${retained} could not be registered in ${registry}; worktree preserved (${error instanceof Error ? error.message : String(error)})`,
      { cause: error },
    )
  }
}

/** Shared custody classification for historical guards and new retained copies. */
function retainedStoreCustody(
  target: string,
  copy: string,
  common: string,
  lenders: readonly string[],
  operationRoots: readonly string[],
  registrationCommon?: string,
): "lender" | "linked" | "durable" | "copy" | undefined {
  if (lenders.some((lender) => within(lender, target))) return "lender"
  if (within(join(common, "worktrees"), target)) return "linked"
  if (within(join(common, "modules"), target)) return "durable"
  if (within(copy, target)) return "copy"
  if (registrationCommon === common && within(join(common, "objects"), target)) return "durable"
  if (basename(target) === "objects") {
    const owner = dirname(target)
    const modules = join(owner, "modules")
    if (
      within(modules, common) &&
      common !== modules &&
      !operationRoots.some((root) => within(root, owner)) &&
      isGitDirectory(owner, owner, false)
    ) {
      return "durable"
    }
  }
  return undefined
}

/** Inspect actual retained metadata using the existing borrower walk and the one alternates traversal. */
function retainedAlternatesDependency(
  retained: string,
  common: string,
  lenderGitDir: string | undefined,
  externalObjectStores: readonly ExternalObjectStore[],
  operationRoots: readonly string[],
  deadline?: number,
  canonicalCopiedLinks = false,
  registrationCommon?: string,
  onDangling?: (store: string, target: string, rawLine: string) => void,
): boolean | string {
  const copy = realpathSync(retained)
  const lenders = lenderGitDir === undefined ? [] : [...new Set([resolve(lenderGitDir), realpathSync(lenderGitDir)])]
  const canonicalCommon = realpathSync(common)
  let linkedDependency = false
  let custodyRefusal: Error | undefined
  const refuse = (message: string): never => {
    custodyRefusal = new Error(message)
    throw custodyRefusal
  }
  const classify = (declaredPath: string, canonicalPath: string, edge: string): void => {
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new Error(`retained closure ${retained} exceeded enrollment deadline`)
    }
    for (const target of new Set([declaredPath, canonicalPath])) {
      const custody = retainedStoreCustody(target, copy, canonicalCommon, lenders, operationRoots, registrationCommon)
      if (custody === "lender") {
        refuse(
          `retained copy ${retained} borrows from removal store through ${edge} (declared ${declaredPath}, canonical ${canonicalPath}); worktree preserved`,
        )
      }
      if (custody === "linked") linkedDependency = true
      else if (custody === undefined) {
        refuse(
          `retained copy ${retained} has unknown removal custody through ${edge} (declared ${declaredPath}, canonical ${canonicalPath}); worktree preserved`,
        )
      }
    }
  }
  const seeds = new Set<string>()
  const dangling: string[] = []
  try {
    for (const dependency of externalObjectStores) {
      const link = join(retained, dependency.path)
      const declaredPath = resolve(dirname(link), readlinkSync(link))
      const canonicalPath = realpathSync(link)
      classify(canonicalCopiedLinks ? canonicalPath : declaredPath, canonicalPath, link)
      seeds.add(canonicalPath)
    }
    // This existing local metadata walk does not expose external intermediate symlink hops.
    for (const entry of borrowerEntries(retained, undefined)) {
      if (deadline !== undefined && Date.now() >= deadline) {
        throw new Error(`retained closure ${retained} exceeded enrollment deadline`)
      }
      if (entry.name === "objects" && entry.isDirectory()) seeds.add(realpathSync(join(entry.parentPath, entry.name)))
    }
    alternatesLineageSync([...seeds], join(copy, "objects"), undefined, {
      strictReads: true,
      onDeclaration: (store, declaredPath, canonicalPath) => {
        classify(declaredPath, canonicalPath, join(store, "info/alternates"))
      },
      onEdge: () => {},
      onDangling: (store, target, rawLine) => {
        onDangling?.(store, target, rawLine)
        dangling.push(
          join(store, "info/alternates") + " -> " + target + " (declaration " + JSON.stringify(rawLine) + ")",
        )
      },
    })
  } catch (error) {
    if (custodyRefusal !== undefined && error === custodyRefusal) return custodyRefusal.message
    throw error
  } finally {
    if (dangling.length > 0 && onDangling === undefined) {
      process.stderr.write(
        "retained borrower " + retained + " has dangling alternates declarations: " + dangling.join("; ") + "\n",
      )
    }
  }
  return linkedDependency
}

/**
 * The private root's native common directory objects: the root store's attested first alternate, or undefined when
 * it borrows nothing. Child mounts alone never turn an arbitrary external path into custody. Lineage is post-order,
 * so its first entry is the root's first alternate only while that common borrows no objects itself (26497): refuse
 * by that name otherwise.
 */
function rootCommonObjects(objects: string, readOnlyMounts: readonly string[]): string | undefined {
  const assumption =
    "retention takes the root store's first alternate as its native common directory, which holds only while that common borrows no objects"
  let firstAlternate: string | undefined
  const lineage = alternatesLineageSync(
    [objects],
    "",
    { allowedObjects: new Set([objects, ...readOnlyMounts]) },
    {
      strictReads: true,
      onEdge: (store, target) => {
        if (store === objects) firstAlternate ??= target
      },
      // With an object-store policy, a missing alternate already throws while it is validated.
      onDangling: (_store, target) => {
        throw new Error(`dangling alternate object store: ${target}`)
      },
    },
  )
  const rootDonor = lineage[0]
  if (rootDonor !== firstAlternate) {
    throw new Error(`${assumption}: ${firstAlternate ?? "(none)"} borrows from ${rootDonor}; worktree preserved`)
  }
  return rootDonor
}

/** Copy only physically local Git payload; never follow donor alternates or copy derived caches. */
async function retainPhysicalObjects(source: string, destination: string): Promise<void> {
  const retain = async (from: string, to: string): Promise<void> => {
    if (!lstatSync(from).isFile()) throw new Error(`Git object payload ${from} is not a regular file`)
    const existing = lstatSync(to, { throwIfNoEntry: false })
    if (existing !== undefined) {
      if (!existing.isFile() || (await metadataFileDigest(from)) !== (await metadataFileDigest(to))) {
        throw new Error(`retained Git object ${to} differs from donor ${from}; worktree preserved`)
      }
      return
    }
    try {
      linkSync(from, to)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error
      copyFileSync(from, to, constants.COPYFILE_EXCL)
    }
  }
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name !== "pack" && !/^[0-9a-f]{2}$/u.test(entry.name)) continue
    const directory = join(source, entry.name)
    if (!entry.isDirectory()) throw new Error(`Git object payload directory ${directory} is not a directory`)
    const target = join(destination, entry.name)
    mkdirSync(target, { recursive: true })
    for (const file of readdirSync(directory)) {
      const payload =
        entry.name === "pack"
          ? /^pack-[0-9a-f]+\.(?:pack|idx|rev)$/u.test(file)
          : /^(?:[0-9a-f]{38}|[0-9a-f]{62})$/u.test(file)
      if (payload) await retain(join(directory, file), join(target, file))
    }
  }
}

/** New copies retain removable payload and borrow only canonical durable stores. */
async function normalizeRetainedModules(
  git: Git,
  source: string,
  copy: string,
  common: string,
  lender: string,
  operationRoots: readonly string[],
  fullIntegrity: boolean,
): Promise<{ borrowed: ReadonlySet<string>; verify: () => Promise<readonly string[]> }> {
  const canonicalCommon = realpathSync(common)
  const borrowed = new Set<string>()
  const objects = [...borrowerEntries(copy, undefined)]
    .filter((entry) => entry.name === "objects" && isGitDirectory(entry.parentPath, copy, false))
    .map((entry) => join(entry.parentPath, entry.name))
  for (const destination of objects) {
    const original = join(source, relative(copy, destination))
    const seed = realpathSync(original)
    const durable = new Set<string>()
    const removable = new Set<string>()
    const classify = (declared: string, canonical: string): void => {
      for (const target of new Set([declared, canonical])) {
        if (
          retainedStoreCustody(target, source, canonicalCommon, [lender], operationRoots, canonicalCommon) === undefined
        ) {
          throw new Error(
            `retained copy ${copy} has unknown removal custody through ${original}: ${target}; worktree preserved`,
          )
        }
      }
      const kind = retainedStoreCustody(canonical, source, canonicalCommon, [lender], operationRoots, canonicalCommon)
      if (kind === "durable") durable.add(canonical)
      else if (canonical !== seed || lstatSync(original).isSymbolicLink()) removable.add(canonical)
    }
    classify(seed, seed)
    alternatesLineageSync([seed], "", undefined, {
      strictReads: true,
      onDeclaration: (_store, declared, canonical) => classify(declared, canonical),
      onEdge: () => {},
      onDangling: (store, target) => {
        throw new Error(`retention source ${store} has dangling alternate ${target}; worktree preserved`)
      },
    })
    if (lstatSync(destination).isSymbolicLink()) {
      unlinkSync(destination)
      mkdirSync(destination)
    }
    for (const donor of removable) await retainPhysicalObjects(donor, destination)
    const info = join(destination, "info")
    mkdirSync(info, { recursive: true })
    const alternates = join(info, "alternates")
    const staged = `${alternates}.retention-${randomUUID()}`
    writeFileSync(staged, durable.size === 0 ? "" : `${[...durable].join("\n")}\n`, { flag: "wx" })
    renameSync(staged, alternates)
    for (const store of durable) borrowed.add(store)
  }
  const dependency = retainedAlternatesDependency(
    copy,
    common,
    lender,
    [],
    operationRoots,
    undefined,
    false,
    canonicalCommon,
    (store, target) => {
      throw new Error(`retained copy ${store} has dangling alternate ${target}; worktree preserved`)
    },
  )
  if (dependency !== false) {
    throw new Error(
      typeof dependency === "string"
        ? dependency
        : `retained copy ${copy} still borrows removable stores; worktree preserved`,
    )
  }
  // This existing dependency proof runs before the caller can release the root writer.
  // Verification below reads only our normalized copy and its canonical durable alternates.
  return {
    borrowed,
    async verify() {
      const removedCaches: string[] = []
      for (const destination of objects) {
        const args = ["-c", "protocol.allow=never", "--git-dir", dirname(destination), "--work-tree", copy]
        const graph = await git.run(copy, [...args, "commit-graph", "verify"], true, 300_000)
        // Any nonzero verify marks the copied commit-graph as an invalid derived cache: a bad
        // checksum exits 2, a bad signature or chunk exits 1 (26497). Drop the copy and verify
        // again; the second verify throws if the store itself is still unreadable.
        if (graph.code !== 0) {
          for (const cache of [join(destination, "info/commit-graph"), join(destination, "info/commit-graphs")]) {
            if (lstatSync(cache, { throwIfNoEntry: false }) !== undefined) {
              rmSync(cache, { recursive: true })
              removedCaches.push(cache)
            }
          }
          await git.run(copy, [...args, "commit-graph", "verify"], false, 300_000)
        }
        await git.run(copy, [...args, "fsck", fullIntegrity ? "--full" : "--connectivity-only"], false, 300_000)
      }
      return removedCaches
    },
  }
}

function validateRetainedObjectsDeclarations(proof: Record<string, unknown>, retained: string): boolean | string {
  if (
    !Object.hasOwn(proof, "entries") &&
    !Object.hasOwn(proof, "externalObjectStores") &&
    proof.files !== null &&
    typeof proof.files === "object" &&
    !Array.isArray(proof.files)
  ) {
    return true
  }
  if (
    !Object.hasOwn(proof, "entries") ||
    proof.entries === null ||
    typeof proof.entries !== "object" ||
    Array.isArray(proof.entries)
  ) {
    return "invalid retained dependency manifest"
  }
  const dependencies = proof.externalObjectStores
  if (!Object.hasOwn(proof, "externalObjectStores") || !Array.isArray(dependencies)) {
    return "invalid retained dependency manifest"
  }
  for (const dependency of dependencies as Array<{ path?: unknown; target?: unknown }>) {
    if (
      dependency === null ||
      typeof dependency !== "object" ||
      typeof dependency.path !== "string" ||
      typeof dependency.target !== "string" ||
      !isAbsolute(dependency.target)
    ) {
      return "invalid retained objects dependency"
    }
    const link = resolve(retained, dependency.path)
    if (!within(retained, link) || basename(link) !== "objects") {
      return `invalid retained objects path ${link}`
    }
  }
  return false
}

export function readRetainedPointer(path: string): {
  path: string
  retained: string
  manifest: string
  bytes: string
  identity: string
} {
  if (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path)) {
    throw new Error(`retained pointer ${path} is not a plain regular file`)
  }
  const bytes = readFileSync(path, "utf8")
  const record: unknown = JSON.parse(bytes)
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new Error(`invalid retained borrower pointer ${path}`)
  }
  const pointer = record as Record<string, unknown>
  if (
    Object.keys(pointer).length !== 2 ||
    typeof pointer.retained !== "string" ||
    !isAbsolute(pointer.retained) ||
    typeof pointer.manifest !== "string" ||
    !isAbsolute(pointer.manifest)
  ) {
    throw new Error(`invalid retained borrower pointer ${path}`)
  }
  const stat = lstatSync(path)
  return { path, retained: pointer.retained, manifest: pointer.manifest, bytes, identity: `${stat.dev}:${stat.ino}` }
}

/** Remove only the same pointer read under its owner's existing mutation lease. */
export function removeRetainedPointer(expected: ReturnType<typeof readRetainedPointer>): void {
  const actual = readRetainedPointer(expected.path)
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`retained pointer ${expected.path} changed identity or bytes; preserved`)
  }
  unlinkSync(expected.path)
}

/** Retained copies are borrowers too: verify their actual links before allowing an owner store to disappear. */
async function guardRetainedBorrowers(
  common: string,
  lenderGitDir: string,
  policy: "inspect" | "rehome" = "rehome",
): Promise<void> {
  const registry = join(common, "git-super-retained-borrowers")
  if (!present(registry)) return
  if (!lstatSync(registry).isDirectory()) {
    throw new Error(`retained borrower registry ${registry} is not an owned directory; worktree preserved`)
  }
  const registrations = readdirSync(registry)
    .filter((name) => name.endsWith(".json"))
    .sort()
  if (registrations.length === 0) return
  const identities = new Map<string, string>()
  const pointer = join(lenderGitDir, "gitdir")
  let checkout: string
  try {
    const declaration = readFileSync(pointer, "utf8")
      .trim()
      .replace(/^gitdir:\s*/u, "")
    if (declaration === "") throw new Error("empty gitdir pointer")
    checkout = realpathSync(dirname(resolve(lenderGitDir, declaration)))
  } catch (error) {
    throw new Error(
      `worktree ${lenderGitDir} cannot be removed: cannot resolve checkout from ${pointer} while retained borrowers exist`,
      { cause: error },
    )
  }
  for (const name of registrations) {
    const registration = join(registry, name)
    let retained = registration
    // A copy this process is still compacting holds a transient `packed-refs.lock`; its holder is this
    // very store, so join that work before reading a lock as a barrier (hh 38712).
    await awaitRetainedPreparations(common)
    try {
      const record = readRetainedPointer(registration)
      retained = record.retained
      if (!present(retained)) {
        if (policy === "inspect") continue
        removeRetainedPointer(record)
        process.stderr.write(`retained borrower ${retained} is gone; dropped registry entry ${registration}\n`)
        continue
      }
      if (!lstatSync(retained).isDirectory()) throw new Error("retained copy is not an owned directory")
      const entry = dirname(record.manifest)
      const runtime = rebuildRetainedCopyProof(entry, dirname(entry), identities)
      if (typeof runtime === "string") throw new Error(runtime)
      if (runtime.retained !== retained || runtime.manifest !== record.manifest) {
        throw new Error("retained pointer does not name its actual copy and local manifest")
      }
      const proof = runtime.stored
      const legacy = validateRetainedObjectsDeclarations(proof, retained)
      if (typeof legacy === "string") throw new Error(legacy)
      // The manifest declaration cannot hide an actual link or authorise deletion of its current target.
      const actual = await manifest(retained, { common, checkout, gitDir: lenderGitDir, modules: retained }, false)
      const dangling: string[] = []
      let observed = false
      let linkedDependency: boolean
      try {
        // This pointer's canonical registration common is the guard's own common, so common/objects is durable.
        const dependency = retainedAlternatesDependency(
          retained,
          common,
          lenderGitDir,
          actual.externalObjectStores,
          [checkout, lenderGitDir],
          undefined,
          false,
          realpathSync(dirname(dirname(registration))),
          (store, target, rawLine) =>
            dangling.push(
              join(store, "info/alternates") + " -> " + target + " (declaration " + JSON.stringify(rawLine) + ")",
            ),
        )
        if (typeof dependency === "string") throw new Error(dependency)
        linkedDependency = dependency
        observed = true
      } finally {
        // Successful preflight leaves reporting to the existing rehome pass; a refusal reports now.
        if (dangling.length > 0 && (policy === "rehome" || !observed)) {
          process.stderr.write(
            "retained borrower " + retained + " has dangling alternates declarations: " + dangling.join("; ") + "\n",
          )
        }
      }
      if (legacy && !linkedDependency) {
        process.stderr.write(
          `retained borrower ${retained} legacy-retained; actual graph independent; integrity UNKNOWN\n`,
        )
        continue
      }
      if (!linkedDependency) {
        if (policy === "inspect") continue
        removeRetainedPointer(record)
        process.stderr.write(
          `retained borrower ${retained} has no objects links or alternates into removable linked stores; dropped registry entry ${registration}\n`,
        )
      }
    } catch (error) {
      throw new Error(
        `worktree ${lenderGitDir} cannot be removed: retained copy ${retained} could not be proved independent (${error instanceof Error ? error.message : String(error)})`,
        { cause: error },
      )
    }
  }
}

/** Runs inside the worktree store's existing mutation lock, immediately before its one native remove. */
export async function retainWorktreeModules(
  git: Git,
  repo: string,
  requested: string,
  retention: WorktreeRetention,
  inspect: (repository: string, path: string) => Promise<WorktreeInspection>,
  writerLocks: readonly WriterLockProof[],
  createdWriterLocks: readonly WriterLockProof[],
  rehome?: () => readonly string[] | Promise<readonly string[]>,
  excludedSubmodules: readonly string[] = [],
  notCompared: readonly NotCompared[] = [],
  privateProjection?: PrivateGitProjection,
  onRetainedPath?: (path: string) => void,
  retirePrivate?: () => void,
  preserved: readonly string[] = [],
  destroyed?: Readonly<{ gitDir: string; common: string; head: string }>,
  componentCustody?: ComponentCustodyProof,
): Promise<WorktreeRemovalProof> {
  const prepared = await prepareWorktreeModulesRetention(
    git,
    repo,
    requested,
    retention,
    inspect,
    writerLocks,
    createdWriterLocks,
    rehome,
    excludedSubmodules,
    notCompared,
    privateProjection,
    onRetainedPath,
    retirePrivate,
    preserved,
    destroyed,
    componentCustody,
    { unpublished: false },
  )
  try {
    await prepared.verify()
    return await prepared.complete()
  } finally {
    prepared.discard()
  }
}

/** Prepares a fresh retained child; only complete() under the root writer may publish or mutate borrowers. */
export async function prepareWorktreeModulesRetention(
  git: Git,
  repo: string,
  requested: string,
  retention: WorktreeRetention,
  inspect: (repository: string, path: string) => Promise<WorktreeInspection>,
  writerLocks: readonly WriterLockProof[],
  createdWriterLocks: readonly WriterLockProof[],
  rehome?: () => readonly string[] | Promise<readonly string[]>,
  excludedSubmodules: readonly string[] = [],
  notCompared: readonly NotCompared[] = [],
  privateProjection?: PrivateGitProjection,
  onRetainedPath?: (path: string) => void,
  retirePrivate?: () => void,
  preserved: readonly string[] = [],
  destroyed?: Readonly<{ gitDir: string; common: string; head: string }>,
  componentCustody?: ComponentCustodyProof,
  preparation: Readonly<{
    unpublished: boolean
    execution?: RemovalExecution
    publicationDecision?: RetentionPublicationDecision
  }> = { unpublished: true },
): Promise<{ verify: () => Promise<void>; complete: () => Promise<WorktreeRemovalProof>; discard: () => void }> {
  const { unpublished } = preparation
  const path = destroyed === undefined ? realpathSync(requested) : resolve(requested)
  if (privateProjection === undefined && destroyed === undefined) {
    const registered = await inspect(repo, path)
    if (!registered.registered) {
      throw new Error(`worktree ${path} is not registered in ${repo}; inspect git worktree list`)
    }
    if (registered.locked !== undefined) {
      throw new Error(`worktree ${path} is locked: ${registered.locked}; resolve its holder before removal`)
    }
  }
  const gitDir =
    destroyed !== undefined
      ? destroyed.gitDir
      : privateProjection === undefined
        ? realpathSync(await git.text(path, ["rev-parse", "--absolute-git-dir"]))
        : join(path, ".git")
  const common =
    destroyed !== undefined
      ? destroyed.common
      : privateProjection === undefined
        ? realpathSync(await git.text(path, ["rev-parse", "--path-format=absolute", "--git-common-dir"]))
        : gitDir
  if (gitDir === common && privateProjection === undefined) {
    throw new Error(`worktree ${path} is the primary worktree; only a linked worktree can be removed`)
  }
  return prepareResolvedWorktreeModules({
    git,
    path,
    gitDir,
    common,
    retention,
    inspect,
    writerLocks,
    createdWriterLocks,
    rehome,
    excludedSubmodules,
    notCompared,
    privateProjection,
    onRetainedPath,
    retirePrivate,
    preserved,
    destroyedHead: destroyed?.head,
    componentCustody,
    publicationDecision: preparation.publicationDecision,
    unpublished,
    execution: preparation.execution,
  })
}

/** The single copy/verify/rehome stage for an extant or a destroyed checkout. */
async function prepareResolvedWorktreeModules(context: {
  git: Git
  path: string
  gitDir: string
  common: string
  retention: WorktreeRetention
  inspect: (repository: string, path: string) => Promise<WorktreeInspection>
  writerLocks: readonly WriterLockProof[]
  createdWriterLocks: readonly WriterLockProof[]
  rehome: (() => readonly string[] | Promise<readonly string[]>) | undefined
  excludedSubmodules: readonly string[]
  notCompared: readonly NotCompared[]
  privateProjection: PrivateGitProjection | undefined
  onRetainedPath: ((path: string) => void) | undefined
  retirePrivate: (() => void) | undefined
  preserved: readonly string[]
  destroyedHead: string | undefined
  componentCustody: ComponentCustodyProof | undefined
  publicationDecision?: RetentionPublicationDecision | undefined
  unpublished: boolean
  execution?: RemovalExecution | undefined
}): Promise<{ verify: () => Promise<void>; complete: () => Promise<WorktreeRemovalProof>; discard: () => void }> {
  const {
    git,
    path,
    gitDir,
    common,
    retention,
    inspect,
    writerLocks,
    createdWriterLocks,
    rehome,
    excludedSubmodules,
    notCompared,
    privateProjection,
    onRetainedPath,
    retirePrivate,
    preserved,
    destroyedHead,
    componentCustody,
    unpublished,
    execution,
  } = context
  checkRemovalExecution(execution)
  const modules = join(gitDir, "modules")
  // 34787: what the retained copy holds is the modules subtree, or the whole checkout for a private projection; the
  // native removal deletes the checkout and its admin dir. A component store in neither survives by itself.
  const retainsStore: RetainsStore | undefined =
    componentCustody !== undefined
      ? undefined
      : async (componentRoot) => {
          const store = await git.optionalText(componentRoot, ["rev-parse", "--absolute-git-dir"])
          if (store === undefined || store === "") return false
          const real = toCanonical(store)
          if (within(toCanonical(privateProjection === undefined ? modules : path), real)) return true
          return !within(toCanonical(path), real) && !within(toCanonical(gitDir), real)
        }
  // The constructor copies removable payload before deletion. Historical readers
  // keep their removal boundaries; this source snapshot may contain local donors.
  const custody = {
    common,
    checkout: path,
    gitDir,
    modules,
    ...(privateProjection === undefined ? { removalRoots: [] } : {}),
  }
  // Inspection can retire stale registry pointers; deferred preparation leaves that under the root writer.
  if (!unpublished) await guardRetainedBorrowers(common, gitDir, "inspect")
  // Diagnose metadata links before Git discovery can hide their source and target in an object lookup failure.
  await manifest(gitDir, custody, false, false, execution)
  if (privateProjection !== undefined) {
    if (privateProjection.checkout !== path || gitDir !== join(path, ".git")) {
      throw new Error(`private projection metadata does not match ${path}`)
    }
    const allowedObjects = new Set(
      privateProjection.mounts.filter((mount) => mount.mode === "ro").map((mount) => mount.source),
    )
    for (const repository of privateProjection.repositories) {
      if (
        !within(gitDir, repository.gitDirectory) ||
        realpathSync(repository.gitDirectory) !== repository.gitDirectory
      ) {
        throw new Error(`private repository metadata escapes custody: ${repository.gitDirectory}`)
      }
      const objects = join(repository.gitDirectory, "objects")
      await alternatesLineage([objects], "", { allowedObjects: new Set([...allowedObjects, objects]) })
    }
  }
  let before =
    privateProjection === undefined && destroyedHead === undefined
      ? await cleanSnapshot(git, path, inspect, excludedSubmodules, preserved, retainsStore)
      : undefined
  // Check metadata locks before copying. The modules subtree includes every store,
  // even one left by an earlier gitlink that the current tree no longer records.
  const metadata = await manifest(gitDir, custody, true, false, execution)
  assertRetainRoot(retention.root)
  const requestedRoot = resolve(retention.root)
  // Resolve existing ancestors before creating anything, so a symlink cannot put
  // the only retained copy back inside either native deletion path.
  const canonical = canonicalProspectivePath(requestedRoot)
  if (within(path, canonical) || within(gitDir, canonical)) {
    throw new Error(
      `retention directory ${canonical} is inside worktree removal paths ${path} or ${gitDir}; choose an external durable directory`,
    )
  }
  for (const dependency of metadata.externalObjectStores) {
    if (within(dependency.target, canonical)) {
      throw new Error(
        `retention directory ${canonical} is inside external objects target ${dependency.target}; choose a directory that does not modify borrowed objects`,
      )
    }
  }
  // Check source custody before copying or rehoming any live borrower. A normalization
  // refusal below removes its newly created retained directory.
  const linkedDependency =
    privateProjection === undefined && existsSync(modules)
      ? retainedAlternatesDependency(
          modules,
          common,
          undefined,
          (await manifest(modules, custody, false, false, execution)).externalObjectStores,
          [path, gitDir],
          undefined,
          true,
          realpathSync(common),
        )
      : false
  if (typeof linkedDependency === "string") throw new Error(linkedDependency)
  onRetainedPath?.(canonical)
  const retainedRoot = mkdtempSync(join(canonical, `${basename(gitDir)}-`))
  const preparationPath = join(retainedRoot, "preparation.json")
  let ownsPreparation = false
  let sharedMutationStarted = false
  const discard = (): void => {
    // Ownership is remembered from our wx write, never inferred from a marker found on disk.
    if (!ownsPreparation || sharedMutationStarted) return
    rmSync(retainedRoot, { recursive: true })
    ownsPreparation = false
  }
  try {
    if (unpublished) {
      writeFileSync(
        preparationPath,
        `${JSON.stringify({ version: 1, state: "preparing", sourceGitDir: gitDir, createdAt: new Date().toISOString() })}\n`,
        { flag: "wx" },
      )
      ownsPreparation = true
    }
    onRetainedPath?.(retainedRoot)
    const copiedSource = privateProjection === undefined ? modules : path
    const copiedCheckout = privateProjection === undefined ? path : join(retainedRoot, "checkout")
    const copiedTree = privateProjection === undefined ? join(retainedRoot, "modules") : copiedCheckout
    const retained = existsSync(copiedSource)
      ? privateProjection === undefined
        ? copiedTree
        : join(copiedTree, ".git")
      : null
    const copiedCustody =
      privateProjection === undefined
        ? { ...custody, modules: retained ?? modules }
        : {
            common: join(copiedTree, ".git"),
            checkout: copiedCheckout,
            gitDir: join(copiedTree, ".git"),
            modules: join(copiedTree, ".git/modules"),
          }
    let expectedCopy: Readonly<Record<string, ManifestEntry>> = {}
    let retainedManifest: StoreManifest = { entries: {}, files: {}, externalObjectStores: [] }
    if (retained !== null) {
      retainedManifest = await manifest(copiedSource, custody, true, privateProjection !== undefined, execution)
      cpSync(copiedSource, copiedTree, {
        recursive: true,
        errorOnExist: true,
        force: false,
        dereference: false,
        verbatimSymlinks: true,
      })
      onRetainedPath?.(copiedTree)
      onRetainedPath?.(retained)
      for (const dependency of retainedManifest.externalObjectStores) {
        const link = join(copiedTree, dependency.path)
        unlinkSync(link)
        symlinkSync(dependency.target, link, "dir")
      }
      expectedCopy = Object.fromEntries(
        Object.entries(retainedManifest.entries).map(([key, entry]) => [
          key,
          entry.kind === "objects-link" ? { ...entry, declaration: entry.target } : entry,
        ]),
      )
      if (
        JSON.stringify(
          (await manifest(copiedTree, copiedCustody, true, privateProjection !== undefined, execution)).entries,
        ) !== JSON.stringify(expectedCopy) ||
        JSON.stringify(
          (await manifest(copiedSource, custody, true, privateProjection !== undefined, execution)).entries,
        ) !== JSON.stringify(retainedManifest.entries)
      ) {
        throw new Error(
          `Git store ${modules} changed during retention at ${retained}; worktree preserved, retry after its writer stops`,
        )
      }
    }
    if (privateProjection !== undefined && retained !== null) {
      const allowedObjects = new Set(
        privateProjection.mounts.filter((mount) => mount.mode === "ro").map((mount) => mount.source),
      )
      const knownMetadata = new Set(privateProjection.repositories.map((repository) => repository.gitDirectory))
      for (const key of Object.keys(retainedManifest.entries)) {
        const original = join(path, key)
        if (within(gitDir, original)) {
          if (
            (basename(original) === "config" && !knownMetadata.has(dirname(original))) ||
            ["config.worktree", "commondir", "gitdir"].includes(basename(original)) ||
            key.split(sep).includes("hooks")
          ) {
            throw new Error(`unknown private Git metadata ${original}; preserve before custody`)
          }
        } else if (
          basename(original) === ".git" &&
          !privateProjection.repositories.some((repository) => original === join(repository.checkout, ".git"))
        ) {
          throw new Error(`unknown child metadata ${original}; preserve before custody`)
        }
      }
      for (const repository of privateProjection.repositories) {
        const copied = join(retained, relative(gitDir, repository.gitDirectory))
        const configuration = join(copied, "config")
        if (
          !lstatSync(configuration).isFile() ||
          (await metadataFileDigest(configuration, execution)) !== repository.configurationSha256
        ) {
          throw new Error(`private Git configuration changed or is unknown: ${configuration}; preserve before custody`)
        }
        const objects = join(copied, "objects")
        await alternatesLineage([objects], "", { allowedObjects: new Set([...allowedObjects, objects]) })
        if (repository.path !== "") {
          const pointer = join(copiedCheckout, repository.path, ".git")
          if (
            !lstatSync(pointer).isFile() ||
            readFileSync(pointer, "utf8") !== `gitdir: ${repository.gitDirectory}\n`
          ) {
            throw new Error(`copied child pointer changed or is unknown: ${pointer}; preserve before custody`)
          }
        }
      }
      for (const repository of privateProjection.repositories) {
        if (repository.path === "") continue
        const copied = join(retained, relative(gitDir, repository.gitDirectory))
        const pointer = join(copiedCheckout, repository.path, ".git")
        writeFileSync(pointer, `gitdir: ${copied}\n`)
        expectedCopy = {
          ...expectedCopy,
          [relative(copiedCheckout, pointer)]: { kind: "file", sha256: await metadataFileDigest(pointer, execution) },
        }
      }
      before = await cleanSnapshot(git, copiedCheckout, inspect, excludedSubmodules, [], retainsStore)
    }
    // One transform handles ordinary, destroyed and attested private metadata.
    let finalRetainedManifest = retainedManifest
    let retainedBorrowing: ReadonlySet<string> = new Set()
    let verifyNormalized: (() => Promise<readonly string[]>) | undefined
    if (retained !== null) {
      let borrowingCommon = common
      if (privateProjection !== undefined) {
        const rootDonor = rootCommonObjects(
          join(gitDir, "objects"),
          privateProjection.mounts.filter((mount) => mount.mode === "ro").map((mount) => mount.source),
        )
        if (rootDonor !== undefined) {
          borrowingCommon = realpathSync(
            await git.text(copiedCheckout, [
              "--git-dir",
              dirname(rootDonor),
              "rev-parse",
              "--path-format=absolute",
              "--git-common-dir",
            ]),
          )
        }
      }
      try {
        const normalized = await normalizeRetainedModules(
          git,
          privateProjection === undefined ? copiedSource : gitDir,
          privateProjection === undefined ? copiedTree : retained,
          borrowingCommon,
          gitDir,
          [path, gitDir],
          privateProjection !== undefined,
        )
        retainedBorrowing = normalized.borrowed
        verifyNormalized = normalized.verify
      } catch (error) {
        if (unpublished) discard()
        else rmSync(retainedRoot, { recursive: true })
        throw error
      }
      finalRetainedManifest = await manifest(
        copiedTree,
        copiedCustody,
        true,
        privateProjection !== undefined,
        execution,
      )
      if (finalRetainedManifest.externalObjectStores.length !== 0) {
        throw new Error(`retained copy ${retained} still has external objects links; worktree preserved`)
      }
      expectedCopy = finalRetainedManifest.entries
      if (
        JSON.stringify(
          (await manifest(copiedSource, custody, true, privateProjection !== undefined, execution)).entries,
        ) !== JSON.stringify(retainedManifest.entries)
      ) {
        throw new Error(`Git store ${copiedSource} changed during retention; worktree preserved`)
      }
    }
    const verifyRetainedManifest = async (): Promise<void> => {
      if (
        retained !== null &&
        (JSON.stringify(
          (await manifest(copiedSource, custody, true, privateProjection !== undefined, execution)).entries,
        ) !== JSON.stringify(retainedManifest.entries) ||
          JSON.stringify(
            (await manifest(copiedTree, copiedCustody, true, privateProjection !== undefined, execution)).entries,
          ) !== JSON.stringify(expectedCopy))
      ) {
        throw new Error(`worktree ${path} changed during retention; preserved, retry after its writer stops`)
      }
    }
    let verified = false
    return {
      discard,
      async verify() {
        if (verified) return
        try {
          const removedCaches = (await verifyNormalized?.()) ?? []
          // Only the verifier's explicit derived-cache removals may change the prepared snapshot.
          const removed = removedCaches.map((cache) => relative(copiedTree, cache))
          expectedCopy = Object.fromEntries(
            Object.entries(expectedCopy).filter(
              ([key]) => !removed.some((cache) => key === cache || key.startsWith(`${cache}${sep}`)),
            ),
          )
          await verifyRetainedManifest()
          if (retained !== null) {
            finalRetainedManifest = await manifest(
              copiedTree,
              copiedCustody,
              true,
              privateProjection !== undefined,
              execution,
            )
          }
          verified = true
        } catch (error) {
          if (unpublished) discard()
          else rmSync(retainedRoot, { recursive: true })
          throw error
        }
      },
      async complete() {
        if (!verified) throw new Error(`retained integrity verification is incomplete for ${path}; worktree preserved`)
        // Re-read source and normalized copy only after the caller reacquires the root writer.
        if (unpublished) {
          await verifyRetainedManifest()
          await guardRetainedBorrowers(common, gitDir, "inspect")
        }
        const inspectedPath = copiedCheckout
        const after =
          destroyedHead === undefined
            ? await cleanSnapshot(
                git,
                inspectedPath,
                inspect,
                excludedSubmodules,
                privateProjection === undefined ? preserved : [],
                retainsStore,
              )
            : undefined
        await verifyRetainedManifest()
        if (JSON.stringify(after) !== JSON.stringify(before)) {
          throw new Error(`worktree ${path} changed during retention; preserved, retry after its writer stops`)
        }
        if (before === undefined && destroyedHead === undefined) {
          throw new Error(`private snapshot missing for ${path}; worktree preserved`)
        }
        // Pre-mutation refusals still own their marker and can discard the unreferenced child.
        if (ownsPreparation) {
          unlinkSync(preparationPath)
          ownsPreparation = false
        }
        sharedMutationStarted = true
        const rehomedBorrowers =
          privateProjection === undefined
            ? rehome === undefined
              ? await rehomeBorrowers(common, gitDir, modules)
              : await rehome()
            : []
        const proof: WorktreeRemovalProof = {
          path,
          head: destroyedHead ?? (await git.commit(inspectedPath, "HEAD")),
          ...(destroyedHead === undefined ? {} : { checkout: "absent" as const }),
          repositories:
            before === undefined ? [] : before.map((entry) => join(path, relative(inspectedPath, entry.path))),
          modules,
          retained,
          createdAt: new Date().toISOString(),
          retention: {
            kind: "retained",
            manifest: join(retainedRoot, "manifest.json"),
            retainUntil: new Date(Date.now() + RETAINED_COPY_FLOOR_MS).toISOString(),
          },
          ...(context.publicationDecision === undefined ? {} : { publicationDecision: context.publicationDecision }),
          ...(rehomedBorrowers.length === 0 ? {} : { rehomedBorrowers }),
          writerLocks,
          createdWriterLocks,
          notCompared,
          ...(componentCustody === undefined ? {} : { componentCustody }),
          ...(before === undefined
            ? {}
            : {
                repositoryHeads: before.map((entry) => ({
                  path: join(path, relative(inspectedPath, entry.path)),
                  head: entry.head,
                })),
              }),
          ...(retention.attribution === undefined ? {} : { attribution: retention.attribution }),
        }
        // The STORE manifest keeps its long-standing on-disk shape: `manifest` and `retainUntil` at the top level are
        // read by the retained census and the sweep from every existing store, so the union lives in the returned proof
        // and not in the file those readers parse.
        const retainedOutcome = proof.retention as Extract<RetentionOutcome, { kind: "retained" }>
        writeFileSync(
          retainedOutcome.manifest,
          `${JSON.stringify({ ...proof, manifest: retainedOutcome.manifest, retainUntil: retainedOutcome.retainUntil, files: finalRetainedManifest.files, entries: finalRetainedManifest.entries, externalObjectStores: finalRetainedManifest.externalObjectStores }, null, 2)}\n`,
          { flag: "wx" },
        )
        if (retained !== null && privateProjection !== undefined) {
          for (const mount of privateProjection.mounts.filter(
            (mount) => mount.mode === "ro" && retainedBorrowing.has(mount.source),
          )) {
            registerRetainedBorrower(dirname(mount.source), retained, retainedOutcome.manifest)
          }
        }
        // The existing void callback can return async work; join it before native mutation.
        await Promise.resolve(retention.report(proof))
        if (retirePrivate !== undefined) {
          if (privateProjection === undefined) throw new Error("private retirement requires its projection record")
          await verifyRetainedManifest()
          retirePrivate()
        }
        return proof
      },
    }
  } catch (error) {
    try {
      discard()
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], `retention preparation and cleanup failed for ${retainedRoot}`)
    }
    throw error
  }
}

/**
 * The stored proof's location fields. Compaction never invents one: a value that is not a string is a
 * MISSING recorded fact about this child, so the child is reported and skipped rather than rebuilt
 * with a guessed path that would then feed the manifest walk's custody arithmetic (CTO F1).
 */
export function readProofLocation(stored: Record<string, unknown>):
  | { readonly ok: true; readonly path: string; readonly modules: string; readonly retained: string }
  | {
      readonly ok: false
      readonly missing: readonly string[]
    } {
  const missing = ["path", "modules", "retained"].filter((field) => typeof stored[field] !== "string")
  if (missing.length > 0) return { ok: false, missing }
  return {
    ok: true,
    path: stored.path as string,
    modules: stored.modules as string,
    retained: stored.retained as string,
  }
}

/**
 * Read a child's stored proof. Absence or invalid proof bytes are reported reasons; unexpected
 * filesystem errors throw with their path and errno rather than pretending to establish custody.
 */
export function readStoredManifest(
  entry: string,
): { readonly ok: true; readonly manifest: Record<string, unknown> } | { readonly ok: false; readonly reason: string } {
  const path = join(entry, "manifest.json")
  let parsed: unknown
  try {
    if (!lstatSync(path).isFile() || realpathSync(path) !== resolve(path)) {
      return { ok: false, reason: `${path} is not a regular nonredirected file` }
    }
    parsed = JSON.parse(readFileSync(path, "utf8"))
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code
    if (code !== undefined && code !== "ENOENT") {
      throw new Error(
        `cannot read retained manifest ${path} (${code}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    if (code === undefined && !(error instanceof SyntaxError)) throw error
    return {
      ok: false,
      reason:
        (error as NodeJS.ErrnoException).code === "ENOENT"
          ? `${path} is absent`
          : `${path} is unreadable JSON or metadata: ${error instanceof Error ? error.message : String(error)}`,
    }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, reason: `${path} is not a JSON object` }
  }
  return { ok: true, manifest: parsed as Record<string, unknown> }
}

/**
 * Rebuild the proof compaction reads from the child's own location. The stored `retained`/`manifest`
 * point at the root the proof was written under, which for older stock no longer exists; `path` and
 * `modules` feed only the manifest walk's custody string math and are taken as recorded, never
 * regenerated from a walk. Returns the refusing step's name when the stored proof cannot be matched
 * to this child, or does not record the location fields at all.
 */
export function rebuildRetainedCopyProof(
  entry: string,
  root = dirname(entry),
  identities?: Map<string, string>,
):
  | {
      path: string
      modules: string
      retained: string
      manifest: string
      stored: Record<string, unknown>
      recordedEntry: string
    }
  | string {
  try {
    const canonicalRoot = realpathSync(root)
    if (canonicalRoot !== resolve(root) || !lstatSync(root).isDirectory()) {
      return "foreign-proof: declared root is redirected or not a directory: " + root
    }
    const actual = resolve(entry)
    if (dirname(actual) !== canonicalRoot || !lstatSync(actual).isDirectory() || realpathSync(actual) !== actual) {
      return "foreign-proof: entry is not a plain immediate child: " + entry
    }
    const read = readStoredManifest(actual)
    if (!read.ok) return "no-manifest: " + read.reason
    const stored = read.manifest
    const location = readProofLocation(stored)
    if (!location.ok) return "incomplete-proof: missing " + location.missing.join(", ")
    const recordedManifest = stored.manifest
    const recordedRetained = location.retained
    if (
      typeof recordedManifest !== "string" ||
      !isAbsolute(recordedManifest) ||
      resolve(recordedManifest) !== recordedManifest ||
      !isAbsolute(recordedRetained) ||
      resolve(recordedRetained) !== recordedRetained ||
      basename(recordedManifest) !== "manifest.json" ||
      !within(dirname(recordedManifest), recordedRetained) ||
      recordedRetained === dirname(recordedManifest) ||
      basename(dirname(recordedManifest)) !== basename(actual)
    ) {
      return (
        "foreign-proof: incoherent recorded manifest/retained pair " +
        String(recordedManifest) +
        " and " +
        recordedRetained +
        " for " +
        actual
      )
    }
    const manifestPath = join(actual, "manifest.json")
    if (realpathSync(manifestPath) !== manifestPath || !lstatSync(manifestPath).isFile()) {
      return "foreign-proof: redirected manifest: " + manifestPath
    }
    const recordedEntry = dirname(recordedManifest)
    const retained = resolve(actual, relative(recordedEntry, recordedRetained))
    if (!lstatSync(retained).isDirectory() || realpathSync(retained) !== retained) {
      return "missing-copy: retained directory is absent or redirected: " + retained
    }
    const prior = identities?.get(recordedEntry)
    if (prior !== undefined && prior !== actual) {
      return "foreign-proof: two candidates for recorded entry " + recordedEntry + ": " + prior + " and " + actual
    }
    identities?.set(recordedEntry, actual)
    return { path: location.path, modules: location.modules, retained, manifest: manifestPath, stored, recordedEntry }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      const code = (error as NodeJS.ErrnoException).code ?? "ERROR"
      throw new Error(
        `cannot inspect retained child ${entry} (${code}): ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      )
    }
    return (
      "foreign-proof: cannot resolve actual retained child " +
      entry +
      ": " +
      (error instanceof Error ? error.message : String(error))
    )
  }
}

export type RetentionEnrollOptions = Readonly<{
  root: string
  common: string
  apply?: boolean
  report?: (message: string) => void
}>
export type RetentionEnrollEntry = {
  entry: string
  classification: "would-enroll" | "enrolled" | "already-enrolled" | "not-needed" | "not-enrolled"
  reason: string | null
  retained?: string
  manifest?: string
  registration?: string
}
export type RetentionEnrollReport = {
  root: string
  common: string
  apply: boolean
  complete: boolean
  boundHit: boolean
  children: number
  inspected: number
  entries: RetentionEnrollEntry[]
  proposed: Array<{ retained: string; manifest: string; registration: string }>
  enrolled: number
  errors: string[]
  observations: Array<{
    kind: "dangling-alternate" | "gone-pointer"
    entry: string
    path: string
    target: string
    rawLine?: string
    excluded: true
    reason: string
  }>
}

/** Dry-run plans only; apply recomputes under the same common writer lease as native removal. */
export async function enrollRetainedBorrowers(options: RetentionEnrollOptions): Promise<RetentionEnrollReport> {
  const physicalDirectory = (path: string): string => {
    const absolute = resolve(path)
    if (!lstatSync(absolute).isDirectory() || realpathSync(absolute) !== absolute) {
      throw new Error(`retention enrollment requires a canonical plain directory: ${path}`)
    }
    return absolute
  }
  const root = physicalDirectory(options.root)
  const common = physicalDirectory(options.common)
  if (!isGitDirectory(common, common, false)) {
    throw new Error(`retention enrollment common ${common} is not a Git common directory`)
  }
  const deadline = Date.now() + 5 * 60_000
  const plan = async (): Promise<RetentionEnrollReport> => {
    const names = readdirSync(root).sort()
    const result: RetentionEnrollReport = {
      root,
      common,
      apply: options.apply === true,
      complete: true,
      boundHit: names.length > 10_000,
      children: names.length,
      inspected: 0,
      entries: [],
      proposed: [],
      enrolled: 0,
      errors: [],
      observations: [],
    }
    if (result.boundHit) {
      result.complete = false
      result.errors.push(
        `retention enrollment ${root} has ${names.length} children, exceeding the 10000-entry bound; nothing applied`,
      )
      return result
    }
    const identities = new Map<string, string>()
    const registry = join(common, "git-super-retained-borrowers")
    if (present(registry)) {
      if (!lstatSync(registry).isDirectory() || realpathSync(registry) !== registry) {
        throw new Error(`retained borrower registry ${registry} is not a plain directory`)
      }
      const registrations = readdirSync(registry)
        .filter((name) => name.endsWith(".json"))
        .sort()
      if (registrations.length > 10_000) {
        result.boundHit = true
        result.complete = false
        result.errors.push(`retained registry ${registry} exceeds the 10000-entry bound; nothing applied`)
        return result
      }
      for (const name of registrations) {
        if (Date.now() >= deadline) {
          result.boundHit = true
          result.complete = false
          result.errors.push(`retained registry ${registry} exceeded the five-minute bound; nothing applied`)
          return result
        }
        const path = join(registry, name)
        try {
          const pointer = readRetainedPointer(path)
          if (!present(pointer.retained)) {
            result.observations.push({
              kind: "gone-pointer",
              entry: dirname(pointer.manifest),
              path,
              target: pointer.retained,
              excluded: true,
              reason:
                "registered retained copy is absent; excluded from competing physical identities; guard owns dropping pointer",
            })
            continue
          }
          const pointerEntry = dirname(pointer.manifest)
          const runtime = rebuildRetainedCopyProof(pointerEntry, dirname(pointerEntry), identities)
          if (typeof runtime === "string") throw new Error(runtime)
          if (runtime.retained !== pointer.retained || runtime.manifest !== pointer.manifest) {
            throw new Error("pointer does not name its actual local proof")
          }
        } catch (error) {
          result.errors.push(`${path}: ${error instanceof Error ? error.message : String(error)}`)
        }
      }
    }
    for (const name of names) {
      if (Date.now() >= deadline) {
        result.boundHit = true
        result.errors.push(`retention enrollment ${root} exceeded its five-minute bound; nothing applied`)
        break
      }
      const entry = join(root, name)
      const row: RetentionEnrollEntry = { entry, classification: "not-enrolled", reason: null }
      result.entries.push(row)
      result.inspected++
      try {
        const runtime = rebuildRetainedCopyProof(entry, root, identities)
        if (typeof runtime === "string") {
          row.reason = runtime
          continue
        }
        const legacy = validateRetainedObjectsDeclarations(runtime.stored, runtime.retained)
        if (typeof legacy === "string") {
          row.reason = legacy
          continue
        }
        const actual = await manifest(
          runtime.retained,
          {
            common,
            checkout: runtime.path,
            modules: runtime.retained,
            removalRoots: [runtime.path, runtime.modules],
          },
          false,
        )
        Object.assign(row, { retained: runtime.retained, manifest: runtime.manifest })
        const registration = join(registry, createHash("sha256").update(runtime.manifest).digest("hex") + ".json")
        row.registration = registration
        const existing = present(registration) ? readRetainedPointer(registration) : undefined
        if (
          existing !== undefined &&
          (existing.retained !== runtime.retained || existing.manifest !== runtime.manifest)
        ) {
          throw new Error(`retained pointer ${registration} does not match the exact proposed pointer`)
        }
        const linkedDependency = retainedAlternatesDependency(
          runtime.retained,
          common,
          undefined,
          actual.externalObjectStores,
          [runtime.path, runtime.modules],
          deadline,
          false,
          existing === undefined ? undefined : realpathSync(dirname(dirname(registration))),
          (store, target, rawLine) =>
            result.observations.push({
              kind: "dangling-alternate",
              entry,
              path: join(store, "info", "alternates"),
              target,
              rawLine,
              excluded: true,
              reason: "alternate target is absent; this declaration branch ends; integrity UNKNOWN",
            }),
        )
        if (typeof linkedDependency === "string") {
          row.reason = linkedDependency
          delete row.registration
          continue
        }
        if (present(registration)) {
          row.classification = "already-enrolled"
          if (legacy) {
            row.reason = linkedDependency
              ? "legacy-unrecorded; actual graph linked; integrity UNKNOWN"
              : "legacy-retained; actual graph independent; integrity UNKNOWN"
          } else if (!linkedDependency) {
            row.classification = "not-needed"
            delete row.registration
          }
        } else if (!linkedDependency) {
          if (legacy) {
            row.reason = "legacy-unrecorded; actual graph independent; integrity UNKNOWN; owner disposition required"
          } else row.classification = "not-needed"
          delete row.registration
        } else {
          if (legacy) row.reason = "legacy-unrecorded; actual graph linked; integrity UNKNOWN"
          row.classification = "would-enroll"
          result.proposed.push({ retained: runtime.retained, manifest: runtime.manifest, registration })
        }
      } catch (error) {
        row.reason = error instanceof Error ? error.message : String(error)
        result.errors.push(`${entry}: ${row.reason}`)
      }
    }
    if (Date.now() >= deadline) {
      result.boundHit = true
      result.errors.push(`retention enrollment ${root} exceeded its five-minute bound; nothing applied`)
    }
    result.complete =
      !result.boundHit &&
      result.errors.length === 0 &&
      result.entries.every((row) => row.classification !== "not-enrolled")
    return result
  }
  const initial = await plan()
  if (options.apply !== true || initial.boundHit || initial.errors.length > 0) return initial
  const remaining = deadline - Date.now()
  if (remaining <= 0) {
    initial.boundHit = true
    initial.complete = false
    initial.errors.push(`retention enrollment ${root} deadline expired before writer acquisition; nothing applied`)
    return initial
  }
  // worktree.ts mutationLock uses this exact common/yrd-worktree-mutations directory; createExclusive adds writer.lock.
  return createExclusive(join(common, "yrd-worktree-mutations"), {
    timeoutMs: Math.min(DEFAULT_MUTATION_LOCK_WAIT_MS, remaining),
    onContended: (holder) => options.report?.(`retention enrollment waiting for common writer lock held by ${holder}`),
  }).run(
    async () => {
      const current = await plan()
      if (current.boundHit || current.errors.length > 0) return Promise.resolve(current)
      if (Date.now() >= deadline) {
        current.boundHit = true
        current.complete = false
        current.errors.push(
          `retention enrollment ${root} exceeded its deadline before pointer publication; nothing applied`,
        )
        return current
      }
      // The deadline bounds inspection and lease wait. An admitted, capped plan publishes to completion.
      for (const pointer of current.proposed) {
        const row = current.entries.find((row) => row.registration === pointer.registration)
        if (row === undefined) throw new Error(`retention enrollment lost planned entry ${pointer.registration}`)
        try {
          registerRetainedBorrower(common, pointer.retained, pointer.manifest)
          row.classification = "enrolled"
          current.enrolled++
        } catch (error) {
          row.classification = "not-enrolled"
          row.reason = error instanceof Error ? error.message : String(error)
          current.complete = false
          break
        }
      }
      return Promise.resolve(current)
    },
    { holder: "git-super worktree retention enroll" },
  )
}
