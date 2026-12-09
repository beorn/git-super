/**
 * hh #42237: Yrd counts a round's remote calls from git's trace2 event log, and every live queue runs under an
 * authentication policy. The policy rebuilt the environment without any GIT_* variable, so the capture's
 * GIT_TRACE2_EVENT never reached git: 294/294 Hightea rounds and 230/231 hh-dev rounds (2026-12-08) counted zero
 * git processes beside 49-55 s of timed remote calls.
 * @level l2 @consumer Yrd's round remote-calls count
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import { gitAuthenticationEnvironment } from "../src/git-authentication.ts"

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe("authentication policy and the caller's trace2 capture (hh #42237)", () => {
  test("keeps GIT_TRACE2_EVENT and GIT_TRACE2_ENV_VARS, so git writes the caller's event log", () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-trace2-"))
    roots.push(root)
    const capture = join(root, "trace2")
    mkdirSync(capture)
    const env = gitAuthenticationEnvironment(
      { ...process.env, GIT_TRACE2_EVENT: capture, GIT_TRACE2_ENV_VARS: "YRD_SEAM", YRD_SEAM: "merge.push" },
      "!exit 99",
    )

    expect(env).toMatchObject({ GIT_TRACE2_EVENT: capture, GIT_TRACE2_ENV_VARS: "YRD_SEAM" })
    const ran = spawnSync("git", ["--version"], { env, encoding: "utf8" })
    expect(ran.status, ran.stderr).toBe(0)
    expect(readdirSync(capture)).toHaveLength(1)
  })
})
