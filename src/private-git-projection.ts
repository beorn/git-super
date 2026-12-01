import { lstat, mkdir, readFile, realpath, writeFile } from "node:fs/promises"
import { rmSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { alternatesLineage } from "./alternates.ts"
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
  /** False borrows only inputs already protected by a named lender ref; it never pins or fetches them. */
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
    /** Only for pinInputs:false. Recheck protecting worktree roots after consuming the inputs. Not serialized. */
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
  const protectingWorktrees: {
    directory: string
    checkout: string
    component: string
    oid: string
    path: string
    head: string
  }[] = []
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
    for (const root of protectingWorktrees) {
      const current = (await registeredRoots(root.directory)).find((entry) => entry.path === root.path)
      if (
        current?.prunable !== undefined ||
        current?.head !== root.head ||
        !(await protectedBy(root.directory, root.checkout, root.component, root.oid, root.head))
      ) {
        throw new Error(
          `@gate/git-super-unpinned-input: unpinned-input ${root.component || "."} ${root.oid}: worktree-root-changed ${root.path}`,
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
      const lineage = await alternatesLineage([objects], join(checkout, ".git", "objects"), {
        allowedObjects: new Set([...stores, objects, publicObjects]),
      })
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
      const path = relative(destination, checkout).split(sep).join("/")
      const selected = inputs.get(path) ?? new Set<string>()
      selected.add(head)
      inputs.set(path, selected)
      // A ref in the borrower cannot protect objects from a lender's own GC.
      // Checkout pins and caller inputs share one proof in every validated lender.
      for (const oid of selected) {
        if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(oid)) {
          throw new Error(`@gate/git-super-unpinned-input: unpinned-input ${path || "."} ${oid}: invalid commit OID`)
        }
        if (options.pinInputs !== false) await run(checkout, ["cat-file", "-e", `${oid}^{commit}`])
        for (const directory of new Set([common, ...lineage.map((lender) => dirname(lender))])) {
          if (options.pinInputs === false) {
            const refused = () =>
              new Error(`@gate/git-super-unpinned-input: unpinned-input ${path || "."} ${oid} in ${directory}`)
            const present = await git.run({
              repo: checkout,
              args: ["--git-dir", directory, "cat-file", "-e", `${oid}^{commit}`],
            })
            if (present.code !== 0 || present.failure !== undefined || present.timedOut) throw refused()
            const holder = await run(checkout, [
              "--git-dir",
              directory,
              "for-each-ref",
              "--contains",
              oid,
              "--count=1",
              "--format=%(refname)",
            ])
            if (holder !== "") {
              if (!(await protectedBy(directory, checkout, path, oid, holder))) throw refused()
            } else {
              let protectedInput = false
              for (const root of await registeredRoots(directory)) {
                if (root.head === undefined || root.prunable !== undefined) continue
                if (!(await protectedBy(directory, checkout, path, oid, root.head))) continue
                protectingWorktrees.push({
                  directory,
                  checkout,
                  component: path,
                  oid,
                  path: root.path,
                  head: root.head,
                })
                protectedInput = true
                break
              }
              if (!protectedInput) throw refused()
            }
            continue
          }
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
