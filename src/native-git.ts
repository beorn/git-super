/** Native Git starts share one policy boundary, including the frozen CLI and synchronous readers. */
import {
  spawn,
  spawnSync,
  type ChildProcess,
  type SpawnOptions,
  type SpawnSyncOptionsWithStringEncoding,
  type SpawnSyncReturns,
} from "node:child_process"
import { fileURLToPath } from "node:url"
import { preflightGitAuthentication } from "./git-authentication.ts"

function checkedEnvironment(
  executable: string,
  args: readonly string[],
  options: Readonly<Pick<SpawnOptions, "cwd" | "env">>,
): NodeJS.ProcessEnv {
  const cwd =
    options.cwd === undefined
      ? process.cwd()
      : typeof options.cwd === "string"
        ? options.cwd
        : fileURLToPath(options.cwd)
  return preflightGitAuthentication(args, { cwd, env: options.env ?? process.env, executable })
}

export function spawnNativeGit(executable: string, args: readonly string[], options: SpawnOptions): ChildProcess {
  const env = checkedEnvironment(executable, args, options)
  return spawn(executable, [...args], { ...options, env })
}

export function spawnNativeGitSync(
  executable: string,
  args: readonly string[],
  options: SpawnSyncOptionsWithStringEncoding,
): SpawnSyncReturns<string> {
  const env = checkedEnvironment(executable, args, options)
  return spawnSync(executable, [...args], { ...options, env })
}

/** Keep execve's byte/signal contract while inspecting immediately before replacing the CLI. */
export function replaceWithNativeGit(
  executable: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
): never {
  const env = checkedEnvironment(executable, args, { env: environment })
  if (process.execve === undefined) throw new Error("git-super: this runtime cannot replace itself with native Git")
  process.execve(executable, [executable, ...args], env)
  throw new Error("git-super: native Git replacement returned without replacing the CLI")
}
