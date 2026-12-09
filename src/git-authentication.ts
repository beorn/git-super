import { spawnSync, type SpawnSyncReturns } from "node:child_process"
import { lstatSync } from "node:fs"
import { join, resolve } from "node:path"

type AuthenticationPolicy = Readonly<{ version: 1; helper: string; mode: "refuse" }>

/**
 * Names whose values must never be written into a trace2 log (@cto a5b06a3e): git records the value of every
 * variable GIT_TRACE2_ENV_VARS names, and an inherited list could name a token or the credential helper.
 */
const SECRET_VARIABLE_NAME = /TOKEN|SECRET|PASSWORD|PASSWD|KEY|CREDENTIAL|AUTH|ASKPASS|COOKIE|GIT_CONFIG/iu
const reportedTraceDrops = new Set<string>()

/**
 * GIT_TRACE2_ENV_VARS with every secret-looking name removed. A removed name is said once per process on stderr,
 * by name only: its value is never read here.
 */
function traceRecordedVariables(list: string | undefined): NodeJS.ProcessEnv {
  if (list === undefined) return {}
  const names = list.split(",").filter((name) => name !== "")
  const kept = names.filter((name) => !SECRET_VARIABLE_NAME.test(name))
  const fresh = names.filter((name) => SECRET_VARIABLE_NAME.test(name) && !reportedTraceDrops.has(name))
  if (fresh.length > 0) {
    for (const name of fresh) reportedTraceDrops.add(name)
    process.stderr.write(
      `git-super: GIT_TRACE2_ENV_VARS named ${fresh.join(", ")}, which git would write into the trace log; dropped under the authentication policy\n`,
    )
  }
  return kept.length === 0 ? {} : { GIT_TRACE2_ENV_VARS: kept.join(",") }
}

/** The explicit marker survives repository-environment cleanup and frozen children. */
function authenticationPolicy(source: NodeJS.ProcessEnv, helper?: string): AuthenticationPolicy | undefined {
  let inherited: AuthenticationPolicy | undefined
  if (source.GIT_SUPER_AUTH_POLICY !== undefined) {
    let candidate: unknown
    try {
      candidate = JSON.parse(source.GIT_SUPER_AUTH_POLICY)
    } catch {
      throw new Error("git-super: invalid GIT_SUPER_AUTH_POLICY; value withheld")
    }
    if (
      candidate === null ||
      typeof candidate !== "object" ||
      !("version" in candidate) ||
      candidate.version !== 1 ||
      !("mode" in candidate) ||
      candidate.mode !== "refuse" ||
      !("helper" in candidate) ||
      typeof candidate.helper !== "string" ||
      candidate.helper.trim() === "" ||
      /[\r\n\0]/u.test(candidate.helper)
    ) {
      throw new Error("git-super: invalid GIT_SUPER_AUTH_POLICY; value withheld")
    }
    inherited = { version: 1, mode: "refuse", helper: candidate.helper }
  }
  const selected = helper ?? inherited?.helper
  if (selected === undefined) {
    return undefined
  }
  if (selected.trim() === "" || /[\r\n\0]/u.test(selected)) {
    throw new Error("git-super: authentication helper must be non-empty and single-line; value withheld")
  }
  return { version: 1, helper: selected, mode: "refuse" }
}

/** Build one selected-helper policy; unconfigured callers retain their environment. */
export function gitAuthenticationEnvironment(source: NodeJS.ProcessEnv, helper?: string): NodeJS.ProcessEnv {
  const policy = authenticationPolicy(source, helper)
  if (policy === undefined) {
    return source
  }
  const env = Object.fromEntries(
    Object.entries(source).filter(
      ([key, value]) =>
        value !== undefined &&
        !/^(?:GIT_|GH_|GITHUB_)/u.test(key) &&
        !["SSH_AUTH_SOCK", "SSH_AGENT_PID", "SSH_ASKPASS", "SSH_ASKPASS_REQUIRE"].includes(key),
    ),
  )
  // Frozen children receive these already-selected non-auth settings through
  // indexed config. Keep only the current process-context contract: arbitrary
  // include/URL/HTTP config must not reintroduce credentials during rebuilding.
  const contextConfig: [string, string][] = []
  const count = Number(source.GIT_CONFIG_COUNT ?? "0")
  if (!Number.isSafeInteger(count) || count < 0) {
    throw new Error("git-super: invalid indexed Git config count; value withheld")
  }
  for (let index = 0; index < count; index++) {
    const key = source[`GIT_CONFIG_KEY_${index}`]
    const value = source[`GIT_CONFIG_VALUE_${index}`]
    if (key === undefined || value === undefined) {
      throw new Error("git-super: incomplete indexed Git config; value withheld")
    }
    if (/^(?:core\.hookspath|fetch\.recursesubmodules|push\.recursesubmodules)$/iu.test(key)) {
      contextConfig.push([key, value])
    }
  }
  const config = [
    ...contextConfig,
    ["credential.helper", ""],
    ["credential.helper", policy.helper],
    ["credential.useHttpPath", "true"],
    ["http.proactiveAuth", "basic"],
    ["http.emptyAuth", "false"],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
    ["protocol.ssh.allow", "never"],
    ["http.extraHeader", ""],
    ["fetch.recurseSubmodules", "false"],
    ["push.recurseSubmodules", "no"],
  ] as const
  return {
    ...env,
    ...(source.GIT_NO_LAZY_FETCH === "1" ? { GIT_NO_LAZY_FETCH: "1" } : {}),
    // The selected pack sink measures acquired object bytes; it carries no
    // authentication headers and must survive Gitomic/native recompilation.
    ...(source.GIT_TRACE_PACKFILE === undefined ? {} : { GIT_TRACE_PACKFILE: source.GIT_TRACE_PACKFILE }),
    // The caller's own trace2 capture (Yrd's round count, hh #42237): dropping it with the other GIT_* variables
    // left every authenticated round's capture empty, and its zeros read as "no remote time". The event target is
    // only a path; the recorded-variable list is filtered, since git writes those variables' values into the trace.
    ...(source.GIT_TRACE2_EVENT === undefined ? {} : { GIT_TRACE2_EVENT: source.GIT_TRACE2_EVENT }),
    ...traceRecordedVariables(source.GIT_TRACE2_ENV_VARS),
    GIT_SUPER_AUTH_POLICY: JSON.stringify(policy),
    GIT_SSH_COMMAND: "false",
    // A repository may enable ext/custom helpers; none may escape to ambient credentials.
    GIT_ALLOW_PROTOCOL: (source.GIT_ALLOW_PROTOCOL ?? "https:http:file")
      .split(":")
      .filter((protocol) => /^(?:https?|file)$/u.test(protocol))
      .join(":"),
    GIT_ASKPASS: "false",
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_COUNT: String(config.length),
    ...Object.fromEntries(
      config.flatMap(([key, value], index) => [
        [`GIT_CONFIG_KEY_${index}`, key],
        [`GIT_CONFIG_VALUE_${index}`, value],
      ]),
    ),
  }
}

/** A credential-config health fact; keys never contain URL subsections or values. */
export type GitAuthCure = Readonly<{
  repo: string
  key: string
  outcome: "cured" | "refused"
  reason?: "author-config"
  /** Host-supplied submitter, only when tied to the exact author head being inspected. */
  author?: string
}>

/** Remove URL credentials before a queue-owned transport or diagnostic sees the address. */
export function gitAuthenticationTransportUrl(url: string, env: NodeJS.ProcessEnv): string {
  if (authenticationPolicy(env) === undefined) {
    return url
  }
  // Preserve Git's transport spelling; URL serialisation otherwise changes local
  // paths and repository identity. SSH's usual GitHub user becomes the same
  // HTTPS transport selected by the queue's insteadOf policy.
  const https = url.replace(/^ssh:\/\/git@github\.com\//iu, "https://github.com/")
  return https.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#]*@/iu, "$1")
}

function safeConfigKey(key: string): string {
  return key
    .replace(/^(credential|http|url)\..*\.([^.]+)$/iu, "$1.<url>.$2")
    .replace(/^remote\..*\.(url|pushurl)$/iu, "remote.<remote>.$1")
    .replace(/[\r\n\t]/gu, "?")
}

type ConfigRow = Readonly<{ scope: string; origin: string; key: string; value: string }>

/**
 * Cure only a queue-owned repository's own config before its Git operations.
 * The launcher-selected helper cannot override URL-scoped extraHeader values
 * or embedded passwords. Included auth config is refused: the queue has no
 * custody of that file. Inspection uses a private, silent local probe because the
 * normal Git invocation journal would persist the credentials being removed.
 * Author custody is inspection only: unsafe config is refused without a write.
 */
export function inspectGitAuthentication(
  repo: string,
  source: NodeJS.ProcessEnv,
  options: Readonly<{
    custody: "owned" | "author"
    executable?: string
    report?: (event: GitAuthCure) => void
    /** Exact native prefix and invocation directory; Git resolves config overrides itself. */
    prefix?: Readonly<{ args: readonly string[]; cwd: string }>
  }>,
): void {
  if (authenticationPolicy(source) === undefined) {
    return
  }
  const {
    custody,
    executable = "git",
    report = (event: GitAuthCure) =>
      console.error(
        `queue-health: auth-config-${event.outcome} repo=${JSON.stringify(event.repo)} key=${event.key}${event.reason === undefined ? "" : ` reason=${event.reason}`}; value withheld`,
      ),
  } = options
  const env: NodeJS.ProcessEnv = {
    ...gitAuthenticationEnvironment(source),
    // Inspect caller overrides without confusing our own indexed policy with
    // user-provided command config. These probes cannot perform transport.
    GIT_CONFIG_COUNT: "0",
    GIT_NO_LAZY_FETCH: "1",
    ...(source.GIT_DIR === undefined ? {} : { GIT_DIR: repo }),
  }
  const location = `repo=${JSON.stringify(repo)}`
  const refuse = (detail: string, key = "config"): never => {
    report({
      repo,
      key: safeConfigKey(key),
      outcome: "refused",
      ...(custody === "author" ? { reason: "author-config" as const } : {}),
    })
    throw new Error(`queue-health: auth-config-refused ${location}: refused ${detail}; value withheld`)
  }
  // These are local-only config/rev-parse probes. Raw output may contain
  // credentials, so it never enters the public process journal or error cause.
  const run = (args: readonly string[], detail: string, key = "config"): string => {
    if (args[0] !== "config" && args[0] !== "rev-parse") {
      return refuse("non-local config probe", key)
    }
    let result: SpawnSyncReturns<string>
    try {
      result = spawnSync(executable, [...(options.prefix?.args ?? []), ...args], {
        cwd: options.prefix?.cwd ?? repo,
        env,
        encoding: "utf8",
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      })
    } catch {
      return refuse(detail, key)
    }
    if (result.error !== undefined || result.status !== 0 || result.signal !== null) {
      return refuse(detail, key)
    }
    return result.stdout
  }
  const owned = new Set<string>()
  if (custody === "owned") {
    const common = run(["rev-parse", "--path-format=absolute", "--git-common-dir"], "repository config lookup").trim()
    const gitdir = run(["rev-parse", "--absolute-git-dir"], "worktree config lookup").trim()
    owned.add(join(common, "config"))
    owned.add(join(gitdir, "config.worktree"))
  }
  // Read-only admission also applies before the first clone, where no local
  // repository exists yet. Effective config is still readable there; only a
  // cure needs repository-owned config paths.
  const read = (): ConfigRow[] => {
    const output = run(
      ["config", "--null", "--show-scope", "--show-origin", "--includes", "--list"],
      "config inspection",
    )
    const fields = output.split("\0")
    if (fields.pop() !== "" || fields.length % 3 !== 0) {
      return refuse("incomplete config inspection")
    }
    const rows: ConfigRow[] = []
    for (let index = 0; index < fields.length; index += 3) {
      const [scope, origin, entry] = fields.slice(index, index + 3)
      if (scope === undefined || origin === undefined || entry === undefined) {
        return refuse("incomplete config inspection")
      }
      const split = entry.indexOf("\n")
      rows.push({
        scope,
        origin,
        key: split < 0 ? entry : entry.slice(0, split),
        value: split < 0 ? "" : entry.slice(split + 1),
      })
    }
    return rows
  }
  const repaired = (row: ConfigRow): Readonly<{ key: string; value: string }> | undefined => {
    if (/^credential\./iu.test(row.key) || /^http(?:\..*)?\.(?:extraheader|proactiveauth|emptyauth)$/iu.test(row.key)) {
      return undefined
    }
    const rewrite = /^url\.(.*)\.(pushinsteadof|insteadof)$/iu
    return {
      key: row.key.replace(
        rewrite,
        (_key: string, url: string, operation: string) => `url.${gitAuthenticationTransportUrl(url, env)}.${operation}`,
      ),
      value:
        rewrite.test(row.key) || /^remote\..*\.(?:pushurl|url)$/iu.test(row.key)
          ? gitAuthenticationTransportUrl(row.value, env)
          : row.value,
    }
  }
  const changes = new Map<string, { file: string; key: string; rows: ConfigRow[] }>()
  const rows = read()
  for (const row of rows) {
    if (
      row.scope === "command" &&
      /^(?:fetch|push)\.recursesubmodules$/iu.test(row.key) &&
      !/^(?:false|no|off|0)$/iu.test(row.value)
    ) {
      return refuse("native recursive transport; use git super pull or git super push", row.key)
    }
    if (row.scope !== "local" && row.scope !== "worktree" && row.scope !== "command") {
      continue
    }
    const clean = repaired(row)
    if (clean !== undefined && clean.key === row.key && clean.value === row.value) {
      continue
    }
    const key = safeConfigKey(row.key)
    if (custody === "author") {
      return refuse(`author-config ${key}`, key)
    }
    if (!row.origin.startsWith("file:")) {
      return refuse(`unowned ${key}`, key)
    }
    const file = resolve(repo, row.origin.slice(5))
    if (!owned.has(file)) {
      return refuse(`included ${key}`, key)
    }
    let symlink: boolean
    try {
      symlink = lstatSync(file).isSymbolicLink()
    } catch {
      return refuse(`unowned ${key}`, key)
    }
    if (symlink) {
      return refuse(`symlinked ${key}`, key)
    }
    changes.set(`${file}\0${row.key}`, {
      file,
      key: row.key,
      rows: rows.filter((item) => item.origin === row.origin && item.key === row.key),
    })
  }
  for (const change of changes.values()) {
    const key = safeConfigKey(change.key)
    run(["config", "--file", change.file, "--unset-all", change.key], `cure of ${key}`, key)
    for (const row of change.rows) {
      const clean = repaired(row)
      if (clean !== undefined) {
        run(["config", "--file", change.file, "--add", clean.key, clean.value], `cure of ${key}`, key)
      }
    }
    report({ repo, key, outcome: "cured" })
  }
  for (const row of read()) {
    if (row.scope !== "local" && row.scope !== "worktree" && row.scope !== "command") {
      continue
    }
    const clean = repaired(row)
    if (clean === undefined || clean.key !== row.key || clean.value !== row.value) {
      return refuse(`verification of ${safeConfigKey(row.key)}`, row.key)
    }
  }
}

/** One parser for native Git routing; a relative --git-dir follows the final -C directory. */
function gitTarget(argv: readonly string[], initialCwd: string, initialGitDir?: string) {
  let cwd = resolve(initialCwd)
  let gitDir = initialGitDir
  let index = 0
  while (argv[index]?.startsWith("-")) {
    const argument = argv[index] as string
    const separated = ["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env"].includes(argument)
    const value = separated ? argv[index + 1] : undefined
    if (separated && value === undefined) {
      throw new Error(`git-super: Git ${argument} requires a value before config preflight`)
    }
    if (argument === "-C" && value !== "") {
      cwd = resolve(cwd, value as string)
    } else if (argument.startsWith("-C") && argument.length > 2) {
      cwd = resolve(cwd, argument.slice(2))
    } else if (argument === "--git-dir") {
      gitDir = value
    } else if (argument.startsWith("--git-dir=")) {
      gitDir = argument.slice("--git-dir=".length)
    } else if (argument === "--bare") {
      gitDir = "."
    }
    index += separated ? 2 : 1
  }
  const command = argv[index]
  const commandArgs = argv.slice(index + 1)
  const subcommand = commandArgs.find((argument) => !argument.startsWith("-"))
  const recursive = commandArgs.some(
    (argument) =>
      argument === "--recursive" ||
      argument === "--recurse-submodules" ||
      (argument.startsWith("--recurse-submodules=") &&
        !["no", "false", "off", "0"].includes(argument.slice("--recurse-submodules=".length))),
  )
  const nativeRecursion =
    (command === "submodule" && (subcommand === "update" || subcommand === "add")) ||
    (["clone", "fetch", "pull", "push"].includes(command ?? "") && recursive)
  return {
    repo: gitDir === undefined ? cwd : resolve(cwd, gitDir),
    prefix: { args: argv.slice(0, index), cwd: initialCwd },
    nativeRecursion,
    remote:
      ["fetch", "push", "ls-remote", "clone", "pull"].includes(command ?? "") ||
      (command === "remote" &&
        (subcommand === "update" ||
          (subcommand === "set-head" && commandArgs.some((arg) => arg === "-a" || arg === "--auto")) ||
          (subcommand === "add" && commandArgs.some((arg) => arg === "-f" || arg === "--fetch")))),
  }
}

/** Resolve the actual Git repository and refuse unsafe config before remote use. */
export function preflightGitAuthentication(
  args: readonly string[],
  options: Readonly<{
    cwd: string
    env: NodeJS.ProcessEnv
    executable?: string
    report?: (event: GitAuthCure) => void
  }>,
): NodeJS.ProcessEnv {
  if (authenticationPolicy(options.env) === undefined) {
    return options.env
  }
  const env: NodeJS.ProcessEnv = { ...gitAuthenticationEnvironment(options.env), GIT_NO_LAZY_FETCH: "1" }
  // Native callers already selected these values explicitly after cleaning
  // ambient routing. Recompiling authentication must retain their private
  // repository/index/object context, commit identity, bounded-read controls,
  // and supervision of descendant processes.
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_NAMESPACE",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NO_REPLACE_OBJECTS",
    "GIT_OPTIONAL_LOCKS",
    "GIT_GRAFT_FILE",
    "GIT_REPLACE_REF_BASE",
    "GIT_AUTHOR_NAME",
    "GIT_AUTHOR_EMAIL",
    "GIT_AUTHOR_DATE",
    "GIT_COMMITTER_NAME",
    "GIT_COMMITTER_EMAIL",
    "GIT_COMMITTER_DATE",
    "GIT_SUPER_APPLY_GROUPS",
    "GIT_SUPER_PHASE",
  ]) {
    if (options.env[key] !== undefined) {
      env[key] = options.env[key]
    }
  }
  const target = gitTarget(args, options.cwd, options.env.GIT_DIR)
  if (target.nativeRecursion) {
    throw new Error(
      "git-super: native recursive transport is refused under the authentication policy; use git super pull, git super push, or git super submodule prepare so each repository is checked before transport",
    )
  }
  if (target.remote) {
    inspectGitAuthentication(target.repo, env, {
      custody: "author",
      prefix: target.prefix,
      ...(options.executable === undefined ? {} : { executable: options.executable }),
      ...(options.report === undefined ? {} : { report: options.report }),
    })
  }
  return env
}
