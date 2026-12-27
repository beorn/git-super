/**
 * @failure git-super worktree remove leaves a component worktree behind when its checkout sits outside the removed
 *   parent and its registration lives under the parent's admin dir (#37579).
 * @level l1
 * @consumer yrd env close and every super remover; a leftover checkout has a .git pointing at a deleted gitdir
 * @reach fs-walk <fixture-only: isolated Git repositories and their retained children>
 * @testonly none
 */
import { existsSync, mkdirSync, readdirSync, renameSync, writeFileSync } from "node:fs"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import { dirname, join } from "node:path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { inspectPathHolderCensus } from "removely"
import { createGitWorktreeStore } from "../src/worktree.ts"
import { createLocalGitProcess } from "../src/process.ts"
import { runCli } from "../src/cli.ts"
import { superWorktreeRemove } from "../src/worktree-remove.ts"
import type { WorktreeRemovalProof } from "../src/worktree-removal.ts"
import {
  addNestedAlphaSubmodule,
  canonicalTmpdir,
  createProductFixture,
  git,
  retainRoot,
  retainedEntries,
} from "./fixture.ts"

vi.mock("removely", async (original) => ({
  ...(await original<typeof import("removely")>()),
  inspectPathHolderCensus: vi.fn(),
}))

/** One super worktree holding a component worktree whose checkout sits outside it, registered under its admin dir. */
function nestedFixture(root: string, kind: "outside" | "inside" | "submodule" = "outside") {
  const product = createProductFixture(root)
  const fixture = kind === "submodule" ? addNestedAlphaSubmodule(product) : product
  const target = join(root, "target")
  git(fixture.product, "worktree", "add", "--detach", target)
  git(target, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")
  const external = join(kind === "inside" ? target : root, "alpha-external")
  const excludes = join(root, "fixture-excludes")
  writeFileSync(excludes, "/alpha-external/\n/private.txt\n/node_modules\n")
  if (kind === "inside") git(target, "config", "core.excludesFile", excludes)
  git(join(target, "packages/alpha"), "worktree", "add", "-b", "task/external", external, "HEAD")
  git(external, "config", "core.excludesFile", excludes)
  const admin = git(external, "rev-parse", "--absolute-git-dir")
  expect(admin).toContain("/modules/")
  expect(admin).toContain("/worktrees/")
  return { fixture, target, external, admin }
}

describe("#37579 nested component worktree outside the removed parent", () => {
  beforeEach(() => {
    vi.mocked(inspectPathHolderCensus)
      .mockReset()
      .mockResolvedValue({
        holders: [],
        coverage: { platform: "darwin", mechanism: "lsof", complete: true },
      })
  })

  it.each(["cwd", "open file", "mapped file"] as const)(
    "preserves both checkouts when an outside checkout has a process holding %s",
    async (source) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-40869-live-"))
      try {
        const { fixture, target, external } = nestedFixture(root)
        // The external checkout is clean in both cases: an open descriptor is not a Git change.
        const file = JSON.stringify(join(external, ".git"))
        const openFile =
          source === "open file"
            ? `require("node:fs").openSync(${file}, "r");`
            : source === "mapped file"
              ? `globalThis.checkoutMap = Bun.mmap(${file});`
              : ""
        const kind = source === "cwd" ? "cwd" : source === "open file" ? "fd" : "map"
        const holder = Bun.spawn(
          [process.execPath, "-e", `${openFile} console.log("ready"); setInterval(() => {}, 1000);`],
          { cwd: source === "cwd" ? external : root, stdout: "pipe", stderr: "inherit" },
        )
        try {
          const reader = holder.stdout.getReader()
          try {
            const ready = await reader.read()
            expect(new TextDecoder().decode(ready.value)).toContain("ready")
          } finally {
            reader.releaseLock()
          }
          const real = await vi.importActual<typeof import("removely")>("removely")
          vi.mocked(inspectPathHolderCensus).mockImplementation(real.inspectPathHolderCensus)
          const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
          const removal = store.remove(target)
          await expect(removal).rejects.toThrow(external)
          await expect(removal).rejects.toThrow(`pid ${holder.pid} holds ${kind}`)
          expect(existsSync(join(target, ".git"))).toBe(true)
          expect(existsSync(join(external, ".git"))).toBe(true)
        } finally {
          holder.kill()
          await holder.exited
        }
      } finally {
        // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root.
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("preserves both checkouts and names the unreadable PID in the refusal proof", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-40869-incomplete-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      const unavailable = { exited: 0, denied: 0, missing: 0, ambiguous: 0, unanswered: 0 }
      const source = { readable: 0, notApplicable: 0, unavailable }
      const dependency = await vi.importActual<typeof import("removely")>("removely")
      const refusal =
        "census incomplete: 1 PID unreadable (12345)" +
        ("explainIncompleteCensus" in dependency ? "" : ": this Removely version cannot explain census gaps")
      vi.mocked(inspectPathHolderCensus).mockResolvedValue({
        holders: [],
        coverage: {
          platform: "linux",
          scope: "same-uid",
          procRoot: "/proc",
          complete: false,
          processes: {
            enumerated: 2,
            sameUid: 0,
            otherUid: 1,
            admitted: 1,
            inspected: 1,
            excluded: 1,
            zombie: 0,
            sourceDenied: 1,
            sourceUnanswered: 0,
            sourceMissing: 0,
            sourceAmbiguous: 0,
            unavailable,
          },
          sources: { cwd: source, exe: source, root: source, argv: source, maps: source, fd: source },
          unreadable: [
            {
              pid: 12345,
              denied: ["maps"],
              issues: [{ source: "maps", resource: "/proc/12345/maps", reason: "denied" }],
            },
          ],
        },
      })
      const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
      let proof: WorktreeRemovalProof | undefined
      await expect(
        store.remove(target, {
          retention: {
            root: retainRoot(root),
            report: (result) => {
              proof = result
            },
          },
        }),
      ).rejects.toThrow(`${external}: ${refusal}; checkout kept`)
      expect(inspectPathHolderCensus).toHaveBeenCalledWith(external, expect.objectContaining({ scope: "same-uid" }))
      expect(proof?.nestedCheckouts).toMatchObject([
        {
          path: external,
          disposition: "refused",
          holders: [],
          refusal,
          scopeExclusions: expect.arrayContaining(["other-UID processes: 1, not inspected"]),
        },
      ])
      expect(existsSync(join(target, ".git"))).toBe(true)
      expect(existsSync(join(external, ".git"))).toBe(true)
      expect(retainedEntries(retainRoot(root))).toEqual([])
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root.
      await rm(root, { recursive: true, force: true })
    }
  })

  it("retires a root with only an inside checkout without running a holder census", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-40869-inside-only-"))
    try {
      const { fixture, target, external } = nestedFixture(root, "inside")
      vi.mocked(inspectPathHolderCensus).mockRejectedValue(new Error("host-wide census unavailable"))
      const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
      await store.remove(target)
      expect(inspectPathHolderCensus).not.toHaveBeenCalled()
      expect(existsSync(target)).toBe(false)
      expect(existsSync(external)).toBe(false)
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root.
      await rm(root, { recursive: true, force: true })
    }
  })

  it("removes a contained checkout with derivable node_modules without forcing the child (#48867)", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-37579-clean-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      const sha = git(external, "rev-parse", "HEAD")
      mkdirSync(join(external, "node_modules"))
      writeFileSync(join(external, "node_modules", "generated.js"), "built")
      const gitProcess = createLocalGitProcess()
      const run = vi.spyOn(gitProcess, "run")
      const lines: string[] = []
      const store = createGitWorktreeStore({
        repo: fixture.product,
        gitProcess,
        report: (line) => lines.push(line),
      })
      let proof: WorktreeRemovalProof | undefined
      await store.remove(target, {
        derivable: { segments: ["node_modules"] },
        retention: {
          root: retainRoot(root),
          report: (result) => {
            proof = result
          },
        },
      })
      expect(existsSync(target)).toBe(false)
      expect(existsSync(external)).toBe(false)
      const removals = run.mock.calls.map(([request]) => request.args).filter((args) => args.includes("remove"))
      expect(removals.filter((args) => args.includes(external))).toEqual([expect.not.arrayContaining(["--force"])])
      expect(lines.join("")).toContain(`${external}: will remove (clean, contained)`)
      expect(lines.join("")).toContain(`${external}: removed (clean, contained)`)
      expect(proof?.nestedCheckouts).toMatchObject([
        { path: external, sha, insideRoot: false, disposition: "deleted", holders: [], censusAt: expect.any(String) },
      ])
      const retained = proof?.retention
      expect(retained?.kind).toBe("retained")
      if (retained?.kind !== "retained") throw new Error("the fixture did not create a retained manifest")
      expect(JSON.parse(await readFile(retained.manifest, "utf8"))).toMatchObject({
        nestedCheckouts: proof?.nestedCheckouts,
      })
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports an unavailable census and preserves the named checkout", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-40869-unavailable-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      vi.mocked(inspectPathHolderCensus).mockRejectedValue(new Error("procfs unavailable"))
      const result = await superWorktreeRemove({ repo: fixture.product, path: target, retain: retainRoot(root) })
      expect(result).toMatchObject({
        detail: { message: expect.stringContaining(`${external}: census incomplete (procfs unavailable)`) },
        proof: { nestedCheckouts: [{ path: external, disposition: "refused", holders: [] }] },
      })
      expect(existsSync(target)).toBe(true)
      expect(existsSync(external)).toBe(true)
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root.
      await rm(root, { recursive: true, force: true })
    }
  })

  it("reports a removed outside checkout when the staged root is restored", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-40869-partial-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      const component = join(target, "packages/alpha")
      const missing = join(root, "alpha-missing")
      git(component, "worktree", "add", "--detach", missing, "HEAD")
      renameSync(missing, join(root, "alpha-elsewhere"))
      const result = await superWorktreeRemove({
        repo: fixture.product,
        path: target,
        retain: retainRoot(root),
        checkStagedWorktree: async () => ({ ok: false, reason: "injected staged custody failure" }),
      })
      expect(result).toMatchObject({
        detail: { message: expect.stringContaining("injected staged custody failure") },
        proof: { nestedCheckouts: [{ path: external, disposition: "deleted", holders: [] }] },
      })
      const retained = result.proof?.retention
      if (retained?.kind !== "retained") throw new Error("the fixture did not create a retained manifest")
      expect(JSON.parse(await readFile(retained.manifest, "utf8"))).toMatchObject({
        nestedCheckouts: result.proof?.nestedCheckouts,
      })
      expect(existsSync(target)).toBe(true)
      expect(existsSync(external)).toBe(false)
      const registered = git(component, "worktree", "list", "--porcelain")
      expect(registered, "the removed checkout's own registration").not.toContain(external)
      expect(registered, "a missing folder's registration").toContain(missing)
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root.
      await rm(root, { recursive: true, force: true })
    }
  })

  it("preserves an outside checkout registered after the holder census", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-40869-new-checkout-"))
    try {
      const { fixture, target } = nestedFixture(root)
      const newCheckout = join(root, "late-child")
      const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
      await expect(
        store.remove(target, {
          beforeRemove: async () => {
            git(join(target, "packages/alpha"), "worktree", "add", "--detach", newCheckout, "HEAD")
          },
        }),
      ).rejects.toThrow(`${newCheckout}: outside nested checkout registered after holder census`)
      expect(existsSync(join(target, ".git"))).toBe(true)
      expect(existsSync(join(newCheckout, ".git"))).toBe(true)
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root.
      await rm(root, { recursive: true, force: true })
    }
  })

  it("keeps both checkouts when Git refuses a child with initialized submodules (#37970, #48867)", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-37579-submodule-component-"))
    try {
      const { fixture, target, external } = nestedFixture(root, "submodule")
      git(external, "-c", "protocol.file.allow=always", "submodule", "update", "--init", "--recursive")
      const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
      await expect(store.remove(target)).rejects.toThrow(/containing submodules|initialized submodule/i)
      expect(existsSync(join(target, ".git"))).toBe(true)
      expect(git(join(external, "apps/maddoc"), "rev-parse", "--show-toplevel")).toBe(join(external, "apps/maddoc"))
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root
      await rm(root, { recursive: true, force: true })
    }
  })

  it.each(["modified", "untracked", "ignored", "ignored file", "ignored dot", "late ignored"] as const)(
    "refuses %s work without deleting the parent or a clean sibling (#48867)",
    async (kind) => {
      const root = await mkdtemp(join(canonicalTmpdir(), "git-super-37579-dirty-"))
      try {
        const { fixture, target, external, admin } = nestedFixture(root)
        const sibling = join(root, "alpha-sibling")
        git(external, "worktree", "add", "--detach", sibling, "HEAD")
        const children = readdirSync(dirname(admin))
        const at = join(root, children[kind === "late ignored" ? 0 : 1]!)
        const file =
          kind === "modified"
            ? "alpha.ts"
            : kind === "untracked"
              ? "new.txt"
              : kind === "ignored file"
                ? "node_modules"
                : kind === "ignored dot"
                  ? "node_modules/.draft/note"
                  : "private.txt"
        let edited = false
        const edit = async () => {
          if (edited) return
          mkdirSync(dirname(join(at, file)), { recursive: true })
          writeFileSync(join(at, file), "work\n")
          edited = true
        }
        if (kind !== "late ignored") await edit()
        const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
        const removal = store.remove(target, { beforeRemove: edit, derivable: { segments: ["node_modules"] } })
        if (kind !== "late ignored") await expect(removal).rejects.toThrow("nested component worktree(s)")
        await expect(removal).rejects.toThrow(kind.includes("ignored") ? file : "dirty or untracked work")
        await expect(removal).rejects.toThrow(at)
        expect(await readFile(join(at, file), "utf8")).toBe("work\n")
        for (const path of [target, external, sibling]) expect(existsSync(join(path, ".git"))).toBe(true)
      } finally {
        // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it("refuses when the component HEAD is not reachable from a ref the store keeps", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-37579-unreachable-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      // A clean commit that only this worktree knows: commit, detach, then drop the branch through the store.
      git(external, "commit", "-q", "--allow-empty", "-m", "work only this checkout knows")
      const head = git(external, "rev-parse", "HEAD")
      git(external, "checkout", "-q", "--detach", "HEAD")
      const storePath = dirname(dirname(git(external, "rev-parse", "--absolute-git-dir")))
      git(storePath, "--git-dir=" + storePath, "update-ref", "-d", "refs/heads/task/external")
      expect(git(external, "rev-parse", "HEAD")).toBe(head)
      expect(git(storePath, "--git-dir=" + storePath, "for-each-ref", "--format=%(objectname)")).not.toContain(head)
      const store = createGitWorktreeStore({ repo: fixture.product, gitProcess: createLocalGitProcess() })
      const error = await store.remove(target).then(
        () => "",
        (cause: unknown) => String(cause),
      )
      expect(error).toContain("not reachable from a ref")
      expect(existsSync(target)).toBe(true)
      expect(existsSync(join(external, ".git"))).toBe(true)
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root
      await rm(root, { recursive: true, force: true })
    }
  })

  it("dry run names what it would remove and removes nothing", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-37579-dryrun-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      const lines: string[] = []
      const store = createGitWorktreeStore({
        repo: fixture.product,
        gitProcess: createLocalGitProcess(),
        report: (line) => lines.push(line),
      })
      await store.remove(target, { dryRun: true })
      expect(lines.join("")).toContain(`${external}: will remove (clean, contained)`)
      expect(lines.join("")).not.toContain("removed (clean, contained)")
      expect(existsSync(target)).toBe(true)
      expect(existsSync(join(external, ".git"))).toBe(true)
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root
      await rm(root, { recursive: true, force: true })
    }
  })

  it("carries --dry-run from the command line into the store", async () => {
    const root = await mkdtemp(join(canonicalTmpdir(), "git-super-37579-cli-dryrun-"))
    try {
      const { fixture, target, external } = nestedFixture(root)
      const out = {
        output: "",
        write(value: string) {
          this.output += value
          return true
        },
      }
      const err = { ...out, output: "" }
      const retained = retainRoot(root)
      const code = await runCli(
        ["--repo", fixture.product, "worktree", "remove", target, "--retain", retained, "--dry-run"],
        out,
        err,
      )
      expect(code, err.output).toBe(0)
      expect(out.output + err.output).toContain(`${external}: will remove (clean, contained)`)
      expect(err.output).not.toContain("removed (clean, contained)")
      expect(existsSync(target)).toBe(true)
      expect(existsSync(join(external, ".git"))).toBe(true)
      expect(retainedEntries(retained)).toEqual([])
    } finally {
      // raw-delete-allow: this isolated mkdtemp fixture owns every path beneath root
      await rm(root, { recursive: true, force: true })
    }
  })
})
