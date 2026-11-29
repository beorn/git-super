import { existsSync } from "node:fs"
import { mkdtemp, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { describe, expect, it } from "vitest"
import { canonicalTmpdir, createOwnedTmpRoot, ownedRootsInProcess, releaseOwnedTmpRoot } from "./owned-root.ts"

/**
 * @failure A stopped test run leaves its fixture in shared scratch, where the custody scan reads it (39424).
 * @level l0
 * @consumer git-super test fixtures
 * @testonly none
 */
describe("owned fixture roots", () => {
  it("releases a root on the completion path", async () => {
    const root = await createOwnedTmpRoot("git-super-owned-root-done-")
    expect(existsSync(root)).toBe(true)
    expect(ownedRootsInProcess()).toContain(root)
    await releaseOwnedTmpRoot(root)
    expect(existsSync(root)).toBe(false)
    expect(ownedRootsInProcess()).not.toContain(root)
  })

  it("sweeps a registered root when the run is stopped by SIGTERM", async () => {
    const scratch = await mkdtemp(join(canonicalTmpdir(), "git-super-owned-root-stop-"))
    try {
      const entry = new URL("./owned-root.ts", import.meta.url).href
      const script = join(scratch, "child.ts")
      await writeFile(
        script,
        `import { createOwnedTmpRoot } from ${JSON.stringify(entry)}\n` +
          `const root = await createOwnedTmpRoot("git-super-owned-root-child-")\n` +
          `process.stdout.write(root + "\\n")\n` +
          `await new Promise(() => {})\n`,
      )
      const child = Bun.spawn([process.execPath, script], {
        env: { ...process.env, TMPDIR: scratch },
        stdout: "pipe",
        stderr: "pipe",
      })
      const reader = child.stdout.getReader()
      let buffered = ""
      while (!buffered.includes("\n")) {
        const { value, done } = await reader.read()
        if (done) break
        buffered += new TextDecoder().decode(value)
      }
      const root = buffered.split("\n")[0]?.trim()
      if (!root || !existsSync(root)) {
        throw new Error(
          `child never created its fixture root: ${JSON.stringify(buffered)} ${await new Response(child.stderr).text()}`,
        )
      }
      expect(existsSync(root)).toBe(true)
      child.kill("SIGTERM")
      await child.exited
      expect(existsSync(root)).toBe(false)
    } finally {
      await releaseOwnedTmpRoot(scratch)
    }
  })
})
