/**
 * @failure  a full clone turned shallow by `git fetch --depth=1` answers "not an ancestor" for merged history
 * @level    l2
 * @consumer hh 39361 (2026-11-28 /hh/hightea shallow incident): git super merge-base landed checks
 * @testonly none
 * @reach fs-walk <fixture-only: shallow clone of a mkdtempSync origin>
 */
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { superIsAncestor } from "../src/merge-base.ts"
import { advanceRepository, canonicalTmpdir, createRepository, git } from "./fixture.ts"

// @failure A full clone turned shallow by `git fetch --depth=1` hides merged history, and merge-base answers "false".
// 39361: on 2026-11-28 /hh/hightea went shallow this way and merged commits read as unmerged in all its worktrees.
describe("merge-base in a full clone turned shallow (39361)", () => {
  const roots: string[] = []
  afterEach(() => {
    // raw-delete-allow: test-owned mkdtemp scratch under the canonical tmpdir
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
  })

  function shallowClone(): { clone: string; older: string; tip: string } {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-shallow-"))
    roots.push(root)
    const origin = join(root, "origin")
    const clone = join(root, "clone")
    const older = createRepository(origin, "a.ts", "export const a = 1\n")
    git(root, "clone", "-q", `file://${origin}`, clone)
    const tip = advanceRepository(origin, "a.ts", "export const a = 2\n")
    git(clone, "fetch", "-q", "--depth=1", "origin", "main")
    expect(git(clone, "rev-parse", "--is-shallow-repository")).toBe("true")
    return { clone, older, tip }
  }

  test("refuses by name instead of answering not-merged", async () => {
    const { clone, older, tip } = shallowClone()
    await expect(async () => superIsAncestor({ repo: clone, ancestor: older, descendant: tip })).rejects.toThrow(
      /shallow/u,
    )
  })

  test("still answers yes inside the shallow boundary", async () => {
    const { clone, tip } = shallowClone()
    expect(superIsAncestor({ repo: clone, ancestor: tip, descendant: tip }).isAncestor).toBe(true)
  })
})
