/**
 * hh #42237: Yrd counts a round's remote calls from git's trace2 event log, and every live queue runs under an
 * authentication policy. The policy rebuilt the environment without any GIT_* variable, so the capture's
 * GIT_TRACE2_EVENT never reached git: 294/294 Hightea rounds and 230/231 hh-dev rounds (2026-12-08) counted zero
 * git processes beside 49-55 s of timed remote calls.
 * @level l2 @consumer Yrd's round remote-calls count
 * @reach fs-walk <fixture-only: readdirSync lists the test's own mkdtemp trace2 capture dir>
 */
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { afterEach, describe, expect, test, vi } from "vitest"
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

  // @cto a5b06a3e: git writes the VALUE of each variable the list names into the trace, and Yrd appends its own
  // names to whatever list it inherited, so one stray outer entry would put a credential on disk.
  test("drops a secret-looking name from GIT_TRACE2_ENV_VARS, so its value never reaches the trace", () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-trace2-"))
    roots.push(root)
    const capture = join(root, "trace2")
    mkdirSync(capture)
    const token = "ghp_trace2SecretValueThatMustNotLeak"
    const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true)
    let env: NodeJS.ProcessEnv
    let said: string
    try {
      env = gitAuthenticationEnvironment(
        {
          ...process.env,
          GIT_TRACE2_EVENT: capture,
          GIT_TRACE2_ENV_VARS: "GITHUB_TOKEN,YRD_SEAM,YRD_REMOTE_CAPTURE,GIT_SUPER_PHASE",
          GITHUB_TOKEN: token,
          YRD_SEAM: "merge.push",
        },
        "!exit 99",
      )
      said = stderr.mock.calls.map(([chunk]) => String(chunk)).join("")
    } finally {
      stderr.mockRestore()
    }

    expect(env.GIT_TRACE2_ENV_VARS).toBe("YRD_SEAM,YRD_REMOTE_CAPTURE,GIT_SUPER_PHASE")
    expect(said).toContain("GITHUB_TOKEN")
    expect(said).not.toContain(token)
    // Even with the value put back into git's environment, the filtered list never asks git to record it.
    const ran = spawnSync("git", ["--version"], { env: { ...env, GITHUB_TOKEN: token }, encoding: "utf8" })
    expect(ran.status, ran.stderr).toBe(0)
    const written = readdirSync(capture)
      .map((name) => readFileSync(join(capture, name), "utf8"))
      .join("")
    expect(written).toContain("merge.push")
    expect(written).not.toContain(token)
  })
})
