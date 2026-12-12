import { createHash } from "node:crypto"
import { constants, lstatSync, readdirSync, type BigIntStats } from "node:fs"
import { open, readlink } from "node:fs/promises"
import { isAbsolute, join, sep } from "node:path"
import type { GitRun } from "./retention-contents.ts"
import { parsePorcelain, porcelainStatusArgs, statusWithGit } from "./status-traversal.ts"
import type { Git } from "./worktree.ts"

type FileWitness = Pick<BigIntStats, "dev" | "ino" | "mode" | "size" | "mtimeNs" | "ctimeNs">
type IgnoredCheckout = Readonly<{
  component: string
  gitDir: string
  index: string
  gitMarker: FileWitness
  indexWitness: FileWitness
}>

export type IgnoredOutputScan = Readonly<{
  checkouts: readonly IgnoredCheckout[]
  uninitialized: readonly string[]
}>

const SHA256 = /^[0-9a-f]{64}$/u
const READ_CONCURRENCY = 16

export function verifiedIgnoredOutputHashes(hashes: readonly string[]): ReadonlySet<string> {
  if (!Array.isArray(hashes)) {
    throw new Error("ignored setup output proof must be a sorted, distinct list of SHA-256 hashes")
  }
  let previous = ""
  for (const hash of hashes) {
    if (typeof hash !== "string" || !SHA256.test(hash) || previous >= hash) {
      throw new Error("ignored setup output proof must be a sorted, distinct list of SHA-256 hashes")
    }
    previous = hash
  }
  return new Set(hashes)
}

function sameFile(left: FileWitness, right: FileWitness): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  )
}

/** Validate each ancestor before touching a leaf. The leaf may itself be a symlink. */
function checkedPath(root: string, path: string): string {
  const parts = path.split("/")
  if (
    isAbsolute(path) ||
    path.includes("\uFFFD") ||
    (sep === "\\" && path.includes("\\")) ||
    parts.some((part) => part === "" || part === "." || part === "..")
  ) {
    throw new Error(`cannot verify ignored output path ${JSON.stringify(path)}`)
  }
  let parent = root
  for (const part of parts.slice(0, -1)) {
    parent = join(parent, part)
    if (!lstatSync(parent).isDirectory())
      throw new Error(`ignored output has unsafe ancestor ${JSON.stringify(parent)}`)
  }
  return join(parent, parts.at(-1)!)
}

export async function prepareIgnoredOutputScan(path: string, git: Git, timeoutMs: number): Promise<IgnoredOutputScan> {
  const status = await statusWithGit({ repo: path }, git, timeoutMs)
  const problem = status.submoduleProblems[0]
  if (problem !== undefined) throw new Error(`cannot inspect ignored contents of ${problem.path}: ${problem.reason}`)
  const notCompared = status.notCompared[0]
  if (notCompared !== undefined)
    throw new Error(`cannot inspect ignored contents of ${notCompared.path}: ${notCompared.message}`)
  const checkouts = []
  for (const repository of status.consultedRepositories) {
    const component = repository.path === "." ? "" : repository.path
    const root = component === "" ? path : checkedPath(path, component)
    if (repository.root !== root || !lstatSync(root).isDirectory()) {
      throw new Error(`ignored output checkout identity is unproven at ${root}`)
    }
    const marker = lstatSync(join(root, ".git"), { bigint: true })
    if (!marker.isFile() && !marker.isDirectory()) throw new Error(`unexpected Git marker in ${root}`)
    const gitDir = await git.text(root, ["rev-parse", "--absolute-git-dir"], timeoutMs)
    const index = await git.text(root, ["rev-parse", "--path-format=absolute", "--git-path", "index"], timeoutMs)
    if (!isAbsolute(gitDir) || !isAbsolute(index))
      throw new Error(`cannot identify Git directory and index for ${root}`)
    const indexWitness = lstatSync(index, { bigint: true })
    if (!indexWitness.isFile()) throw new Error(`unexpected Git index in ${root}`)
    checkouts.push({ component, gitDir, index, gitMarker: marker, indexWitness })
  }
  if (!checkouts.some(({ component }) => component === "")) throw new Error(`ignored contents did not consult ${path}`)
  for (const record of status.records) {
    if (!record.startsWith("?? ") || !record.endsWith("/")) continue
    const unknown = checkedPath(path, record.slice(3, -1))
    // Git treats a leftover repository as one status entry without listing its ignored files.
    if (lstatSync(join(unknown, ".git"), { throwIfNoEntry: false }) !== undefined) {
      throw new Error(`ignored contents of unconsulted checkout ${unknown} are unknown; worktree kept`)
    }
  }
  return { checkouts, uninitialized: status.uninitializedSubmodules }
}

function frame(hash: ReturnType<typeof createHash>, bytes: Buffer): void {
  hash.update(`${bytes.byteLength}:`)
  hash.update(bytes)
}

async function hashIgnoredLeaf(root: string, component: string, path: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  const filename = checkedPath(root, path)
  const before = lstatSync(filename, { bigint: true })
  const hash = createHash("sha256")
  frame(hash, Buffer.from(component))
  frame(hash, Buffer.from(path))
  if (before.isSymbolicLink()) {
    frame(hash, Buffer.from("symlink"))
    frame(hash, await readlink(filename, { encoding: "buffer" }))
  } else if (before.isFile()) {
    if (constants.O_NOFOLLOW === undefined)
      throw new Error(`cannot open ignored output without following links at ${filename}`)
    frame(hash, Buffer.from("file"))
    hash.update(`${before.size}:`)
    const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      if (!sameFile(before, await file.stat({ bigint: true }))) throw new Error(`ignored output changed at ${filename}`)
      let bytes = 0n
      for await (const chunk of file.createReadStream({ autoClose: false, signal })) {
        bytes += BigInt(chunk.byteLength)
        if (bytes > before.size) throw new Error(`ignored output grew at ${filename}`)
        hash.update(chunk)
      }
      if (bytes !== before.size) throw new Error(`incomplete ignored output read at ${filename}`)
    } finally {
      await file.close()
    }
  } else {
    throw new Error(`ignored output has unsupported kind at ${filename}`)
  }
  signal.throwIfAborted()
  if (!sameFile(before, lstatSync(checkedPath(root, path), { bigint: true }))) {
    throw new Error(`ignored output changed at ${filename}`)
  }
  return hash.digest("hex")
}

/** The same exact-leaf projection serves setup capture, removal admission and staged verification. */
export async function readIgnoredOutputHashes(
  root: string,
  scan: IgnoredOutputScan,
  runAt: (path: string) => GitRun,
  signal: AbortSignal,
  admitted?: ReadonlySet<string>,
): Promise<string[]> {
  const hashes = new Set<string>()
  for (const component of scan.uninitialized) {
    const path = checkedPath(root, component)
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat !== undefined && (!stat.isDirectory() || readdirSync(path).length !== 0)) {
      throw new Error(`uninitialized component ${component} gained contents; worktree kept`)
    }
  }
  for (const checkout of scan.checkouts) {
    signal.throwIfAborted()
    const at = checkout.component === "" ? root : checkedPath(root, checkout.component)
    const unchanged = () =>
      lstatSync(at).isDirectory() &&
      sameFile(checkout.gitMarker, lstatSync(join(at, ".git"), { bigint: true })) &&
      sameFile(checkout.indexWitness, lstatSync(checkout.index, { bigint: true }))
    if (!unchanged()) throw new Error(`Git marker or index changed for ignored output checkout ${at}`)
    const result = await runAt(at)(["--git-dir", checkout.gitDir, "--work-tree", at, ...porcelainStatusArgs(true)], {
      env: { GIT_INDEX_FILE: checkout.index },
    })
    if (result.code !== 0 || result.stderr.trim() !== "") {
      throw new Error(`cannot read ignored outputs in ${at}: ${result.stderr.trim() || `Git exited ${result.code}`}`)
    }
    if (result.stdout !== "" && !result.stdout.endsWith("\0")) {
      throw new Error(`incomplete Git status for ignored outputs in ${at}`)
    }
    if (!unchanged()) throw new Error(`Git marker or index changed during ignored output read at ${at}`)
    const leaves = parsePorcelain(result.stdout)
      .filter((row) => row.startsWith("!! "))
      .map((row) => row.slice(3))
    for (let index = 0; index < leaves.length; index += READ_CONCURRENCY) {
      const batch = leaves.slice(index, index + READ_CONCURRENCY)
      const found = await Promise.all(batch.map((path) => hashIgnoredLeaf(at, checkout.component, path, signal)))
      for (const [offset, hash] of found.entries()) {
        if (admitted !== undefined && !admitted.has(hash)) {
          throw new Error(
            `unproven ignored output ${JSON.stringify(join(checkout.component, batch[offset]!))}; worktree kept`,
          )
        }
        hashes.add(hash)
      }
    }
    if (!unchanged()) throw new Error(`Git marker or index changed during ignored output read at ${at}`)
  }
  return [...hashes].sort()
}
