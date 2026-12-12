/**
 * A branch delete a sandboxed writer cannot apply, filed for a trusted applier instead.
 *
 * Git takes `<common-dir>/packed-refs.lock` for every ref delete. A writer whose sandbox keeps the common dir's root
 * read-only cannot create that file, so `removeBranch` files the delete here and reports it queued, never deleted. The
 * file is intent only: whoever drains it rechecks the ref, its tip and the work's custody, and deletes nothing on the
 * request's word.
 *
 * The spool sits beside the writer lock, `<common-dir>/yrd-worktree-mutations/ref-deletes/<uuid>.json`, written to a
 * temporary name and renamed, so a reader never sees half a request. A drainer stages a file under `.processing/`
 * before acting on it, so a crash mid-apply leaves it in a named place.
 */
import { randomUUID } from "node:crypto"
import {
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs"
import { basename, dirname, join } from "node:path"

export const REF_DELETE_REQUESTS_DIRNAME = "ref-deletes"

const STAGED_DIRNAME = ".processing"

/**
 * The environment whose branch this is, read before the environment is removed: its checkout path, its worktree admin
 * dir name, and the bay and opening instant its open record names. A drainer proves the link from its own custody refs.
 */
export type RefDeleteEnvLink = Readonly<{ path: string; admin: string; bay: string; openedAt: string }>

/**
 * What the request rests on, exactly one of: the environment whose branch this is, or the ref the requester wrote to
 * hold the tip before asking (`held`: a `yrd drop --local` in a sandboxed seat writes `refs/yrd-local/<queue>/dropped/
 * <branch>`, hh#43896 2c, @cto 1c964529). Either is a record, never authority: the drainer proves it from its own refs.
 */
export type RefDeleteCustody =
  | Readonly<{ env: RefDeleteEnvLink; held?: never }>
  | Readonly<{ held: string; env?: never }>

type RefDeleteFields = Readonly<{
  version: 1
  /** Always `refs/heads/<branch>`. */
  ref: string
  /** The exact old value: the drainer deletes only while the ref still holds it. */
  tip: string
  /** The common git dir that holds the ref. */
  store: string
  requester: string
  /** The requester's real uid: a sanity check between files, never authority. */
  uid: number
  reason: string
  at: string
}>

export type RefDeleteRequest = RefDeleteFields & RefDeleteCustody

/** What a requester files; the version, uid and instant are stamped by `fileRefDeleteRequest`. */
export type RefDeleteRequestInput = Omit<RefDeleteFields, "version" | "uid" | "at"> & RefDeleteCustody

export function refDeleteRequestsDirectory(commonDir: string): string {
  return join(commonDir, "yrd-worktree-mutations", REF_DELETE_REQUESTS_DIRNAME)
}

const LOCK_REFUSAL = /Unable to create '([^']+)': Permission denied/u

/**
 * The `packed-refs.lock` path when git refused a ref transaction only because it was not allowed to create that lock
 * in `commonDir` (EACCES: a sandbox keeps the directory read-only), else undefined. A lock another git holds
 * ("File exists") is not a deferrable refusal (@cto pmr-1211-H row 6): the writer can take it once it is released,
 * so the caller waits for it, and a request filed for it would only meet the drainer's narrower proof.
 */
export function packedRefsLockRefusal(stderr: string, commonDir: string): string | undefined {
  const match = LOCK_REFUSAL.exec(stderr)
  const lock = match?.[1]
  if (lock === undefined || basename(lock) !== "packed-refs.lock") return undefined
  return realpathSync(dirname(lock)) === realpathSync(commonDir) ? lock : undefined
}

/**
 * File one delete, or return the request that already stands for the same ref and tip: a retried retirement files
 * nothing new. A file in the spool this process cannot parse is not a match and is left for the drainer to name.
 */
export function fileRefDeleteRequest(
  request: RefDeleteRequestInput,
): Readonly<{ file: string; alreadyStood: boolean }> {
  const directory = refDeleteRequestsDirectory(request.store)
  for (const file of listRefDeleteRequests(request.store)) {
    if (basename(dirname(file)) === STAGED_DIRNAME) continue
    let standing: RefDeleteRequest
    try {
      standing = readRefDeleteRequest(file)
    } catch {
      // silent-fallback-allow: an unparsable neighbour is not this request; the drainer names it in its own decision row.
      continue
    }
    if (standing.ref === request.ref && standing.tip === request.tip) return { file, alreadyStood: true }
  }
  const stored: RefDeleteRequest = {
    version: 1,
    ...request,
    uid: process.getuid?.() ?? -1,
    at: new Date().toISOString(),
  }
  const id = randomUUID()
  const file = join(directory, `${id}.json`)
  const temporary = join(directory, `.${id}.json.tmp`)
  try {
    mkdirSync(directory, { recursive: true })
    const fd = openSync(temporary, "wx", 0o644)
    try {
      writeSync(fd, `${JSON.stringify(stored)}\n`)
      fsyncSync(fd)
    } finally {
      closeSync(fd)
    }
    renameSync(temporary, file)
  } catch (cause) {
    throw new Error(
      `delete of ${request.ref} at ${request.tip} could not be filed in ${directory}: ` +
        `${cause instanceof Error ? cause.message : String(cause)}; the branch was kept`,
      { cause },
    )
  }
  return { file, alreadyStood: false }
}

/** Every request a dead drain left staged, then every standing one, each in a stable order. */
export function listRefDeleteRequests(commonDir: string): readonly string[] {
  const directory = refDeleteRequestsDirectory(commonDir)
  return [...jsonFiles(join(directory, STAGED_DIRNAME)), ...jsonFiles(directory)]
}

function jsonFiles(directory: string): readonly string[] {
  let names: string[]
  try {
    names = readdirSync(directory)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === "ENOENT") return []
    throw new Error(`ref delete request directory ${directory} could not be read: ${String(cause)}`, { cause })
  }
  return names
    .filter((name) => name.endsWith(".json") && !name.startsWith("."))
    .sort()
    .map((name) => join(directory, name))
}

/** Move one request aside before acting on it; a staged file is returned as it is. */
export function stageRefDeleteRequest(file: string): string {
  if (basename(dirname(file)) === STAGED_DIRNAME) return file
  const staged = join(dirname(file), STAGED_DIRNAME, basename(file))
  try {
    mkdirSync(dirname(staged), { recursive: true })
    renameSync(file, staged)
  } catch (cause) {
    throw new Error(`ref delete request ${file} could not be staged at ${staged}: ${String(cause)}`, { cause })
  }
  return staged
}

/** Delete a request file; an already-absent one is not a fault. */
export function dropRefDeleteRequest(file: string): void {
  try {
    unlinkSync(file)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new Error(`ref delete request ${file} could not be removed: ${String(cause)}`, { cause })
    }
  }
}

const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u

/** Strict, loud parse: a request that does not read exactly is named, never guessed at. */
export function readRefDeleteRequest(file: string): RefDeleteRequest {
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(file, "utf8"))
  } catch (cause) {
    throw new Error(`ref delete request ${file} is unreadable: ${String(cause)}`, { cause })
  }
  const bad = (why: string): Error => new Error(`ref delete request ${file} is malformed: ${why}`)
  if (typeof parsed !== "object" || parsed === null) throw bad("not an object")
  const raw = parsed as Record<string, unknown>
  const text = (from: Record<string, unknown>, key: string, at: string = key): string => {
    const value = from[key]
    if (typeof value !== "string" || value === "") throw bad(`${at} must be a non-empty string`)
    return value
  }
  if (raw.version !== 1) throw bad(`version must be 1, read ${JSON.stringify(raw.version)}`)
  const ref = text(raw, "ref")
  if (!ref.startsWith("refs/heads/")) throw bad(`ref must be under refs/heads/, read ${JSON.stringify(ref)}`)
  const tip = text(raw, "tip")
  if (!FULL_OID.test(tip)) throw bad(`tip must be a full object id, read ${JSON.stringify(tip)}`)
  if (typeof raw.uid !== "number" || !Number.isSafeInteger(raw.uid)) throw bad("uid must be a safe integer")
  if ((raw.env === undefined) === (raw.held === undefined)) throw bad("exactly one of env or held must be set")
  const fields: RefDeleteFields = {
    version: 1,
    ref,
    tip,
    store: text(raw, "store"),
    requester: text(raw, "requester"),
    uid: raw.uid,
    reason: text(raw, "reason"),
    at: text(raw, "at"),
  }
  if (raw.held !== undefined) {
    const held = text(raw, "held")
    if (!held.startsWith("refs/")) throw bad(`held must be a full ref name, read ${JSON.stringify(held)}`)
    return { ...fields, held }
  }
  if (typeof raw.env !== "object" || raw.env === null) throw bad("env must be an object")
  const env = raw.env as Record<string, unknown>
  return {
    ...fields,
    env: {
      path: text(env, "path", "env.path"),
      admin: text(env, "admin", "env.admin"),
      bay: text(env, "bay", "env.bay"),
      openedAt: text(env, "openedAt", "env.openedAt"),
    },
  }
}
