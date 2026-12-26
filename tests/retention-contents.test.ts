/**
 * @failure Gate 4 subtracts borrowed objects as owned, samples the effective set, holds a whole
 * OID set in memory, misses a root OID the entry's own store no longer carries, or accepts a
 * successful git query whose stderr shows an ignored/unusable alternate as a complete read.
 * @level l1
 * @consumer the read-only retention verifier, gate 4; #27443(b)
 * @reach fs-walk <fixture-only: every case builds an mkdtempSync(tmpdir()) Git repo; no repository source tree is walked>
 * @testonly none
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Readable } from "node:stream"
import { afterEach, describe, expect, test, vi } from "vitest"
import { withGitEnvironment } from "../src/git.ts"
import {
  defaultGitRun,
  defaultGitStream,
  readReflogEntries,
  scanContentRoots,
  scanContents,
  type ContentsScan,
  type GitRun,
  type GitStreamFactory,
} from "../src/retention-contents.ts"
import {
  assertStreamComplete,
  gitLineStream,
  readLines,
  type GitLineStream,
  type GitStreamOutcome,
} from "../src/retention-stream.ts"
import { componentHeads } from "../src/retention-custody.ts"
import type { ManifestEntry } from "../src/worktree-removal.ts"

const cleanup: string[] = []
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

/** A canned line stream with a canned outcome: the fake `GitStreamFactory` these cases need. */
function lineStreamFrom(lines: readonly string[], outcome?: Partial<GitStreamOutcome>): GitLineStream {
  const bytes = lines.reduce((total, line) => total + Buffer.byteLength(line, "utf8") + 1, 0)
  return {
    lines: Readable.from(lines),
    outcome: Promise.resolve({
      code: outcome?.code ?? 0,
      bytes: outcome?.bytes ?? bytes,
      lines: outcome?.lines ?? lines.length,
      stderr: outcome?.stderr ?? "",
      timedOut: outcome?.timedOut ?? false,
      capped: outcome?.capped ?? false,
    }),
  }
}

function tmp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(path)
  return path
}

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Gate4",
  GIT_AUTHOR_EMAIL: "g4@example.test",
  GIT_COMMITTER_NAME: "Gate4",
  GIT_COMMITTER_EMAIL: "g4@example.test",
  GIT_TERMINAL_PROMPT: "0",
}

function git(cwd: string, args: readonly string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8", env: environment })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed in ${cwd}`)
  return result.stdout.trim()
}

function hashObject(cwd: string, content: string): string {
  const result = spawnSync("git", ["hash-object", "-w", "--stdin"], {
    cwd,
    input: content,
    encoding: "utf8",
    env: environment,
  })
  if (result.status !== 0) throw new Error(result.stderr)
  return result.stdout.trim()
}

/** A repo whose `.git` is the single component; `entries` only names it for componentsFromManifest. */
function repoWithCommit(prefix: string): { root: string; gitDir: string; head: string } {
  const root = tmp(prefix)
  git(root, ["init", "-q", "-b", "main"])
  writeFileSync(join(root, "a.txt"), "alpha\n")
  git(root, ["add", "a.txt"])
  git(root, ["commit", "-q", "-m", "first"])
  return { root, gitDir: join(root, ".git"), head: git(root, ["rev-parse", "HEAD"]) }
}

function componentEntries(component: string): Record<string, ManifestEntry> {
  return { [`${component}/objects/pack/example.pack`]: { kind: "file", sha256: "0".repeat(64) } as ManifestEntry }
}

async function atRiskOf(scan: ContentsScan): Promise<Array<{ oid: string; type: string; source: string }>> {
  const rows: Array<{ oid: string; type: string; source: string }> = []
  for await (const line of readLines(scan.components[0]!.atRiskSidecar.path)) {
    const [oid, type, source] = line.split("\t")
    rows.push({ oid: oid ?? "", type: type ?? "", source: source ?? "" })
  }
  return rows
}

function scan(
  copyRoot: string,
  entries: Record<string, ManifestEntry>,
  options: Partial<{
    run: GitRun
    stream: GitStreamFactory
    bounds: { maxEffectiveOids: number; componentMs: number }
    clock: () => number
    sourceMode: "retention" | "complete-commit"
    sources: readonly { component: string; gitDir: string; workTree: string }[]
    deadline: number
  }> = {},
): Promise<ContentsScan> {
  return scanContents(copyRoot, entries, [], { sidecarDir: tmp("git-super-contents-sidecars-"), ...options })
}

const ZERO = "0".repeat(40)

describe("retention contents scan — gate 4 (#27443(b))", () => {
  // Native custody readers must retain an explicit scoped policy without
  // inheriting ambient credential overrides. File-remote fixtures cannot catch
  // an ambient helper replacing the repository's declared helper.
  test.each(["capture", "stream"] as const)(
    "%s retains scoped Git policy without inheriting repository routing",
    async (mode) => {
      const { root } = repoWithCommit("git-super-retention-policy-")
      git(root, ["config", "credential.helper", "fixture-inherited"])
      const read = async (args: readonly string[]): Promise<string> => {
        const options = { env: { GIT_NO_LAZY_FETCH: "1" } }
        if (mode === "capture") {
          const result = defaultGitRun(["-C", root, ...args], options)
          expect(result.code, result.stderr).toBe(0)
          return result.stdout.trim()
        }
        const stream = defaultGitStream(["-C", root, ...args], options)
        const lines: string[] = []
        for await (const line of stream.lines) lines.push(line)
        const result = await stream.outcome
        expect(result.code, result.stderr).toBe(0)
        return lines.join("\n").trim()
      }
      vi.stubEnv("GIT_SUPER_AUTH_POLICY", undefined)
      vi.stubEnv("GIT_CONFIG_COUNT", "1")
      vi.stubEnv("GIT_CONFIG_KEY_0", "credential.helper")
      vi.stubEnv("GIT_CONFIG_VALUE_0", "fixture-ambient")
      try {
        await Promise.all(
          ["fixture-first", "fixture-second"].map((helper) =>
            withGitEnvironment(
              {
                ...process.env,
                GIT_DIR: join(root, "wrong-repository"),
                GIT_OBJECT_DIRECTORY: join(root, "wrong-objects"),
                GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, mode: "refuse", helper }),
              },
              async () => {
                await Promise.resolve()
                expect(await read(["config", "--get", "credential.helper"])).toBe(helper)
                expect(await read(["config", "--get", "protocol.ssh.allow"])).toBe("never")
                expect(await read(["rev-parse", "--show-toplevel"])).toBe(root)
              },
            ),
          ),
        )
        expect(await read(["config", "--get", "credential.helper"])).toBe("fixture-inherited")
      } finally {
        vi.unstubAllEnvs()
      }
    },
  )

  /**
   * @failure The shared reader loses no-message creation records, splits inside an ident, or silently skips malformed OIDs.
   * @level l1
   * @consumer Retention roots and Yrd environment provenance
   */
  test.each([
    { name: "creation without a TAB", row: `${ZERO} ${"a".repeat(40)} Test <test@example.test> 1 +0000`, message: "" },
    {
      name: "TAB in ident and colon in message",
      row: `${"a".repeat(40)} ${"b".repeat(40)} Test\tName <test@example.test> 2 -0700\tcommit: two words: detail`,
      message: "commit: two words: detail",
    },
    { name: "malformed next OID", row: `${ZERO} invalid Test <test@example.test> 1 +0000`, message: undefined },
  ])("reads shared reflog entries: $name", ({ row, message }) => {
    const path = join(tmp("git-super-reflog-"), "HEAD")
    writeFileSync(path, `${row}\n`)
    if (message === undefined) {
      expect(() => [...readReflogEntries(path)]).toThrow(`malformed reflog record in ${path}`)
    } else {
      expect([...readReflogEntries(path)]).toEqual([{ oldOid: row.slice(0, 40), newOid: row.slice(41, 81), message }])
    }
  })
  test("a loose unreferenced OID is at-risk and sourced as owned", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const blob = hashObject(root, "unique-bytes\n")
    const result = await scan(root, componentEntries(".git"))
    expect(result.status).toBe("pass")
    const component = result.components[0]!
    const rows = await atRiskOf(result)
    expect(rows.map((row) => row.oid)).toContain(blob)
    expect(rows.find((row) => row.oid === blob)!.source).toBe("owned")
    expect(component.atRisk).toBe(rows.length)
  })

  /**
   * @failure A retained store whose config still names its removed checkout (core.worktree) fails every root read with
   * "cannot chdir", so gate 4 refuses stores it could read (#34920, @cto 34920-ranking-and-bare-r2 §2).
   * @level l2
   * @consumer retire-batch gate 4 on Yrd retained module stores
   */
  test("a store whose core.worktree names a removed checkout reads the same roots as before the removal", async () => {
    const { root, gitDir, head } = repoWithCommit("git-super-contents-detached-")
    const blob = hashObject(root, "unique-bytes\n")
    const before = await scan(root, componentEntries(".git"))
    expect(before.status).toBe("pass")
    const beforeRows = await atRiskOf(before)
    // Relative and through missing parents, as the production stores record it ("../../../../../../var/wt/<env>/ag"):
    // a missing LEAF under an existing parent is tolerated by git and would not reproduce the refusal.
    const gone = "../../removed-env/nested/checkout"
    git(root, ["config", "--file", join(gitDir, "config"), "core.worktree", gone])
    const after = await scan(root, componentEntries(".git"))
    expect(after.detail ?? "").not.toContain("cannot chdir")
    expect(after.status).toBe("pass")
    expect(after.components[0]!.missingRoots).toBe(before.components[0]!.missingRoots)
    expect(after.components[0]!.atRisk).toBe(before.components[0]!.atRisk)
    expect(await atRiskOf(after)).toEqual(beforeRows)
    expect(beforeRows.map((row) => row.oid)).toContain(blob)
    // The context fix rewrites no config: the core.worktree evidence is still recorded.
    expect(readFileSync(join(gitDir, "config"), "utf8")).toContain(`worktree = ${gone}`)
    expect(head).toMatch(/^[0-9a-f]{40}$/)
  })
  /**
   * @failure Gate 4 read detached stores under `--bare`, which git 2.53 (the host's /usr/bin/git) still resolves against
   * the recorded core.worktree and dies on ("cannot chdir"), while 2.56 does not: the read depended on which git a PATH
   * resolved, and @dev/brain's runs kept 667 receipts (#34920). The test above passes on either context under 2.56,
   * so it cannot see a return to `--bare`.
   * @level l2
   * @consumer retire-batch gate 4 on Yrd retained module stores
   */
  test("a detached store is read with --work-tree on its own gitdir, never --bare", async () => {
    const { root, gitDir } = repoWithCommit("git-super-contents-detached-context-")
    git(root, ["config", "--file", join(gitDir, "config"), "core.worktree", "../../removed-env/nested/checkout"])
    const calls: string[][] = []
    const run: GitRun = (args, options) => {
      calls.push([...args])
      return defaultGitRun(args, options)
    }
    // #41781: the index is streamed, so its read is seen on the stream.
    const stream: GitStreamFactory = (args, options) => {
      if (args.includes("ls-files")) calls.push([...args])
      return gitLineStream(args, options)
    }
    const result = await scan(root, componentEntries(".git"), { run, stream })
    expect(result.status).toBe("pass")
    const reads = calls.filter((args) => args.includes(`--git-dir=${gitDir}`))
    expect(reads.map((args) => args.find((arg) => !arg.startsWith("--")))).toEqual(
      expect.arrayContaining(["for-each-ref", "rev-parse", "ls-files"]),
    )
    for (const args of reads) expect(args).toContain(`--work-tree=${gitDir}`)
    expect(calls.flat()).not.toContain("--bare")
  })
  test("a detached store that lost a root object stays blocked, not passed, after the context fix", async () => {
    const { root, gitDir } = repoWithCommit("git-super-contents-detached-lost-")
    const lost = hashObject(root, "index-only-root\n")
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${lost},only-in-index.txt`])
    rmSync(join(gitDir, "objects", lost.slice(0, 2), lost.slice(2)))
    git(root, ["config", "--file", join(gitDir, "config"), "core.worktree", "../../removed-env/nested/checkout"])
    const result = await scan(root, componentEntries(".git"))
    expect(result.detail ?? "").not.toContain("cannot chdir")
    expect(result.status).toBe("blocked")
  })
  test("a packed-only OID survives a repack and is still enumerated", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const blob = hashObject(root, "packed-bytes\n")
    git(root, ["repack", "-adq"])
    const result = await scan(root, componentEntries(".git"))
    expect(result.status).toBe("pass")
    expect((await atRiskOf(result)).map((row) => row.oid)).toContain(blob)
  })

  test("objects borrowed through a surviving alternate are subtracted, never counted as owned", async () => {
    const lender = repoWithCommit("git-super-contents-lender-")
    const borrower = tmp("git-super-contents-borrower-")
    git(borrower, ["init", "-q", "-b", "main"])
    mkdirSync(join(borrower, ".git", "objects", "info"), { recursive: true })
    writeFileSync(join(borrower, ".git", "objects", "info", "alternates"), `${join(lender.root, ".git", "objects")}\n`)
    writeFileSync(join(borrower, ".git", "refs", "heads", "borrowed"), `${lender.head}\n`)
    const result = await scan(borrower, componentEntries(".git"))
    expect(result.status).toBe("pass")
    expect(result.components[0]!.effective).toBeGreaterThan(0)
    expect(result.components[0]).not.toHaveProperty("gitDir")
    expect(result.components[0]!.atRisk).toBe(0)
    expect((await atRiskOf(result)).map((row) => row.oid)).not.toContain(lender.head)
  })

  test("complete-commit mode marks borrowed commits this environment references, and owned dangles, but not lender debris", async () => {
    const lender = repoWithCommit("git-super-contents-complete-lender-")
    writeFileSync(join(lender.root, "b.txt"), "beta\n")
    git(lender.root, ["add", "b.txt"])
    git(lender.root, ["commit", "-q", "-m", "second"])
    const unborrowed = git(lender.root, ["rev-parse", "HEAD"])
    const borrower = tmp("git-super-contents-complete-borrower-")
    git(borrower, ["init", "-q", "-b", "main"])
    mkdirSync(join(borrower, ".git", "objects", "info"), { recursive: true })
    writeFileSync(join(borrower, ".git", "objects", "info", "alternates"), `${join(lender.root, ".git", "objects")}\n`)
    writeFileSync(join(borrower, ".git", "refs", "heads", "borrowed"), `${lender.head}\n`)
    // An owned commit in the borrower's own store, reachable from no root: the removal destroys it.
    const owned = git(borrower, ["commit-tree", `${lender.head}^{tree}`, "-m", "owned dangling"])
    const source = [{ component: "component-a", gitDir: join(borrower, ".git"), workTree: borrower }]
    const complete = await scan(borrower, {}, { sourceMode: "complete-commit", sources: source })
    const retained = await scan(borrower, componentEntries(".git"))
    expect(complete.status).toBe("pass")
    expect(complete.components[0]?.gitDir).toBe(join(borrower, ".git"))
    const atRisk = (await atRiskOf(complete)).map((row) => row.oid)
    // Borrowed but referenced by this environment's own ref: still at risk, exactly as before the ruling.
    expect(atRisk).toContain(lender.head)
    // Owned and dangling: the removal destroys it, so it stays at risk whatever any lender holds.
    expect(atRisk).toContain(owned)
    // Borrowed and referenced by nothing here: this removal un-references nothing, so it is lender debris.
    expect(atRisk).not.toContain(unborrowed)
    expect((await atRiskOf(complete)).every((row) => row.type === "commit")).toBe(true)
    expect(retained.status).toBe("pass")
    expect((await atRiskOf(retained)).map((row) => row.oid)).not.toContain(lender.head)
  })

  test("complete-commit mode keeps a root the store lost a root-integrity refusal, never a walk failure", async () => {
    const { root, gitDir } = repoWithCommit("git-super-contents-complete-lost-root-")
    const ghost = "c".repeat(40)
    writeFileSync(join(gitDir, "refs", "heads", "ghost"), `${ghost}\n`)
    const result = await scan(
      root,
      {},
      {
        sourceMode: "complete-commit",
        sources: [{ component: "component-a", gitDir, workTree: root }],
      },
    )
    // `rev-list --missing=print` reports the absent root instead of aborting the walk, so the
    // existing root check still answers `blocked` with the OID rather than `unknown`.
    expect(result.status).toBe("blocked")
    expect(result.components[0]!.missingRootsSample).toContain(ghost)
  })

  test("complete-commit mode is unknown when the store lost an ancestor its own roots reach", async () => {
    const { root, gitDir, head: first } = repoWithCommit("git-super-contents-complete-lost-ancestor-")
    writeFileSync(join(root, "b.txt"), "beta\n")
    git(root, ["add", "b.txt"])
    git(root, ["commit", "-q", "-m", "second"])
    // Expire the reflog so the lost commit is reachable from a root only as a parent: `blocked`
    // would blame a root, and a partial closure must never pass as a complete at-risk set.
    git(root, ["reflog", "expire", "--expire=now", "--all"])
    rmSync(join(gitDir, "objects", first.slice(0, 2), first.slice(2)))
    const result = await scan(
      root,
      {},
      {
        sourceMode: "complete-commit",
        sources: [{ component: "component-a", gitDir, workTree: root }],
      },
    )
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain(first)
  })

  test("complete-commit mode refuses an empty source inventory", async () => {
    const result = await scan(
      tmp("git-super-contents-empty-sources-"),
      {},
      {
        sourceMode: "complete-commit",
        sources: [],
      },
    )
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("source inventory is empty")
  })

  test("complete-commit mode bounds reflog records before sorting roots", async () => {
    const { root } = repoWithCommit("git-super-contents-complete-reflog-bound-")
    const result = await scan(
      root,
      {},
      {
        sourceMode: "complete-commit",
        sources: [{ component: "component-a", gitDir: join(root, ".git"), workTree: root }],
        bounds: { maxEffectiveOids: 0, componentMs: 10_000 },
      },
    )
    expect(result.status).toBe("unknown")
    expect(
      [join(root, ".git", "logs", "HEAD"), join(root, ".git", "logs", "refs", "heads", "main")].map(
        (path) => `${path} exceeds the 0-line bound`,
      ),
    ).toContain(result.detail)
  })

  test("a dangling alternate is unknown, never a silent skip", async () => {
    const borrower = tmp("git-super-contents-")
    git(borrower, ["init", "-q", "-b", "main"])
    mkdirSync(join(borrower, ".git", "objects", "info"), { recursive: true })
    writeFileSync(join(borrower, ".git", "objects", "info", "alternates"), `${join(borrower, "gone", "objects")}\n`)
    const result = await scan(borrower, componentEntries(".git"))
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain(join(borrower, "gone", "objects"))
  })

  test("a malformed cat-file row is unknown, never a silent skip", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const stream: GitStreamFactory = (args, options) =>
      args.includes("cat-file") ? lineStreamFrom(["not-an-oid blob 3"]) : gitLineStream(args, options)
    const result = await scan(root, componentEntries(".git"), { stream })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("malformed cat-file row")
  })

  test("a root OID the entry's own store no longer carries is blocked with its sidecar", async () => {
    const { root, gitDir } = repoWithCommit("git-super-contents-")
    writeFileSync(join(gitDir, "refs", "heads", "ghost"), `${"a".repeat(40)}\n`)
    const result = await scan(root, componentEntries(".git"))
    expect(result.status).toBe("blocked")
    expect(result.detail).toContain("no longer carries")
    const component = result.components[0]!
    expect(component.missingRoots).toBe(1)
    expect(component.missingRootsSample).toContain("a".repeat(40))
    expect(component.missingRootsSidecar).toBeDefined()
    expect(result.detail).toContain("a".repeat(40))
  })

  test("a gitlink index OID is checked by its child store, while ordinary index OIDs remain roots", async () => {
    const { root } = repoWithCommit("git-super-contents-gitlink-index-")
    const childCommit = "a".repeat(40)
    const missingBlob = "b".repeat(40)
    git(root, ["update-index", "--add", "--cacheinfo", `160000,${childCommit},child`])
    git(root, ["update-index", "--add", "--cacheinfo", `100644,${missingBlob},missing.txt`])

    const result = await scan(root, componentEntries(".git"))
    expect(result.status).toBe("blocked")
    expect(result.components[0]!.missingRoots).toBe(1)
    expect(result.components[0]!.missingRootsSample).toEqual([missingBlob])
  })

  test("the creation reflog's zero OIDs are excluded, never missing roots", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const result = await scan(root, componentEntries(".git"))
    expect(result.status).toBe("pass")
    expect(result.components[0]!.missingRoots).toBe(0)
    expect(result.components[0]!.missingRootsSample).not.toContain(ZERO)
  })

  test("the per-component bound is unknown with the observed count, not truncation", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    let ticks = 0
    const result = await scan(root, componentEntries(".git"), {
      bounds: { maxEffectiveOids: 4_000_000, componentMs: 0 },
      clock: () => (ticks += 1000),
    })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("component bound")
  })

  test("an exhausted shared proof deadline is unknown before a component query", async () => {
    const { root } = repoWithCommit("git-super-contents-deadline-")
    const result = await scan(root, componentEntries(".git"), { deadline: 0 })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("shared proof deadline")
  })

  /**
   * #41781 (@cto edcbfc6d): on 12-06 every nightly entry was kept unknown with "yrd: Process timeoutMs must be a positive
   * integer". The batch's clock is performance.now, so once the shared deadline is tighter than the component bound the
   * timeout is a fraction. Converting it to whole ms is the process port's job (yrd's adaptProcessGit, one home); what a
   * gate owes the port is a live budget: every timeout positive and finite, and a spent one stopped before the call.
   */
  test("a shared deadline tighter than the component bound hands every Git child a positive, finite timeout (#41781)", async () => {
    const { root } = repoWithCommit("git-super-contents-live-budget-")
    const timeouts: number[] = []
    const refuse = (timeoutMs: number | undefined): void => {
      if (timeoutMs === undefined) return
      timeouts.push(timeoutMs)
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
        throw new RangeError(`a spent or unbounded timeout reached the port: ${String(timeoutMs)}`)
    }
    const run: GitRun = (args, options = {}) => {
      refuse(options.timeoutMs)
      return defaultGitRun(args, options)
    }
    const stream: GitStreamFactory = (args, options = {}) => {
      refuse(options.timeoutMs)
      return defaultGitStream(args, options)
    }
    let now = 1000.25
    const result = await scan(root, componentEntries(".git"), {
      run,
      stream,
      clock: () => (now += 0.5),
      deadline: 61_000.7,
    })
    expect(result.detail ?? "").not.toContain("reached the port")
    expect(result.status).toBe("pass")
    expect(timeouts.length).toBeGreaterThan(0)
    expect(
      timeouts.some((timeoutMs) => !Number.isInteger(timeoutMs)),
      "the fractional case this pins",
    ).toBe(true)
  })

  test("componentHeads under a fractional deadline hands the port live budgets, and a spent one starts no child (#41781)", async () => {
    const { gitDir, head } = repoWithCommit("git-super-heads-live-budget-")
    const timeouts: number[] = []
    const run: GitRun = (args, options = {}) => {
      if (options.timeoutMs !== undefined) {
        timeouts.push(options.timeoutMs)
        if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) {
          throw new RangeError(`a spent or unbounded timeout reached the port: ${String(options.timeoutMs)}`)
        }
      }
      return defaultGitRun(args, options)
    }
    let now = 1000.25
    const census = await componentHeads(run, gitDir, 61_000.7, () => (now += 0.5))
    expect(census.heads).toContain(head)
    expect(timeouts.length).toBeGreaterThan(0)
    expect(
      timeouts.some((timeoutMs) => !Number.isInteger(timeoutMs)),
      "the fractional case this pins",
    ).toBe(true)
    timeouts.length = 0
    await expect(componentHeads(run, gitDir, 1000, () => 1000.5)).rejects.toThrow("shared proof deadline is exhausted")
    expect(timeouts).toEqual([])
  })

  test("a hung git child is killed at the requested timeout, never blocking the scan", async () => {
    const bin = tmp("git-super-contents-bin-")
    writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 5\n", { mode: 0o755 })
    const savedPath = process.env.PATH
    process.env.PATH = `${bin}:${savedPath ?? ""}`
    const startedAt = Date.now()
    try {
      const result = defaultGitRun(["--version"], { timeoutMs: 300 })
      expect(result.timedOut).toBe(true)
      expect(result.code).not.toBe(0)
      expect(Date.now() - startedAt).toBeLessThan(3_000)
    } finally {
      process.env.PATH = savedPath
    }
  })

  test("scanContents hands every stream the remaining component budget and maps a timeout to unknown", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const seen: Array<number | undefined> = []
    const stream: GitStreamFactory = (args, options) => {
      seen.push(options?.timeoutMs)
      return lineStreamFrom([], { code: 1, timedOut: true, stderr: "git cat-file timed out" })
    }
    const result = await scan(root, componentEntries(".git"), {
      stream,
      bounds: { maxEffectiveOids: 4_000_000, componentMs: 5_000 },
    })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("component bound")
    expect(seen.length).toBeGreaterThan(0)
    expect(seen.every((value) => value !== undefined && value > 0 && value <= 5_000)).toBe(true)
  })

  test("a capped object list is unknown through the one stream rule, never a partial certificate", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const stream: GitStreamFactory = (args, options) =>
      args.includes("cat-file") ? lineStreamFrom([], { capped: true }) : gitLineStream(args, options)
    const result = await scan(root, componentEntries(".git"), { stream })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("cap")
  })

  test("an effective set one over the declared cap is unknown, not a pass (the real stream boundary)", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    hashObject(root, "over-cap\n")
    const total = git(root, ["cat-file", "--batch-all-objects", "--batch-check"])
      .split("\n")
      .filter((line) => line !== "").length
    expect(total).toBeGreaterThan(1)
    const over = await scan(root, componentEntries(".git"), {
      bounds: { maxEffectiveOids: total - 1, componentMs: 120_000 },
    })
    expect(over.status).toBe("unknown")
    expect(over.detail).toContain("cap")
    const at = await scan(root, componentEntries(".git"), {
      bounds: { maxEffectiveOids: total, componentMs: 120_000 },
    })
    expect(at.status).toBe("pass")
    expect(at.components[0]!.effective).toBe(total)
  })

  test("a successful cat-file stream that wrote to stderr is unknown through the one stream rule", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const stream: GitStreamFactory = (args, options) =>
      args.includes("cat-file")
        ? lineStreamFrom([`${ZERO} blob 3`], {
            stderr: "error: unable to normalize alternate object path: /gone",
          })
        : gitLineStream(args, options)
    const result = await scan(root, componentEntries(".git"), { stream })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain("stderr")
  })

  test.skipIf(process.getuid?.() === 0)(
    "a real git cat-file stream that warns on stderr is refused at the stream boundary",
    async () => {
      // Git warns and still exits 0 when an alternate directory cannot be read, and the stdout that
      // follows is shorter than the store. The claim here is deliberately the STREAM boundary: a
      // scan-level fixture cannot isolate it, because the independent-store stream runs
      // `--git-dir=<alternate>/..`, which turns the same unusable target into a non-zero fatal and
      // makes the pre-fix scan unknown for an unrelated cause (measured: a plain unreadable target
      // yields `fatal: not a git repository` before the fix). The healthy control proves the
      // discriminator is the stderr, not the fixture layout.
      const messages = { timedOut: "deadline", capped: "cap", failed: "failed", warned: "warned" }
      const drain = async (iterable: AsyncIterable<string>): Promise<void> => {
        for await (const _line of iterable) void _line
      }
      const { root, gitDir } = repoWithCommit("git-super-contents-")
      const target = join(root, "locked-store")
      mkdirSync(target)
      chmodSync(target, 0o000)
      try {
        mkdirSync(join(gitDir, "objects", "info"), { recursive: true })
        writeFileSync(join(gitDir, "objects", "info", "alternates"), `${target}\n`)
        const broken = gitLineStream([
          `--git-dir=${gitDir}`,
          `--work-tree=${root}`,
          "cat-file",
          "--batch-all-objects",
          "--batch-check",
        ])
        await drain(broken.lines)
        const brokenOutcome = await broken.outcome
        expect(brokenOutcome.code).toBe(0)
        expect(brokenOutcome.stderr).toContain("Permission denied")
        expect(() => assertStreamComplete(brokenOutcome, messages)).toThrow(/warned/u)
      } finally {
        chmodSync(target, 0o755)
      }
      const { root: healthy } = repoWithCommit("git-super-contents-")
      const ok = gitLineStream([
        `--git-dir=${join(healthy, ".git")}`,
        `--work-tree=${healthy}`,
        "cat-file",
        "--batch-all-objects",
        "--batch-check",
      ])
      await drain(ok.lines)
      const okOutcome = await ok.outcome
      expect(okOutcome.code).toBe(0)
      expect(okOutcome.stderr).toBe("")
      expect(() => assertStreamComplete(okOutcome, messages)).not.toThrow()
    },
  )

  test("every component root query, the streamed index included, carries the remaining component budget", async () => {
    const { root } = repoWithCommit("git-super-contents-")
    const seen: Array<{ args: string; timeoutMs: number | undefined }> = []
    const run: GitRun = (args, options) => {
      seen.push({ args: args.join(" "), timeoutMs: options?.timeoutMs })
      return defaultGitRun(args, options)
    }
    const result = await scan(root, componentEntries(".git"), {
      run,
      stream: (args, options) => {
        if (args.includes("ls-files")) seen.push({ args: args.join(" "), timeoutMs: options?.timeoutMs })
        return gitLineStream(args, options)
      },
      bounds: { maxEffectiveOids: 4_000_000, componentMs: 120_000 },
    })
    expect(result.status).toBe("pass")
    for (const query of ["for-each-ref", "rev-parse", "ls-files"]) {
      expect(seen.some((entry) => entry.args.includes(query))).toBe(true)
    }
    expect(seen.every((entry) => typeof entry.timeoutMs === "number" && entry.timeoutMs > 0)).toBe(true)
  })

  test("a TERM-refusing git child is still killed at the deadline with a nonzero status", async () => {
    const bin = tmp("git-super-contents-bin-")
    writeFileSync(join(bin, "git"), "#!/bin/sh\ntrap '' TERM\nexec sleep 3\n", { mode: 0o755 })
    const savedPath = process.env.PATH
    process.env.PATH = `${bin}:${savedPath ?? ""}`
    const startedAt = Date.now()
    try {
      const result = defaultGitRun(["--version"], { timeoutMs: 100 })
      expect(result.timedOut).toBe(true)
      expect(result.code).not.toBe(0)
      expect(Date.now() - startedAt).toBeLessThan(1_500)
    } finally {
      process.env.PATH = savedPath
    }
  })

  test("a healthy git child keeps its own zero status and is not marked timedOut", async () => {
    const result = defaultGitRun(["--version"])
    expect(result.code).toBe(0)
    expect(result.timedOut).toBeFalsy()
    expect(result.stdout).toMatch(/^git version/u)
  })
})

/**
 * @failure Gate 4 counts origin's mirrored knowledge (remote-tracking refs, their reflogs, FETCH_HEAD)
 * as this environment's roots, so a landed environment holding a borrowed commit only a mirror names
 * can never be retired; or the narrowing drops a local root or an owned commit along with them.
 * @level l1
 * @consumer the yrd environment sweep's removal gate, gates 4 and 5; #31771 (@cto aacb2ac9)
 */
describe("retention contents roots — origin's mirrors are not roots (#31771)", () => {
  /** A lender with one commit and an empty borrower that reads the lender's objects through an alternate. */
  function borrowerOf(prefix: string): { lender: string; borrowed: string; borrower: string; gitDir: string } {
    const lender = repoWithCommit(`${prefix}lender-`)
    const borrower = tmp(`${prefix}borrower-`)
    git(borrower, ["init", "-q", "-b", "main"])
    mkdirSync(join(borrower, ".git", "objects", "info"), { recursive: true })
    writeFileSync(join(borrower, ".git", "objects", "info", "alternates"), `${join(lender.root, ".git", "objects")}\n`)
    return { lender: lender.root, borrowed: lender.head, borrower, gitDir: join(borrower, ".git") }
  }

  function completeScan(borrower: string, gitDir: string): Promise<ContentsScan> {
    return scan(
      borrower,
      {},
      { sourceMode: "complete-commit", sources: [{ component: "component-a", gitDir, workTree: borrower }] },
    )
  }

  function reflogLine(oid: string): string {
    return `${ZERO} ${oid} Gate4 <g4@example.test> 1 +0000\tfetch: storing head\n`
  }

  test("a borrowed commit reachable only from refs/remotes/origin/x is not at risk", async () => {
    const { borrowed, borrower, gitDir } = borrowerOf("git-super-roots-remote-")
    git(borrower, ["update-ref", "refs/remotes/origin/x", borrowed])
    const result = await completeScan(borrower, gitDir)
    expect(result.status).toBe("pass")
    expect((await atRiskOf(result)).map((row) => row.oid)).not.toContain(borrowed)
  })

  test("the same commit with its bytes in the environment's own store is at risk", async () => {
    const { borrowed, borrower, gitDir } = borrowerOf("git-super-roots-owned-")
    const owned = git(borrower, ["commit-tree", `${borrowed}^{tree}`, "-m", "owned, named only by a mirror"])
    git(borrower, ["update-ref", "refs/remotes/origin/x", owned])
    const result = await completeScan(borrower, gitDir)
    expect(result.status).toBe("pass")
    // At risk before and after the narrowing: only its source label changes (a mirror ref, then owned).
    expect((await atRiskOf(result)).map((row) => row.oid)).toContain(owned)
  })

  test("OIDs only in logs/refs/remotes/origin/x are not roots, so a lost one does not block", async () => {
    const { borrowed, borrower, gitDir } = borrowerOf("git-super-roots-remote-reflog-")
    const lost = "d".repeat(40)
    mkdirSync(join(gitDir, "logs", "refs", "remotes", "origin"), { recursive: true })
    writeFileSync(join(gitDir, "logs", "refs", "remotes", "origin", "x"), reflogLine(borrowed) + reflogLine(lost))
    const result = await completeScan(borrower, gitDir)
    expect(result.status).toBe("pass")
    expect(result.components[0]!.missingRoots).toBe(0)
    expect((await atRiskOf(result)).map((row) => row.oid)).not.toContain(borrowed)
  })

  test("a commit only in FETCH_HEAD is not a root", async () => {
    const { borrowed, borrower, gitDir } = borrowerOf("git-super-roots-fetch-head-")
    writeFileSync(
      join(gitDir, "FETCH_HEAD"),
      `${borrowed}\t\tbranch 'x' of origin\n${"e".repeat(40)}\tnot-for-merge\tbranch 'y'\n`,
    )
    const result = await completeScan(borrower, gitDir)
    expect(result.status).toBe("pass")
    expect(result.components[0]!.missingRoots).toBe(0)
    expect((await atRiskOf(result)).map((row) => row.oid)).not.toContain(borrowed)
  })

  test.each([
    { root: "ORIG_HEAD", place: (gitDir: string, oid: string) => writeFileSync(join(gitDir, "ORIG_HEAD"), `${oid}\n`) },
    {
      root: "logs/HEAD",
      place: (gitDir: string, oid: string) => {
        mkdirSync(join(gitDir, "logs"), { recursive: true })
        writeFileSync(join(gitDir, "logs", "HEAD"), reflogLine(oid))
      },
    },
  ])("a borrowed commit named only by $root is still a root, unchanged", async ({ place }) => {
    const { borrowed, borrower, gitDir } = borrowerOf("git-super-roots-local-")
    place(gitDir, borrowed)
    const result = await completeScan(borrower, gitDir)
    expect(result.status).toBe("pass")
    expect((await atRiskOf(result)).map((row) => row.oid)).toContain(borrowed)
  })

  test("a missing local root still blocks, even when a remote-tracking ref names the same OID", async () => {
    const { borrower, gitDir } = borrowerOf("git-super-roots-missing-")
    const ghost = "c".repeat(40)
    writeFileSync(join(gitDir, "refs", "heads", "ghost"), `${ghost}\n`)
    mkdirSync(join(gitDir, "refs", "remotes", "origin"), { recursive: true })
    writeFileSync(join(gitDir, "refs", "remotes", "origin", "ghost"), `${ghost}\n`)
    const result = await completeScan(borrower, gitDir)
    expect(result.status).toBe("blocked")
    expect(result.components[0]!.missingRootsSample).toEqual([ghost])
  })
})

describe("gate 4 never parses an incomplete read (#41781)", () => {
  test("a root query that exited 0 with its runner's failure is unknown, naming the failure", async () => {
    const { root } = repoWithCommit("git-super-contents-truncated-")
    const failure = "capture truncated (stdout: 1934361 of 18711577 bytes dropped past the 16777216-byte capture limit)"
    const run: GitRun = async (args, options) => {
      const result = await defaultGitRun(args, options)
      return args.includes("rev-parse") ? { ...result, failure } : result
    }
    const result = await scan(root, componentEntries(".git"), { run, stream: gitLineStream })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain(failure)
  })

  test("the index is streamed, so a large index is read whole rather than through a capture", async () => {
    const { root } = repoWithCommit("git-super-contents-streamed-index-")
    const captured: string[] = []
    const run: GitRun = (args, options) => {
      captured.push(args.join(" "))
      return defaultGitRun(args, options)
    }
    let streamed = 0
    const stream: GitStreamFactory = (args, options) => {
      if (args.includes("ls-files")) streamed += 1
      return gitLineStream(args, options)
    }
    const result = await scan(root, componentEntries(".git"), { run, stream })
    expect(result.status).toBe("pass")
    expect(streamed).toBe(1)
    expect(captured.some((args) => args.includes("ls-files"))).toBe(false)
  })

  test.each([
    ["after a good row", [`100644 ${"a".repeat(40)} 0\tone.txt`]],
    ["before any row", []],
  ])("an index read that fails %s is unknown, never a store without an index (#48697)", async (_, rows) => {
    const { root } = repoWithCommit("git-super-contents-failed-index-")
    const stderr = "fatal: .git/index: index file open failed: Permission denied"
    const stream: GitStreamFactory = (args, options) =>
      args.includes("ls-files") ? lineStreamFrom(rows, { code: 128, stderr }) : gitLineStream(args, options)
    const result = await scan(root, componentEntries(".git"), { run: defaultGitRun, stream })
    expect(result.status).toBe("unknown")
    expect(result.detail).toContain(stderr)
  })

  test("a store without an index still passes", async () => {
    const { root } = repoWithCommit("git-super-contents-no-index-")
    rmSync(join(root, ".git", "index"))
    expect((await scan(root, componentEntries(".git"), {})).status).toBe("pass")
  })

  test("an index stream cut at its row cap is unknown, never a partial root set", async () => {
    const { root } = repoWithCommit("git-super-contents-capped-index-")
    const stream: GitStreamFactory = (args, options) =>
      args.includes("ls-files")
        ? lineStreamFrom([`100644 ${"a".repeat(40)} 0\tone.txt`], { capped: true })
        : gitLineStream(args, options)
    const result = await scan(root, componentEntries(".git"), { run: defaultGitRun, stream })
    expect(result.status).toBe("unknown")
    expect(result.detail).toMatch(/ls-files --stage in .* ran past/u)
  })
})

/**
 * #42533 (@cto 4210a511): on the redundancy fast path gate 4 checks only the roots. One batch-check over the root oids
 * answers the missing-roots refusal, the full object ledger is never read, and the sorted root set's digest is what
 * the held pass compares, so work written between the passes is seen directly.
 */
describe("gate 4 roots-only scan (#42533)", () => {
  function scanRoots(copyRoot: string, entries: Record<string, ManifestEntry>, stream?: GitStreamFactory) {
    return scanContentRoots(copyRoot, entries, [], {
      sidecarDir: tmp("git-super-roots-sidecars-"),
      ...(stream === undefined ? {} : { stream }),
    })
  }

  function spy(): { stream: GitStreamFactory; calls: string[][] } {
    const calls: string[][] = []
    return {
      calls,
      stream: (args, options) => {
        calls.push([...args])
        return gitLineStream(args, options)
      },
    }
  }

  test("checks the roots without reading every object, and says the ledger was not built", async () => {
    const { root } = repoWithCommit("git-super-roots-")
    const { stream, calls } = spy()
    const result = await scanRoots(root, componentEntries(".git"), stream)
    expect(result.status, result.detail).toBe("pass")
    expect(calls.filter((args) => args.includes("--batch-all-objects"))).toEqual([])
    const component = result.components[0]!
    expect(component).toMatchObject({ component: ".git", ledger: "not-built", missingRoots: 0 })
    expect(component.rootsDigest).toMatch(/^[0-9a-f]{64}$/u)
    expect("effective" in component).toBe(false)
  })

  test("refuses a root the store no longer carries, as the full scan does", async () => {
    const { root, gitDir } = repoWithCommit("git-super-roots-")
    writeFileSync(join(gitDir, "refs", "heads", "ghost"), `${"a".repeat(40)}\n`)
    const result = await scanRoots(root, componentEntries(".git"))
    expect(result.status).toBe("blocked")
    expect(result.detail).toContain("no longer carries")
    const component = result.components[0]!
    expect(component.missingRoots).toBe(1)
    expect(component.missingRootsSample).toEqual(["a".repeat(40)])
    expect(component.missingRootsSidecar).toBeDefined()
  })

  test("keeps the same digest for an untouched store and changes it when a commit and a ref are written", async () => {
    const { root } = repoWithCommit("git-super-roots-")
    const digest = async () => (await scanRoots(root, componentEntries(".git"))).components[0]!.rootsDigest
    const first = await digest()
    expect(await digest()).toBe(first)
    const tree = git(root, ["rev-parse", "HEAD^{tree}"])
    const commit = git(root, ["commit-tree", tree, "-p", "HEAD", "-m", "late work"])
    git(root, ["update-ref", "refs/heads/late", commit])
    expect(await digest()).not.toBe(first)
  })

  test("the full scan carries the roots digest beside its ledger", async () => {
    const { root } = repoWithCommit("git-super-roots-")
    const full = (await scan(root, componentEntries(".git"))).components[0]!
    const roots = (await scanRoots(root, componentEntries(".git"))).components[0]!
    expect(full.ledger).toBe("built")
    expect(full.rootsDigest).toBe(roots.rootsDigest)
  })
})
