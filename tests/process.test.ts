/**
 * @failure GitSuper loses bytes, process state, or protocol evidence when delegating Git.
 * @level l2
 * @consumer GitSuper CLI and selected Git process callers
 * @reach fs-walk <fixture-only: temporary Git repositories and executables>
 * @testonly none
 * @source-grep the child_process authentication boundary: every src/*.ts is read to prove no raw spawn bypasses native-git.ts, so a new callsite cannot quietly skip the auth boundary; value-level tests cannot see a future callsite
 */
import { afterEach, describe, expect, onTestFailed, test, vi } from "vitest"
import { createLogger } from "loggily"
import {
  existsSync,
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  write,
  writeFileSync,
  writeSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import { createLocalGitProcess } from "../src/process.ts"
import { defaultGitRun } from "../src/retention-contents.ts"
import ts from "typescript"
import { shellQuote } from "../src/shell-command.ts"
import * as processPort from "git-super/process"
import type { SupervisedProcess } from "git-super/process"
import { advanceRepository, canonicalTmpdir, createRepository, git } from "./fixture.ts"

const roots: string[] = []

afterEach(() => {
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true })
  }
})

describe("GitProcess", () => {
  // Accepted requirement: rebuilding authentication retains explicit native execution context.
  // Existing auth tests assert refusal, but cannot detect lost identity/backstop fields or a relaxed protocol ban.
  test("authentication policy retains private execution context and protocol denial", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-auth-context-"))
    roots.push(root)
    const repo = join(root, "repo")
    createRepository(repo, "local.txt", "local objects\n")
    const records = join(root, "calls.jsonl")
    const objects = join(root, "private-objects")
    mkdirSync(objects)
    const context = {
      GIT_INDEX_FILE: join(root, "private-index"),
      GIT_OBJECT_DIRECTORY: objects,
      GIT_TRACE_PACKFILE: join(root, "acquired.pack"),
      GIT_ALTERNATE_OBJECT_DIRECTORIES: join(repo, ".git", "objects"),
      GIT_AUTHOR_NAME: "Projection Author",
      GIT_AUTHOR_EMAIL: "author@example.test",
      GIT_AUTHOR_DATE: "2001-02-03T04:05:06Z",
      GIT_COMMITTER_NAME: "Projection Committer",
      GIT_COMMITTER_EMAIL: "committer@example.test",
      GIT_COMMITTER_DATE: "2001-02-03T04:05:07Z",
      GIT_GRAFT_FILE: join(root, "no-grafts"),
      GIT_REPLACE_REF_BASE: "refs/private-replace/",
      GIT_SUPER_PHASE: "refresh",
      GIT_ALLOW_PROTOCOL: "",
    }
    writeFileSync(context.GIT_GRAFT_FILE, "")
    const keys = [...Object.keys(context), "GIT_SUPER_APPLY_GROUPS"]
    writeFileSync(
      join(root, "git"),
      `#!${process.execPath}\nimport { appendFileSync } from "node:fs"\n` +
        `appendFileSync(${JSON.stringify(records)}, JSON.stringify({ args: process.argv.slice(2), context: Object.fromEntries(${JSON.stringify(keys)}.map(key => [key, process.env[key] ?? null])) }) + "\\n")\n` +
        `const child = Bun.spawnSync([${JSON.stringify(processPort.nativeGitExecutable())}, ...process.argv.slice(2)], { env: process.env, stdin: "inherit", stdout: "inherit", stderr: "inherit" })\nprocess.exit(child.exitCode)\n`,
      { mode: 0o755 },
    )
    const runner = createLocalGitProcess({
      ...process.env,
      PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
      GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, helper: "!exit 99", mode: "refuse" }),
    })
    const local = await runner.run({
      repo,
      args: ["var", "GIT_AUTHOR_IDENT"],
      env: context,
      backstopMs: 10_000,
    })
    const denied = await runner.run({ repo, args: ["ls-remote", repo, "HEAD"], env: context })
    const calls = readFileSync(records, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[]; context: Record<string, string | null> })
    const observed = calls.find((call) => call.args.includes("GIT_AUTHOR_IDENT"))?.context
    expect.soft(local.code, local.stderr).toBe(0)
    expect.soft(local.stdout).toContain("Projection Author <author@example.test>")
    expect.soft(observed).toMatchObject(context)
    expect.soft(observed?.GIT_SUPER_APPLY_GROUPS).toMatch(/git-super-apply-groups-[^/]+\/groups$/u)
    expect.soft(denied.code, denied.stderr).not.toBe(0)
    expect.soft(denied.stderr).toContain("transport 'file' not allowed")
    // GIT_ALLOW_PROTOCOL overrides protocol.*.allow in native Git. Even an
    // explicit allow-list must not reopen SSH/ext. The SSH command is inert if
    // this regresses, and the ext command is false: neither fixture can connect.
    git(repo, "config", "protocol.ext.allow", "always")
    for (const [protocol, remote] of [
      ["ssh", "ssh://example.invalid/repo"],
      ["ext", "ext::false"],
    ] as const) {
      for (const allow of [undefined, "ssh:ext"]) {
        const result = await runner.run({
          repo,
          args: ["ls-remote", remote, "HEAD"],
          env: { ...context, GIT_ALLOW_PROTOCOL: allow, GIT_SSH_COMMAND: "false" },
        })
        expect.soft(result.code, result.stderr).not.toBe(0)
        expect.soft(result.stderr).toContain(`transport '${protocol}' not allowed`)
      }
    }
  })

  // Accepted requirement: an explicit authentication policy judges the actual Git target at each transport,
  // including a component selected by -C. Existing environment tests cannot detect a later local config change.
  test.each(["component", "bare"] as const)(
    "authentication boundary refuses changed %s config before every transport",
    async (selection) => {
      using diagnostics = vi.spyOn(console, "error").mockImplementation(() => {})
      const root = mkdtempSync(join(canonicalTmpdir(), "git-super-auth-boundary-"))
      roots.push(root)
      const remote = join(root, "remote")
      const expectedHead = createRepository(remote, "remote.txt", "local remote\n")
      const product = join(root, "product")
      createRepository(product, "product.txt", "superproject\n")
      git(product, "-c", "protocol.file.allow=always", "submodule", "add", "-q", remote, "vendor/component")
      const component = join(product, "vendor", "component")
      const bare = join(root, "bare.git")
      git(root, "clone", "--bare", "-q", remote, bare)
      const targetArgs = selection === "component" ? ["-C", "vendor/component"] : ["--git-dir", bare]
      const configArgs = selection === "component" ? ["-C", component] : ["--git-dir", bare]
      const transport = join(root, "transport")
      const executable = join(root, "git")
      writeFileSync(
        executable,
        `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = ls-remote ]; then printf 'transport\\n' >> ${shellQuote(transport)}; fi\ndone\nexec ${shellQuote(processPort.nativeGitExecutable())} "$@"\n`,
        { mode: 0o755 },
      )
      const ordinaryEnvironment: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
      }
      delete ordinaryEnvironment.GIT_SUPER_AUTH_POLICY
      const env = {
        ...ordinaryEnvironment,
        GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, helper: "!exit 99", mode: "refuse" }),
      }
      const runner = createLocalGitProcess(env)
      const args = [...targetArgs, "ls-remote", remote, "HEAD"]
      const first = await runner.run({ repo: product, args })
      expect(first.code, first.stderr).toBe(0)
      expect(first.stdout).toContain(expectedHead)
      expect(readFileSync(transport, "utf8")).toBe("transport\n")
      // Config passed on the command line overrides indexed policy, unlike the
      // repository mutation below. Both forms must be refused before transport.
      for (const override of [
        ["-c", "credential.helper=!exit 7"],
        ["--config-env=credential.helper=FIXTURE_AUTH_HELPER"],
      ]) {
        rmSync(transport, { force: true })
        const refused = await runner.run({
          repo: product,
          args: [...targetArgs, ...override, "ls-remote", remote, "HEAD"],
          env: { FIXTURE_AUTH_HELPER: "!exit 7" },
        })
        expect.soft(refused.code, refused.stderr).not.toBe(0)
        expect.soft(refused.stderr).toMatch(/credential\.helper/iu)
        expect.soft(existsSync(transport), "command override reached transport").toBe(false)
      }
      if (selection === "component") {
        // Native recursion would bypass the per-store boundary. The policy
        // must override repository defaults and leave child fetching to GitSuper.
        git(product, "config", "submodule.recurse", "true")
        git(product, "config", "submodule.vendor/component.fetchRecurseSubmodules", "true")
        git(component, "remote", "set-url", "origin", "ext::false")
        const nonrecursive = await runner.run({ repo: product, args: ["fetch", product, "HEAD"] })
        expect.soft(nonrecursive.code, nonrecursive.stderr).toBe(0)
        git(component, "remote", "set-url", "origin", remote)
      }
      git(
        root,
        ...configArgs,
        "config",
        "http.https://github.com/.extraHeader",
        "Authorization: fixture-secret-do-not-print",
      )
      // Without the explicit policy the library preserves ordinary Git behavior, even with this local setting.
      const ordinary = await createLocalGitProcess(ordinaryEnvironment).run({ repo: product, args })
      expect(ordinary.code, ordinary.stderr).toBe(0)
      expect(ordinary.stdout).toContain(expectedHead)
      for (const mode of ["capture", "stream", "sync", "cli"] as const) {
        rmSync(transport, { force: true })
        const invoke = async (): Promise<{ code: number; stdout: string; stderr: string }> => {
          try {
            if (mode === "capture") {
              return await runner.run({ repo: product, args })
            }
            if (mode === "stream") {
              const stream = runner.stream?.({ repo: product, args, maxLines: 4, timeoutMs: 5_000 })
              if (stream === undefined) {
                throw new Error("selected Git process has no stream")
              }
              let stdout = ""
              for await (const line of stream.lines) {
                stdout += `${line}\n`
              }
              const outcome = await stream.outcome
              return { code: outcome.code ?? 1, stdout, stderr: outcome.stderr }
            }
            if (mode === "sync") {
              return defaultGitRun(["-C", product, ...args], { env, executable })
            }
            const child = Bun.spawnSync(
              [process.execPath, join(import.meta.dirname, "../bin/git-super"), "-C", product, ...args],
              {
                cwd: root,
                env,
                stdout: "pipe",
                stderr: "pipe",
                timeout: 10_000,
              },
            )
            return { code: child.exitCode, stdout: child.stdout.toString(), stderr: child.stderr.toString() }
          } catch (error) {
            // Both synchronous refusal and a returned failure are valid process-port contracts.
            return { code: 2, stdout: "", stderr: error instanceof Error ? error.message : String(error) }
          }
        }
        const refused = await invoke()
        expect(refused.code, `${mode}: ${refused.stderr}`).not.toBe(0)
        expect(refused.stderr, mode).toMatch(/extraheader/iu)
        expect(`${refused.stdout}${refused.stderr}`, mode).not.toContain("fixture-secret-do-not-print")
        expect(existsSync(transport), `${mode} started ls-remote before authentication admission`).toBe(false)
      }
      const reportedRepo = selection === "component" ? component : bare
      const report = (key: string) =>
        `queue-health: auth-config-refused repo=${JSON.stringify(reportedRepo)} key=${key} reason=author-config; value withheld`
      expect(diagnostics.mock.calls).toEqual([
        [report("credential.helper")],
        [report("credential.helper")],
        [report("http.<url>.extraheader")],
        [report("http.<url>.extraheader")],
        [report("http.<url>.extraheader")],
      ])
    },
  )

  // Accepted requirement: native recursive transport cannot bypass individual
  // store checks. Existing direct-store cases never start a recursive native verb.
  test("authentication policy refuses native recursive transport and names the checked route", async () => {
    using diagnostics = vi.spyOn(console, "error").mockImplementation(() => {})
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-auth-recursion-"))
    roots.push(root)
    const repo = join(root, "repo")
    createRepository(repo, "local.txt", "local objects\n")
    const transport = join(root, "transport")
    writeFileSync(
      join(root, "git"),
      `#!/bin/sh\nfor arg in "$@"; do\n case "$arg" in fetch|push|pull|clone|submodule) printf 'transport\\n' >> ${shellQuote(transport)}; exit 0;; esac\ndone\nexec ${shellQuote(processPort.nativeGitExecutable())} "$@"\n`,
      { mode: 0o755 },
    )
    const runner = createLocalGitProcess({
      ...process.env,
      PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
      GIT_SUPER_AUTH_POLICY: JSON.stringify({ version: 1, helper: "!exit 99", mode: "refuse" }),
    })
    for (const args of [
      ["submodule", "update", "--init"],
      ["submodule", "add", repo, "component"],
      ["clone", "--recursive", repo, join(root, "clone")],
      ["clone", "--recurse-submodules=component", repo, join(root, "clone")],
      ["fetch", "--recurse-submodules=yes", repo, "HEAD"],
      ["push", "--recurse-submodules=on-demand", repo, "HEAD"],
      ["pull", "--recurse-submodules", repo, "HEAD"],
      ["-c", "fetch.recurseSubmodules=true", "fetch", repo, "HEAD"],
    ]) {
      const result = await runner.run({ repo, args })
      expect.soft(result.code, args.join(" ")).not.toBe(0)
      expect.soft(result.stderr).toContain("git super")
      expect.soft(existsSync(transport), args.join(" ")).toBe(false)
      rmSync(transport, { force: true })
    }
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith(
      `queue-health: auth-config-refused repo=${JSON.stringify(repo)} key=fetch.recursesubmodules reason=author-config; value withheld`,
    )
  })

  // The native boundary must cover future callsites too. Runtime cases exercise existing owners but cannot
  // detect a newly introduced raw spawn that bypasses authentication on a different command path.
  test("authentication boundary owns production Git child processes", () => {
    const sourceRoot = join(import.meta.dirname, "../src")
    const violations: string[] = []
    const native = "native-git.ts"
    expect(existsSync(join(sourceRoot, native))).toBe(true)
    for (const file of readdirSync(sourceRoot, { recursive: true, encoding: "utf8" }).filter((name) =>
      /\.tsx?$/u.test(name),
    )) {
      if (file === native) {
        continue
      }
      const source = ts.createSourceFile(
        file,
        readFileSync(join(sourceRoot, file), "utf8"),
        ts.ScriptTarget.Latest,
        true,
      )
      const imports = new Map<string, string>()
      for (const statement of source.statements) {
        if (
          !ts.isImportDeclaration(statement) ||
          !ts.isStringLiteral(statement.moduleSpecifier) ||
          !["node:child_process", "child_process"].includes(statement.moduleSpecifier.text)
        ) {
          continue
        }
        const bindings = statement.importClause?.namedBindings
        if (statement.importClause?.name !== undefined || bindings === undefined || !ts.isNamedImports(bindings)) {
          violations.push(`${file}: unclassified child_process import`)
          continue
        }
        for (const specifier of bindings.elements) {
          imports.set(specifier.name.text, specifier.propertyName?.text ?? specifier.name.text)
        }
      }
      const calls: ts.CallExpression[] = []
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && imports.has(node.expression.text)) {
          calls.push(node)
        }
        ts.forEachChild(node, visit)
      }
      visit(source)
      for (const call of calls) {
        const operation = imports.get((call.expression as ts.Identifier).text)
        if (
          ["submodules.ts", "worktree.ts"].includes(file) &&
          operation === "spawnSync" &&
          call.arguments[0]?.getText(source) === "process.execPath"
        ) {
          continue
        }
        // #42533: the estate walk's directory lister is fd, not Git, so it has no Git authentication to own. Only that
        // one call is exempt: retention-estate.ts spawning its `fd` executable parameter.
        if (file === "retention-estate.ts" && operation === "spawn" && call.arguments[0]?.getText(source) === "fd") {
          continue
        }
        if (file === "git-authentication.ts" && operation === "spawnSync") {
          let owner: ts.Node | undefined = call.parent
          while (owner !== undefined && !ts.isArrowFunction(owner)) {
            owner = owner.parent
          }
          if (owner !== undefined && ts.isVariableDeclaration(owner.parent) && ts.isIdentifier(owner.parent.name)) {
            const helper = owner.parent.name.text
            const localCalls: ts.CallExpression[] = []
            const localVisit = (node: ts.Node): void => {
              if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === helper) {
                localCalls.push(node)
              }
              ts.forEachChild(node, localVisit)
            }
            localVisit(source)
            if (
              localCalls.length > 0 &&
              localCalls.every((probe) => {
                const argv = probe.arguments[0]
                const verb = argv !== undefined && ts.isArrayLiteralExpression(argv) ? argv.elements[0] : undefined
                return verb !== undefined && ts.isStringLiteral(verb) && ["config", "rev-parse"].includes(verb.text)
              })
            ) {
              continue
            }
          }
        }
        violations.push(`${file}:${source.getLineAndCharacterOfPosition(call.getStart()).line + 1}: ${operation}`)
      }
    }
    expect(violations).toEqual([])
  })

  // @failure: interactive clone inherits a different repository or loses the caller's Git auth/config environment.
  // @level l1; @consumer Git URL clone; buffered runner coverage cannot exercise native delegation and output sinks.
  test("native delegation accepts a repository-clean environment and routes both streams to diagnostics", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-delegate-env-"))
    roots.push(root)
    const executable = join(root, "git")
    writeFileSync(
      executable,
      `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "\${GIT_DIR-absent}" "$GIT_SSH_COMMAND" "$GIT_CONFIG_VALUE_0" "$HOME"\nprintf 'progress\\n' >&2\n`,
    )
    chmodSync(executable, 0o755)
    const env = processPort.cleanGitRepositoryEnvironment({
      ...process.env,
      PATH: root,
      HOME: root,
      GIT_DIR: "/wrong/repository",
      GIT_SSH_COMMAND: "ssh -i caller-key",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "credential.helper",
      GIT_CONFIG_VALUE_0: "caller-helper",
    })
    const output: string[] = []
    const diagnostics = { write: (value: string | Uint8Array) => output.push(Buffer.from(value).toString()) }
    expect(
      await processPort.delegateNativeGit(["clone", "--", "git@host:repo", "repo"], diagnostics, diagnostics, false, {
        env,
      }),
    ).toBe(0)
    expect(output.join("")).toContain(`absent|ssh -i caller-key|caller-helper|${root}\n`)
    expect(output.join("")).toContain("progress\n")
  })

  // @failure: a complete-proof stream silently falls back to a separately scrubbed/default Git executable or environment.
  // @level l2; @consumer selected GitSuper cleanup custody proof; existing buffered-runner tests cannot observe stream context.
  test("local bounded streams use the selected executable and preserve its Git environment", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-selected-stream-"))
    roots.push(root)
    const executable = join(root, "git")
    writeFileSync(
      executable,
      `#!/bin/sh\nprintf '%s|%s|%s|%s\\0second\\0' "$CUSTODY_STREAM_MARKER" "\${GIT_CONFIG_NOSYSTEM-absent}" "\${GIT_OPTIONAL_LOCKS-absent}" "\${GIT_TERMINAL_PROMPT-absent}"\n`,
    )
    chmodSync(executable, 0o755)
    vi.stubEnv("CUSTODY_STREAM_MARKER", "ambient-environment")
    try {
      const selectedEnvironment: NodeJS.ProcessEnv = {
        ...process.env,
        PATH: `${root}${delimiter}${process.env.PATH ?? ""}`,
        CUSTODY_STREAM_MARKER: "selected-environment",
      }
      delete selectedEnvironment.GIT_CONFIG_NOSYSTEM
      delete selectedEnvironment.GIT_OPTIONAL_LOCKS
      delete selectedEnvironment.GIT_TERMINAL_PROMPT
      const selected = createLocalGitProcess(selectedEnvironment)
      expect(selected.stream).toBeTypeOf("function")
      const stream = selected.stream?.({ repo: root, args: ["version"], maxLines: 4, framing: "nul" })
      if (stream === undefined) {
        throw new Error("local Git process did not expose its bounded stream")
      }
      const lines: string[] = []
      for await (const line of stream.lines) {
        lines.push(line)
      }
      await expect(stream.outcome).resolves.toMatchObject({ code: 0, timedOut: false, capped: false })
      expect(lines).toEqual(["selected-environment|absent|absent|absent\0", "second\0"])
    } finally {
      vi.unstubAllEnvs()
    }
  })

  // @failure: invalid host-selected stores are accepted and reach a native Git spawn.
  // @level l1; @consumer callers declaring a closed public object context; @testonly none
  // Existing graph tests scrub ambient routing but do not validate explicit stores.
  test("refuses invalid explicit object stores before a Git process can run", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-object-context-"))
    roots.push(root)
    const directory = join(root, "objects")
    mkdirSync(directory)
    const invalidPaths = [join(root, `delimiter${delimiter}objects`), join(root, "line\nobjects")]
    for (const path of invalidPaths) {
      mkdirSync(path)
    }
    for (const objects of [
      { directory: "relative-objects" },
      { directory: join(root, "missing") },
      { directory, alternates: [directory] },
      ...invalidPaths.map((path) => ({ directory, alternates: [path] })),
    ]) {
      expect(() => createLocalGitProcess(process.env, { objects })).toThrow(/public object/u)
    }
    for (const path of invalidPaths) {
      expect(() => createLocalGitProcess(process.env, { objects: { directory, alternates: [path] } })).toThrow(
        `public object alternate ${path} must be an absolute, unique path without delimiters or newlines`,
      )
    }
  })

  // @failure: the global object carrier resolves a repository or starts Git before checking explicit --repo.
  // @level l2; @consumer credential-free contained submit; existing validation rows do not cross the CLI boundary.
  test("refuses public object CLI flags without an absolute explicit repo before any Git spawn", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-object-cli-"))
    roots.push(root)
    const directory = join(root, "objects")
    const marker = join(root, "spawned")
    mkdirSync(directory)
    writeFileSync(join(root, "git"), `#!${process.execPath}\nBun.write(${JSON.stringify(marker)}, "spawned")\n`, {
      mode: 0o755,
    })
    for (const prefix of [[], ["--repo", "."]]) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dirname, "../bin/git-super"),
          ...prefix,
          "--object-directory",
          directory,
          "--json",
          "status",
        ],
        {
          cwd: root,
          env: { ...process.env, PATH: `${root}${delimiter}${process.env.PATH}` },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      expect(child.exitCode).not.toBe(0)
      expect(`${child.stdout}${child.stderr}`).toContain("requires --repo <absolute-path>")
      expect(existsSync(marker)).toBe(false)
    }
  })

  // @failure: enriched CLI reads ambient decoy objects or lets them override selected argv.
  // @level l2; @consumer ordinary and contained submit; refusal-only rows cannot prove a real object read.
  test("enriched CLI scrubs ambient objects and gives explicit object flags precedence", () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-object-cli-decoy-"))
    roots.push(root)
    const repo = join(root, "repo")
    const head = createRepository(repo, "own.txt", "own objects\n")
    const decoy = join(root, "decoy")
    mkdirSync(decoy)
    for (const flags of [[], ["--object-directory", join(repo, ".git", "objects")]]) {
      const child = Bun.spawnSync(
        [
          process.execPath,
          join(import.meta.dirname, "../bin/git-super"),
          "--repo",
          repo,
          ...flags,
          "--json",
          "merge-base",
          "--is-ancestor",
          head,
          head,
        ],
        {
          cwd: root,
          env: { ...process.env, GIT_OBJECT_DIRECTORY: decoy, GIT_ALTERNATE_OBJECT_DIRECTORIES: decoy },
          stdout: "pipe",
          stderr: "pipe",
        },
      )
      expect(child.exitCode, `${child.stdout}${child.stderr}`).toBe(0)
      expect(JSON.parse(child.stdout.toString())).toMatchObject({ isAncestor: true })
    }
  })

  // @failure: cancellation loses the selected object stores or poisons the next native read.
  // @level l2; @consumer contained submit; fake-executable cancellation cannot witness object reach.
  test("cancellation retains the explicit public object context for native Git", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-object-cancel-"))
    roots.push(root)
    const repo = join(root, "repo")
    const head = createRepository(repo, "own.txt", "selected objects\n")
    const primary = join(root, "public-primary")
    const alternate = join(root, "public-alternate")
    const decoy = join(root, "decoy")
    renameSync(join(repo, ".git", "objects"), alternate)
    for (const path of [primary, decoy, join(repo, ".git", "objects")]) {
      mkdirSync(path)
    }
    const entered = join(root, "entered.json")
    const release = join(root, "release")
    const fixture = join(root, "pause.ts")
    writeFileSync(
      fixture,
      `import { existsSync, renameSync, writeFileSync } from "node:fs"
const read = Bun.spawnSync(["git", "cat-file", "-t", ${JSON.stringify(head)}], { stdout: "pipe", stderr: "pipe" })
// Publish only the completed witness: file creation precedes a direct write's contents.
const witness = ${JSON.stringify(entered + ".tmp")}
writeFileSync(witness, JSON.stringify({
  directory: process.env.GIT_OBJECT_DIRECTORY,
  alternates: process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
  code: read.exitCode, type: read.stdout.toString().trim(), stderr: read.stderr.toString()
}))
renameSync(witness, ${JSON.stringify(entered)})
const deadline = Date.now() + 2000
while (!existsSync(${JSON.stringify(release)})) {
  if (Date.now() >= deadline) throw new Error("Cancellation fixture was not released")
  await Bun.sleep(1)
}
`,
    )
    const runner = createLocalGitProcess(
      { ...process.env, GIT_OBJECT_DIRECTORY: decoy, GIT_ALTERNATE_OBJECT_DIRECTORIES: decoy },
      { objects: { directory: primary, alternates: [alternate] } },
    )
    const controller = new AbortController()
    const pending = runner.run({
      repo,
      args: ["-c", `alias.pause=!${shellQuote(process.execPath)} ${shellQuote(fixture)}`, "pause"],
      signal: controller.signal,
    })
    try {
      const deadline = Date.now() + 2000
      while (!existsSync(entered) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      expect(existsSync(entered), "Native Git did not reach the cancellation fixture").toBe(true)
      expect(JSON.parse(readFileSync(entered, "utf8"))).toEqual({
        directory: primary,
        alternates: alternate,
        code: 0,
        type: "commit",
        stderr: "",
      })
    } finally {
      controller.abort()
      // Native Git's alias child owns these pipes; release it before awaiting capture.
      writeFileSync(release, "released")
    }
    const cancelled = await pending
    expect(cancelled.code).not.toBe(0)
    expect(cancelled.failure).toContain("abort")
    const read = await runner.run({ repo, args: ["cat-file", "-t", head] })
    expect({ code: read.code, type: read.stdout.trim(), stderr: read.stderr }).toEqual({
      code: 0,
      type: "commit",
      stderr: "",
    })
  })

  // Gate A: graph-process tests intentionally scrub Git variables and decode text.
  // They cannot prove a selected executable preserves the caller's raw request.
  test.each([false, true])(
    "delegated CLI preserves native bytes and closes its control endpoint (protocol=%s)",
    async (protocol) => {
      const attempts: Array<{
        pid: number
        inputBytes: number
        exitSettled: boolean
        stdoutSettled: boolean
        stderrSettled: boolean
        controlSettled: boolean
      }> = []
      // Failure hooks run after fixture cleanup; settlement does not imply success.
      onTestFailed(() => {
        createLogger("git-super:test:delegate").error?.(
          "Delegated CLI promise state after failure and fixture cleanup",
          {
            protocol,
            attempts,
          },
        )
      })
      const root = mkdtempSync(join(canonicalTmpdir(), "git-super-native-bytes-"))
      roots.push(root)
      writeFileSync(
        join(root, "git"),
        `#!${process.execPath}
import { writeSync } from 'node:fs'
// Bun can reuse fd3 internally after exec; macOS kqueue writes return ENXIO.
// Exact control bytes below still reject an inherited writable endpoint.
try { writeSync(3, 'native inherited control\\n') }
catch (error) { if (!['EBADF', 'EINVAL', ...(process.platform === 'darwin' ? ['ENXIO'] : [])].includes(error.code)) throw error }
const input = await new Response(Bun.stdin.stream()).arrayBuffer()
process.stdout.write(JSON.stringify({args: process.argv.slice(2), cwd: process.cwd(), config: process.env.GIT_CONFIG_COUNT, dir: process.env.GIT_DIR}) + "\\n")
process.stdout.write(Buffer.from(input))
process.stderr.write(Buffer.from([32, 255, 0, 13, 10, 32]))
process.exitCode = 19
`,
        { mode: 0o755 },
      )
      const args = ["opaque", "", "two words", "--", "--json"]
      const env = { ...process.env, PATH: `${root}:${process.env.PATH}`, GIT_CONFIG_COUNT: "0", GIT_DIR: "keep-this" }
      for (const input of [Buffer.alloc(0), Buffer.from([0, 255, 195, 10, 32])]) {
        const child = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dirname, "../bin/git-super"),
            ...(protocol ? ["--protocol-fd=3"] : []),
            ...args,
          ],
          {
            cwd: root,
            env,
            stdio: protocol ? [new Blob([input]), "pipe", "pipe", "pipe"] : [new Blob([input]), "pipe", "pipe"],
          },
        )
        const attempt = {
          pid: child.pid,
          inputBytes: input.length,
          exitSettled: false,
          stdoutSettled: false,
          stderrSettled: false,
          controlSettled: !protocol,
        }
        attempts.push(attempt)
        const fd = child.stdio[3]
        const control =
          protocol && typeof fd === "number"
            ? new Response(Bun.file(fd).stream()).bytes().then(
                (bytes) => ({ bytes: Buffer.from(bytes).toString() }),
                (error) => ({ error: String(error) }),
              )
            : undefined
        if (protocol) {
          if (typeof fd !== "number") {
            throw new Error("Test did not open the requested control descriptor")
          }
          writeSync(fd, JSON.stringify({ version: 1, token: "native-fd-token" }) + "\n")
        }
        const [code, stdout, stderr, controlBytes] = await Promise.all([
          child.exited.finally(() => {
            attempt.exitSettled = true
          }),
          new Response(child.stdout).bytes().finally(() => {
            attempt.stdoutSettled = true
          }),
          new Response(child.stderr).bytes().finally(() => {
            attempt.stderrSettled = true
          }),
          control?.finally(() => {
            attempt.controlSettled = true
          }),
        ])
        expect(code, Buffer.from(stderr).toString()).toBe(19)
        expect(Buffer.from(stdout)).toEqual(
          Buffer.concat([
            Buffer.from(JSON.stringify({ args, cwd: root, config: "0", dir: "keep-this" }) + "\n"),
            input,
          ]),
        )
        expect(Buffer.from(stderr)).toEqual(Buffer.from([32, 255, 0, 13, 10, 32]))
        expect(controlBytes).toEqual(
          protocol
            ? { bytes: JSON.stringify({ version: 1, token: "native-fd-token", ready: true }) + "\n" }
            : undefined,
        )
      }
    },
  )

  // @failure: native Git silently drops index records when delegation leaves stdout nonblocking.
  // @level l1; @consumer root-v1 custody reads; existing byte tests do not fill the output pipe.
  test("delegated CLI preserves a large native index listing with root-v1 control", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-large-index-"))
    roots.push(root)
    createRepository(root, "base", "contents\n")
    const executable = processPort.nativeGitExecutable()
    const blob = git(root, "rev-parse", "HEAD:base")
    const directory = "a".repeat(180)
    const entries = Array.from({ length: 70_000 }, (_, index) => `100644 ${blob}\t${directory}/${index}.txt\n`).join("")
    const staged = Bun.spawnSync([executable, "update-index", "--index-info"], {
      cwd: root,
      stdin: new Blob([entries]),
    })
    expect(staged.exitCode, staged.stderr.toString()).toBe(0)

    const args = ["ls-files", "--stage", "-z"]
    const native = Bun.spawnSync([executable, ...args], { cwd: root })
    expect(native.exitCode, native.stderr.toString()).toBe(0)
    expect(native.stdout.byteLength).toBeGreaterThan(16 * 1024 * 1024)

    const child = Bun.spawn(
      [process.execPath, join(import.meta.dirname, "../bin/git-super"), "--protocol-fd=3", ...args],
      {
        cwd: root,
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    )
    const fd = child.stdio[3]
    if (typeof fd !== "number") {
      throw new Error("Test did not open the requested control descriptor")
    }
    writeSync(fd, JSON.stringify({ version: 1, token: "large-index" }) + "\n")
    const stderr = new Response(child.stderr).text()
    const control = await new Response(Bun.file(fd).stream()).text()
    // Wait for Git to start writing before pausing the reader, regardless of subprocess startup time.
    const reader = child.stdout.getReader()
    const hash = new Bun.CryptoHasher("sha256")
    let bytes = 0
    for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
      // A nonblocking writer can drop output and exit while the reader waits.
      if (bytes === 0) {
        await Promise.race([child.exited, Bun.sleep(100)])
      }
      bytes += chunk.value.byteLength
      hash.update(chunk.value)
    }
    reader.releaseLock()
    const [exit, diagnostics] = await Promise.all([child.exited, stderr])
    expect(control).toBe(JSON.stringify({ version: 1, token: "large-index", ready: true }) + "\n")
    expect(exit, diagnostics).toBe(0)
    expect(bytes).toBe(native.stdout.byteLength)
    expect(hash.digest("hex")).toBe(Bun.CryptoHasher.hash("sha256", native.stdout, "hex"))
  })

  test("an explicitly requested missing control endpoint fails before native execution", () => {
    const result = Bun.spawnSync(
      [process.execPath, join(import.meta.dirname, "../bin/git-super"), "--protocol-fd=3", "--version"],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 2000,
      },
    )
    expect(result.exitCode, result.stderr.toString()).toBe(1)
    expect(result.stdout.toString()).toBe("")
    expect(result.stderr.toString()).toContain("control descriptor 3")
    expect(result.stderr.toString()).toContain("readable duplex")
  })

  // Sixth-item contract: closing before native delegation must also preserve a
  // launch error. Byte-preservation cases use a present executable and miss it.
  test("native launch failure after readiness retains its error without a false producer refusal", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-control-native-failure-"))
    roots.push(root)
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dirname, "../bin/git-super"), "--protocol-fd=3", "opaque"],
      {
        cwd: root,
        env: { ...process.env, PATH: root },
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    )
    const fd = child.stdio[3]
    if (typeof fd !== "number") {
      throw new Error("Test did not open the requested control descriptor")
    }
    const control = new Response(Bun.file(fd).stream()).text()
    writeSync(fd, JSON.stringify({ version: 1, token: "launch-failure" }) + "\n")
    const [code, stdout, stderr, frames] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      control,
    ])
    // A launch that never selected native Git is a refusal, exit 2 - never 1,
    // which merge-base callers read as a measured "not an ancestor" (24411).
    expect({ code, stdout, frames }).toEqual({
      code: 2,
      stdout: "",
      frames: JSON.stringify({ version: 1, token: "launch-failure", ready: true }) + "\n",
    })
    expect(stderr).toBe("git-super: native Git executable 'git' was not found on PATH\n")
  })

  // Sixth-item greeting validation must precede execution and report its
  // expected endpoint. Native byte tests only exercise a valid greeting.
  test.each([
    ["invalid UTF-8", Buffer.from([255, 10])],
    ["invalid JSON", Buffer.from("{\n")],
    ["unknown version", Buffer.from('{"version":2,"token":"test"}\n')],
    ["oversized greeting", Buffer.from(JSON.stringify({ version: 1, token: "x".repeat(64 * 1024) }) + "\n")],
  ])("invalid control greeting (%s) fails before command execution", async (label, greeting) => {
    const child = Bun.spawn(
      [process.execPath, join(import.meta.dirname, "../bin/git-super"), "--protocol-fd=3", "--version"],
      {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    )
    const fd = child.stdio[3]
    if (typeof fd !== "number") {
      throw new Error("Test did not open the requested control descriptor")
    }
    const control = new Response(Bun.file(fd).stream()).text()
    // The test owns delivery: macOS sockets can return a short write or
    // EAGAIN before the child begins reading. Bound backpressure handling so
    // the assertion measures producer validation, not a truncated fixture.
    const deadline = Date.now() + 2_000
    for (let offset = 0; offset < greeting.length;) {
      try {
        const count = await new Promise<number>((resolve, reject) => {
          write(fd, greeting, offset, greeting.length - offset, null, (error, count) => {
            if (error !== null) {
              reject(error)
            } else {
              resolve(count)
            }
          })
        })
        if (count === 0) {
          throw new Error(`Control fixture wrote zero bytes at ${offset}`)
        }
        offset += count
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || Date.now() >= deadline) {
          throw error
        }
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
    }
    const [code, stdout, stderr, frames] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      control,
    ])
    expect({ code, stdout, frames }).toEqual({ code: 1, stdout: "", frames: "" })
    expect(stderr).toContain("git-super: control descriptor 3")
    if (label === "oversized greeting") {
      expect(stderr).toContain("greeting exceeds the 65536-byte limit")
    }
  })

  test("a second greeting after readiness is a visible protocol defect", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-control-duplicate-"))
    roots.push(root)
    createRepository(root, "base.txt", "base\n")
    git(root, "switch", "-q", "-c", "candidate")
    const candidate = advanceRepository(root, "candidate.txt", "candidate\n")
    git(root, "switch", "-q", "main")
    git(root, "config", "user.name", "Git Super Test")
    git(root, "config", "user.email", "git-super@example.test")
    const entered = join(root, ".git", "hook-entered")
    const release = join(root, ".git", "hook-release")
    // An absent repository may finish before the second frame is sent. Hold
    // this real enriched operation at its hook until that frame is queued.
    writeFileSync(
      join(root, ".git", "hooks", "pre-commit"),
      `#!${process.execPath}
import { existsSync, writeFileSync } from "node:fs"
writeFileSync(${JSON.stringify(entered)}, "entered")
const deadline = Date.now() + 2000
while (!existsSync(${JSON.stringify(release)})) {
  if (Date.now() >= deadline) throw new Error("Control fixture hook was not released")
  await Bun.sleep(1)
}
process.stderr.write("control fixture hook refuses\\n")
process.exitCode = 23
`,
      { mode: 0o755 },
    )
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dirname, "../bin/git-super"),
        "--protocol-fd=3",
        "--repo",
        root,
        "merge",
        candidate,
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
      },
    )
    const fd = child.stdio[3]
    if (typeof fd !== "number") {
      throw new Error("Test did not open the requested control descriptor")
    }
    const reader = Bun.file(fd).stream().getReader()
    const greeting = JSON.stringify({ version: 1, token: "duplicate" }) + "\n"
    writeSync(fd, greeting)
    let frames = ""
    while (!frames.includes("\n")) {
      const next = await reader.read()
      if (next.done) {
        throw new Error("Producer closed before readiness")
      }
      frames += Buffer.from(next.value).toString()
    }
    expect(JSON.parse(frames)).toEqual({ version: 1, token: "duplicate", ready: true })
    try {
      const deadline = Date.now() + 2_000
      while (!existsSync(entered) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1))
      }
      expect(existsSync(entered), "Producer never reached the blocking hook").toBe(true)
      writeSync(fd, greeting)
    } finally {
      writeFileSync(release, "released")
    }
    while (true) {
      const next = await reader.read()
      if (next.done) {
        break
      }
      frames += Buffer.from(next.value).toString()
    }
    reader.releaseLock()
    const [code, stdout, stderr] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ])
    expect({ code, stdout }).toEqual({ code: 1, stdout: "" })
    expect(stderr).toContain("unexpected input after the greeting")
    expect(frames).toBe(JSON.stringify({ version: 1, token: "duplicate", ready: true }) + "\n")
  })

  // Native exec closure cannot prove the enriched producer keeps its endpoint
  // while excluding Git and hooks; this real hook refuses after composition.
  test("enriched execution retains its refusal endpoint while its Git hook cannot write to it", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-control-hook-"))
    roots.push(root)
    const base = createRepository(root, "base.txt", "base\n")
    git(root, "switch", "-q", "-c", "candidate")
    const candidate = advanceRepository(root, "candidate.txt", "candidate\n")
    git(root, "switch", "-q", "main")
    const marker = join(root, ".git", "hook-control-evidence")
    writeFileSync(
      join(root, ".git", "hooks", "pre-commit"),
      `#!${process.execPath}
import { writeSync, writeFileSync } from 'node:fs'
let outcome = 'inherited'
try { writeSync(3, 'hook forged control\\n') }
catch (error) {
  if (!['EBADF', 'EINVAL', ...(process.platform === 'darwin' ? ['ENXIO'] : [])].includes(error.code)) throw error
  outcome = 'excluded'
}
writeFileSync(${JSON.stringify(marker)}, outcome)
process.stderr.write('hook-policy-refused\\n')
process.exitCode = 23
`,
      { mode: 0o755 },
    )
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dirname, "../bin/git-super"),
        "--protocol-fd=3",
        "--repo",
        root,
        "merge",
        candidate,
      ],
      {
        stdio: ["ignore", "pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Git Super Test",
          GIT_AUTHOR_EMAIL: "git-super@example.test",
          GIT_COMMITTER_NAME: "Git Super Test",
          GIT_COMMITTER_EMAIL: "git-super@example.test",
        },
      },
    )
    const fd = child.stdio[3]
    if (typeof fd !== "number") {
      throw new Error("Test did not open the requested control descriptor")
    }
    const control = new Response(Bun.file(fd).stream()).text()
    writeSync(fd, JSON.stringify({ version: 1, token: "hook-refusal" }) + "\n")
    const [code, stdout, stderr, frames] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      control,
    ])
    expect(code, stderr).toBeGreaterThan(0)
    expect(stderr).toContain("hook-policy-refused")
    expect({ stdout, head: git(root, "rev-parse", "HEAD"), hook: readFileSync(marker, "utf8") }).toEqual({
      stdout: "",
      head: base,
      hook: "excluded",
    })
    expect(
      frames
        .trimEnd()
        .split("\n")
        .map((frame) => JSON.parse(frame)),
    ).toEqual([
      { version: 1, token: "hook-refusal", ready: true },
      {
        version: 1,
        token: "hook-refusal",
        refusal: "unjudged",
        message: expect.stringContaining("hook-policy-refused"),
      },
    ])
  })

  test("delegation retains the native PID and cancellation, and refuses executable recursion", async () => {
    const root = mkdtempSync(join(canonicalTmpdir(), "git-super-native-lifetime-"))
    roots.push(root)
    const executable = join(root, "git")
    const cli = join(import.meta.dirname, "../bin/git-super")
    writeFileSync(
      executable,
      `#!${process.execPath}
process.stdout.write(String(process.pid) + "\\n")
setInterval(() => {}, 1000)
`,
      { mode: 0o755 },
    )
    const child = Bun.spawn([process.execPath, cli, "opaque"], {
      cwd: root,
      env: { ...process.env, PATH: `${root}:${process.env.PATH}` },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    })
    try {
      const reader = child.stdout.getReader()
      const first = await reader.read()
      reader.releaseLock()
      expect(Buffer.from(first.value ?? []).toString()).toBe(`${child.pid}\n`)
      child.kill("SIGTERM")
      expect(await child.exited).toBe(143)
      expect(child.signalCode).toBe("SIGTERM")
      expect(await new Response(child.stderr).text()).toBe("")
    } finally {
      child.kill()
      await child.exited
    }
    const recursive = join(root, "recursive")
    // Reuse this fixture directory as a PATH entry, without replacing host Git.
    mkdirSync(recursive)
    symlinkSync(cli, join(recursive, "git"))
    const refused = Bun.spawnSync([process.execPath, cli, "opaque"], {
      cwd: root,
      env: { ...process.env, PATH: recursive },
      stdout: "pipe",
      stderr: "pipe",
      timeout: 2000,
    })
    // Refusing to recurse is a refusal to select an executable: exit 2, not a verdict.
    expect(refused.exitCode).toBe(2)
    expect(refused.stderr.toString()).toContain("native Git resolves to git-super itself")
    const missing = Bun.spawnSync([process.execPath, cli, "opaque"], {
      cwd: root,
      env: { ...process.env, PATH: join(root, "missing") },
      stdout: "pipe",
      stderr: "pipe",
    })
    expect(missing.exitCode).toBe(2)
    expect(missing.stderr.toString()).toContain("native Git executable 'git' was not found on PATH")
  })

  test("adapts supervised requests with scrubbed defaults and explicit overrides", async () => {
    const signal = new AbortController().signal
    const overrideSignal = new AbortController().signal
    const run = vi.fn<SupervisedProcess["run"]>().mockResolvedValue({
      exitCode: 7,
      stdout: "out\n",
      stderr: "err\n",
      signal: "SIGTERM",
      timedOut: false,
      verdict: "EXITED",
    })
    const git = processPort.adaptProcessGit(
      { run },
      {
        env: { GIT_DIR: "/wrong", GIT_CONFIG_COUNT: "1", KEEP: "yes" },
        timeoutMs: 321,
        signal,
      },
    )

    expect(await git.run({ repo: "/repo", args: ["status"] })).toEqual({
      code: 7,
      stdout: "out\n",
      stderr: "err\n",
      signal: "SIGTERM",
      timedOut: false,
    })
    const environment = {
      KEEP: "yes",
      KM_NO_AUTO_SUBMODULE_UPDATE: "1",
      GIT_TERMINAL_PROMPT: "0",
      LC_ALL: "C",
      TZ: "UTC",
    }
    expect(run).toHaveBeenNthCalledWith(1, {
      argv: ["git", "-C", "/repo", "status"],
      cwd: "/repo",
      env: environment,
      timeoutMs: 321,
      signal,
    })

    await git.run({
      repo: "/other",
      args: ["patch-id", "--stable"],
      stdin: "diff\n",
      timeoutMs: 9,
      signal: overrideSignal,
      env: { EXTRA: "call", GIT_INDEX_FILE: "/explicit-index", GIT_TERMINAL_PROMPT: "1", LC_ALL: "other", TZ: "other" },
    })
    expect(run).toHaveBeenNthCalledWith(2, {
      argv: ["git", "-C", "/other", "patch-id", "--stable"],
      cwd: "/other",
      stdin: "diff\n",
      timeoutMs: 9,
      signal: overrideSignal,
      env: { ...environment, EXTRA: "call", GIT_INDEX_FILE: "/explicit-index" },
    })
    expect(processPort.cleanGitEnvironment({ GIT_DIR: "/wrong", KEEP: "yes" })).toEqual({
      KEEP: "yes",
      KM_NO_AUTO_SUBMODULE_UPDATE: "1",
    })
  })

  test.each([
    { verdict: "TIMED_OUT", timedOut: true, failure: "process verdict TIMED_OUT" },
    { verdict: "EXITED", sweepFailure: "child did not settle", failure: "child did not settle" },
    { verdict: "STALLED", stalled: true, sweepFailure: "child did not settle", failure: "child did not settle" },
  ])("preserves $verdict failure $failure", async ({ failure, ...metadata }) => {
    const result = { exitCode: 1, stdout: "out", stderr: "err", signal: null, timedOut: false, ...metadata }
    const git = processPort.adaptProcessGit({ run: async () => result }, { env: {} })
    expect(await git.run({ repo: "/repo", args: ["status"] })).toEqual({
      code: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      signal: result.signal,
      timedOut: result.timedOut,
      ...("stalled" in metadata ? { stalled: metadata.stalled } : {}),
      failure,
    })
  })

  test("reports a bounded Git command timeout explicitly", async () => {
    const fixture = mkdtempSync(join(tmpdir(), "git-super-process-timeout-"))
    roots.push(fixture)
    createRepository(fixture, "README.md", "one\n")

    const result = await createLocalGitProcess().run({
      repo: fixture,
      args: ["-c", "alias.pause=!sleep 1", "pause"],
      timeoutMs: 10,
    })

    expect(result.code).not.toBe(0)
    expect(result.timedOut).toBe(true)
  })
})
