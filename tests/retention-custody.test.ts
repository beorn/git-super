/**
 * @failure Gate 5 accepts an alternate target, `cat-file -e`, a transient reflog, a witness store
 * that borrows from the removal set, or a successful git query that wrote to stderr as durable
 * custody for an at-risk object; or it holds a whole reachable set in memory instead of merging.
 * @level l1
 * @consumer the read-only retention verifier, gate 5; #27443(b)
 * @testonly none
 * @reach fs-walk <fixture-only: counts lines in the scan's own temporary sidecar directory>
 */
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"

// 34127: existsSync alone is wrapped, so one test can stage the race the live estate actually hit — a witness store
// that resolved a moment ago and is gone by the time the selection checks it. Everything else passes through.
vi.mock("node:fs", async (importOriginal) => {
  const fs = await importOriginal<typeof import("node:fs")>()
  return { ...fs, existsSync: vi.fn(fs.existsSync) }
})
import {
  defaultGitRun,
  defaultGitStream,
  type ComponentContents,
  type GitRun,
  type GitStreamFactory,
} from "../src/retention-contents.ts"
import {
  CustodyIndexScope,
  CustodyRunScope,
  DEFAULT_CUSTODY_BOUNDS,
  scanCustody,
  UncoveredAtRisk,
  type CustodyScan,
} from "../src/retention-custody.ts"
import { componentHeads } from "../src/worktree.ts"
import { gitLineStream, RETENTION_STREAM_QUEUE_LINES, readLines, SidecarWriter } from "../src/retention-stream.ts"

const cleanup: string[] = []
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

function tmp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(path)
  return path
}

// 34127 (@cto 84ff4789): the witness presence walk is a real git child in every fixture, and a test that fakes the
// fragment walk's output must not answer for it — otherwise the store is judged on the fake's lines instead of its bytes.
const fragmentWalks =
  (fake: GitStreamFactory): GitStreamFactory =>
  (args, options) =>
    args.includes("--stdin") ? defaultGitStream(args, options) : fake(args, options)

// 34127 (@cto 84ff4789): "the store was health-checked" now means the unique-object walk (a stream child) or, for a store
// whose only durable ref names a tree or a blob, its `cat-file -e` presence check (a run child). Other custody reads use
// the `^{commit}` peel, so an unpeeled `cat-file -e` here is exactly this walk's presence check.
const healthReads = (sink: string[]): Readonly<{ run: GitRun; stream: GitStreamFactory }> => ({
  run: (args, options) => {
    const at = args.indexOf("-e")
    const oid = at === -1 ? undefined : args[at + 1]
    if (args.includes("cat-file") && oid !== undefined && !oid.startsWith("-") && !oid.includes("^")) {
      sink.push(args.find((arg) => arg.startsWith("--git-dir="))!.slice(10))
    }
    return defaultGitRun(args, options)
  },
  stream: (args, options) => {
    if (args.includes("--missing=print")) sink.push(args.find((arg) => arg.startsWith("--git-dir="))!.slice(10))
    return defaultGitStream(args, options)
  },
})

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Gate5",
  GIT_AUTHOR_EMAIL: "g5@example.test",
  GIT_COMMITTER_NAME: "Gate5",
  GIT_COMMITTER_EMAIL: "g5@example.test",
  GIT_TERMINAL_PROMPT: "0",
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: environment })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed in ${cwd}`)
  return result.stdout.trim()
}

function repoWithCommit(prefix: string): { root: string; head: string; tree: string } {
  const root = tmp(prefix)
  git(root, ["init", "-q", "-b", "main"])
  writeFileSync(join(root, "a.txt"), "alpha\n")
  git(root, ["add", "a.txt"])
  git(root, ["commit", "-q", "-m", "first"])
  return { root, head: git(root, ["rev-parse", "HEAD"]), tree: git(root, ["rev-parse", "HEAD^{tree}"]) }
}

async function componentOf(
  atRiskOids: readonly string[],
  sidecarDir: string,
  refSource = "owned",
  types: Readonly<Record<string, string>> = {},
): Promise<ComponentContents> {
  const writer = new SidecarWriter(sidecarDir, "txt")
  for (const oid of [...atRiskOids].sort()) writer.add(`${oid}\t${types[oid] ?? "blob"}\t${refSource}`)
  const atRiskSidecar = await writer.finish()
  return {
    component: ".git",
    ledger: "built",
    rootsDigest: "0".repeat(64),
    effective: atRiskOids.length,
    independent: 0,
    atRisk: atRiskOids.length,
    atRiskSidecar,
    missingRoots: 0,
    missingRootsSample: [],
    elapsedMs: 0,
  }
}

async function sidecarText(scan: CustodyScan, which: "witness" | "missing"): Promise<string[]> {
  const ref = which === "witness" ? scan.witnessSidecar : scan.missingSidecar
  if (ref === undefined) return []
  const lines: string[] = []
  for await (const line of readLines(ref.path)) lines.push(line)
  return lines
}

/** A bare remote, a working repository that publishes to it, and a primary that has not re-fetched. */
function publishedStores(prefix: string, remoteName = "origin.git"): { remote: string; work: string; primary: string } {
  const remote = join(tmp(prefix), remoteName)
  mkdirSync(remote, { recursive: true })
  git(remote, ["init", "-q", "--bare", "-b", "main"])
  const work = tmp(`${prefix}work-`)
  git(work, ["init", "-q", "-b", "main"])
  writeFileSync(join(work, "a.txt"), "alpha\n")
  git(work, ["add", "a.txt"])
  git(work, ["commit", "-q", "-m", "first"])
  git(work, ["push", "-q", remote, "main"])
  // 38234 (@cto b0d99f29): the component must DECLARE the repository its witness mirrors, or a fail-closed partition
  // cannot tell this working copy from a stranger's.
  git(work, ["remote", "add", "origin", remote])
  const parent = tmp(`${prefix}clone-`)
  git(parent, ["clone", "-q", remote, join(parent, "primary")])
  const primary = join(parent, "primary")
  expect(git(primary, ["rev-parse", "HEAD"])).toBe(git(work, ["rev-parse", "HEAD"]))
  return { remote, work, primary }
}

describe("retention custody scan — gate 5 (#27443(b))", () => {
  // AC #33010: a completed zero-risk input needs no witness read, but missing evidence,
  // an exhausted deadline, absent components or any real risk must never take that path.
  // Existing cases only cover nonempty custody and would not catch unrelated fsck work.
  test.each([
    { fault: "none", status: "pass", detail: "1 component(s); no at-risk objects; no witness needed" },
    { fault: "missing sidecar", status: "unknown", detail: "ENOENT" },
    { fault: "failed stat", status: "unknown", detail: "ENOTDIR" },
    { fault: "expired deadline", status: "unknown", detail: "shared proof deadline is exhausted" },
    { fault: "absent component", status: "unknown", detail: "witness proof reached" },
    { fault: "missing root", status: "unknown", detail: "witness proof reached" },
    { fault: "false zero", status: "unknown", detail: "witness proof reached" },
    { fault: "mixed risk", status: "unknown", detail: "witness proof reached" },
  ])("empty-risk custody preserves $fault evidence", async ({ fault, status, detail }) => {
    const store = repoWithCommit("git-super-custody-zero-")
    const sidecarDir = tmp("git-super-custody-zero-sidecars-")
    const empty = await componentOf([], sidecarDir)
    let component = empty
    if (fault === "missing sidecar") {
      component = { ...empty, atRiskSidecar: { ...empty.atRiskSidecar, path: join(sidecarDir, "absent") } }
    } else if (fault === "failed stat") {
      component = { ...empty, atRiskSidecar: { ...empty.atRiskSidecar, path: join(empty.atRiskSidecar.path, "child") } }
    } else if (fault === "missing root") {
      component = { ...empty, missingRoots: 1, missingRootsSample: [store.head] }
    } else if (fault === "false zero") {
      component = { ...(await componentOf([store.head], sidecarDir)), atRisk: 0 }
    }
    const components = fault === "absent component" ? [] : [component]
    if (fault === "mixed risk") components.push(await componentOf([store.head], sidecarDir))
    let witnessReads = 0
    const scan = await scanCustody(store.root, components, [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      ...(fault === "expired deadline" ? { clock: () => 1, deadline: 1 } : {}),
      run: () => {
        witnessReads += 1
        throw new Error("witness proof reached")
      },
    })
    expect(scan.status).toBe(status)
    expect(scan.detail).toContain(detail)
    expect(scan.witnessCount).toBe(0)
    expect(scan.witnesses).toEqual([])
    if (fault === "none") expect(witnessReads).toBe(0)
  })

  // AC: a killed/capped/failed/warning stream outranks its malformed partial row,
  // while a complete malformed stream stays malformed. Existing fixtures only emit valid OIDs.
  // 37792 (@cto 2026-11-22 f66720e5): a child that could not read the store, or a row git could not have written,
  // makes the store corrupt: it is excluded by name and the entry is kept (blocked). A deadline, a cap or an exit-0
  // warning is a proof limit, not corruption, and keeps the entry unknown.
  test.each([
    { fault: "timeout", code: 1, timedOut: true, capped: false, stderr: "", detail: "ms bound", status: "unknown" },
    {
      fault: "cap",
      code: 1,
      timedOut: false,
      capped: true,
      stderr: "",
      detail: "OIDs exceeded",
      status: "unknown",
    },
    {
      fault: "exit",
      code: 1,
      timedOut: false,
      capped: false,
      stderr: "failed child",
      detail: "failed in witness store",
      status: "blocked",
    },
    {
      fault: "warning",
      code: 0,
      timedOut: false,
      capped: false,
      stderr: "ignored alternate",
      detail: "exited 0 with stderr",
      status: "unknown",
    },
    {
      fault: "complete malformed",
      code: 0,
      timedOut: false,
      capped: false,
      stderr: "",
      detail: "malformed rev-list row",
      status: "blocked",
    },
  ])("drains before classifying a $fault rev-list", async ({ detail, status, fault: _fault, ...outcome }) => {
    const store = repoWithCommit("git-super-custody-fault-")
    const sidecarDir = tmp("git-super-custody-fault-sidecars-")
    const component = await componentOf([store.head], sidecarDir)
    let drained = false
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      stream: fragmentWalks(() => ({
        lines: (async function* () {
          yield "partial"
          yield store.head
          drained = true
        })(),
        outcome: Promise.resolve({ ...outcome, bytes: 48, lines: 2 }),
      })),
    })
    expect(scan.status).toBe(status)
    expect(scan.detail).toContain(detail)
    expect(drained).toBe(true)
  })

  // AC: drain the real bounded producer before awaiting its outcome. The simple outcome
  // table cannot detect a producer blocked at the 2048-record queue before its read failure.
  test("drains a backpressured malformed rev-list and reports its native read failure", async () => {
    const store = repoWithCommit("git-super-custody-backpressure-")
    const sidecarDir = tmp("git-super-custody-backpressure-sidecars-")
    const component = await componentOf([store.head], sidecarDir)
    let highWater = 0
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      stream: fragmentWalks(() =>
        gitLineStream(["--version"], {
          onQueueHighWater: (depth) => {
            highWater = Math.max(highWater, depth)
          },
          stdout: (async function* () {
            yield Buffer.from("partial\n" + `${store.head}\n`.repeat(RETENTION_STREAM_QUEUE_LINES + 10))
            throw new Error("injected stdout read failure after queue")
          })(),
        }),
      ),
    })
    expect(scan.status).toBe("blocked")
    expect(scan.detail).toContain("failed in witness store")
    expect(scan.detail).toContain("stdout read failed")
    expect(highWater).toBe(RETENTION_STREAM_QUEUE_LINES)
  })

  test("a named survivor ref whose closure includes the OID witnesses it", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "ref refs/heads/main")
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
    })
    expect(scan.status).toBe("pass")
    expect(scan.witnessCount).toBe(1)
    expect(scan.witnesses).toHaveLength(1)
    expect(scan.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: store.head })
    expect(scan.witnesses[0]!.graphDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect(await sidecarText(scan, "witness")).toEqual([
      `${store.head}\t.git\t${join(store.root, ".git", "objects")}\trefs/heads/main\t${store.head}`,
    ])
    expect(scan.missing).toEqual([])
  })

  // 44733: the commit-graph is a cache. A split chain that lost an older layer, or one whose layer is corrupt, makes
  // rev-list, merge-base and the `^{commit}` peels exit 0 with the damage on stderr; every stderr-refusing read then
  // held the store, and four stores stayed protected on the 2026-12-12 run for an unrelated cache. The damaged store
  // must give a clean copy's object coverage, with both the merge-base reduction and the streamed rev-list exercised
  // through the production adapter.
  function graphDamagedStore(prefix: string): { root: string; main: string; side: string; atRisk: string[] } {
    const store = repoWithCommit(prefix)
    git(store.root, ["commit-graph", "write", "--reachable", "--split=no-merge"])
    for (let index = 0; index < 3; index += 1) {
      writeFileSync(join(store.root, `main-${index}.txt`), `main ${index}\n`)
      git(store.root, ["add", "."])
      git(store.root, ["commit", "-q", "-m", `main ${index}`])
      git(store.root, ["commit-graph", "write", "--reachable", "--split=no-merge"])
    }
    git(store.root, ["checkout", "-q", "-b", "side", store.head])
    writeFileSync(join(store.root, "side.txt"), "side\n")
    git(store.root, ["add", "."])
    git(store.root, ["commit", "-q", "-m", "side"])
    git(store.root, ["commit-graph", "write", "--reachable", "--split=no-merge"])
    git(store.root, ["checkout", "-q", "main"])
    const atRisk = git(store.root, ["rev-list", "--objects", "--all"])
      .split("\n")
      .map((line) => line.slice(0, 40))
    return {
      root: store.root,
      main: git(store.root, ["rev-parse", "refs/heads/main"]),
      side: git(store.root, ["rev-parse", "refs/heads/side"]),
      atRisk,
    }
  }

  function damageCommitGraph(root: string, damage: "missing split layer" | "corrupt layer"): void {
    const dir = join(root, ".git", "objects", "info", "commit-graphs")
    const chain = readFileSync(join(dir, "commit-graph-chain"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
    expect(chain.length).toBeGreaterThanOrEqual(2)
    const older = join(dir, `graph-${chain[0]}.graph`)
    if (damage === "missing split layer") {
      rmSync(older)
      return
    }
    chmodSync(older, 0o644)
    writeFileSync(older, "not a commit graph")
  }

  test.each(["missing split layer", "corrupt layer"] as const)(
    "a witness whose commit-graph has a %s keeps a clean copy's object coverage",
    async (damage) => {
      const fixture = graphDamagedStore("git-super-custody-graph-")
      const component = await componentOf(
        fixture.atRisk,
        tmp("git-super-custody-graph-sidecars-"),
        "ref refs/heads/main",
      )
      const seen = new Set<string>()
      const run: GitRun = (args, options) => {
        if (args.includes("merge-base")) seen.add("merge-base")
        return defaultGitRun(args, options)
      }
      const stream: GitStreamFactory = (args, options) => {
        if (args.includes("--stdin") && args.includes("--missing=print")) seen.add("streamed rev-list")
        return defaultGitStream(args, options)
      }
      const stores = [join(fixture.root, ".git", "objects")]
      const scanAt = (prefix: string): Promise<CustodyScan> =>
        scanCustody(fixture.root, [component], stores, [], { sidecarDir: tmp(prefix), run, stream })
      const clean = await scanAt("git-super-custody-graph-clean-")
      expect(clean.status, clean.detail).toBe("pass")
      expect(seen).toEqual(new Set(["merge-base", "streamed rev-list"]))
      const witnessCoverage = await sidecarText(clean, "witness")
      expect(witnessCoverage.length).toBeGreaterThan(0)
      damageCommitGraph(fixture.root, damage)
      // Non-vacuous: the damage must make the real command exit 0 while writing the cache failure to stderr.
      const damaged = spawnSync("git", ["rev-list", "--objects", "HEAD"], {
        cwd: fixture.root,
        encoding: "utf8",
        env: environment,
      })
      expect(damaged.status).toBe(0)
      expect(damaged.stderr).not.toBe("")
      const scan = await scanAt("git-super-custody-graph-damaged-")
      expect(scan.status, scan.detail).toBe("pass")
      expect(scan.witnessCount).toBe(clean.witnessCount)
      expect(await sidecarText(scan, "witness")).toEqual(witnessCoverage)
      expect(scan.missing).toEqual(clean.missing)
    },
  )

  test("complete-commit witness policy uses the actual component Git directory and exact target/pin refs", async () => {
    const store = repoWithCommit("git-super-custody-policy-")
    const unrelatedRoot = tmp("git-super-custody-policy-root-")
    const sidecarDir = tmp("git-super-custody-policy-sidecars-")
    const component = {
      ...(await componentOf([store.head], sidecarDir)),
      gitDir: join(store.root, ".git"),
    }
    const opts = {
      sidecarDir,
      witnessPolicy: { targetBranch: "release" },
    }
    const noPolicyRef = await scanCustody(unrelatedRoot, [component], [join(store.root, ".git", "objects")], [], opts)
    expect(noPolicyRef.status).toBe("blocked")
    git(store.root, ["update-ref", `refs/yrd/pins/${store.head}`, store.head])
    const pinned = await scanCustody(unrelatedRoot, [component], [join(store.root, ".git", "objects")], [], opts)
    expect(pinned.status).toBe("pass")
    expect(pinned.witnesses[0]).toMatchObject({ ref: `refs/yrd/pins/${store.head}`, tip: store.head })
  })

  // #34920 (@dev/5 cost plan r2): retention-mode witness indexing wrote every durable ref's FULL closure as its own
  // sidecar, so a component whose history is repeated across many refs and stores cost refs x closure (live: 1,423
  // sidecars, 100,042,074 lines for 484,541 distinct OIDs). The existing witness tests use one or two refs, where the
  // two shapes cannot be told apart.
  function sharedHistoryWitnesses(prefix: string, branches: number) {
    const store = repoWithCommit(prefix)
    for (let index = 0; index < 12; index += 1) {
      writeFileSync(join(store.root, `base-${index}.txt`), `base ${index}\n`)
      git(store.root, ["add", "."])
      git(store.root, ["commit", "-q", "-m", `base ${index}`])
    }
    const base = git(store.root, ["rev-parse", "HEAD"])
    const tips: string[] = []
    for (let index = 0; index < branches; index += 1) {
      git(store.root, ["checkout", "-q", "-b", `topic-${String(index).padStart(2, "0")}`, base])
      writeFileSync(join(store.root, `topic-${index}.txt`), `topic ${index}\n`)
      git(store.root, ["add", "."])
      git(store.root, ["commit", "-q", "-m", `topic ${index}`])
      tips.push(git(store.root, ["rev-parse", "HEAD"]))
    }
    git(store.root, ["checkout", "-q", "main"])
    const parent = tmp(`${prefix}clone-`)
    const clone = join(parent, "clone")
    git(parent, ["clone", "-q", "--no-local", store.root, clone])
    for (let index = 0; index < branches; index += 1) {
      const name = `topic-${String(index).padStart(2, "0")}`
      git(clone, ["branch", "-q", name, `origin/${name}`])
    }
    const stores = [join(store.root, ".git", "objects"), join(clone, ".git", "objects")]
    const distinct = new Set(
      git(store.root, ["rev-list", "--objects", "--all"])
        .split("\n")
        .map((line) => line.slice(0, 40)),
    )
    return { store, clone, stores, base, tips, distinct }
  }

  function sidecarLineTotal(dir: string, exclude: readonly string[]): number {
    let total = 0
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (!name.endsWith(".txt") || exclude.includes(path)) continue
      const text = readFileSync(path, "utf8")
      total += text === "" ? 0 : text.split("\n").filter((line) => line !== "").length
    }
    return total
  }

  test("witness index fragments hold each shared object about once; only the used witness gets a full certificate (#34920)", async () => {
    const fixture = sharedHistoryWitnesses("git-super-custody-shared-", 8)
    const sidecarDir = tmp("git-super-custody-shared-sidecars-")
    // One at-risk object, so exactly one witness is used while all 18 durable refs are considered.
    const component = await componentOf([fixture.base], sidecarDir, "owned")
    const scan = await scanCustody(fixture.store.root, [component], fixture.stores, [], { sidecarDir })
    expect(scan.status).toBe("pass")
    expect(scan.witnesses).toHaveLength(1)
    const used = scan.witnesses[0]!
    const certificate = join(sidecarDir, `${used.graphDigest}.txt`)
    const fullClosure = git(fixture.store.root, ["rev-list", "--objects", used.tip]).split("\n").length
    expect(
      readFileSync(certificate, "utf8")
        .split("\n")
        .filter((line) => line !== ""),
    ).toHaveLength(fullClosure)
    const fragments = sidecarLineTotal(sidecarDir, [
      component.atRiskSidecar.path,
      certificate,
      ...(scan.witnessSidecar === undefined ? [] : [scan.witnessSidecar.path]),
      ...(scan.missingSidecar === undefined ? [] : [scan.missingSidecar.path]),
    ])
    // 2 stores x (main + 8 topics) = 18 refs, each closure ~45 objects: full per-ref closures are ~800 lines. The
    // fragments plus the OID -> first-witness index are each about the ~60-object union; 3x the union bounds both.
    expect(fragments).toBeLessThanOrEqual(3 * fixture.distinct.size)
  })

  function commitOn(root: string, branch: string, file: string): string {
    git(root, ["checkout", "-q", "-b", branch])
    writeFileSync(join(root, file), `${branch}\n`)
    git(root, ["add", "."])
    git(root, ["commit", "-q", "-m", branch])
    const head = git(root, ["rev-parse", "HEAD"])
    git(root, ["checkout", "-q", "main"])
    return head
  }

  /** Each case is two or more witness stores and an at-risk set; `blocked` names OIDs no durable ref reaches. */
  function custodyCase(kind: string): {
    root: string
    stores: string[]
    atRisk: string[]
    blocked: string[]
    foreign?: string
  } {
    const fixture = sharedHistoryWitnesses(`git-super-custody-case-${kind}-`, 5)
    const a = fixture.store.root
    const b = fixture.clone
    const atRisk = [fixture.base, ...fixture.tips, fixture.store.tree]
    const stores = [...fixture.stores]
    const blocked: string[] = []
    let foreign: string | undefined
    if (kind === "earlier tip absent") {
      atRisk.push(commitOn(a, "only-a", "only-a.txt"), commitOn(b, "only-b", "only-b.txt"))
    } else if (kind === "shared alternates") {
      const parent = tmp("git-super-custody-case-alternates-")
      const shared = join(parent, "shared")
      git(parent, ["clone", "-q", "--shared", a, shared])
      git(shared, ["branch", "-q", "topic-01", "origin/topic-01"])
      atRisk.push(commitOn(shared, "alt-only", "alt-only.txt"))
      stores.push(join(shared, ".git", "objects"))
    } else if (kind === "disjoint histories") {
      // 38234 (@cto c1f22351): a store mirroring another repository proves nothing for this component, so the objects
      // only it reaches are kept BY NAME and the store stays in `stores` (the production code must see it and refuse
      // it, not have it filtered out of the input).
      const other = repoWithCommit("git-super-custody-case-disjoint-")
      // A commit whose objects exist ONLY here: `repoWithCommit` is deterministic enough that two fixtures made in the
      // same second can share a base commit and tree, so the disjoint history has to diverge to be disjoint at all.
      writeFileSync(join(other.root, "distinct.txt"), "other repository\n")
      git(other.root, ["add", "distinct.txt"])
      git(other.root, ["commit", "-q", "-m", "distinct root"])
      const otherHead = git(other.root, ["rev-parse", "HEAD"])
      const otherTopic = commitOn(other.root, "other-topic", "other.txt")
      atRisk.push(otherHead, otherTopic)
      blocked.push(otherHead, otherTopic)
      stores.push(join(other.root, ".git", "objects"))
      foreign = join(other.root, ".git", "objects")
    } else if (kind === "tag tree and blob refs") {
      git(a, ["tag", "-a", "-m", "annotated", "v1", fixture.tips[2]!])
      const lonely = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: a,
        input: "lonely blob\n",
        encoding: "utf8",
        env: environment,
      }).stdout.trim()
      git(a, ["update-ref", "refs/tags/tree-ref", fixture.store.tree])
      git(a, ["update-ref", "refs/tags/blob-ref", lonely])
      atRisk.push(git(a, ["rev-parse", "refs/tags/v1"]), lonely)
    } else if (kind === "distinct traversal contexts") {
      // A replace ref rewrites b's traversal; the generic runner honours it, so b must not subtract across stores.
      git(b, ["replace", fixture.tips[1]!, fixture.tips[3]!])
    } else if (kind === "blocked") {
      const dangling = spawnSync("git", ["hash-object", "-w", "--stdin"], {
        cwd: a,
        input: "no ref reaches me\n",
        encoding: "utf8",
        env: environment,
      }).stdout.trim()
      atRisk.push(dangling)
      blocked.push(dangling)
    }
    return {
      root: a,
      stores,
      atRisk: [...new Set(atRisk)],
      blocked: [...blocked].sort(),
      ...(foreign === undefined ? {} : { foreign }),
    }
  }

  // AC (@cto 34920-witness-index-direction item 4): every at-risk object's chosen store/ref/tip, the emitted
  // graphDigest and the verdict equal the old full-closure algorithm, computed here straight from git.
  test.each([
    "shared history",
    "earlier tip absent",
    "shared alternates",
    "disjoint histories",
    "tag tree and blob refs",
    "distinct traversal contexts",
    "blocked",
  ])("witness labels, graphDigest and verdict match the full-closure algorithm: %s (#34920)", async (kind) => {
    const fixture = custodyCase(kind)
    const sidecarDir = tmp("git-super-custody-label-sidecars-")
    const component = await componentOf(fixture.atRisk, sidecarDir, "owned")
    const scan = await scanCustody(fixture.root, [component], fixture.stores, [], { sidecarDir })
    // The full-closure algorithm: stores by realpath, refs by name, each ref's full closure in its own store (honouring
    // that store's replace refs, as the generic runner does); the first ref whose closure holds an OID is its witness.
    // #35062 (@cto 34920-shared-index-ruling-1931 §1): only independent commit tips are ranked (per store, the first
    // ref by name for each tip no other durable commit tip contains), and every noncommit ref is kept. `all` ranks
    // every durable ref: the coverage control the reduction must match exactly.
    const ranked: Array<{ store: string; ref: string; tip: string; closure: string[] }> = []
    const all: Array<{ closure: string[] }> = []
    for (const objects of fixture.stores
      .map((path) => realpathSync(path))
      .filter((path) => path !== fixture.foreign)
      .sort()) {
      const gitDir = join(objects, "..")
      const refs = git(gitDir, [
        "--git-dir",
        gitDir,
        "for-each-ref",
        "--format=%(refname)\t%(objectname)\t%(objecttype)",
      ])
        .split("\n")
        .filter((row) => /^refs\/(?:heads|tags)\//u.test(row))
        .map((row) => row.split("\t") as [string, string, string])
        .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
      const commitRef = new Map<string, string>()
      for (const [ref, tip, type] of refs) if (type === "commit" && !commitRef.has(tip)) commitRef.set(tip, ref)
      const independent = new Set(
        commitRef.size > 1
          ? git(gitDir, ["--git-dir", gitDir, "merge-base", "--independent", ...commitRef.keys()]).split("\n")
          : commitRef.keys(),
      )
      for (const [ref, tip, type] of refs) {
        const closure = git(gitDir, ["--git-dir", gitDir, "rev-list", "--objects", tip])
          .split("\n")
          .map((line) => line.split(" ")[0]!)
        all.push({ closure })
        if (type !== "commit" || (independent.has(tip) && commitRef.get(tip) === ref)) {
          ranked.push({ store: objects, ref, tip, closure })
        }
      }
    }
    const witnessed = [...fixture.atRisk].sort().flatMap((oid) => {
      const first = ranked.find((entry) => entry.closure.includes(oid))
      return first === undefined ? [] : [{ oid, first }]
    })
    // Coverage is unchanged by the reduction: exactly the OIDs some durable ref reaches are witnessed.
    expect(witnessed.map(({ oid }) => oid)).toEqual(
      [...fixture.atRisk].sort().filter((oid) => all.some((entry) => entry.closure.includes(oid))),
    )
    expect(scan.status).toBe(fixture.blocked.length === 0 ? "pass" : "blocked")
    expect(scan.missing.map((target) => target.oid)).toEqual(fixture.blocked)
    expect(await sidecarText(scan, "witness")).toEqual(
      witnessed.map(({ oid, first }) => `${oid}\t.git\t${first.store}\t${first.ref}\t${first.tip}`),
    )
    const used = [
      ...new Map(witnessed.map(({ first }) => [`${first.store}\t${first.ref}\t${first.tip}`, first])).values(),
    ]
    expect(scan.witnesses).toEqual(
      used.map((entry) => ({
        store: entry.store,
        ref: entry.ref,
        tip: entry.tip,
        graphDigest: createHash("sha256")
          .update(`${[...entry.closure].sort().join("\n")}\n`)
          .digest("hex"),
      })),
    )
    if (kind === "distinct traversal contexts") {
      // #42533: the early stop above may end before the store with replace refs (store order follows the fixture's
      // random paths); every assertion above holds either way. Naming that store is what the full walk does.
      const full = await scanCustody(fixture.root, [component], fixture.stores, [], {
        sidecarDir: tmp("git-super-custody-full-walk-"),
        witnessWalk: "every-store",
      })
      expect(full.detail).toMatch(/without cross-store subtraction: .*replace refs present/u)
    }
  })

  // AC #35062 (@cto 35047-existing-scope-0158, "required proof"): two batch members sharing one witness index get
  // the same coverage, witnesses, typed loss and exact graphDigests as two scans that each build their own, the
  // index is built once, and a zero-risk member never reaches it. The existing rows build one index per scan, so
  // they cannot show a shared build answering differently for its second member.
  test.each([
    "shared history",
    "earlier tip absent",
    "shared alternates",
    "disjoint histories",
    "tag tree and blob refs",
    "distinct traversal contexts",
    "blocked",
  ])("one shared witness index serves two members exactly as two separate builds do: %s (#35062)", async (kind) => {
    const fixture = custodyCase(kind)
    // 34127 (@cto 84ff4789): the store health read is the pointed unique-object walk, not a whole-store fsck, so this
    // counts the walk's own child. One per store per build, never per member, is what the shared index must show.
    let fsck = 0
    const stream: GitStreamFactory = (args, options) => {
      if (args.includes("--missing=print")) fsck += 1
      return defaultGitStream(args, options)
    }
    const halves = [fixture.atRisk.filter((_, at) => at % 2 === 0), fixture.atRisk.filter((_, at) => at % 2 === 1)]
    const separate: CustodyScan[] = []
    for (const half of halves) {
      const sidecarDir = tmp("git-super-custody-separate-sidecars-")
      separate.push(
        await scanCustody(fixture.root, [await componentOf(half, sidecarDir)], fixture.stores, [], {
          sidecarDir,
          witnessWalk: "every-store",
          stream,
        }),
      )
    }
    const separateFsck = fsck
    fsck = 0
    const indexScope = new CustodyIndexScope(tmp("git-super-custody-shared-index-"))
    const shared: CustodyScan[] = []
    for (const half of halves) {
      const sidecarDir = tmp("git-super-custody-shared-sidecars-")
      shared.push(
        await scanCustody(fixture.root, [await componentOf(half, sidecarDir)], fixture.stores, [], {
          sidecarDir,
          witnessWalk: "every-store",
          stream,
          indexScope,
        }),
      )
    }
    const zeroDir = tmp("git-super-custody-shared-zero-")
    const zero = await scanCustody(fixture.root, [await componentOf([], zeroDir)], fixture.stores, [], {
      sidecarDir: zeroDir,
      witnessWalk: "every-store",
      stream,
      indexScope,
    })
    const stores = new Set(fixture.stores.map((store) => realpathSync(store))).size
    expect(separateFsck).toBe(2 * stores)
    expect(fsck).toBe(stores)
    expect(zero.status).toBe("pass")
    expect(zero.detail).toContain("no witness needed")
    for (const [at, alone] of separate.entries()) {
      const together = shared[at]!
      expect(together.status, together.detail).toBe(alone.status)
      expect(together.witnesses).toEqual(alone.witnesses)
      expect(together.witnessCount).toBe(alone.witnessCount)
      expect(together.missing).toEqual(alone.missing)
      expect(together.missingCount).toBe(alone.missingCount)
      expect(together.loss).toEqual(alone.loss)
      expect(await sidecarText(together, "witness")).toEqual(await sidecarText(alone, "witness"))
      expect(await sidecarText(together, "missing")).toEqual(await sidecarText(alone, "missing"))
    }
    expect(shared.flatMap((scan) => scan.missing.map((target) => target.oid)).sort()).toEqual(
      [...fixture.blocked].sort(),
    )
  })

  // AC #35062: a shared index whose file is emptied or removed after its build is unknown for the next member, never
  // a join against a smaller (or no) witness set. A per-scan index is never re-read, so no existing row reaches this.
  // "altered" keeps the size: one hex digit of an indexed OID flipped in place, so only the digest can tell (review2
  // REVISE on f2e10d08). Unchecked, the next member could pair an at-risk OID with a witness it never had.
  test.each(["emptied", "removed", "altered"])(
    "a shared witness index %s after its build is unknown for the next member",
    async (fault) => {
      const fixture = custodyCase("shared history")
      const indexDir = tmp("git-super-custody-shared-fault-")
      const indexScope = new CustodyIndexScope(indexDir)
      const firstDir = tmp("git-super-custody-shared-fault-first-")
      const first = await scanCustody(
        fixture.root,
        [await componentOf([fixture.atRisk[0]!], firstDir)],
        fixture.stores,
        [],
        {
          sidecarDir: firstDir,
          indexScope,
        },
      )
      expect(first.status, first.detail).toBe("pass")
      let altered = 0
      for (const name of readdirSync(indexDir)) {
        const path = join(indexDir, name)
        if (fault === "emptied") writeFileSync(path, "")
        else if (fault === "removed") rmSync(path)
        else {
          const before = readFileSync(path, "utf8")
          if (!/^[0-9a-f]{40}\t/u.test(before)) continue
          const after = (before[0] === "0" ? "1" : "0") + before.slice(1)
          writeFileSync(path, after)
          expect(statSync(path).size).toBe(Buffer.byteLength(before))
          altered += 1
        }
      }
      if (fault === "altered") expect(altered).toBeGreaterThan(0)
      const secondDir = tmp("git-super-custody-shared-fault-second-")
      const second = await scanCustody(
        fixture.root,
        [await componentOf([fixture.atRisk[1]!], secondDir)],
        fixture.stores,
        [],
        {
          sidecarDir: secondDir,
          indexScope,
        },
      )
      expect(second.status).toBe("unknown")
      expect(second.detail).toMatch(fault === "removed" ? /cannot be re-read/u : /no longer matches its reference/u)
      expect(second.witnesses).toEqual([])
    },
  )

  // AC: redundant policy ancestors must fit the shared proof budget while preserving
  // complete positive custody. The existing small-ref fixtures never spend that budget.
  test("policy ancestor pins fit the shared deadline without repeating their complete graphs", async () => {
    const store = repoWithCommit("git-super-custody-policy-budget-")
    const sidecarDir = tmp("git-super-custody-policy-budget-sidecars-")
    const heads = [store.head]
    for (let index = 0; index < 6; index += 1) {
      const prior = heads.at(-1)!
      git(store.root, ["update-ref", `refs/git-super/pins/${prior}`, prior])
      writeFileSync(join(store.root, "a.txt"), `version ${index}\n`)
      git(store.root, ["commit", "-q", "-a", "-m", `version ${index}`])
      heads.push(git(store.root, ["rev-parse", "HEAD"]))
    }
    const head = heads.at(-1)!
    git(store.root, ["update-ref", `refs/git-super/pins/${head}`, head])
    const component = await componentOf([...heads, store.tree], sidecarDir)
    let clock = 0
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      clock: () => clock,
      deadline: 35_000,
      stream(args, options) {
        // Charge actual graph work through the existing clock seam, without sleeps.
        clock += 10_000
        return defaultGitStream(args, options)
      },
    })
    expect(scan.status, scan.detail).toBe("pass")
    expect(scan.witnessCount).toBe(heads.length + 1)
    expect(scan.missing).toEqual([])
    expect(scan.witnesses).toHaveLength(1)
    const witness = scan.witnesses[0]!
    expect(witness.tip).toBe(head)
    expect(git(store.root, ["show-ref", "--verify", "--hash", witness.ref])).toBe(head)
    const graph = git(store.root, ["rev-list", "--objects", head])
      .split("\n")
      .map((line) => line.split(" ")[0])
      .sort()
      .join("\n")
    expect(witness.graphDigest).toBe(createHash("sha256").update(`${graph}\n`).digest("hex"))
  })

  // AC: graph reduction must retain unrelated commits and noncommit policy refs;
  // generic retention is the unchanged coverage control, including a missing OID.
  test("policy graph reduction preserves branched, blob and annotated-tag custody", async () => {
    const store = repoWithCommit("git-super-custody-policy-values-")
    const sidecarDir = tmp("git-super-custody-policy-values-sidecars-")
    git(store.root, ["update-ref", `refs/git-super/pins/${store.head}`, store.head])
    git(store.root, ["switch", "-q", "-c", "side"])
    writeFileSync(join(store.root, "a.txt"), "side\n")
    git(store.root, ["commit", "-q", "-a", "-m", "side"])
    const side = git(store.root, ["rev-parse", "HEAD"])
    git(store.root, ["update-ref", `refs/git-super/pins/${side}`, side])
    git(store.root, ["switch", "-q", "main"])
    writeFileSync(join(store.root, "a.txt"), "main\n")
    git(store.root, ["commit", "-q", "-a", "-m", "main"])
    const main = git(store.root, ["rev-parse", "HEAD"])
    const blobPath = join(sidecarDir, "pinned-blob")
    writeFileSync(blobPath, "only this blob pin keeps me\n")
    const blob = git(store.root, ["hash-object", "-w", blobPath])
    git(store.root, ["update-ref", `refs/git-super/pins/${blob}`, blob])
    git(store.root, ["tag", "-a", "annotated", "-m", "annotation", store.head])
    const tag = git(store.root, ["rev-parse", "refs/tags/annotated"])
    git(store.root, ["update-ref", `refs/git-super/pins/${tag}`, tag])
    const component = await componentOf([main, side, blob, tag, "f".repeat(40)], sidecarDir)
    const stores = [join(store.root, ".git", "objects")]
    const control = await scanCustody(store.root, [component], stores, [], { sidecarDir })
    const scan = await scanCustody(store.root, [component], stores, [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(control.status, control.detail).toBe("blocked")
    expect(scan.status, scan.detail).toBe("blocked")
    expect(scan.witnessCount).toBe(4)
    expect(scan.missing).toEqual(control.missing)
    expect(scan.missingCount).toBe(1)
    expect(scan.witnesses).toHaveLength(4)
    expect(scan.witnesses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ tip: main }),
        expect.objectContaining({ tip: side }),
        expect.objectContaining({ ref: `refs/git-super/pins/${blob}`, tip: blob }),
        expect.objectContaining({ ref: `refs/git-super/pins/${tag}`, tip: tag }),
      ]),
    )
  })

  // AC: an incomplete or foreign selected-Git answer is unknown, not a smaller
  // successful witness population. Existing rows exercise other Git commands.
  test.each(["", `${"f".repeat(40)}\n`])("an unproven independent-tip answer %j remains unknown", async (stdout) => {
    const store = repoWithCommit("git-super-custody-policy-unproven-")
    const sidecarDir = tmp("git-super-custody-policy-unproven-sidecars-")
    git(store.root, ["update-ref", `refs/git-super/pins/${store.head}`, store.head])
    writeFileSync(join(store.root, "a.txt"), "next\n")
    git(store.root, ["commit", "-q", "-a", "-m", "next"])
    const component = await componentOf([store.head], sidecarDir)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      run: (args, options) =>
        args.includes("merge-base") ? { code: 0, stdout, stderr: "" } : defaultGitRun(args, options),
    })
    expect(scan.status, scan.detail).toBe("unknown")
    expect(scan.detail).toContain("independent")
    expect(scan.witnessCount).toBe(0)
  })

  test("an exhausted shared proof deadline is unknown before witness queries", async () => {
    const store = repoWithCommit("git-super-custody-deadline-")
    const sidecarDir = tmp("git-super-custody-deadline-sidecars-")
    const component = await componentOf([store.head], sidecarDir)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      deadline: 0,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("shared proof deadline")
  })

  // #34920: the walk's timeout is clamped to the shared deadline, so a walk killed there ran out of shared time, not
  // its own 300 s bound. Two measurement runs ended this way and both reported "exceeded the 300000 ms bound".
  test.each([
    { killedBy: "the shared deadline", deadline: 50_000, reachableMs: 300_000, says: "shared proof deadline" },
    { killedBy: "its own walk bound", deadline: 900_000, reachableMs: 40_000, says: "exceeded the 40000 ms bound" },
    { killedBy: "nobody, past its bound", deadline: 900_000, reachableMs: 40_000, says: "exceeded the 40000 ms bound" },
  ])("a ref walk killed by $killedBy names that limit", async ({ killedBy, deadline, reachableMs, says }) => {
    const store = repoWithCommit("git-super-custody-walk-limit-")
    const sidecarDir = tmp("git-super-custody-walk-limit-sidecars-")
    const component = await componentOf([store.head], sidecarDir)
    let clock = 0
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      bounds: { ...DEFAULT_CUSTODY_BOUNDS, reachableMs },
      clock: () => clock,
      deadline,
      stream: fragmentWalks(function (args, options) {
        if (!(args.includes("rev-list") && args.includes("--objects"))) return defaultGitStream(args, options)
        // The child runs until its (clamped) timeout and is killed there.
        clock += options?.timeoutMs ?? 0
        if (killedBy.startsWith("nobody")) {
          clock += 1
          return defaultGitStream(args, options)
        }
        return {
          lines: (async function* () {})(),
          outcome: Promise.resolve({ code: 1, bytes: 0, lines: 0, stderr: "", timedOut: true, capped: false }),
        }
      }),
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain(says)
    if (says.startsWith("shared")) expect(scan.detail).not.toContain("300000 ms bound")
  })

  test.each([
    { read: "for-each-ref", cut: { failure: "output cap" }, says: "output cap" },
    { read: "cat-file", cut: { timedOut: true }, says: "ran into its time limit" },
  ])("a cut $read is unknown, never a verdict about the store", async ({ read, cut, says }) => {
    const store = repoWithCommit("git-super-custody-cut-read-")
    const sidecarDir = tmp("git-super-custody-cut-read-sidecars-")
    writeFileSync(join(store.root, "a.txt"), "only this tree pin keeps me\n")
    git(store.root, ["add", "a.txt"])
    const tree = git(store.root, ["write-tree"])
    git(store.root, ["update-ref", `refs/git-super/pins/${tree}`, tree])
    const component = await componentOf([tree], sidecarDir)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      run: (args, options) =>
        args.includes(read) ? { code: 1, stdout: "", stderr: "", ...cut } : defaultGitRun(args, options),
    })
    expect(scan.status, scan.detail).toBe("unknown")
    expect(scan.detail).toContain(says)
  })

  test("a shallow witness graph is unknown even when its refs and fsck pass", async () => {
    const store = repoWithCommit("git-super-custody-shallow-")
    const sidecarDir = tmp("git-super-custody-shallow-sidecars-")
    const component = await componentOf([store.head], sidecarDir)
    const shallow: GitRun = (args, options) =>
      args.includes("--is-shallow-repository")
        ? { code: 0, stdout: "true\n", stderr: "" }
        : defaultGitRun(args, options)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      run: shallow,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("is shallow")
  })

  test("an OID reachable only inside a ref's closure is found through the merge, not by tip equality", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.tree], sidecarDir, "owned")
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
    })
    expect(scan.status).toBe("pass")
    expect(scan.witnessCount).toBe(1)
    // The witness identity is the ref whose closure carries the tree, whose tip is NOT the tree.
    expect(scan.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: store.head })
  })

  test("two at-risk OIDs witnessed by one ref collapse to a single distinct identity", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head, store.tree], sidecarDir, "owned")
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
    })
    expect(scan.status).toBe("pass")
    expect(scan.witnessCount).toBe(2)
    expect(scan.witnesses).toHaveLength(1)
  })

  test("an at-risk OID no store reaches is blocked with component, OID, source and a sidecar", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const orphan = "b".repeat(40)
    const component = await componentOf([orphan], sidecarDir, "owned")
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
    })
    expect(scan.status).toBe("blocked")
    expect(scan.missing[0]).toMatchObject({ component: ".git", oid: orphan, source: "owned" })
    expect(scan.detail).toContain(orphan)
    expect(scan.missingSidecar).toBeDefined()
    expect(await sidecarText(scan, "missing")).toEqual([`${orphan}\t.git\towned`])
  })

  // 34787 (@cto 34787-component-retention-ruling correction 4): an owner discard must bind to the exact loss, so a
  // blocked gate 5 names it per component: the count by object type and the commit roots with their subjects. The
  // inline `missing` sample (first 100) alone cannot say which commits a discard would lose.
  test("a blocked scan names the loss: counts by type and the commit roots with subjects (34787)", async () => {
    const store = repoWithCommit("git-super-custody-loss-")
    git(store.root, ["switch", "-q", "--detach"])
    writeFileSync(join(store.root, "b.txt"), "beta\n")
    git(store.root, ["add", "b.txt"])
    git(store.root, ["commit", "-q", "-m", "local one"])
    const first = git(store.root, ["rev-parse", "HEAD"])
    writeFileSync(join(store.root, "b.txt"), "gamma\n")
    git(store.root, ["commit", "-q", "-am", "local two"])
    const second = git(store.root, ["rev-parse", "HEAD"])
    const blob = git(store.root, ["rev-parse", "HEAD:b.txt"])
    const sidecarDir = tmp("git-super-custody-loss-sidecars-")
    const component = await componentOf([first, second, blob], sidecarDir, "owned", {
      [first]: "commit",
      [second]: "commit",
    })
    // Only refs/heads/main is durable; the detached line is reachable from HEAD alone, which never witnesses.
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
    })
    expect(scan.status, scan.detail).toBe("blocked")
    expect(scan.missingCount).toBe(3)
    expect(scan.loss).toEqual([
      { component: ".git", count: 3, types: { blob: 1, commit: 2 }, roots: [{ oid: second, subject: "local two" }] },
    ])
  })

  test("a witness store borrowing into the removal set is unknown, never a witness", async () => {
    const removal = tmp("git-super-custody-removal-")
    const held = join(removal, "store", "objects")
    mkdirSync(join(held, "pack"), { recursive: true })
    const borrower = repoWithCommit("git-super-custody-borrower-")
    mkdirSync(join(borrower.root, ".git", "objects", "info"), { recursive: true })
    writeFileSync(join(borrower.root, ".git", "objects", "info", "alternates"), `${held}\n`)
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([borrower.head], sidecarDir, "owned")
    const scan = await scanCustody(borrower.root, [component], [join(borrower.root, ".git", "objects")], [removal], {
      sidecarDir,
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("removal set")
  })

  test("a corrupt witness store is excluded by name and its only object stays unproven", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    // 34127 (@cto 84ff4789): the store health read is the unique-object walk, so the broken store is a walk that fails.
    const broken: GitStreamFactory = (args, options) =>
      args.includes("--missing=print")
        ? {
            lines: (async function* () {})(),
            outcome: Promise.resolve({
              code: 1,
              bytes: 0,
              lines: 0,
              stderr: "missing blob",
              timedOut: false,
              capped: false,
            }),
          }
        : defaultGitStream(args, options)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      stream: broken,
    })
    expect(scan.status).toBe("blocked")
    expect(scan.detail).toContain("rev-list --objects --missing=print")
    expect(scan.detail).toContain("unreadable witness store(s) excluded")
  })

  // 37792 (@cto 2026-11-22 f66720e5): excluding a corrupt candidate may only keep more entries, never free one wrongly.
  // The healthy store still covers the head positively, so the entry passes and the receipt names the store it dropped
  // - the anc9 bug read all five entries unknown because one scratch probe store's refs were unreadable.
  test("a corrupt witness store is excluded and a healthy store still proves custody", async () => {
    const store = repoWithCommit("git-super-custody-corrupt-")
    const sidecarDir = tmp("git-super-custody-corrupt-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    const clone = tmp("git-super-custody-corrupt-clone-")
    git(clone, ["clone", "-q", "--no-hardlinks", store.root, "work"])
    const cloneGitDir = join(clone, "work", ".git")
    const flag = "--git-dir=" + cloneGitDir
    const broken: GitStreamFactory = (args, options) =>
      args.includes("--missing=print") && args.some((arg) => arg.includes(flag))
        ? {
            lines: (async function* () {})(),
            outcome: Promise.resolve({
              code: 1,
              bytes: 0,
              lines: 0,
              stderr: "fatal: not a git repository",
              timedOut: false,
              capped: false,
            }),
          }
        : defaultGitStream(args, options)
    const scan = await scanCustody(
      store.root,
      [component],
      [join(store.root, ".git", "objects"), join(cloneGitDir, "objects")],
      [],
      { sidecarDir, stream: broken, witnessWalk: "every-store" },
    )
    expect(scan.status, scan.detail).toBe("pass")
    expect(scan.detail).toContain("unreadable witness store(s) excluded")
    expect(scan.detail).toContain(cloneGitDir)
  })

  // #35062: the 05:12 dry run rebuilt a failing shared index once per member (~3.5 min each) for one fsck refusal.
  // 37792 (@cto 2026-11-22 f66720e5): the corrupt stores are excluded inside the one build, so the index succeeds and
  // the next member reads the same exclusion without a second fsck. Each member's own at-risk OID stays per-entry.
  test("a shared witness index built once names the same corrupt stores to the next member without re-fscking", async () => {
    const fixture = custodyCase("shared history")
    let fsck = 0
    const broken: GitStreamFactory = (args, options) => {
      if (!args.includes("--missing=print")) return defaultGitStream(args, options)
      fsck += 1
      return {
        lines: (async function* () {})(),
        outcome: Promise.resolve({
          code: 1,
          bytes: 0,
          lines: 0,
          stderr: "missing blob",
          timedOut: false,
          capped: false,
        }),
      }
    }
    const indexScope = new CustodyIndexScope(tmp("git-super-custody-failed-build-"))
    const scans: CustodyScan[] = []
    const fscksAfter: number[] = []
    for (const oid of fixture.atRisk.slice(0, 2)) {
      const sidecarDir = tmp("git-super-custody-failed-build-member-")
      scans.push(
        await scanCustody(fixture.root, [await componentOf([oid], sidecarDir)], fixture.stores, [], {
          sidecarDir,
          stream: broken,
          indexScope,
        }),
      )
      fscksAfter.push(fsck)
    }
    expect(scans.map((scan) => scan.status)).toEqual(["blocked", "blocked"])
    const excluded = (detail: string): string => detail.slice(detail.indexOf("2 unreadable witness store(s)"))
    expect(excluded(scans[1]!.detail)).toBe(excluded(scans[0]!.detail))
    expect(scans[0]!.detail).toContain("rev-list --objects --missing=print")
    expect(fscksAfter[0]).toBeGreaterThan(0)
    expect(fscksAfter[1]).toBe(fscksAfter[0])
    // A fresh scope (the held window, a later run) builds again and sees the recovery (@cto 0606 §2).
    const recoveredDir = tmp("git-super-custody-failed-build-recovered-")
    const recovered = await scanCustody(
      fixture.root,
      [await componentOf([fixture.atRisk[0]!], recoveredDir)],
      fixture.stores,
      [],
      { sidecarDir: recoveredDir, indexScope: new CustodyIndexScope(tmp("git-super-custody-failed-build-fresh-")) },
    )
    expect(recovered.status, recovered.detail).toBe("pass")
  })

  // 37792 (@cto 2026-11-22 9573ed64): a shared index build the SHARED deadline cut is a scheduling result, not a
  // verdict about the stores. The member it cut stays unknown; the next member, which has its own remaining time, must
  // build again and prove. Only a genuine store failure stays memoized (the #35062 test above).
  test("a shared witness index cut by the shared deadline is rebuilt by the next member", async () => {
    const fixture = custodyCase("deadline-cut index")
    let now = 1_000
    const clock = (): number => now
    let opened = 0
    const cutStream: GitStreamFactory = () => {
      opened += 1
      return {
        lines: (async function* () {})(),
        outcome: Promise.resolve({ code: 0, bytes: 0, lines: 0, stderr: "", timedOut: true, capped: false }),
      }
    }
    const indexScope = new CustodyIndexScope(tmp("git-super-custody-deadline-index-"))
    const cutDir = tmp("git-super-custody-deadline-cut-")
    const first = await scanCustody(
      fixture.root,
      [await componentOf([fixture.atRisk[0]!], cutDir)],
      fixture.stores,
      [],
      { sidecarDir: cutDir, stream: cutStream, clock, deadline: now + 1_000, indexScope },
    )
    expect(first.status).toBe("unknown")
    expect(first.detail).toContain("shared proof deadline is exhausted")
    expect(opened).toBeGreaterThan(0)
    // The next member spends its own budget with the real readers: the released key builds again and proves.
    now += 2_000
    const provedDir = tmp("git-super-custody-deadline-proved-")
    const second = await scanCustody(
      fixture.root,
      [await componentOf([fixture.atRisk[0]!], provedDir)],
      fixture.stores,
      [],
      { sidecarDir: provedDir, clock, deadline: now + 600_000, indexScope },
    )
    expect(second.status, second.detail).toBe("pass")
  })

  // 37792 (@cto 2026-11-22 9573ed64): the store-health map is the other cache boundary. An fsck the shared deadline cut
  // says when the budget ran out, so it is published nowhere; the next member fsck's again rather than inheriting it.
  test("an fsck cut by the shared deadline is never published as a store verdict", async () => {
    const fixture = custodyCase("deadline-cut fsck")
    const stores = [...fixture.stores]
    let now = 1_000
    const clock = (): number => now
    let fscks = 0
    let cutting = true
    const cutStream: GitStreamFactory = (args, options) => {
      if (!args.includes("--missing=print")) return defaultGitStream(args, options)
      fscks += 1
      return cutting
        ? {
            lines: (async function* () {})(),
            outcome: Promise.resolve({ code: 0, bytes: 0, lines: 0, stderr: "", timedOut: true, capped: false }),
          }
        : defaultGitStream(args, options)
    }
    const indexScope = new CustodyIndexScope(tmp("git-super-custody-fsck-deadline-index-"))
    const runScope = new CustodyRunScope(tmp("git-super-custody-fsck-deadline-fragments-"))
    const cutDir = tmp("git-super-custody-fsck-deadline-cut-")
    const first = await scanCustody(fixture.root, [await componentOf([fixture.atRisk[0]!], cutDir)], stores, [], {
      sidecarDir: cutDir,
      stream: cutStream,
      clock,
      deadline: now + 1_000,
      indexScope,
      runScope,
    })
    expect(first.status).toBe("unknown")
    expect(first.detail).toContain("shared proof deadline is exhausted")
    expect(fscks).toBeGreaterThan(0)
    // Nothing about a store reached the shared map: the cut said when the budget ran out, not what the store is.
    expect(runScope.fscks.size).toBe(0)
    cutting = false
    now += 2_000
    const provedDir = tmp("git-super-custody-fsck-deadline-proved-")
    const second = await scanCustody(fixture.root, [await componentOf([fixture.atRisk[0]!], provedDir)], stores, [], {
      sidecarDir: provedDir,
      stream: cutStream,
      clock,
      deadline: now + 600_000,
      indexScope,
      runScope,
    })
    expect(second.status, second.detail).toBe("pass")
    expect(runScope.fscks.size).toBeGreaterThan(0)
  })

  test("two witness stores in flight give the same ordered custody as one", async () => {
    const fixture = custodyCase("witness order")
    const brokenStore = fixture.stores[1]
    expect(brokenStore).toBeDefined()
    const brokenFlag = "--git-dir=" + dirname(brokenStore as string)
    const broken: GitStreamFactory = (args, options) =>
      args.includes("--missing=print") && args.some((arg) => arg.includes(brokenFlag))
        ? {
            lines: (async function* () {})(),
            outcome: Promise.resolve({
              code: 1,
              bytes: 0,
              lines: 0,
              stderr: "missing blob",
              timedOut: false,
              capped: false,
            }),
          }
        : defaultGitStream(args, options)
    const scanAt = async (ahead: string): Promise<CustodyScan> => {
      const sidecarDir = tmp("git-super-witness-order-member-")
      const oid = fixture.atRisk[0]
      expect(oid).toBeDefined()
      process.env.GIT_SUPER_WITNESS_READ_AHEAD = ahead
      try {
        return await scanCustody(fixture.root, [await componentOf([oid as string], sidecarDir)], fixture.stores, [], {
          sidecarDir,
          witnessWalk: "every-store",
          stream: broken,
          indexScope: new CustodyIndexScope(tmp("git-super-witness-order-index-")),
        })
      } finally {
        delete process.env.GIT_SUPER_WITNESS_READ_AHEAD
      }
    }
    const serial = await scanAt("1")
    const parallel = await scanAt("2")
    expect(parallel.status, parallel.detail).toBe(serial.status)
    expect(parallel.witnesses).toEqual(serial.witnesses)
    expect(parallel.detail).toBe(serial.detail)
    expect(parallel.detail).toContain("unreadable witness store(s) excluded")
  })

  // AC #35062 (@cto 35062-empty-witness-go-0606 §1): a witness store whose complete, validated ref listing admits no
  // durable root can witness nothing, so it is named and its fsck is not run. The 05:12 dry run kept every at-risk
  // entry unknown because one empty scratch bare repo's fsck printed "No default references" on a successful exit.
  test.each(["a valid survivor witnesses", "only stores without durable refs"])(
    "a witness store with no admitted durable refs is named, never fscked, never a witness: %s",
    async (kind) => {
      const survivor = repoWithCommit("git-super-custody-nonwitness-survivor-")
      const empty = realpathSync(tmp("git-super-custody-nonwitness-empty-"))
      git(empty, ["init", "-q", "--bare"])
      const fsckIn: string[] = []
      const counting = healthReads(fsckIn)
      const stores = [
        join(empty, "objects"),
        ...(kind === "a valid survivor witnesses" ? [join(survivor.root, ".git", "objects")] : []),
      ]
      const sidecarDir = tmp("git-super-custody-nonwitness-sidecars-")
      const component = await componentOf([survivor.head], sidecarDir, "owned", { [survivor.head]: "commit" })
      const scan = await scanCustody(survivor.root, [component], stores, [], {
        sidecarDir,
        run: counting.run,
        stream: counting.stream,
      })
      expect(scan.detail).toContain(`1 witness store(s) with no admitted durable refs; fsck not run: ${empty}`)
      expect(fsckIn).not.toContain(empty)
      expect(scan.witnesses.map((witness) => witness.store)).not.toContain(join(empty, "objects"))
      if (kind === "a valid survivor witnesses") {
        expect(scan.status, scan.detail).toBe("pass")
        expect(fsckIn).toEqual([realpathSync(join(survivor.root, ".git"))])
      } else {
        // Zero candidates never pass a nonempty risk set.
        expect(scan.status, scan.detail).toBe("blocked")
        expect(scan.missing.map((target) => target.oid)).toEqual([survivor.head])
      }
    },
  )

  // review2 REVISE on r4: a noncommit durable root is still an admitted root, so a store whose only ref tags a tree or
  // blob is fscked and witnesses; judging emptiness by commit roots alone would skip it.
  test.each(["tree", "blob"])(
    "a store whose only durable ref tags a %s is fscked and witnesses, never named a non-witness",
    async (kind) => {
      const holder = realpathSync(tmp("git-super-custody-noncommit-only-"))
      git(holder, ["init", "-q", "-b", "main"])
      writeFileSync(join(holder, "payload.txt"), "noncommit root\n")
      const blob = git(holder, ["hash-object", "-w", "payload.txt"])
      git(holder, ["add", "payload.txt"])
      const root = kind === "blob" ? blob : git(holder, ["write-tree"])
      git(holder, ["tag", `only-${kind}`, root])
      expect(git(holder, ["for-each-ref", "--format=%(refname) %(objecttype)"])).toBe(`refs/tags/only-${kind} ${kind}`)
      const fsckIn: string[] = []
      const counting = healthReads(fsckIn)
      const sidecarDir = tmp("git-super-custody-noncommit-only-sidecars-")
      const component = await componentOf([root], sidecarDir, "owned", { [root]: kind })
      const scan = await scanCustody(holder, [component], [join(holder, ".git", "objects")], [], {
        sidecarDir,
        run: counting.run,
        stream: counting.stream,
      })
      expect(scan.status, scan.detail).toBe("pass")
      expect(scan.witnesses).toEqual([expect.objectContaining({ ref: `refs/tags/only-${kind}`, tip: root })])
      expect(fsckIn).toEqual([join(holder, ".git")])
      expect(scan.detail).not.toContain("no admitted durable refs")
    },
  )

  test("under the publish policy a store with no local refs but a published target tip is still fscked", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-nonwitness-published-")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, "main"])
    git(primary, ["checkout", "-q", "--detach"])
    git(primary, ["update-ref", "-d", "refs/heads/main"])
    expect(git(primary, ["for-each-ref", "refs/heads", "refs/tags"])).toBe("")
    const fsckIn: string[] = []
    const counting = healthReads(fsckIn)
    const sidecarDir = tmp("git-super-custody-nonwitness-published-sidecars-")
    const component = { ...(await componentOf([landed], sidecarDir, "reflog logs/HEAD")), gitDir: join(work, ".git") }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      run: counting.run,
      stream: counting.stream,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status, scan.detail).toBe("pass")
    expect(scan.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: landed })
    expect(fsckIn).toEqual([realpathSync(join(primary, ".git"))])
    expect(scan.detail).not.toContain("no admitted durable refs")
  })

  test("a witness store whose recorded core.worktree is gone is read detached and still witnesses (#34920)", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    // A retained module store: its checkout was removed, but its config still names it (live: vendor/brain8).
    const clone = tmp("git-super-custody-module-")
    git(clone, ["clone", "-q", "--no-hardlinks", store.root, "work"])
    const gitDir = join(clone, "work", ".git")
    git(clone, ["--git-dir", gitDir, "config", "core.worktree", "../../gone-checkout"])
    const scan = await scanCustody(store.root, [component], [join(gitDir, "objects")], [], { sidecarDir })
    expect(scan.detail).not.toContain("cannot chdir")
    expect(scan.status).toBe("pass")
    expect(scan.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: store.head })
    // Detached is a command context only: the recorded worktree stays as evidence.
    expect(git(clone, ["config", "--file", join(gitDir, "config"), "core.worktree"])).toBe("../../gone-checkout")
  })

  test("a detached witness store missing an object is excluded, never custody (#34920)", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    const clone = tmp("git-super-custody-module-")
    git(clone, ["clone", "-q", "--no-hardlinks", store.root, "work"])
    const gitDir = join(clone, "work", ".git")
    const blob = git(clone, ["--git-dir", gitDir, "rev-parse", "HEAD:a.txt"])
    git(clone, ["--git-dir", gitDir, "config", "core.worktree", "../../gone-checkout"])
    rmSync(join(gitDir, "objects", blob.slice(0, 2), blob.slice(2)), { force: true })
    const scan = await scanCustody(store.root, [component], [join(gitDir, "objects")], [], { sidecarDir })
    expect(scan.status).toBe("blocked")
    // 34127 (@cto 84ff4789): a blob the origin copy also reaches is the origin proof's business, so the presence walk
    // stays quiet and the fragment walk is what names the store unreadable. Either way it is excluded, never custody.
    expect(scan.detail).toContain("unreadable witness store(s) excluded")
    expect(scan.detail).toContain("missing blob")
    expect(scan.detail).not.toContain("cannot chdir")
  })

  /**
   * 34127 (@cto 84ff4789): the store health read is the pointed unique-object walk, never a whole-store
   * `fsck --connectivity-only` — that spent 840 s of one entry's 960 s budget on the live estate's 213k-object store.
   * What needs a second copy is only what origin does not publish, so the walk negates every fetched copy and emits the
   * unique closure alone. This fixture is a full mirror plus ONE local-only commit: its walk may emit that commit's
   * handful of objects and nothing else.
   */
  async function presenceFixture(prefix: string): Promise<{
    primary: string
    gitDir: string
    unique: string
    remoteHead: string
  }> {
    const { remote, work, primary } = publishedStores(prefix)
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    git(work, ["push", "-q", remote, "main"])
    git(primary, ["pull", "-q", "--ff-only", "origin", "main"])
    const remoteHead = git(primary, ["rev-parse", "refs/remotes/origin/main"])
    writeFileSync(join(primary, "local.txt"), "only here\n")
    git(primary, ["add", "local.txt"])
    git(primary, ["commit", "-q", "-m", "unpublished"])
    const unique = git(primary, ["rev-parse", "HEAD"])
    return { primary, gitDir: join(primary, ".git"), unique, remoteHead }
  }

  test("a witness store proves through its unique-object walk, never a whole-store fsck", async () => {
    const fixture = await presenceFixture("git-super-custody-presence-")
    const sidecarDir = tmp("git-super-custody-presence-sidecars-")
    const component = await componentOf([fixture.unique], sidecarDir, "owned", { [fixture.unique]: "commit" })
    let input = ""
    let emitted = 0
    const stream: GitStreamFactory = (args, options) => {
      if (!args.includes("--missing=print")) return defaultGitStream(args, options)
      input = typeof options?.stdin === "string" ? options.stdin : ""
      const inner = defaultGitStream(args, options)
      return {
        lines: (async function* () {
          for await (const line of inner.lines) {
            emitted += 1
            yield line
          }
        })(),
        outcome: inner.outcome,
      }
    }
    const scan = await scanCustody(fixture.primary, [component], [join(fixture.gitDir, "objects")], [], {
      sidecarDir,
      stream,
    })
    expect(scan.status, scan.detail).toBe("pass")
    // Origin's own ref is negated, the local durable tip is a root, and the walk stops at the unique closure.
    expect(input).toContain(`^${fixture.remoteHead}`)
    expect(input).toContain(fixture.unique)
    expect(emitted).toBeGreaterThan(0)
    expect(emitted).toBeLessThan(20)
  })

  test("a witness store missing one of its own unique blobs is named and stays unproven", async () => {
    const fixture = await presenceFixture("git-super-custody-presence-missing-")
    const blob = git(fixture.primary, ["rev-parse", "HEAD:local.txt"])
    rmSync(join(fixture.gitDir, "objects", blob.slice(0, 2), blob.slice(2)), { force: true })
    const sidecarDir = tmp("git-super-custody-presence-missing-sidecars-")
    const component = await componentOf([fixture.unique], sidecarDir, "owned", { [fixture.unique]: "commit" })
    const scan = await scanCustody(fixture.primary, [component], [join(fixture.gitDir, "objects")], [], { sidecarDir })
    expect(scan.status, scan.detail).toBe("blocked")
    expect(scan.detail).toContain("unreadable witness store(s) excluded")
    expect(scan.detail).toContain("is missing")
    expect(scan.detail).toContain(realpathSync(fixture.gitDir))
    expect(scan.missing.map((target) => target.oid)).toContain(fixture.unique)
  })

  test("a failed core.worktree probe is unknown, never read as absence (#34920)", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    const broken: GitRun = (args, options) =>
      args.includes("core.worktree") ? { code: 3, stdout: "", stderr: "bad config" } : defaultGitRun(args, options)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      run: broken,
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("config --get core.worktree failed")
  })

  test("a store that is not a Git object directory is unknown", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    const notAStore = tmp("git-super-custody-not-a-store-")
    const scan = await scanCustody(store.root, [component], [notAStore], [], { sidecarDir })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("not a Git object directory")
  })

  // AC #35062 (@cto 35062-vanished-witness-go-0445): a witness store removed after the estate scan (a worktree another
  // seat removed) is gone by ENOENT when custody resolves it. It is dropped from witness selection and named; it never
  // proves custody alone. Before this, every at-risk entry in the batch went unknown on that one ENOENT (04:31 run).
  test.each(["another witness survives", "the only witness is gone"])(
    "a witness store gone since the estate scan is named and never a witness: %s",
    async (kind) => {
      const lender = repoWithCommit("git-super-custody-vanish-lender-")
      const survivor = tmp("git-super-custody-vanish-survivor-")
      if (kind === "another witness survives") git(survivor, ["clone", "-q", "--no-local", lender.root, "copy"])
      else {
        git(survivor, ["init", "-q", "-b", "main", "copy"])
        writeFileSync(join(survivor, "copy", "b.txt"), "unrelated\n")
        git(join(survivor, "copy"), ["add", "b.txt"])
        git(join(survivor, "copy"), ["commit", "-q", "-m", "unrelated"])
      }
      const survivorStore = realpathSync(join(survivor, "copy", ".git", "objects"))
      const goneStore = join(lender.root, ".git", "objects")
      rmSync(lender.root, { recursive: true, force: true })
      const sidecarDir = tmp("git-super-custody-vanish-sidecars-")
      const component = await componentOf([lender.head], sidecarDir, "owned", { [lender.head]: "commit" })
      const scan = await scanCustody(join(survivor, "copy"), [component], [goneStore, survivorStore], [], {
        sidecarDir,
      })
      expect(scan.detail).toContain(
        `1 witness store(s) gone since the estate scan, not used as witnesses: ${goneStore}`,
      )
      expect(scan.witnesses.map((witness) => witness.store)).not.toContain(goneStore)
      if (kind === "another witness survives") {
        expect(scan.status, scan.detail).toBe("pass")
        expect(scan.witnesses).toEqual([
          expect.objectContaining({ store: survivorStore, ref: "refs/heads/main", tip: lender.head }),
        ])
      } else {
        expect(scan.status, scan.detail).toBe("blocked")
        expect(scan.missing).toEqual([expect.objectContaining({ oid: lender.head })])
      }
    },
  )

  // 34127 (@dev/11 kick 2026-11-23): on the live estate the race lands one step later than ENOENT — the path resolved,
  // then the worktree went away before the selection could check it, and every entry went unknown on "is not a Git
  // object directory". A store that is GONE there is the same moving estate as the ENOENT case and is dropped and
  // named; a store that is still present and is not an object directory stays the hard unknown it always was.
  test("a witness store gone after it resolved is dropped and named, never a hard unknown", async () => {
    const lender = repoWithCommit("git-super-custody-vanish-after-resolve-")
    const survivor = tmp("git-super-custody-vanish-after-resolve-survivor-")
    git(survivor, ["clone", "-q", "--no-local", lender.root, "copy"])
    const survivorStore = realpathSync(join(survivor, "copy", ".git", "objects"))
    const ghostStore = join(tmp("git-super-custody-vanish-after-resolve-ghost-"), "modules", "ag", "objects")
    mkdirSync(ghostStore, { recursive: true })
    const sidecarDir = tmp("git-super-custody-vanish-after-resolve-sidecars-")
    const component = await componentOf([lender.head], sidecarDir, "owned", { [lender.head]: "commit" })
    const realExists = vi.mocked(existsSync).getMockImplementation()!
    vi.mocked(existsSync).mockImplementation((path) =>
      String(path) === ghostStore ? false : realExists(path as Parameters<typeof existsSync>[0]),
    )
    try {
      const scan = await scanCustody(join(survivor, "copy"), [component], [ghostStore, survivorStore], [], {
        sidecarDir,
      })
      expect(scan.status, scan.detail).toBe("pass")
      expect(scan.detail).toContain(ghostStore)
      expect(scan.witnesses.map((witness) => witness.store)).not.toContain(ghostStore)
    } finally {
      vi.mocked(existsSync).mockImplementation(realExists)
    }
  })

  test("a witness store gone before the next member is never reused from the shared index", async () => {
    const lender = repoWithCommit("git-super-custody-vanish-shared-")
    const survivor = tmp("git-super-custody-vanish-shared-survivor-")
    git(survivor, ["clone", "-q", "--no-local", lender.root, "copy"])
    const survivorStore = realpathSync(join(survivor, "copy", ".git", "objects"))
    const lenderStore = realpathSync(join(lender.root, ".git", "objects"))
    // Only the lender holds the second commit, so before it goes the lender is the sole witness for it.
    writeFileSync(join(lender.root, "c.txt"), "only here\n")
    git(lender.root, ["add", "c.txt"])
    git(lender.root, ["commit", "-q", "-m", "only here"])
    const onlyLender = git(lender.root, ["rev-parse", "HEAD"])
    const indexScope = new CustodyIndexScope(tmp("git-super-custody-vanish-shared-index-"))
    const stores = [lenderStore, survivorStore]
    const firstDir = tmp("git-super-custody-vanish-shared-first-")
    const first = await scanCustody(join(survivor, "copy"), [await componentOf([onlyLender], firstDir)], stores, [], {
      sidecarDir: firstDir,
      indexScope,
    })
    expect(first.status, first.detail).toBe("pass")
    expect(first.witnesses).toEqual([expect.objectContaining({ store: lenderStore })])
    rmSync(lender.root, { recursive: true, force: true })
    const secondDir = tmp("git-super-custody-vanish-shared-second-")
    const second = await scanCustody(
      join(survivor, "copy"),
      [await componentOf([onlyLender, lender.head], secondDir)],
      stores,
      [],
      {
        sidecarDir: secondDir,
        indexScope,
      },
    )
    // The surviving set changed, so the index is rebuilt from it: the gone lender's witness does not carry over.
    expect(second.status, second.detail).toBe("blocked")
    expect(second.missing.map((target) => target.oid)).toEqual([onlyLender])
    expect(second.witnesses.map((witness) => witness.store)).toEqual([survivorStore])
    expect(second.detail).toContain(`not used as witnesses: ${lenderStore}`)
  })

  test("a witness store that cannot be resolved for any reason but absence stays unknown", async () => {
    const store = repoWithCommit("git-super-custody-vanish-eacces-")
    const sidecarDir = tmp("git-super-custody-vanish-eacces-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    const fence = tmp("git-super-custody-vanish-fence-")
    git(fence, ["init", "-q", "-b", "main", "inner"])
    const fenced = join(fence, "inner", ".git", "objects")
    chmodSync(fence, 0o000)
    try {
      const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects"), fenced], [], {
        sidecarDir,
      })
      expect(scan.status).toBe("unknown")
      expect(scan.detail).toMatch(/EACCES/u)
      expect(scan.detail).not.toContain("gone since the estate scan")
    } finally {
      chmodSync(fence, 0o700)
    }
  })

  test("the unique-object walk gets the custody bound as a hard child deadline, so a hung git is unknown, not a block", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    let bound: number | undefined
    const hanging: GitStreamFactory = (args, options) => {
      if (!args.includes("--missing=print")) return defaultGitStream(args, options)
      bound = options?.timeoutMs
      // The child runs until its bound and is killed there: a proof limit, never corruption of the store.
      return {
        lines: (async function* () {})(),
        outcome: Promise.resolve({ code: 1, bytes: 0, lines: 0, stderr: "", timedOut: true, capped: false }),
      }
    }
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      stream: hanging,
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("unique-object walk")
    expect(scan.detail).toContain("300000 ms")
    expect(bound).toBe(300_000)
  })

  test("a witness for-each-ref that exits 0 with stderr is unknown, never custody", async () => {
    const store = repoWithCommit("git-super-custody-")
    const sidecarDir = tmp("git-super-custody-sidecars-")
    const component = await componentOf([store.head], sidecarDir, "owned")
    const warned: GitRun = (args, options) =>
      args.includes("for-each-ref")
        ? {
            code: 0,
            stdout: `refs/heads/main\t${store.head}\n`,
            stderr: "error: unable to normalize alternate object path: /gone",
          }
        : defaultGitRun(args, options)
    const scan = await scanCustody(store.root, [component], [join(store.root, ".git", "objects")], [], {
      sidecarDir,
      run: warned,
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("stderr")
  })

  // What a component's remote publishes now decides durability, never this store's own copy of it.
  // The existing policy fixtures never configure a remote, so a stale local branch was untested.
  test("a branch published after the witness store's last fetch still witnesses the at-risk commit", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-published-")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, "main"])
    expect(git(primary, ["rev-parse", "HEAD"])).not.toBe(landed)
    const sidecarDir = tmp("git-super-custody-published-sidecars-")
    const component = {
      ...(await componentOf([landed], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("pass")
    expect(scan.witnessCount).toBe(1)
    expect(scan.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: landed })
  })

  // 37792 (@cto turn38-retention-remote): the reader used to list eligible refs BEFORE refreshing the pin namespace, so
  // a pin published since the last fetch was invisible to that read and the same data passed only on a second pass.
  // This pins the order: populate the pins, then enumerate.
  test("a pin published after the witness store's last fetch witnesses its commit on the first read", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-pin-first-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "pin-only.txt"), "pin only\n")
    git(work, ["add", "pin-only.txt"])
    git(work, ["commit", "-q", "-m", "pin only"])
    const pinned = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, `${pinned}:refs/git-super/pins/${pinned}`])
    expect(git(primary, ["for-each-ref", "--format=%(refname)", "refs/git-super/pins"])).toBe("")
    const sidecarDir = tmp("git-super-custody-pin-first-sidecars-")
    const component = {
      ...(await componentOf([pinned], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("pass")
    expect(scan.witnessCount).toBe(1)
    expect(scan.witnesses[0]).toMatchObject({ ref: `refs/git-super/pins/${pinned}`, tip: pinned })
  })

  // 37792 (@cto turn38-retention-remote): two proofs in one pass share one advertisement per admitted store; the held
  // pass starts a fresh scope, so it re-reads instead of trusting the preliminary observation.
  test("one pass reads each store's advertisement once, and a fresh pass reads it again", async () => {
    const { work, primary } = publishedStores("git-super-custody-advertise-")
    const sidecarDir = tmp("git-super-custody-advertise-sidecars-")
    const landed = git(work, ["rev-parse", "HEAD"])
    const component = {
      ...(await componentOf([landed], sidecarDir)),
      gitDir: join(work, ".git"),
    }
    let advertisements = 0
    const counting: GitRun = (args, options) => {
      if (args.includes("ls-remote") && args.includes("refs/git-super/pins/*")) advertisements += 1
      return defaultGitRun(args, options)
    }
    const scope = new CustodyRunScope()
    const proof = () =>
      scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
        sidecarDir,
        run: counting,
        witnessPolicy: { targetBranch: "main" },
        runScope: scope,
      })
    const first = await proof()
    const second = await proof()
    expect([first.status, second.status]).toEqual(["pass", "pass"])
    expect(advertisements).toBe(1)
    const held = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      run: counting,
      witnessPolicy: { targetBranch: "main" },
      runScope: new CustodyRunScope(),
    })
    expect(held.status).toBe("pass")
    expect(advertisements).toBe(2)
  })

  // #42533: every entry of a pass asked realpath and isObjectDir of every estate store again (~284k per entry on hab1,
  // 91 s of CPU each). They are facts of the store, so the pass computes them once; a fresh pass computes them again.
  test("one pass resolves each candidate store path once, and a fresh pass resolves it again", async () => {
    const { work, primary } = publishedStores("git-super-custody-paths-")
    const sidecarDir = tmp("git-super-custody-paths-sidecars-")
    const landed = git(work, ["rev-parse", "HEAD"])
    const component = { ...(await componentOf([landed], sidecarDir)), gitDir: join(work, ".git") }
    const scope = new CustodyRunScope()
    const proof = (runScope: CustodyRunScope) =>
      scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
        sidecarDir,
        witnessPolicy: { targetBranch: "main" },
        runScope,
      })
    const first = await proof(scope)
    const second = await proof(scope)
    expect([first.status, second.status]).toEqual(["pass", "pass"])
    expect(scope.storePathUse).toEqual({ computed: 1, reused: 1 })
    const held = new CustodyRunScope()
    expect((await proof(held)).status).toBe("pass")
    expect(held.storePathUse).toEqual({ computed: 1, reused: 0 })
  })

  test("a remote that cannot be read is unknown and names the remote, never a fallback to local refs", async () => {
    const { work, primary } = publishedStores("git-super-custody-unreachable-")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    const gone = join(tmp("git-super-custody-gone-"), "absent.git")
    git(primary, ["remote", "set-url", "origin", gone])
    // 38234 (@cto b0d99f29): both sides must name the SAME unreadable repository, or a fail-closed partition simply
    // skips the store as foreign instead of reading it and naming the failure.
    git(work, ["remote", "set-url", "origin", gone])
    const sidecarDir = tmp("git-super-custody-unreachable-sidecars-")
    const component = {
      ...(await componentOf([landed], sidecarDir)),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain(gone)
    expect(scan.witnessCount).toBe(0)
  })

  // A rebase rewrites the commit, so the published main never names the refused OID. The stable
  // patch-id is the only witness that commit ever gets; an unlanded patch must never earn it.
  test("a rebased-away at-risk commit passes by patch-id and records its landed twin", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-rebase-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "side work"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    // Main moves on, so the cherry-pick keeps the patch but changes the parent: a real rebase.
    writeFileSync(join(work, "a.txt"), "alpha\nmore\n")
    git(work, ["add", "a.txt"])
    git(work, ["commit", "-q", "-m", "main moves"])
    git(work, ["cherry-pick", refused])
    const landed = git(work, ["rev-parse", "HEAD"])
    expect(landed).not.toBe(refused)
    git(work, ["push", "-q", remote, "main"])
    const sidecarDir = tmp("git-super-custody-rebase-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("pass")
    expect(scan.rebased).toEqual([
      { component: ".git", oid: refused, landedOid: landed, ref: "refs/heads/main", tip: landed },
    ])
    expect(await sidecarText(scan, "missing")).toEqual([])
  })

  // 37455-A (@cto 29f8631c): reachability first. Every head the environment holds — the component gitlink's checkout
  // HEAD and its local branch tips — being an ancestor of the published branch is exact custody for what the
  // environment names, and it costs no byte stream. The 2026-11-21 estate refused five landed trees because the patch
  // search below ran on leftover commits: 547 to 1,326 candidates on published main against the 500 bound.
  test("37455-A: an ancestor head proves custody with no patch read, even beside a leftover commit", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-ancestor-")
    const published = git(work, ["rev-parse", "HEAD"])
    // A commit the environment still carries and the published branch does not: the 37514 leftover shape.
    git(work, ["switch", "-q", "-c", "leftover"])
    writeFileSync(join(work, "leftover.txt"), "debris\n")
    git(work, ["add", "leftover.txt"])
    git(work, ["commit", "-q", "-m", "leftover landing projection"])
    const leftover = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    expect(git(work, ["rev-parse", "HEAD"])).toBe(published)
    const sidecarDir = tmp("git-super-custody-ancestor-sidecars-")
    const component = {
      ...(await componentOf([leftover], sidecarDir, "owned", { [leftover]: "commit" })),
      gitDir: join(work, ".git"),
    }
    const seen: string[][] = []
    const recorded: GitRun = (args, options) => {
      seen.push([...args])
      return defaultGitRun(args, options)
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      run: recorded,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [published] },
    })
    expect(scan.status).toBe("pass")
    // The proof names what it will drop instead of refusing on it: no head and no witness reaches the leftover.
    expect(scan.reachability).toEqual([
      {
        component: ".git",
        heads: [published],
        store: join(primary, ".git", "objects"),
        tip: published,
        confirmedBy: expect.stringContaining("ls-remote"),
        unreferenced: [{ component: ".git", oid: leftover, source: "owned" }],
        unreferencedCount: 1,
      },
    ])
    expect(scan.missing).toEqual([])
    // No byte stream was read: no candidate listing and no patch-id hashing ran for this component.
    expect(seen.filter((args) => args.includes("patch-id"))).toEqual([])
    expect(seen.filter((args) => args.includes("--no-notes"))).toEqual([])
  })

  test("37455-A: a head that is not an ancestor keeps the rebased patch-id proof", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-rebased-head-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "side work"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    writeFileSync(join(work, "a.txt"), "alpha\nmore\n")
    git(work, ["add", "a.txt"])
    git(work, ["commit", "-q", "-m", "main moves"])
    git(work, ["cherry-pick", refused])
    const landed = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, "main"])
    const sidecarDir = tmp("git-super-custody-rebased-head-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "refs/heads/side", { [refused]: "commit" })),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [refused] },
    })
    expect(scan.status).toBe("pass")
    expect(scan.reachability).toBeUndefined()
    expect(scan.rebased).toEqual([
      { component: ".git", oid: refused, landedOid: landed, ref: "refs/heads/main", tip: landed },
    ])
  })

  test("37455-A: a non-ancestor head over the patch bound is retained with today's text", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-rebased-over-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "side work"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    // Published main must touch the same path, or the search finds no candidate and never reads a patch at all.
    writeFileSync(join(work, "b.txt"), "published beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "main takes the same path"])
    git(work, ["push", "-q", remote, "main"])
    const sidecarDir = tmp("git-super-custody-rebased-over-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "refs/heads/side", { [refused]: "commit" })),
      gitDir: join(work, ".git"),
    }
    const huge = "x".repeat(8 * 1024 * 1024 + 1)
    const overBound: GitRun = (args, options) =>
      args.includes("--no-notes") && args.includes("show")
        ? { code: 0, stdout: huge, stderr: "" }
        : defaultGitRun(args, options)
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      run: overBound,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [refused] },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("exceed 8388608 bytes")
    expect(scan.reachability).toBeUndefined()
  })

  test("37455-A: an unreadable head refuses by name instead of being dropped", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-unreadable-head-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "side work"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    git(work, ["push", "-q", remote, "main"])
    // 37792 (@cto turn36-retention-ruling): ancestry is asked in the surviving witness store, so the unreadable head
    // has to live there for the rule to be exercised at all; the injected merge-base failure is what makes it unreadable.
    git(work, ["push", "-q", remote, "refs/heads/side:refs/heads/side"])
    git(primary, ["fetch", "-q", "origin"])
    const sidecarDir = tmp("git-super-custody-unreadable-head-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "refs/heads/side", { [refused]: "commit" })),
      gitDir: join(work, ".git"),
    }
    const unreadable: GitRun = (args, options) =>
      args.includes("merge-base") && args.includes("--is-ancestor")
        ? { code: 128, stdout: "", stderr: `fatal: bad object ${refused}` }
        : defaultGitRun(args, options)
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      run: unreadable,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [refused] },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain(refused)
    expect(scan.detail).toContain("unreadable head is retained")
    expect(scan.reachability).toBeUndefined()
  })

  test("a patch that is nowhere on published main stays refused", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-unlanded-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "c.txt"), "gamma\n")
    git(work, ["add", "c.txt"])
    git(work, ["commit", "-q", "-m", "abandoned experiment"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    git(work, ["push", "-q", remote, "main"])
    const sidecarDir = tmp("git-super-custody-unlanded-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("blocked")
    expect(scan.missing.map((entry) => entry.oid)).toEqual([refused])
    expect(scan.rebased).toEqual([])
  })

  // @cto 2026-11-11: `git patch-id --stable` strips whitespace, so a commit whose YAML difference was
  // indentation only earned a false "landed" twin and the removal would delete the only copy.
  // Measured on git 2.56.0 for this exact fixture: --stable 5491e9ce for both sides, --verbatim
  // 95f6a388 vs 8113dd41.
  test("a patch that differs from published main only in leading whitespace stays refused", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-verbatim-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "conf.yaml"), "key:\n  child: 1\n")
    git(work, ["add", "conf.yaml"])
    git(work, ["commit", "-q", "-m", "indented yaml"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    writeFileSync(join(work, "conf.yaml"), "key:\nchild: 1\n")
    git(work, ["add", "conf.yaml"])
    git(work, ["commit", "-q", "-m", "same yaml, de-indented"])
    git(work, ["push", "-q", remote, "main"])
    const sidecarDir = tmp("git-super-custody-verbatim-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("blocked")
    expect(scan.rebased).toEqual([])
    expect(scan.missing.map((entry) => entry.oid)).toEqual([refused])
  })

  // The own read runs in the component copy and the landed read in the primary store. A store's diff
  // config must not change the hash of one patch: measured on git 2.56.0, the same rename commit hashes
  // b3ab7cce with rename detection on and 0a303f30 with diff.renames=false, which without a pinned read
  // would turn an exact rebase into a false refusal.
  test("a store's rename-detection config cannot turn an exact rebase into a refusal", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-pinned-")
    git(work, ["switch", "-q", "-c", "side"])
    git(work, ["mv", "a.txt", "renamed.txt"])
    git(work, ["commit", "-q", "-m", "rename a"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "main moves"])
    git(work, ["cherry-pick", refused])
    const landed = git(work, ["rev-parse", "HEAD"])
    expect(landed).not.toBe(refused)
    git(work, ["push", "-q", remote, "main"])
    git(primary, ["config", "diff.renames", "false"])
    git(primary, ["config", "diff.noprefix", "true"])
    const sidecarDir = tmp("git-super-custody-pinned-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("pass")
    expect(scan.rebased).toEqual([
      { component: ".git", oid: refused, landedOid: landed, ref: "refs/heads/main", tip: landed },
    ])
  })

  // Two closes of different environments share the primary store, and the proof now fetches into it.
  // Without this, a fetch racing another fetch could be assumed harmless rather than shown so.
  test("two concurrent custody scans against one primary store both pass and leave it intact", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-concurrent-")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, "main"])
    const first = tmp("git-super-custody-concurrent-a-")
    const second = tmp("git-super-custody-concurrent-b-")
    const store = [join(primary, ".git", "objects")]
    const [left, right] = await Promise.all([
      scanCustody(
        work,
        [{ ...(await componentOf([landed], first, "reflog logs/HEAD")), gitDir: join(work, ".git") }],
        store,
        [],
        { sidecarDir: first, witnessPolicy: { targetBranch: "main" } },
      ),
      scanCustody(
        work,
        [{ ...(await componentOf([landed], second, "reflog logs/HEAD")), gitDir: join(work, ".git") }],
        store,
        [],
        { sidecarDir: second, witnessPolicy: { targetBranch: "main" } },
      ),
    ])
    expect(left.status).toBe("pass")
    expect(right.status).toBe("pass")
    expect(left.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: landed })
    expect(right.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: landed })
    // Objects fetched for a read stay unreferenced, which is expected; what must not appear is damage.
    expect(git(primary, ["fsck", "--full", "--no-progress", "--no-dangling"])).toBe("")
  })

  // A candidate must be hashed on its complete patch: a commit that also changed another file is a
  // different patch, and matching its projection would record a landed twin that never carried this.
  test("a published commit that also changed another file is not this commit's landed twin", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-projection-")
    git(work, ["switch", "-q", "-c", "side"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "adds b only"])
    const refused = git(work, ["rev-parse", "HEAD"])
    git(work, ["switch", "-q", "main"])
    writeFileSync(join(work, "b.txt"), "beta\n")
    writeFileSync(join(work, "c.txt"), "gamma\n")
    git(work, ["add", "b.txt", "c.txt"])
    git(work, ["commit", "-q", "-m", "adds b and c"])
    const landed = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, "main"])
    const sidecarDir = tmp("git-super-custody-projection-sidecars-")
    const component = {
      ...(await componentOf([refused], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(landed).not.toBe(refused)
    expect(scan.status).toBe("blocked")
    expect(scan.rebased).toEqual([])
    expect(scan.missing.map((entry) => entry.oid)).toEqual([refused])
  })

  test("a remote name containing a dot is read whole and its failure is unknown, not a local pass", async () => {
    const { work, primary } = publishedStores("git-super-custody-dotted-")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    const gone = join(tmp("git-super-custody-dotted-gone-"), "absent.git")
    git(primary, ["remote", "remove", "origin"])
    git(primary, ["remote", "add", "mirror.one", gone])
    const sidecarDir = tmp("git-super-custody-dotted-sidecars-")
    const component = {
      ...(await componentOf([landed], sidecarDir)),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("mirror.one")
    expect(scan.witnessCount).toBe(0)
  })

  test("two non-origin remotes leave no authority to choose, so the answer is unknown", async () => {
    const { work, primary } = publishedStores("git-super-custody-two-remotes-")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    const gone = tmp("git-super-custody-two-remotes-gone-")
    git(primary, ["remote", "remove", "origin"])
    git(primary, ["remote", "add", "alpha", join(gone, "alpha.git")])
    git(primary, ["remote", "add", "beta", join(gone, "beta.git")])
    const sidecarDir = tmp("git-super-custody-two-remotes-sidecars-")
    const component = {
      ...(await componentOf([landed], sidecarDir)),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("alpha")
    expect(scan.detail).toContain("beta")
    expect(scan.witnessCount).toBe(0)
  })

  // A remote URL that itself ends in `.url` once made the remote name swallow the value, so origin
  // vanished and a reachable, published environment read as unknown. The name now comes from a
  // listing of names, never from parsing around a value.
  test("a remote whose URL ends in .url is still origin and still witnesses", async () => {
    const { remote, work, primary } = publishedStores("git-super-custody-doturl-", "published.url")
    writeFileSync(join(work, "b.txt"), "beta\n")
    git(work, ["add", "b.txt"])
    git(work, ["commit", "-q", "-m", "second"])
    const landed = git(work, ["rev-parse", "HEAD"])
    git(work, ["push", "-q", remote, "main"])
    expect(git(primary, ["remote"])).toBe("origin")
    const sidecarDir = tmp("git-super-custody-doturl-sidecars-")
    const component = {
      ...(await componentOf([landed], sidecarDir, "reflog logs/HEAD")),
      gitDir: join(work, ".git"),
    }
    const scan = await scanCustody(work, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
    })
    expect(scan.status).toBe("pass")
    expect(scan.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: landed })
  })
})

/**
 * @failure Gate 5 proves custody by ancestry against a mirror's own `refs/heads/main`, or against a tip its remote
 * never published, or fsck-verifies a store that mirrors no component, or pays a 300 s `fsck --full` for a proof
 * ancestry already decided.
 * @level l1
 * @consumer the read-only retention verifier, gate 5; #34127, #37792
 * @testonly none
 * @reach fs-walk <fixture-only: local bare remotes under the test's own temporary directory>
 */
describe("retention custody scan — mirror-head ancestry (#37792)", () => {
  /** A component clone whose origin is the same remote a bare mirror also clones, so both name one repository. */
  function ancestryFixture(prefix: string): {
    componentRoot: string
    head: string
    mirrorObjects: string
    mirror: string
    remote: string
    work: string
  } {
    const { remote, work, primary } = publishedStores(prefix)
    const mirror = join(tmp(`${prefix}mirror-`), "mirror.git")
    git(tmp(`${prefix}mirror-parent-`), ["clone", "-q", "--bare", remote, mirror])
    return {
      componentRoot: primary,
      head: git(primary, ["rev-parse", "HEAD"]),
      mirrorObjects: join(mirror, "objects"),
      mirror,
      remote,
      work,
    }
  }

  // 34127 (@cto 84ff4789): the store health read is the unique-object walk (a stream child), so "was this store read"
  // counts that child, and a store whose only durable ref names a tree or blob counts its `cat-file -e` presence check.
  function countingRun(): { run: GitRun; stream: GitStreamFactory; fscks: string[] } {
    const fscks: string[] = []
    const run: GitRun = (args, options = {}) => {
      const at = args.indexOf("-e")
      const peeled = args.includes("cat-file") && at !== -1 && args[at + 1]?.includes("^") === true
      if (args.includes("cat-file") && at !== -1 && !peeled) fscks.push(args.join(" "))
      return defaultGitRun(args, options)
    }
    const stream: GitStreamFactory = (args, options) => {
      if (args.includes("--missing=print")) fscks.push(args.join(" "))
      return defaultGitStream(args, options)
    }
    return { run, stream, fscks }
  }

  test("an ancestor head proves custody without fscking the mirror", async () => {
    const fixture = ancestryFixture("git-super-ancestry-proves-")
    const sidecarDir = tmp("git-super-ancestry-proves-sidecars-")
    const component = await componentOf([fixture.head], sidecarDir)
    const { run, stream, fscks } = countingRun()
    const scan = await scanCustody(fixture.componentRoot, [component], [fixture.mirrorObjects], [], {
      sidecarDir,
      run,
      stream,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { [component.component]: [fixture.head] },
    })
    expect(scan.status).toBe("pass")
    expect(scan.reachability).toHaveLength(1)
    expect(scan.reachability?.[0]?.tip).toBe(fixture.head)
    expect(scan.reachability?.[0]?.confirmedBy).toContain("ls-remote")
    expect(fscks).toEqual([])
  })

  // 37792 (@cto turn36-retention-ruling part 2): the retired copy cannot contain a tip published after capture, so
  // ancestry must be read from the admitted surviving witness store. Requiring the tip in the copy makes every real
  // entry unprovable by construction, which is exactly what the five retained entries measured.
  test("a retained copy that predates the published tip proves ancestry from the witness store", async () => {
    const { remote, work, primary } = publishedStores("git-super-ancestry-stale-")
    const head = git(primary, ["rev-parse", "HEAD"])
    writeFileSync(join(work, "later.txt"), "published after the capture\n")
    git(work, ["add", "later.txt"])
    git(work, ["commit", "-q", "-m", "later"])
    git(work, ["push", "-q", remote, "main"])
    const tip = git(work, ["rev-parse", "HEAD"])
    const mirror = join(tmp("git-super-ancestry-stale-mirror-"), "mirror.git")
    git(tmp("git-super-ancestry-stale-mirror-parent-"), ["clone", "-q", "--bare", remote, mirror])
    // The retained copy never fetched the later commit: this is the stale-copy case, and it must not refuse.
    expect(() => git(primary, ["cat-file", "-e", tip])).toThrow()
    const sidecarDir = tmp("git-super-ancestry-stale-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const { run, stream, fscks } = countingRun()
    const scan = await scanCustody(primary, [component], [join(mirror, "objects")], [], {
      sidecarDir,
      run,
      stream,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [head] },
    })
    expect(scan.status).toBe("pass")
    expect(scan.reachability?.[0]?.tip).toBe(tip)
    expect(scan.reachability?.[0]?.confirmedBy).toContain("ls-remote")
    expect(fscks).toEqual([])
  })

  test("a head the published tip does not contain still goes to the witness proof, fsck and all", async () => {
    const fixture = ancestryFixture("git-super-ancestry-ahead-")
    writeFileSync(join(fixture.componentRoot, "local.txt"), "only here\n")
    git(fixture.componentRoot, ["add", "local.txt"])
    git(fixture.componentRoot, ["commit", "-q", "-m", "unpublished"])
    const unpublished = git(fixture.componentRoot, ["rev-parse", "HEAD"])
    const sidecarDir = tmp("git-super-ancestry-ahead-sidecars-")
    const component = await componentOf([unpublished], sidecarDir)
    const { run, stream, fscks } = countingRun()
    const scan = await scanCustody(fixture.componentRoot, [component], [fixture.mirrorObjects], [], {
      sidecarDir,
      run,
      stream,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { [component.component]: [unpublished] },
    })
    expect(scan.status).toBe("blocked")
    expect(scan.reachability).toBeUndefined()
    expect(fscks).toHaveLength(1)
    expect(scan.missing.map((entry) => entry.oid)).toContain(unpublished)
  })

  test("a mirror whose own main is ahead of the published tip proves nothing through its local commit", async () => {
    const fixture = ancestryFixture("git-super-ancestry-local-tip-")
    // A commit pushed into the MIRROR ONLY: its refs/heads/main is ahead of what the remote publishes.
    const side = join(tmp("git-super-ancestry-local-tip-work-"), "side")
    git(tmp("git-super-ancestry-local-tip-parent-"), ["clone", "-q", fixture.remote, side])
    writeFileSync(join(side, "unpushed.txt"), "never published\n")
    git(side, ["add", "unpushed.txt"])
    git(side, ["commit", "-q", "-m", "unpushed local commit"])
    const localTip = git(side, ["rev-parse", "HEAD"])
    git(side, ["push", "-q", fixture.mirror, "main"])
    const sidecarDir = tmp("git-super-ancestry-local-tip-sidecars-")
    // The object exists only in the mirror's local commit, never in what its remote publishes.
    const component = await componentOf([localTip], sidecarDir)
    const scan = await scanCustody(fixture.componentRoot, [component], [fixture.mirrorObjects], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { [component.component]: [localTip] },
    })
    expect(scan.status).not.toBe("pass")
    expect(scan.reachability).toBeUndefined()
  })

  // 38234 (@cto c1f22351 + 418fe620 condition 2): a batch shares ONE witness index across every store, so membership
  // in it is no longer proof for any particular entry. A commit proves custody only against a witness of its own
  // remote, even when alternates would make the object locally present. The exclusive read-time skip cannot answer
  // this shape: an unreadable second component leaves the repository set incomplete (#37792), which is exactly when
  // every store is read and the foreign record reaches the shared index.
  test("a witness of another repository proves nothing when the repository set is incomplete", async () => {
    const own = publishedStores("git-super-partition-own-")
    const other = publishedStores("git-super-partition-other-")
    const foreignHead = git(other.primary, ["rev-parse", "HEAD"])
    const localOnly = repoWithCommit("git-super-partition-local-")
    const sidecarDir = tmp("git-super-partition-sidecars-")
    const alpha: ComponentContents = {
      ...(await componentOf([foreignHead], sidecarDir, "owned", { [foreignHead]: "commit" })),
      component: "alpha",
      gitDir: join(own.primary, ".git"),
    }
    const beta: ComponentContents = {
      ...(await componentOf([], sidecarDir)),
      component: "beta",
      gitDir: join(localOnly.root, ".git"),
    }
    const scan = await scanCustody(own.primary, [alpha, beta], [join(other.primary, ".git", "objects")], [], {
      sidecarDir,
    })
    // The foreign store holds the object and is read; it is still never THIS component's witness.
    expect(scan.witnessCount).toBe(0)
    expect(scan.missing.map((entry) => entry.oid)).toEqual([foreignHead])
    expect(scan.status).toBe("blocked")
  })

  // 38234 (@cto 418fe620 condition 1): a batch hands every entry the whole batch as its removal set, so the candidate
  // list already excludes every member — the superset of "this entry's removal plus every removal already executed".
  // An object whose only copy lives in a store this entry removes is kept, by name, never witnessed by it.
  test("a store this entry removes never witnesses, so its only copy is kept by name", async () => {
    const lender = publishedStores("git-super-removal-lender-")
    const head = git(lender.primary, ["rev-parse", "HEAD"])
    const borrower = repoWithCommit("git-super-removal-borrower-")
    const sidecarDir = tmp("git-super-removal-sidecars-")
    const component = await componentOf([head], sidecarDir)
    const scan = await scanCustody(
      borrower.root,
      [component],
      [join(lender.primary, ".git", "objects")],
      [lender.primary],
      {
        sidecarDir,
      },
    )
    expect(scan.status).toBe("blocked")
    expect(scan.witnessCount).toBe(0)
    expect(scan.missing.map((entry) => entry.oid)).toEqual([head])
  })

  // 38234 acceptance (cumulative): the same rule must hold when the witness sits in ANOTHER batch member's store. The
  // batch hands every entry the whole batch as its removal set, so a lens that only excluded the entry being proved
  // would accept a store the next entries delete. The object stays, named, exactly as in the single-entry case.
  test("a witness in another member's store proves nothing for a later member", async () => {
    const lender = publishedStores("git-super-cumulative-lender-")
    const head = git(lender.primary, ["rev-parse", "HEAD"])
    const borrower = repoWithCommit("git-super-cumulative-borrower-")
    const earlier = repoWithCommit("git-super-cumulative-earlier-")
    const sidecarDir = tmp("git-super-cumulative-sidecars-")
    const component = await componentOf([head], sidecarDir)
    const scan = await scanCustody(
      borrower.root,
      [component],
      [join(lender.primary, ".git", "objects")],
      [earlier.root, lender.primary, borrower.root],
      { sidecarDir },
    )
    expect(scan.status).toBe("blocked")
    expect(scan.witnessCount).toBe(0)
    expect(scan.missing.map((entry) => entry.oid)).toEqual([head])
  })

  // 38234 (@cto b3adf206): own-identity matching is new, so pin the shape it must not open. A worktree and its main
  // repository share ONE common directory, so a store of that repository compares as the SAME repository by identity
  // rather than by remote. Custody still has to come from a durable ref outside this entry: the entry's own branch is
  // the entry's own state, so the objects only it holds are kept, by name.
  test("a worktree's own branch never witnesses it, even when the store shares its common directory", async () => {
    const main = repoWithCommit("git-super-own-branch-main-")
    const worktree = join(tmp("git-super-own-branch-wt-"), "entry")
    git(main.root, ["worktree", "add", "-q", "-b", "entry-only", worktree])
    writeFileSync(join(worktree, "only-here.txt"), "only here\n")
    git(worktree, ["add", "only-here.txt"])
    git(worktree, ["commit", "-q", "-m", "only on the entry's own branch"])
    const head = git(worktree, ["rev-parse", "HEAD"])
    const sidecarDir = tmp("git-super-own-branch-sidecars-")
    const component: ComponentContents = {
      ...(await componentOf([head], sidecarDir, "owned", { [head]: "commit" })),
      component: "entry",
      gitDir: git(worktree, ["rev-parse", "--path-format=absolute", "--git-dir"]),
    }
    const scan = await scanCustody(worktree, [component], [join(main.root, ".git", "objects")], [worktree], {
      sidecarDir,
    })
    expect(scan.witnessCount).toBe(0)
    expect(scan.missing.map((entry) => entry.oid)).toEqual([head])
    expect(scan.status).toBe("blocked")
  })

  test("a store mirroring another repository neither witnesses nor gets fscked", async () => {
    const fixture = ancestryFixture("git-super-ancestry-foreign-")
    // A second, unrelated repository: its bare mirror declares a different remote, so it mirrors nothing here.
    const other = publishedStores("git-super-ancestry-other-")
    const foreign = join(tmp("git-super-ancestry-foreign-mirror-"), "foreign.git")
    git(tmp("git-super-ancestry-foreign-parent-"), ["clone", "-q", "--bare", other.remote, foreign])
    const sidecarDir = tmp("git-super-ancestry-foreign-sidecars-")
    const component = await componentOf([fixture.head], sidecarDir)
    const { run, stream, fscks } = countingRun()
    const scan = await scanCustody(
      fixture.componentRoot,
      [component],
      [join(foreign, "objects"), fixture.mirrorObjects],
      [],
      {
        sidecarDir,
        witnessWalk: "every-store",
        run,
        stream,
        witnessPolicy: { targetBranch: "main" },
        environmentHeads: { [component.component]: [fixture.head] },
      },
    )
    expect(scan.status).toBe("pass")
    expect(scan.detail).toContain("mirror no component repository")
    expect(fscks).toEqual([])
  })
})

/**
 * @failure Gate 5 (a) counts a fetched copy ref as a head the ancestry proof must satisfy, or drops it without saying
 * so; (b) accepts store-wide connectivity as proof that this entry's objects survive; (c) keeps an entry whose witness
 * store is missing an object reachable from the entry's heads.
 * @level l1
 * @consumer the read-only retention verifier, gate 5; #34127, #37792
 * @testonly none
 * @reach fs-walk <fixture-only: local bare remotes under the test's own temporary directory>
 */
describe("retention custody scan — head closure and fetched refs (#37792)", () => {
  test("every object reachable from a head is present in the witness store", async () => {
    const { remote, primary } = publishedStores("git-super-head-closure-")
    const head = git(primary, ["rev-parse", "HEAD"])
    const sidecarDir = tmp("git-super-head-closure-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const scan = await scanCustody(primary, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [head] },
    })
    expect(scan.status).toBe("pass")
    expect(scan.detail).toContain("head closure checked with rev-list --objects --missing=print")
    expect(scan.detail).toContain("present in")
    void remote
  })

  test("a pruned object keeps the entry and names the oid", async () => {
    const { remote, primary } = publishedStores("git-super-head-closure-pruned-")
    writeFileSync(join(primary, "pruned.txt"), "lost\n")
    git(primary, ["add", "pruned.txt"])
    git(primary, ["commit", "-q", "-m", "holds a pruned blob"])
    const head = git(primary, ["rev-parse", "HEAD"])
    const blob = git(primary, ["rev-parse", "HEAD:pruned.txt"])
    const sidecarDir = tmp("git-super-head-closure-pruned-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const loose = join(primary, ".git", "objects", blob.slice(0, 2), blob.slice(2))
    renameSync(loose, join(sidecarDir, "quarantined-blob"))
    const scan = await scanCustody(primary, [component], [join(primary, ".git", "objects")], [], {
      sidecarDir,
      witnessPolicy: { targetBranch: "main" },
      environmentHeads: { ".git": [head] },
    })
    expect(scan.status).toBe("blocked")
    expect(scan.detail).toContain(blob)
    void remote
  })

  // 37792 (@cto 8288868d): parallelism is safe only because one consumer applies the per-store answers in rank order.
  // The same fixture, including a store whose refs are corrupt, must give the same ordered custody at one store in
  // flight and at two.
  // 37854: a five-entry batch shares one proof budget, and re-walking every durable ref of every witness store per
  // entry spent it. The walk's answer does not depend on the entry, so the second entry must reuse it.
  test("a second entry in the same run reuses the witness ref walk", async () => {
    const { remote, primary } = publishedStores("git-super-fragment-cache-")
    const head = git(primary, ["rev-parse", "HEAD"])
    const sidecarDir = tmp("git-super-fragment-cache-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    let walks = 0
    const counting = (args: readonly string[], options: Parameters<typeof defaultGitStream>[1]) => {
      if (args.includes("rev-list")) walks += 1
      return defaultGitStream(args, options)
    }
    const runScope = new CustodyRunScope(tmp("git-super-fragment-cache-fragments-"))
    const options = {
      sidecarDir,
      stream: counting,
      witnessPolicy: { targetBranch: "main" },
      runScope,
    }
    const first = await scanCustody(primary, [component], [join(primary, ".git", "objects")], [], options)
    expect(first.status).toBe("pass")
    const afterFirst = walks
    expect(afterFirst).toBeGreaterThan(0)
    const second = await scanCustody(
      primary,
      [component],
      [join(primary, ".git", "objects")],
      ["1".repeat(40)],
      options,
    )
    expect(second.status).toBe("pass")
    expect(walks).toBe(afterFirst)
    void remote
  })

  // 37854 (@cto 3706925a): a smaller subtraction bound is a cost lever only if it changes nothing else. The strongest
  // truncation is none at all -- every ref walks its complete closure, so objects an earlier ref already emitted are
  // emitted again -- and the labeled merge must still select the same witness, with the same outcome and bounds.
  test("a smaller subtraction bound keeps every selected witness and outcome", async () => {
    const { remote, primary } = publishedStores("git-super-subtract-bound-")
    const head = git(primary, ["rev-parse", "HEAD"])
    // Two INDEPENDENT refs (independentRefs collapses a ref that is an ancestor or the same commit), so the second
    // walk would subtract the first, and shares its base objects with it: exactly the re-emission the bound controls.
    git(primary, ["branch", "side"])
    writeFileSync(join(primary, "main.txt"), "main\n")
    git(primary, ["add", "main.txt"])
    git(primary, ["commit", "-q", "-m", "main work"])
    git(primary, ["switch", "-q", "side"])
    writeFileSync(join(primary, "side.txt"), "side\n")
    git(primary, ["add", "side.txt"])
    git(primary, ["commit", "-q", "-m", "side work"])
    git(primary, ["switch", "-q", "main"])
    const sidecarDir = tmp("git-super-subtract-bound-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const stores = [join(primary, ".git", "objects")]
    // Proves the comparison bites: the default reading subtracts tips, the truncated one subtracts none.
    const subtractSizes = { full: 0, none: 0 }
    const counting = (key: "full" | "none"): GitStreamFactory => {
      return fragmentWalks((args, streamOptions) => {
        if (args.includes("rev-list") && args.includes("--objects")) {
          const at = args.indexOf("--not")
          subtractSizes[key] = Math.max(subtractSizes[key], at === -1 ? 0 : args.length - at - 1)
        }
        return defaultGitStream(args, streamOptions)
      })
    }
    const full = await scanCustody(primary, [component], stores, [], { sidecarDir, stream: counting("full") })
    expect(full.status).toBe("pass")
    expect(full.witnessCount).toBeGreaterThan(0)
    const none = await scanCustody(primary, [component], stores, [], {
      sidecarDir,
      stream: counting("none"),
      maxSubtractedTips: 0,
    })
    expect(subtractSizes.full).toBeGreaterThan(0)
    expect(subtractSizes.none).toBe(0)
    expect(none.status).toBe(full.status)
    expect(none.witnessCount).toBe(full.witnessCount)
    expect(none.witnesses).toEqual(full.witnesses)
    expect(none.missingCount).toBe(full.missingCount)
    expect(none.missing).toEqual(full.missing)
    // The same cap refuses both readings rather than letting the wider walk pass silently.
    const cap = { maxReachableOids: 2, reachableMs: 60_000, fsckMs: 60_000 }
    const fullCut = await scanCustody(primary, [component], stores, [], { sidecarDir, bounds: cap })
    const noneCut = await scanCustody(primary, [component], stores, [], {
      sidecarDir,
      bounds: cap,
      maxSubtractedTips: 0,
    })
    expect(fullCut.status).toBe("unknown")
    expect(noneCut.status).toBe("unknown")
    expect(noneCut.detail).toBe(fullCut.detail)
    void remote
  })

  // 37854 (@cto 3706925a): the bound that actually ships is a PARTIAL subset, not none at all, so this pins the
  // intermediate shape: three independent refs mean the last walk subtracts two earlier tips by default and only
  // one under a bound of 1, and the labeled merge must still select the same witness with the same outcome.
  test("a partial subtraction bound keeps every selected witness and outcome", async () => {
    const { remote, primary } = publishedStores("git-super-subtract-partial-")
    const head = git(primary, ["rev-parse", "HEAD"])
    for (const name of ["alpha", "beta", "gamma"]) {
      git(primary, ["switch", "-q", "-c", name, "main"])
      writeFileSync(join(primary, `${name}.txt`), `${name}\n`)
      git(primary, ["add", `${name}.txt`])
      git(primary, ["commit", "-q", "-m", `${name} work`])
    }
    git(primary, ["switch", "-q", "main"])
    const sidecarDir = tmp("git-super-subtract-partial-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const stores = [join(primary, ".git", "objects")]
    const subtractSizes = { full: 0, partial: 0 }
    const counting = (key: "full" | "partial"): GitStreamFactory => {
      return fragmentWalks((args, streamOptions) => {
        if (args.includes("rev-list") && args.includes("--objects")) {
          const at = args.indexOf("--not")
          subtractSizes[key] = Math.max(subtractSizes[key], at === -1 ? 0 : args.length - at - 1)
        }
        return defaultGitStream(args, streamOptions)
      })
    }
    const full = await scanCustody(primary, [component], stores, [], { sidecarDir, stream: counting("full") })
    const partial = await scanCustody(primary, [component], stores, [], {
      sidecarDir: tmp("git-super-subtract-partial-sidecars-2-"),
      stream: counting("partial"),
      maxSubtractedTips: 1,
    })
    // The comparison bites: the default subtracts more than one earlier tip, the partial bound subtracts one.
    expect(subtractSizes.full).toBeGreaterThan(1)
    expect(subtractSizes.partial).toBe(1)
    expect(full.status).toBe("pass")
    expect(partial.status).toBe(full.status)
    expect(partial.witnessCount).toBe(full.witnessCount)
    expect(partial.witnesses).toEqual(full.witnesses)
    expect(partial.missingCount).toBe(full.missingCount)
    expect(partial.missing).toEqual(full.missing)
    void remote
  })

  test("a fetched copy ref is not a head the ancestry proof must satisfy, and it is counted", async () => {
    const { remote, work, primary } = publishedStores("git-super-fetched-ref-")
    // An unlanded commit, held only under a fetched-copy namespace.
    git(primary, ["switch", "-q", "-c", "side"])
    writeFileSync(join(primary, "side.txt"), "side\n")
    git(primary, ["add", "side.txt"])
    git(primary, ["commit", "-q", "-m", "side work"])
    const unlanded = git(primary, ["rev-parse", "HEAD"])
    git(primary, ["switch", "-q", "main"])
    git(primary, ["branch", "-D", "side"])
    git(primary, ["update-ref", "refs/gitomic/fetched/origin/yrd/main/changes/task/x", unlanded])
    const census = await componentHeads(defaultGitRun, join(primary, ".git"), Date.now() + 60_000)
    expect(census.heads).not.toContain(unlanded)
    expect(census.fetched).toContainEqual({ namespace: "refs/gitomic/fetched/", count: 1 })
    // The clone's own remote-tracking refs are the same class and are counted, never silently dropped.
    expect(census.fetched.find((entry) => entry.namespace === "refs/remotes/")?.count ?? 0).toBeGreaterThan(0)
    void remote
  })

  // 34127 (@cto 536e2c15): a store the inventory recorded, gone by the time custody reads it, is a moving estate
  // rather than a verdict. It must be named structurally, so a caller can re-inventory instead of string-matching a
  // git error, and so a pass that keeps moving can report which paths it lost.
  test("a store gone between inventory and custody is named, not reported as a plain unknown", async () => {
    const { primary } = publishedStores("git-super-vanished-at-read-")
    const head = git(primary, ["rev-parse", "HEAD"])
    const sidecarDir = tmp("git-super-vanished-at-read-sidecars-")
    const real = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const gone = join(tmp("git-super-vanished-at-read-gone-"), "modules", "ag")
    const vanished = { ...real, gitDir: gone }
    const scan = await scanCustody(primary, [vanished], [join(primary, ".git", "objects")], [], { sidecarDir })
    expect(scan.status).toBe("unknown")
    expect(scan.vanishedAtRead).toEqual([gone])
    // The detail still says what was read and what failed; the structure is additive, never a replacement.
    expect(scan.detail).toContain(gone)
  })

  // 34127 (@dev/6 15090410 peer read): git prints "not a git repository" just as readily for a store that still exists
  // and cannot be read. Calling THAT vanished would pay three rescans and then label a real proof failure "the estate
  // vanished under it", so a corrupt store stays a plain unknown with no vanishedAtRead.
  test("an existing store that cannot be read stays a plain unknown, never vanished", async () => {
    const { primary } = publishedStores("git-super-corrupt-at-read-")
    const head = git(primary, ["rev-parse", "HEAD"])
    const sidecarDir = tmp("git-super-corrupt-at-read-sidecars-")
    const real = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const corrupt = join(tmp("git-super-corrupt-at-read-store-"), "modules", "ag")
    mkdirSync(corrupt, { recursive: true })
    writeFileSync(join(corrupt, "HEAD"), "not a ref and not a sha\n")
    const scan = await scanCustody(primary, [{ ...real, gitDir: corrupt }], [join(primary, ".git", "objects")], [], {
      sidecarDir,
    })
    expect(scan.status).toBe("unknown")
    expect(scan.vanishedAtRead).toBeUndefined()
    expect(scan.detail).toContain(corrupt)
  })

  // 37854 (@dev/6 46063009): the case the other cap test cannot discriminate. A cap BELOW both readings refuses
  // both, so it proves nothing about the bound; the honest behaviour to pin is a cap between the two fragment
  // sizes, where the narrower walk still passes and the wider one is refused. A wider fragment costs proof margin,
  // never correctness: the entry is kept unknown, never mis-retired.
  test("a cap between the two fragment sizes refuses the wider walk and keeps the narrower", async () => {
    const { remote, primary } = publishedStores("git-super-subtract-cap-between-")
    const head = git(primary, ["rev-parse", "HEAD"])
    for (const name of ["alpha", "beta", "gamma"]) {
      git(primary, ["switch", "-q", "-c", name, "main"])
      writeFileSync(join(primary, `${name}.txt`), `${name}\n`)
      git(primary, ["add", `${name}.txt`])
      git(primary, ["commit", "-q", "-m", `${name} work`])
    }
    git(primary, ["switch", "-q", "main"])
    const sidecarDir = tmp("git-super-subtract-cap-between-sidecars-")
    const component = await componentOf([head], sidecarDir, "owned", { [head]: "commit" })
    const stores = [join(primary, ".git", "objects")]
    // Measure the widest single walk under each reading, so the cap below is a measured number, not a guess.
    const peak = { full: 0, none: 0 }
    const measuring = (key: "full" | "none"): GitStreamFactory => {
      return fragmentWalks((args, streamOptions) => {
        const inner = defaultGitStream(args, streamOptions)
        if (!(args.includes("rev-list") && args.includes("--objects"))) return inner
        return {
          lines: (async function* () {
            let count = 0
            for await (const line of inner.lines) {
              count += 1
              yield line
            }
            peak[key] = Math.max(peak[key], count)
          })(),
          outcome: inner.outcome,
        }
      })
    }
    const full = await scanCustody(primary, [component], stores, [], { sidecarDir, stream: measuring("full") })
    const none = await scanCustody(primary, [component], stores, [], {
      sidecarDir: tmp("git-super-subtract-cap-between-sidecars-2-"),
      stream: measuring("none"),
      maxSubtractedTips: 0,
    })
    expect(full.status).toBe("pass")
    expect(none.status).toBe("pass")
    // The comparison bites first: subtracting nothing really does emit a wider fragment.
    expect(peak.none).toBeGreaterThan(peak.full)
    const between = { ...DEFAULT_CUSTODY_BOUNDS, maxReachableOids: peak.full, reachableMs: 60_000, fsckMs: 60_000 }
    const fullCut = await scanCustody(primary, [component], stores, [], {
      sidecarDir: tmp("git-super-subtract-cap-between-sidecars-3-"),
      bounds: between,
    })
    const noneCut = await scanCustody(primary, [component], stores, [], {
      sidecarDir: tmp("git-super-subtract-cap-between-sidecars-4-"),
      bounds: between,
      maxSubtractedTips: 0,
    })
    expect(fullCut.status).toBe("pass")
    expect(noneCut.status).toBe("unknown")
    expect(noneCut.status).not.toBe(fullCut.status)
    void remote
  })
})

// #42533 (@cto c9569057): one retained entry's custody walked 4,297 refs across every same-repository store on hab1,
// mostly other retained copies, when the live lender already held every at-risk object. Rank order is store order, so
// a walk that stops once every at-risk object has appeared picks exactly the witness a full walk picks.
describe("42533: the witness walk stops once every at-risk object has appeared", () => {
  test("subtracting a store's fragment never rewrites the uncovered at-risk set", async () => {
    const dir = tmp("git-super-custody-uncovered-")
    const atRisk = join(dir, "at-risk.txt")
    const first = join(dir, "fragment-first.txt")
    const second = join(dir, "fragment-second.txt")
    const a = "a".repeat(40)
    const b = "b".repeat(40)
    const c = "c".repeat(40)
    writeFileSync(atRisk, `${a}\n${b}\n${c}\n`)
    writeFileSync(first, `${a}\n`)
    writeFileSync(second, `${b}\n${c}\n`)
    const uncovered = await UncoveredAtRisk.of([atRisk])
    expect(uncovered.total).toBe(3)
    // The per-store step used to merge and rewrite the uncovered sidecar in this directory. Its file set must not move:
    // a store costs one fragment read, never an uncovered read and rewrite.
    const before = readdirSync(dir).sort()
    expect(await uncovered.subtract([first])).toBe(2)
    expect(await uncovered.subtract([second])).toBe(0)
    expect(await uncovered.subtract([first])).toBe(0)
    expect(readdirSync(dir).sort()).toEqual(before)
  })

  function threeStores(prefix: string) {
    const source = repoWithCommit(prefix)
    const parent = tmp(`${prefix}stores-`)
    for (const name of ["a", "b", "c"]) git(parent, ["clone", "-q", "--no-hardlinks", source.root, name])
    // Only the last-ranked store holds this commit.
    writeFileSync(join(parent, "c", "c.txt"), "only in c\n")
    git(join(parent, "c"), ["add", "c.txt"])
    git(join(parent, "c"), ["commit", "-q", "-m", "only in c"])
    const onlyInC = git(join(parent, "c"), ["rev-parse", "HEAD"])
    const stores = ["a", "b", "c"].map((name) => join(parent, name, ".git", "objects"))
    return { source, parent, onlyInC, stores }
  }

  test("an early stop chooses the same witness as a full walk, and says what it skipped", async () => {
    const fixture = threeStores("git-super-custody-early-")
    const scan = async (witnessWalk: "until-covered" | "every-store") => {
      const sidecarDir = tmp("git-super-custody-early-sidecars-")
      const runScope = new CustodyRunScope(tmp("git-super-custody-early-fragments-"))
      const result = await scanCustody(
        fixture.source.root,
        [await componentOf([fixture.source.head], sidecarDir, "owned", { [fixture.source.head]: "commit" })],
        fixture.stores,
        [],
        { sidecarDir, runScope, witnessWalk },
      )
      return { result, walks: runScope.fragmentUse.walked }
    }
    const full = await scan("every-store")
    const early = await scan("until-covered")
    expect(early.result.status, early.result.detail).toBe("pass")
    expect(early.result.status).toBe(full.result.status)
    expect(early.result.witnesses).toEqual(full.result.witnesses)
    expect(early.result.witnessCount).toBe(full.result.witnessCount)
    expect(early.walks).toBe(1)
    expect(full.walks).toBe(3)
    const first = realpathSync(join(fixture.parent, "a", ".git", "objects"))
    expect(early.result.detail).toContain(`walked 1 of 3 stores; all 1 at-risk objects witnessed by ${first}`)
    expect(full.result.detail).not.toContain("walked 1 of")
  })

  test("an object only the last store holds keeps the walk going to it, with the same witness", async () => {
    const fixture = threeStores("git-super-custody-late-")
    const scan = async (witnessWalk: "until-covered" | "every-store") => {
      const sidecarDir = tmp("git-super-custody-late-sidecars-")
      const atRisk = [fixture.source.head, fixture.onlyInC]
      return scanCustody(
        fixture.source.root,
        [await componentOf(atRisk, sidecarDir, "owned", Object.fromEntries(atRisk.map((oid) => [oid, "commit"])))],
        fixture.stores,
        [],
        { sidecarDir, witnessWalk },
      )
    }
    const full = await scan("every-store")
    const early = await scan("until-covered")
    expect(early.status, early.detail).toBe("pass")
    expect(early.witnesses).toEqual(full.witnesses)
    expect(early.detail).not.toContain("walked ")
  })

  // @cto 49072e7e: the walk stops once every object has APPEARED, and the store it appeared in may still be refused at
  // the join. The join only ever reads an object's lowest-ranked line, so a full walk refuses it the same way: a later
  // store that would be accepted never decides it, early stop or not. Both keep the entry, and neither loses anything.
  test("an object whose first holder the join refuses is kept by the early stop exactly as by the full walk", async () => {
    const fixture = threeStores("git-super-custody-refused-first-")
    // Store a borrows from a store inside the removal set, so every record of it is out of bounds at the join.
    const removed = tmp("git-super-custody-refused-removed-")
    git(removed, ["clone", "-q", "--no-hardlinks", fixture.source.root, "r"])
    const borrowed = realpathSync(join(removed, "r", ".git", "objects"))
    writeFileSync(join(fixture.parent, "a", ".git", "objects", "info", "alternates"), `${borrowed}\n`)
    const scan = async (witnessWalk: "until-covered" | "every-store") => {
      const sidecarDir = tmp("git-super-custody-refused-sidecars-")
      const runScope = new CustodyRunScope(tmp("git-super-custody-refused-fragments-"))
      const result = await scanCustody(
        fixture.source.root,
        [await componentOf([fixture.source.head], sidecarDir, "owned", { [fixture.source.head]: "commit" })],
        fixture.stores,
        [removed],
        { sidecarDir, witnessWalk, ownRemoval: [], runScope },
      )
      return Object.assign(result, { walks: runScope.fragmentUse.walked })
    }
    const full = await scan("every-store")
    const early = await scan("until-covered")
    expect(full.status, full.detail).not.toBe("pass")
    expect(early.status, early.detail).toBe(full.status)
    expect(early.missing.map((target) => target.oid)).toEqual([fixture.source.head])
    expect(early.missing).toEqual(full.missing)
    expect(early.witnessCount).toBe(0)
    // The early stop ended at a, the refused first holder; the full walk read c as well and still kept the entry.
    expect([early.walks, full.walks]).toEqual([1, 3])
  })

  test("a later batch member reuses an early-stopped index only when it covers that member's objects", async () => {
    const fixture = threeStores("git-super-custody-shared-early-")
    const indexScope = new CustodyIndexScope(tmp("git-super-custody-shared-early-index-"))
    const runScope = new CustodyRunScope(tmp("git-super-custody-shared-early-fragments-"))
    const member = async (oid: string) => {
      const sidecarDir = tmp("git-super-custody-shared-early-sidecars-")
      return scanCustody(
        fixture.source.root,
        [await componentOf([oid], sidecarDir, "owned", { [oid]: "commit" })],
        fixture.stores,
        [],
        { sidecarDir, runScope, indexScope },
      )
    }
    const first = await member(fixture.source.head)
    expect(first.detail).toContain("walked 1 of 3 stores")
    expect(runScope.fragmentUse.walked).toBe(1)
    // The shared index stopped before c, so it cannot answer for c's commit: this member walks for its own set,
    // reusing a's fragment instead of walking it again.
    const second = await member(fixture.onlyInC)
    expect(second.status, second.detail).toBe("pass")
    expect(second.witnesses.map((witness) => witness.store)).toEqual([
      realpathSync(join(fixture.parent, "c", ".git", "objects")),
    ])
    expect(runScope.fragmentUse).toEqual({ walked: 3, reused: 1 })
    // The first member's objects are all in the shared index, so a third member like it walks nothing.
    const third = await member(fixture.source.head)
    expect(third.witnesses).toEqual(first.witnesses)
    expect(runScope.fragmentUse).toEqual({ walked: 3, reused: 1 })
  })

  test("a canonical witness list is not resolved for stores the walk never reads", async () => {
    const fixture = threeStores("git-super-custody-canonical-")
    // A directory named objects that is not a store, ranked last: the early stop never reaches it.
    const trap = join(tmp("git-super-custody-canonical-trap-"), "zzz-store", "objects")
    mkdirSync(trap, { recursive: true })
    const scan = async (witnessStoresAreCanonical: boolean) => {
      const sidecarDir = tmp("git-super-custody-canonical-sidecars-")
      const component = await componentOf([fixture.source.head], sidecarDir, "owned", {
        [fixture.source.head]: "commit",
      })
      return scanCustody(fixture.source.root, [component], [...fixture.stores, trap], [], {
        sidecarDir,
        witnessWalk: "until-covered",
        ...(witnessStoresAreCanonical ? { witnessStoresAreCanonical } : {}),
      })
    }
    const canonical = await scan(true)
    expect(canonical.status, canonical.detail).toBe("pass")
    expect(canonical.detail).toContain("walked 1 of 4 stores")
    // Without the claim, the eager pass still checks every candidate and refuses the entry on the last one.
    const eager = await scan(false)
    expect(eager.status, eager.detail).toBe("unknown")
    expect(eager.detail).toContain("is not a Git object directory")
  })

  // #44485 (@cto e22aae8c): a witness store gone by filesystem ENOENT (before or during the walk) is dropped by name
  // and recorded with its path + "vanished"; dropping a witness can only keep more entries, matching pre-#42533 ENOENT
  // handling (@cto 35062-vanished-witness-go-0445). Any non-ENOENT error (such as EACCES) stays fatal.
  test("a witness store gone by ENOENT before the walk is dropped by name and the run finishes", async () => {
    const fixture = threeStores("git-super-custody-vanished-")
    const gone = join(tmp("aaa-git-super-custody-vanished-"), "gone", ".git", "objects")
    const sidecarDir = tmp("git-super-custody-vanished-sidecars-")
    const component = await componentOf([fixture.source.head], sidecarDir, "owned", {
      [fixture.source.head]: "commit",
    })
    const result = await scanCustody(fixture.source.root, [component], [gone, ...fixture.stores], [], {
      sidecarDir,
      witnessWalk: "until-covered",
      witnessStoresAreCanonical: true,
    })
    expect(result.status, result.detail).toBe("pass")
    expect(result.vanishedAtRead).toBeUndefined()
    expect(result.detail).toContain(`${gone} (vanished)`)
  })

  // #44485 (@cto, @cpo/plat note 2026-12-15 08:35): a witness folder that is not a repository and holds no files (the
  // live /hh/var/@dev1/25073/apply-proof.tR5gCy/origin.git: six directories, no files) is skipped and named in the
  // result with its mtime, never deleted. Before, rev-parse failed with HEAD absent and the whole entry stopped
  // unknown, so every store whose walk reached it was kept for another night.
  test("an empty non-repository witness folder is skipped by name and the store is still checked", async () => {
    const fixture = threeStores("git-super-custody-empty-witness-")
    const emptyGitDir = join(tmp("aaa-git-super-custody-empty-witness-"), "origin.git")
    for (const dir of ["objects/info", "objects/pack", "refs/heads", "refs/tags"]) {
      mkdirSync(join(emptyGitDir, dir), { recursive: true })
    }
    const sidecarDir = tmp("git-super-custody-empty-witness-sidecars-")
    const component = await componentOf([fixture.source.head], sidecarDir, "owned", {
      [fixture.source.head]: "commit",
    })
    const result = await scanCustody(
      fixture.source.root,
      [component],
      [join(emptyGitDir, "objects"), ...fixture.stores],
      [],
      { sidecarDir, witnessWalk: "until-covered", witnessStoresAreCanonical: true },
    )
    expect(result.status, result.detail).toBe("pass")
    expect(result.vanishedAtRead).toBeUndefined()
    expect(result.detail).toContain(`${emptyGitDir} (empty non-repository witness, no files, mtime `)
    expect(existsSync(emptyGitDir)).toBe(true)
  })

  // #44485 part 1b (@cto fae5f893): the census found 164 witness folders that hold files and no HEAD (125 of them
  // @dev5 fixtures); each stopped every walk that reached it. A witness only adds evidence, so one that fails to open
  // is excluded by name with its kind, size and mtime and the walk goes on: covered by the others, the store passes;
  // covered by nothing else, it is unknown and kept. The folder itself is never touched.
  test.each(["other witnesses cover the store", "the broken folder is the only witness"])(
    "a witness folder with files and no HEAD is excluded by name (%s)",
    async (mode) => {
      const fixture = threeStores("git-super-custody-nohead-witness-")
      const strayGitDir = join(tmp("aaa-git-super-custody-nohead-witness-"), "origin.git")
      mkdirSync(join(strayGitDir, "objects", "pack"), { recursive: true })
      writeFileSync(join(strayGitDir, "objects", "pack", "stray"), "xyz")
      // Untouched for an hour, as the census's fixtures are for weeks: a folder changed in the last ten minutes may be
      // mid-delete and keeps the vanish path (#42533's raced HEAD) instead.
      const hourAgo = new Date(Date.now() - 3_600_000)
      utimesSync(strayGitDir, hourAgo, hourAgo)
      const sidecarDir = tmp("git-super-custody-nohead-witness-sidecars-")
      const component = await componentOf([fixture.source.head], sidecarDir, "owned", {
        [fixture.source.head]: "commit",
      })
      const alone = mode === "the broken folder is the only witness"
      const result = await scanCustody(
        fixture.source.root,
        [component],
        [join(strayGitDir, "objects"), ...(alone ? [] : fixture.stores)],
        [],
        { sidecarDir, witnessWalk: "until-covered", witnessStoresAreCanonical: true },
      )
      // Covered by nothing else, the entry is blocked: kept, never retired.
      expect(result.status, result.detail).toBe(alone ? "blocked" : "pass")
      expect(result.vanishedAtRead).toBeUndefined()
      expect(result.detail).toContain(
        `${strayGitDir} (no HEAD witness, not openable as a repository, 1 file(s), 3 B, mtime `,
      )
      if (alone) expect(result.detail).toMatch(/have no durable witness/u)
      expect(existsSync(join(strayGitDir, "objects", "pack", "stray"))).toBe(true)
    },
  )

  test.each(["another witness survives", "only witness vanishes"])(
    "a witness store deleted mid-walk is dropped by name and the run finishes (%s)",
    async (mode) => {
      const fixture = threeStores("git-super-custody-midwalk-vanish-")
      const sidecarDir = tmp("git-super-custody-midwalk-vanish-sidecars-")
      const component = await componentOf([fixture.source.head], sidecarDir, "owned", {
        [fixture.source.head]: "commit",
      })
      const targetStore = fixture.stores[0] as string
      const targetGitDir = dirname(targetStore)
      const witnessList = mode === "another witness survives" ? fixture.stores : [targetStore]
      let deleted = false
      const deleteOnFormat: GitRun = (args, options) => {
        const gitDir = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? ""
        if (!deleted && args.includes("--show-object-format") && gitDir === targetGitDir) {
          deleted = true
          // raw-delete-allow: simulates another seat deleting its own worktree gitdir mid-walk.
          rmSync(targetGitDir, { recursive: true, force: true })
        }
        return defaultGitRun(args, options)
      }
      const result = await scanCustody(fixture.source.root, [component], witnessList, [], {
        sidecarDir,
        run: deleteOnFormat,
        witnessWalk: "until-covered",
        witnessStoresAreCanonical: true,
      })
      expect(deleted).toBe(true)
      expect(result.vanishedAtRead).toBeUndefined()
      expect(result.detail).toContain(`${targetStore} (vanished)`)
      expect(result.witnesses.map((witness) => witness.store)).not.toContain(targetStore)
      if (mode === "another witness survives") {
        expect(result.status, result.detail).toBe("pass")
      } else {
        expect(result.status, result.detail).toBe("blocked")
        expect(result.missing).toEqual([expect.objectContaining({ oid: fixture.source.head })])
      }
    },
  )

  test.each(["before readWitnessStore", "before objectFormat"])(
    "an unreadable (EACCES) witness store stays fatal, never dropped as vanished (%s)",
    async (phase) => {
      const fixture = threeStores("git-super-custody-eacces-")
      const sidecarDir = tmp("git-super-custody-eacces-sidecars-")
      const component = await componentOf([fixture.source.head], sidecarDir, "owned", {
        [fixture.source.head]: "commit",
      })
      const lockedStore = fixture.stores[0] as string
      const lockedGitDir = dirname(lockedStore)
      let locked = false
      const run: GitRun = (args, options) => {
        const gitDir = args.find((arg) => arg.startsWith("--git-dir="))?.slice("--git-dir=".length) ?? ""
        if (
          phase === "before objectFormat" &&
          !locked &&
          args.includes("--show-object-format") &&
          gitDir === lockedGitDir
        ) {
          locked = true
          chmodSync(lockedGitDir, 0o000)
        }
        return defaultGitRun(args, options)
      }
      if (phase === "before readWitnessStore") {
        locked = true
        chmodSync(lockedGitDir, 0o000)
      }
      try {
        const result = await scanCustody(fixture.source.root, [component], fixture.stores, [], {
          sidecarDir,
          run,
          witnessWalk: "until-covered",
          witnessStoresAreCanonical: true,
        })
        expect(locked).toBe(true)
        expect(result.status, result.detail).toBe("unknown")
        expect(result.vanishedAtRead).toBeUndefined()
        expect(result.detail).toContain(lockedGitDir)
        expect(result.detail).not.toContain("(vanished)")
      } finally {
        chmodSync(lockedGitDir, 0o755)
      }
    },
  )
})
