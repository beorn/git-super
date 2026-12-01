import { lstat, mkdir, readFile, readdir, realpath, rmdir, symlink, writeFile } from "node:fs/promises"
import { rmSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { alternatesLineage, alternatesLineageSync } from "./alternates.ts"
import { cleanGitEnvironment, validateExcludedSubmodules, withGitEnvironment } from "./git.ts"
import { createLocalGitProcess, type GitProcess } from "./process.ts"
import { materializeSubmodules } from "./submodules.ts"
import { ensureCommitObject, pinRef } from "./objects.ts"
import { createExclusive } from "./exclusive.ts"
import { safeStorePath } from "./submodule-prepare.ts"
import { createGit, createGitWorktreeStore } from "./worktree.ts"
import {
  acquireRemovalWriterLeases,
  metadataFileDigest,
  retainWorktreeModules,
  type WorktreeRemovalProof,
} from "./worktree-removal.ts"
import type { NotCompared } from "./diff.ts"
import type { GitSuperResult } from "./result.ts"

export type PrivateGitProjection = Readonly<{
  checkout: string
  base: string
  branch: string
  createdAt: string
  repositories: readonly Readonly<{
    path: string
    checkout: string
    gitDirectory: string
    head: string
    configurationSha256: string
  }>[]
  mounts: readonly Readonly<{ source: string; target: string; mode: "ro" | "rw" }>[]
  excluded: readonly NotCompared[]
}>

/** Neutral host attestation; GitSuper validates binding, while the sandbox owns stop truth. */
export type PrivateGitStopCertificate = Readonly<{
  schema: "hab-sandbox/stop-certificate/1"
  subject: string
  container: string
  projection: Readonly<Pick<PrivateGitProjection, "checkout" | "base" | "branch" | "createdAt">>
  certifiedAt: string
  certifier: string
}>

function validateStopCertificate(projection: PrivateGitProjection, certificate: unknown): void {
  if (typeof projection.createdAt !== "string" || !Number.isFinite(Date.parse(projection.createdAt))) {
    throw new Error("record predates createdAt; re-create the projection")
  }
  if (typeof certificate !== "object" || certificate === null) throw new Error("missing unit stop certificate")
  const fields = certificate as Record<string, unknown>
  if (!("schema" in certificate) || certificate.schema !== "hab-sandbox/stop-certificate/1") {
    throw new Error("invalid unit stop certificate schema")
  }
  for (const field of ["subject", "container", "certifier", "certifiedAt"] as const) {
    const value = fields[field]
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`unit stop certificate has missing or empty ${field}`)
    }
  }
  if (!("projection" in certificate) || typeof certificate.projection !== "object" || certificate.projection === null) {
    throw new Error("unit stop certificate has missing projection identity")
  }
  const identity = certificate.projection as Record<string, unknown>
  for (const field of ["checkout", "base", "branch", "createdAt"] as const) {
    if (identity[field] !== projection[field]) {
      throw new Error(`unit stop certificate projection mismatch: ${field}`)
    }
  }
  if (!("certifiedAt" in certificate) || typeof certificate.certifiedAt !== "string") {
    throw new Error("unit stop certificate has missing certifiedAt")
  }
  const certifiedAt = Date.parse(certificate.certifiedAt)
  if (!Number.isFinite(certifiedAt) || certifiedAt < Date.parse(projection.createdAt)) {
    throw new Error("unit stop certificate predates projection createdAt")
  }
}

export type PrivateGitProjectionOptions = Readonly<{
  sourceCheckout: string
  commit: string
  branch: string
  destination: string
  /** False requires an independently complete lender protected by a ref or registered HEAD; never pins or fetches. */
  pinInputs?: boolean
  /** Other selected commits, merged with the checkout pins into the same custody proof. Root uses path "". */
  inputs?: readonly Readonly<{ path: string; oid: string }>[]
  git?: GitProcess
  report?: (result: PrivateGitProjectionResult) => void
}>
export type PrivateGitProjectionResult = GitSuperResult &
  Readonly<{
    projection?: PrivateGitProjection
    retainedPaths: readonly string[]
    /** Only for pinInputs:false. Recheck roots, local closure and lookup chains after consuming inputs. Not serialized. */
    verifyInputs?: () => Promise<void>
  }>

export type PrivateGitRetentionResult = GitSuperResult &
  Readonly<{ retainedPaths: readonly string[]; manifest?: string }>

async function preserveProjection(
  projection: PrivateGitProjection,
  retentionRoot: string,
  retire: boolean,
  stopCertificate?: PrivateGitStopCertificate,
): Promise<PrivateGitRetentionResult> {
  const retainedPaths: string[] = []
  let leases: ReturnType<typeof acquireRemovalWriterLeases> | undefined
  try {
    if (retire) validateStopCertificate(projection, stopCertificate)
    const checkout = await realpath(projection.checkout)
    if (checkout !== projection.checkout || projection.repositories.length === 0) {
      throw new Error("invalid private projection checkout or repository record")
    }
    const rootGit = join(checkout, ".git")
    if ((await inspectCheckoutGitMetadata(checkout)).gitDirectory !== rootGit) {
      throw new Error(`private root metadata changed at ${checkout}`)
    }
    const allowedObjects = new Set(
      projection.mounts
        .filter((mount) => mount.mode === "ro" && mount.source === mount.target)
        .map((mount) => mount.source),
    )
    for (const repository of projection.repositories) {
      validateExcludedSubmodules(repository.path === "" ? [] : [repository.path])
      if (
        repository.checkout !== join(checkout, repository.path) ||
        (!repository.gitDirectory.startsWith(`${rootGit}${sep}`) && repository.gitDirectory !== rootGit)
      ) {
        throw new Error(`private repository escapes its recorded checkout: ${repository.checkout}`)
      }
      if ((await inspectCheckoutGitMetadata(repository.checkout)).gitDirectory !== repository.gitDirectory) {
        throw new Error(`private metadata pointer changed at ${repository.checkout}`)
      }
      const configuration = join(repository.gitDirectory, "config")
      if (
        (await lstat(configuration)).isSymbolicLink() ||
        !/^[0-9a-f]{64}$/u.test(repository.configurationSha256) ||
        (await metadataFileDigest(configuration)) !== repository.configurationSha256
      ) {
        throw new Error(
          `private Git configuration changed or is unknown: ${configuration}; preserve the checkout and inspect its configuration before custody`,
        )
      }
      const objects = join(repository.gitDirectory, "objects")
      await alternatesLineage([objects], "", { allowedObjects: new Set([...allowedObjects, objects]) })
    }
    leases = acquireRemovalWriterLeases(rootGit, (path) => retainedPaths.push(path))
    const heldLeases = leases
    const environment = {
      ...cleanGitEnvironment(),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_NO_LAZY_FETCH: "1",
      GIT_NO_REPLACE_OBJECTS: "1",
    }
    const transport = createLocalGitProcess(environment)
    const process: GitProcess = {
      run: (request) =>
        transport.run({
          ...request,
          env: environment,
          args: [
            "-c",
            "core.hooksPath=/dev/null",
            "-c",
            "core.fsmonitor=false",
            "-c",
            "protocol.allow=never",
            ...request.args,
          ],
        }),
    }
    const git = createGit(process, environment, 30_000)
    const excluded = projection.excluded.map((entry) => entry.path)
    const proof = await withGitEnvironment(environment, () =>
      retainWorktreeModules(
        git,
        checkout,
        checkout,
        { root: retentionRoot, report: (_proof: WorktreeRemovalProof) => {} },
        (repository, path) =>
          createGitWorktreeStore({ repo: repository, gitProcess: process, env: environment }).inspect(path),
        heldLeases.proof,
        heldLeases.created,
        undefined,
        excluded,
        projection.excluded,
        projection,
        (path) => retainedPaths.push(path),
        retire
          ? () => {
              validateStopCertificate(projection, stopCertificate)
              rmSync(checkout, { recursive: true })
            }
          : undefined,
      ),
    )
    return {
      state: "updated",
      partial: false,
      repositories: [],
      retainedPaths: retire
        ? retainedPaths.filter((path) => path !== checkout && !path.startsWith(`${checkout}${sep}`))
        : retainedPaths,
      ...(proof.retention?.kind === "retained" ? { manifest: proof.retention.manifest } : {}),
    }
  } catch (error) {
    return {
      state: "failed",
      partial: retainedPaths.length > 0,
      repositories: [],
      retainedPaths,
      detail: {
        code: "private-projection-retention-failed",
        phase: retire ? "retire" : "retain",
        message: String(error),
        paths: [projection.checkout, ...retainedPaths],
      },
    }
  } finally {
    leases?.release()
  }
}

/** Preserve the private root, every child store and unreferenced objects under existing manifest custody. */
export function retainPrivateGitProjection(
  projection: PrivateGitProjection,
  retentionRoot: string,
): Promise<PrivateGitRetentionResult> {
  return preserveProjection(projection, retentionRoot, false)
}

/** Retire after explicit sandbox stop attestation and the custody owner's final manifest equality. */
export function retirePrivateGitProjection(
  projection: PrivateGitProjection,
  retentionRoot: string,
  stopCertificate?: PrivateGitStopCertificate,
): Promise<PrivateGitRetentionResult> {
  return preserveProjection(projection, retentionRoot, true, stopCertificate)
}

/** Resolve host-selected repository metadata without asking Git to follow an object path. */
async function metadata(checkout: string): Promise<string> {
  const pointer = join(checkout, ".git")
  const stat = await lstat(pointer)
  if (stat.isDirectory()) return realpath(pointer)
  if (!stat.isFile()) throw new Error(`unsupported Git metadata pointer: ${pointer}`)
  const match = /^gitdir: ([^\r\n]+)\r?\n?$/u.exec(await readFile(pointer, "utf8"))
  if (match?.[1] === undefined) throw new Error(`invalid Git metadata pointer: ${pointer}`)
  return realpath(resolve(checkout, match[1]))
}

async function commonDirectory(gitDirectory: string): Promise<string> {
  let content: string
  try {
    content = await readFile(join(gitDirectory, "commondir"), "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    // silent-fallback-allow: absent commondir identifies a standalone repository, not a missing store
    return gitDirectory
  }
  const selected = content.trim()
  if (selected === "") throw new Error(`empty commondir under ${gitDirectory}`)
  return realpath(resolve(gitDirectory, selected))
}

/** Resolve the selected checkout's canonical metadata; missing or malformed pointers refuse. */
export async function inspectCheckoutGitMetadata(
  checkout: string,
): Promise<Readonly<{ gitDirectory: string; commonDirectory: string }>> {
  const gitDirectory = await metadata(checkout)
  return { gitDirectory, commonDirectory: await commonDirectory(gitDirectory) }
}

/** Make private metadata while the existing materializer owns recursive frozen declaration selection. */
export async function projectPrivateGitWorktree(
  options: PrivateGitProjectionOptions,
): Promise<PrivateGitProjectionResult> {
  const retainedPaths: string[] = []
  const repositories: Array<{ path: string; checkout: string; gitDirectory: string; head: string }> = []
  const stores = new Set<string>()
  const publicDirectories = new Map<string, string>()
  const inputs = new Map<string, Set<string>>()
  for (const { path, oid } of options.inputs ?? []) {
    const selected = inputs.get(path) ?? new Set<string>()
    selected.add(oid)
    inputs.set(path, selected)
  }
  const destination = resolve(options.destination)
  const environment = {
    ...cleanGitEnvironment(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_NO_REPLACE_OBJECTS: "1",
  }
  const transport = options.git ?? createLocalGitProcess(environment)
  const git: GitProcess = {
    run: (request) =>
      transport.run({
        ...request,
        env: environment,
        args: [
          "-c",
          "core.hooksPath=/dev/null",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "protocol.allow=never",
          ...request.args,
        ],
      }),
  }
  const run = async (repo: string, args: readonly string[]): Promise<string> => {
    const result = await git.run({ repo, args })
    if (result.code !== 0 || result.timedOut || result.failure !== undefined) {
      throw new Error(`private projection Git failed in ${repo}: ${args.join(" ")}\n${result.failure ?? result.stderr}`)
    }
    return result.stdout.trim()
  }
  const protectingRoots: {
    directory: string
    checkout: string
    component: string
    oid: string
    root: { kind: "ref" | "worktree"; name: string }
    head: string
    view: string
  }[] = []
  const lookupChains: { component: string; before: string; read: () => string }[] = []
  const localViews = new Map<string, string>()
  const localView = async (directory: string, oid: string): Promise<string> => {
    const existing = localViews.get(directory)
    if (existing !== undefined) return existing
    const view = join(destination, ".git", "replay-inputs", String(localViews.size))
    await mkdir(dirname(view), { recursive: true })
    await run(destination, [
      "init",
      "--bare",
      "--template=",
      `--object-format=${oid.length === 64 ? "sha256" : "sha1"}`,
      view,
    ])
    // Native Git sees this store's physical pack/loose directories, never its info/alternates.
    // The view borrows directory entries, copies no objects, and lives entirely in replay scratch.
    for (const entry of await readdir(join(directory, "objects"), { withFileTypes: true })) {
      if (entry.name !== "pack" && !/^[0-9a-f]{2}$/u.test(entry.name)) continue
      if (!entry.isDirectory()) throw new Error(`redirected object directory: ${directory}/objects/${entry.name}`)
      const target = join(view, "objects", entry.name)
      if (entry.name === "pack") await rmdir(target)
      await symlink(join(directory, "objects", entry.name), target)
    }
    localViews.set(directory, view)
    return view
  }
  const localClosure = async (view: string, oid: string, head: string) => {
    const result = await git.run({
      repo: destination,
      args: ["--git-dir", view, "rev-list", "--objects", "--quiet", head, oid],
    })
    if (result.failure !== undefined || result.timedOut) {
      throw new Error(`local input closure unreadable: ${result.failure ?? result.stderr}`)
    }
    return result
  }
  const protectedBy = async (
    directory: string,
    checkout: string,
    component: string,
    oid: string,
    protectingRoot: string,
  ): Promise<boolean> => {
    const result = await git.run({
      repo: checkout,
      args: ["--git-dir", directory, "merge-base", "--is-ancestor", oid, protectingRoot],
    })
    if (result.failure !== undefined || result.timedOut || (result.code !== 0 && result.code !== 1)) {
      throw new Error(`@gate/git-super-unpinned-input: unpinned-input ${component || "."} ${oid} in ${directory}`)
    }
    return result.code === 0
  }
  const registeredRoots = (directory: string) => createGitWorktreeStore({ repo: directory, gitProcess: git }).list()
  const verifyInputs = async (): Promise<void> => {
    for (const chain of lookupChains) {
      try {
        if (chain.read() !== chain.before) throw new Error("lookup declarations changed")
      } catch (error) {
        throw new Error(`@gate/git-super-unpinned-input: alternates-chain-changed ${chain.component || "."}`, {
          cause: error,
        })
      }
    }
    for (const root of protectingRoots) {
      let currentHead: string | undefined
      if (root.root.kind === "ref") {
        const read = await git.run({
          repo: root.checkout,
          args: ["--git-dir", root.directory, "rev-parse", "--verify", root.root.name],
        })
        if (read.code === 0 && !read.timedOut && read.failure === undefined) currentHead = read.stdout.trim()
      } else {
        const current = (await registeredRoots(root.directory)).find((entry) => entry.path === root.root.name)
        if (current?.prunable === undefined) currentHead = current?.head
      }
      if (
        currentHead !== root.head ||
        !(await protectedBy(root.directory, root.checkout, root.component, root.oid, root.head))
      ) {
        throw new Error(
          `@gate/git-super-unpinned-input: unpinned-input ${root.component || "."} ${root.oid}: ${root.root.kind}-root-changed ${root.root.name}`,
        )
      }
      const closure = await localClosure(root.view, root.oid, root.head)
      if (closure.code !== 0 || closure.stderr.trim() !== "") {
        throw new Error(
          `@gate/git-super-unpinned-input: unpinned-input ${root.component || "."} ${root.oid}: local closure changed in ${root.directory}: ${closure.stderr}`,
        )
      }
    }
  }
  try {
    if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(options.commit)) {
      throw new Error("projection requires a full commit object ID")
    }
    if (options.branch === "" || options.branch.startsWith("-") || /[\u0000-\u0020\u007f]/u.test(options.branch)) {
      throw new Error(`invalid new projection branch: ${options.branch}`)
    }
    if ((await realpath(dirname(destination))) !== dirname(destination)) {
      throw new Error(`projection destination has a redirected parent: ${destination}`)
    }
    const source = await realpath(options.sourceCheckout)
    if (destination === source || destination.startsWith(`${source}${sep}`)) {
      throw new Error(`projection destination is inside its source: ${destination}`)
    }
    const createRepository = async (
      checkout: string,
      sourceCheckout: string,
      head: string,
      root: boolean,
      privateGitDirectory?: string,
      publicGitDirectory?: string,
    ): Promise<void> => {
      const { commonDirectory: common } = await inspectCheckoutGitMetadata(sourceCheckout)
      const objects = join(common, "objects")
      const publicDirectory = publicGitDirectory ?? common
      publicDirectories.set(checkout, publicDirectory)
      const publicObjects = join(publicDirectory, "objects")
      const policy = { allowedObjects: new Set([...stores, objects, publicObjects]) }
      const privateObjects = join(checkout, ".git", "objects")
      const readChain = () => {
        const declarations: string[][] = []
        const lineage = alternatesLineageSync([objects], privateObjects, policy, {
          strictReads: true,
          onDeclaration: (...entry) => declarations.push(entry),
          onEdge: () => {},
          onDangling: (store, target) => {
            throw new Error(`missing alternate ${target} in ${store}`)
          },
        })
        return { lineage, signature: JSON.stringify({ lineage, declarations }) }
      }
      const path = relative(destination, checkout).split(sep).join("/")
      const chain = options.pinInputs === false ? readChain() : undefined
      const lineage = chain?.lineage ?? (await alternatesLineage([objects], privateObjects, policy))
      if (chain !== undefined) {
        lookupChains.push({ component: path, before: chain.signature, read: () => readChain().signature })
      }
      if (root) await mkdir(checkout)
      else await mkdir(checkout, { recursive: true })
      retainedPaths.push(checkout)
      await run(checkout, ["check-ref-format", "--branch", options.branch])
      await run(checkout, [
        "init",
        "--template=",
        ...(privateGitDirectory === undefined ? [] : ["--separate-git-dir", privateGitDirectory]),
        `--object-format=${head.length === 64 ? "sha256" : "sha1"}`,
        "-b",
        options.branch,
      ])
      const gitDirectory = privateGitDirectory ?? join(checkout, ".git")
      await writeFile(join(gitDirectory, "objects", "info", "alternates"), `${[...lineage, objects].join("\n")}\n`, {
        flag: "wx",
      })
      const selected = inputs.get(path) ?? new Set<string>()
      selected.add(head)
      inputs.set(path, selected)
      // A ref in the borrower cannot protect objects from a lender's own GC.
      // Replay needs one complete protecting store; ordinary projections pin every validated lender.
      for (const oid of selected) {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
          throw new Error(`@gate/git-super-unpinned-input: unpinned-input ${path || "."} ${oid}: invalid commit OID`)
        }
        if (options.pinInputs !== false) await run(checkout, ["cat-file", "-e", `${oid}^{commit}`])
        const directories = new Set([common, ...lineage.map((lender) => dirname(lender))])
        if (options.pinInputs === false) {
          let proved = false
          const failures: string[] = []
          for (const directory of directories) {
            const present = await git.run({
              repo: checkout,
              args: ["--git-dir", directory, "cat-file", "-e", `${oid}^{commit}`],
            })
            if (present.failure !== undefined || present.timedOut) {
              throw new Error(`input store unreadable: ${directory}: ${present.failure ?? present.stderr}`)
            }
            if (present.code !== 0) {
              failures.push(`${directory}: ${present.stderr.trim()}`)
              continue
            }
            const holder = await run(checkout, [
              "--git-dir",
              directory,
              "for-each-ref",
              "--contains",
              oid,
              "--count=1",
              "--format=%(refname) %(objectname)",
            ])
            let protection: { root: { kind: "ref" | "worktree"; name: string }; head: string } | undefined
            if (holder !== "") {
              const [name, head] = holder.split(" ")
              if (name === undefined || head === undefined || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(head)) {
                throw new Error(`invalid protecting ref in ${directory}: ${holder}`)
              }
              protection = { root: { kind: "ref", name }, head }
            } else {
              for (const root of await registeredRoots(directory)) {
                if (root.head === undefined || root.prunable !== undefined) continue
                if (!(await protectedBy(directory, checkout, path, oid, root.head))) continue
                protection = { root: { kind: "worktree", name: root.path }, head: root.head }
                break
              }
            }
            if (protection === undefined) {
              failures.push(`${directory}: no protecting ref or registered HEAD`)
              continue
            }
            const view = await localView(directory, oid)
            const closure = await localClosure(view, oid, protection.head)
            if (closure.code !== 0 || closure.stderr.trim() !== "") {
              failures.push(`${directory}: incomplete local closure: ${closure.stderr.trim()}`)
              continue
            }
            protectingRoots.push({ directory, checkout, component: path, oid, ...protection, view })
            proved = true
            break
          }
          if (!proved) {
            throw new Error(
              `@gate/git-super-unpinned-input: unpinned-input ${path || "."} ${oid}: ${failures.join("; ")}`,
            )
          }
          continue
        }
        for (const directory of directories) {
          await createExclusive(join(directory, "yrd-worktree-mutations")).run(
            async () => {
              // A linked source may own a newer commit than its public lenders.
              // Reuse exact-object transfer before anchoring it in every GC owner.
              await ensureCommitObject({
                repository: checkout,
                remote: common,
                commit: oid,
                git: {
                  run: (request) =>
                    git.run({
                      ...request,
                      args: [
                        "--git-dir",
                        directory,
                        ...(request.args[0] === "fetch" ? ["-c", "protocol.file.allow=always"] : []),
                        ...request.args,
                      ],
                    }),
                },
              })
              await run(checkout, ["--git-dir", directory, "update-ref", pinRef(oid), oid])
            },
            { holder: `private projection ${destination}` },
          )
        }
      }
      stores.add(objects)
      for (const lender of lineage) stores.add(lender)
      await run(checkout, ["checkout", "--no-recurse-submodules", "-B", options.branch, head])
      repositories.push({ path: relative(destination, checkout).split(sep).join("/"), checkout, gitDirectory, head })
    }
    await createRepository(destination, source, options.commit, true)
    const materialized = await materializeSubmodules(
      { run: (repo, args) => git.run({ repo, args }) },
      {
        worktree: destination,
        referenceWorktree: source,
      },
      {
        materialize: async (parent, entry) => {
          const checkout = join(parent, entry.path)
          const directory = safeStorePath((await inspectCheckoutGitMetadata(parent)).gitDirectory, entry.name)
          const publicParent = publicDirectories.get(parent)
          if (publicParent === undefined) throw new Error(`missing declared public metadata for ${parent}`)
          const publicDirectory = safeStorePath(publicParent, entry.name)
          await mkdir(dirname(directory), { recursive: true })
          await createRepository(
            checkout,
            join(source, relative(destination, checkout)),
            entry.target,
            false,
            directory,
            publicDirectory,
          )
        },
      },
    )
    if (materialized.code !== 0) throw new Error(materialized.stderr)
    for (const [path, selected] of inputs) {
      if (!repositories.some((repository) => repository.path === path)) {
        throw new Error(
          `@gate/git-super-unpinned-input: unpinned-input ${path || "."} ${[...selected].join(",")}: unknown component path`,
        )
      }
    }
    const projection: PrivateGitProjection = {
      checkout: destination,
      base: options.commit,
      branch: options.branch,
      createdAt: new Date().toISOString(),
      repositories: await Promise.all(
        repositories.map(async (repository) => ({
          ...repository,
          configurationSha256: await metadataFileDigest(join(repository.gitDirectory, "config")),
        })),
      ),
      mounts: [
        { source: destination, target: destination, mode: "rw" },
        ...[...stores].map((store) => ({ source: store, target: store, mode: "ro" as const })),
      ],
      excluded: materialized.notCompared,
    }
    const result: PrivateGitProjectionResult = {
      state: "updated",
      partial: false,
      repositories: [],
      projection,
      retainedPaths,
      ...(options.pinInputs === false ? { verifyInputs } : {}),
    }
    options.report?.(result)
    return result
  } catch (error) {
    const result: PrivateGitProjectionResult = {
      state: "failed",
      partial: retainedPaths.length > 0,
      repositories: [],
      retainedPaths,
      detail: {
        code: "private-projection-failed",
        phase: "private-projection",
        message: String(error),
        paths: retainedPaths,
      },
    }
    options.report?.(result)
    return result
  }
}
