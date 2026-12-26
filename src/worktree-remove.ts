import { realpathSync } from "node:fs"
import { isAbsolute, join, relative, resolve, sep } from "node:path"
import { runGit } from "./git.ts"
import { gitSuperResult, type GitSuperResult } from "./result.ts"
import {
  assertLocalOnlyExcludesComponentCustody,
  createLocalGitWorktreeStore,
  type ComponentCustodyRefusal,
  type StagedWorktreeCheck,
} from "./worktree.ts"
import type { CompactionResult } from "./retention-compact.ts"
import { checkRetentionAttribution, type RetentionAttribution, type WorktreeRemovalProof } from "./worktree-removal.ts"
import type { NotCompared } from "./diff.ts"

function within(parent: string, path: string): boolean {
  const part = relative(parent, path)
  return part === "" || (part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part))
}

/** A linked worktree of a submodule is registered under the super's modules store, not the super worktree list (28393). */
function owningComponentRepository(superRepo: string, path: string): string | undefined {
  const gitdir = realpathSync(runGit(path, ["rev-parse", "--absolute-git-dir"]).trim())
  const common = realpathSync(runGit(superRepo, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim())
  const modules = join(common, "modules")
  if (!within(modules, gitdir)) {
    throw new Error(`worktree ${path} gitdir ${gitdir} is outside ${modules}`)
  }
  const owner = realpathSync(runGit(gitdir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]).trim())
  if (!within(modules, owner)) {
    throw new Error(`worktree ${path} gitdir ${gitdir} is outside ${modules}`)
  }
  return owner
}

export type SuperWorktreeRemoveOptions = Readonly<{
  repo: string
  path: string
  retain: string
  report?: (message: string) => void
  excludedSubmodules?: readonly string[]
  noRehome?: boolean
  componentCustody?: Readonly<{ primaryRoot: string; targetBranch: string; walk?: false }>
  /**
   * 29073: refs the caller preserved the dirty stores to, so the retention gate admits each dirty
   * store only against a named ref that resolves to a commit in that same store. Existence and store
   * are verified by the gate; byte equality between the ref and the dirt is the caller's claim.
   */
  preserved?: readonly string[]
  /**
   * 34787 (@cto 34787-component-retention-ruling correction 3): the caller's attribution for this retention, recorded
   * in the manifest as given. Opaque: each value is a string or null; GitSuper interprets none of it.
   */
  attribution?: RetentionAttribution
  /** #37579 (@cto condition 4): report the nested component worktree lists and remove nothing. */
  dryRun?: boolean
  /**
   * Make no network access during the retention proof: no `fetch` of this environment and no `ls-remote`. The copy is
   * then always retained, because publication is never proved. A dry run implies it.
   */
  localOnly?: boolean
  checkStagedWorktree?: StagedWorktreeCheck
}>

export type SuperWorktreeRemoveResult = GitSuperResult &
  Readonly<{
    path: string
    proof?: WorktreeRemovalProof
    notCompared: readonly NotCompared[]
    reason?: "borrowed" | "component-custody"
    custody?: ComponentCustodyRefusal
    borrowers?: readonly string[]
    /** Set when the caller asked for a dry run: nothing was removed. */
    dryRun?: boolean
    /** Present when a retained copy was compacted after native --force; failure does not fail the removal. */
    compaction?: CompactionResult
    /** Verified target removal left named staged filesystem work. */
    remainder?: readonly string[]
  }>

/** Retention and cleanliness are owned by the same store that performs native removal. */
export async function superWorktreeRemove(options: SuperWorktreeRemoveOptions): Promise<SuperWorktreeRemoveResult> {
  // Refuse the contradiction before the first Git read: custody needs the remote local-only promises not to contact.
  assertLocalOnlyExcludesComponentCustody(
    options.localOnly === true || options.dryRun === true,
    options.componentCustody,
  )
  const repo = resolve(options.repo)
  const path = resolve(options.path)
  let proof: WorktreeRemovalProof | undefined
  let removalReturned = false
  try {
    const store = createLocalGitWorktreeStore({
      repo,
      ...(options.report === undefined ? {} : { report: options.report }),
    })
    if (!(await store.inspect(path)).registered) {
      const owner = owningComponentRepository(repo, path)
      if (owner !== undefined && owner !== repo) {
        return await superWorktreeRemove({ ...options, repo: owner })
      }
    }
    const outcome = await store.remove(path, {
      ...(options.excludedSubmodules === undefined ? {} : { excludedSubmodules: options.excludedSubmodules }),
      ...(options.noRehome === undefined ? {} : { noRehome: options.noRehome }),
      ...(options.componentCustody === undefined ? {} : { componentCustody: options.componentCustody }),
      ...(options.preserved === undefined ? {} : { preserved: options.preserved }),
      ...(options.dryRun === true ? { dryRun: true } : {}),
      ...(options.localOnly === true ? { localOnly: true } : {}),
      ...(options.checkStagedWorktree === undefined ? {} : { checkStagedWorktree: options.checkStagedWorktree }),
      retention: {
        ...(options.attribution === undefined ? {} : { attribution: checkRetentionAttribution(options.attribution) }),
        root: options.retain,
        report: (retained) => {
          proof = retained
          options.report?.(`worktree removal proof ${JSON.stringify(retained)}\n`)
        },
      },
    })
    const partialNestedRemoval = proof?.nestedCheckouts?.some(({ disposition }) => disposition === "deleted") === true
    if (outcome !== undefined && "custodyRefusal" in outcome) {
      const custody = outcome.custodyRefusal
      const detail = {
        code: "component-custody",
        phase: "custody",
        message: custody.detail,
        remedy: partialNestedRemoval
          ? "Resolve the named custody condition and inspect the nested checkout proof before retrying."
          : "Resolve the named custody condition and retry; the worktree and retained stores were left untouched.",
      }
      return {
        ...gitSuperResult(
          [{ repository: repo, state: partialNestedRemoval ? "unknown" : "unchanged", refs: [], detail }],
          detail,
        ),
        path,
        notCompared: [],
        ...(proof === undefined ? {} : { proof }),
        reason: "component-custody",
        custody,
      }
    }
    if (outcome !== undefined && "borrowers" in outcome) {
      return {
        ...gitSuperResult([{ repository: repo, state: partialNestedRemoval ? "unknown" : "unchanged", refs: [] }]),
        path,
        notCompared: [],
        ...(proof === undefined ? {} : { proof }),
        reason: "borrowed",
        borrowers: outcome.borrowers,
      }
    }
    if (options.dryRun === true) {
      return {
        ...gitSuperResult([{ repository: repo, state: "unchanged", refs: [] }]),
        path,
        notCompared: [],
        dryRun: true,
      }
    }
    removalReturned = true
    if (proof === undefined) throw new Error(`worktree ${path} removal returned without its required retention proof`)
    return {
      ...gitSuperResult([{ repository: repo, state: "updated", refs: [] }]),
      path,
      notCompared: proof.notCompared,
      proof,
      ...(outcome !== undefined && "compaction" in outcome ? { compaction: outcome.compaction } : {}),
      ...(outcome !== undefined && "remainder" in outcome ? { remainder: outcome.remainder } : {}),
    }
  } catch (error) {
    const refusedNested =
      proof?.retained === null &&
      !!proof.nestedCheckouts?.length &&
      proof.nestedCheckouts.every(({ disposition }) => disposition === "refused")
    const detail = {
      code: "worktree-remove-failed",
      phase: !refusedNested && (removalReturned || proof !== undefined) ? "remove" : "retention",
      message: `worktree ${path} could not be removed: ${error instanceof Error ? error.message : String(error)}`,
      remedy:
        "Resolve the reported condition and inspect git worktree list before retrying; retained stores are never removed automatically.",
    }
    return {
      ...gitSuperResult(
        [
          {
            repository: repo,
            state: !refusedNested && (removalReturned || proof !== undefined) ? "unknown" : "failed",
            refs: [],
            detail,
          },
        ],
        detail,
      ),
      path,
      notCompared: proof === undefined ? [] : proof.notCompared,
      ...(proof === undefined ? {} : { proof }),
    }
  }
}
