export * from "./process.ts"
export * from "./gitlink.ts"
export * from "./gitlink-carrier.ts"
export * from "./pull.ts"
export * from "./push.ts"
export * from "./result.ts"
export { readReflogEntries, type ReflogEntry } from "./retention-contents.ts"
export { verifyRetainedCopy, type RetainedCopyProof } from "./retention-compact.ts"
export { rebuildRetainedCopyProof } from "./worktree-removal.ts"
export {
  superWorktreeRemove,
  type SuperWorktreeRemoveOptions,
  type SuperWorktreeRemoveResult,
} from "./worktree-remove.ts"
export {
  verifyRetainedEntry,
  retentionRemovalBoundary,
  type RetentionGateId,
  type RetentionGateResult,
  type RetentionGateStatus,
  type RetentionVerifyOptions,
  type RetentionVerifyResult,
  type RetentionVerifyVerdict,
  type RetentionExplicitLoss,
} from "./retention-verify.ts"
export {
  checkRetentionDiscard,
  retentionDiscardDigest,
  RETENTION_DISCARD_SCHEMA,
  type RetentionDiscard,
} from "./retention-discard.ts"
export type { MissingComponentLoss } from "./retention-custody.ts"
export {
  inspectCheckoutGitMetadata,
  projectPrivateGitWorktree,
  retainPrivateGitProjection,
  retirePrivateGitProjection,
  type PrivateGitProjection,
  type PrivateGitStopCertificate,
  type PrivateGitProjectionOptions,
  type PrivateGitProjectionResult,
} from "./private-git-projection.ts"
export {
  superSubmodulePrepare,
  prepareSubmoduleTreeUnderLock,
  type PreparedSubmodule,
  type SuperSubmodulePrepareResult,
  type SuperSubmodulePrepareOptions,
} from "./submodule-prepare.ts"
export {
  registrationNameForOwner,
  ownerFromRegistrationName,
  worktreeHomeRoot,
  DEFAULT_WORKTREE_HOME,
  WORKTREE_HOME_ENV,
  POOL_ROOT_CONFIG_KEY,
  type WorktreeHomeOptions,
} from "./worktree-add.ts"
export { describeModuleStores, type ModuleStore } from "./module-store-custody.ts"
export {
  CUSTODY_FRESHNESS_INPUT_SPEC,
  CUSTODY_FRESHNESS_SCHEMA_VERSION,
  hashCustodyFreshnessMaterial,
  scopeCustodyFreshnessMaterial,
  type ComponentCustodyFreshness,
  type ComponentCustodyPolicy,
  type ComponentCustodyRefusal,
  type CustodyFreshnessInputId,
  type CustodyFreshnessMaterial,
} from "./worktree.ts"
