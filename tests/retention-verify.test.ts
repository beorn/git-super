/**
 * @failure A retained entry is verified from a partial walk, or a preliminary `candidate` is read as removal authority.
 * @level l1
 * @consumer Yrd environment close through git-super worktree remove --retain; #27443(b)
 * @reach fs-walk <fixture-only: the real retention writer, worktree add/remove and the estate scan use mkdtempSync(tmpdir()) Git repos>
 * @testonly none
 */
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { spawnSync } from "node:child_process"
import { createHash, randomUUID } from "node:crypto"
import { tmpdir } from "node:os"
import { basename, dirname, isAbsolute, join, relative } from "node:path"
import { tryAcquireFlock } from "@bearly/flock"
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { runCli } from "../src/cli.ts"
import { digestDirectory, emitCertificate } from "../src/retention-certificate.ts"
import { alternateEntries } from "../src/alternates.ts"
import type { GitSuperResult } from "../src/result.ts"
import {
  defaultGitRun,
  defaultGitStream,
  refObservationKey,
  scanContents,
  type ComponentContents,
  type RefObservations,
} from "../src/retention-contents.ts"
import { componentHeads, scanCustody, type RemoteRedundancyProof } from "../src/retention-custody.ts"
import { scanEstate } from "../src/retention-estate.ts"
import {
  readRetentionAudits,
  matchRetentionAudit,
  retentionEstateDigest,
  type RetentionAuditRecord,
} from "../src/retention-audit-record.ts"
import { readLines, SidecarWriter } from "../src/retention-stream.ts"
import * as worktreeRemoval from "../src/worktree-removal.ts"
import {
  DEFAULT_NON_OBJECT_METADATA_BOUNDS,
  GATE_ORDER,
  inspectRetainedEntryInBatch,
  type RetentionVerifyOptions,
  type RetentionVerifyResult,
  retentionRemovalBoundary,
  verifyRetainedEntry,
} from "../src/retention-verify.ts"
import { canonicalProspectivePath, type ManifestEntry } from "../src/worktree-removal.ts"
import { auditRetainedEntry, proofFacts } from "../src/retention-remove.ts"
import { retainRoot } from "./fixture.ts"

/** The shared, real-writer fixture and the pristine snapshot used to restore it in place. */
let fixtureRoot: string | undefined

afterAll(() => {
  if (fixtureRoot) rmSync(fixtureRoot, { recursive: true, force: true })
})

const environment: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_AUTHOR_NAME: "Git Super Test",
  GIT_AUTHOR_EMAIL: "git-super@example.test",
  GIT_COMMITTER_NAME: "Git Super Test",
  GIT_COMMITTER_EMAIL: "git-super@example.test",
  GIT_TERMINAL_PROMPT: "0",
}

function git(repo: string, args: readonly string[]): string {
  const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env: environment })
  if (result.status !== 0) throw new Error(result.stderr || `git ${args.join(" ")} failed in ${repo}`)
  return result.stdout.trim()
}

function outputSink(): { output: string; write(value: string): void } {
  return {
    output: "",
    write(value) {
      this.output += value
    },
  }
}

/**
 * One retained entry produced by the REAL writer (a superproject worktree with one submodule),
 * built once and reused: the suite runs beside a heavily loaded shared host, and rebuilding the
 * fixture per case starves neighbouring files (measured 2026-10-05: ten builds tipped
 * tests/diff.test.ts past its timeout in the full run).
 */
let base: Readonly<{ root: string; entry: string; retainUntil: string; artifactDir: string }>
let pristine: string | undefined

beforeAll(async () => {
  fixtureRoot = mkdtempSync(join(tmpdir(), "git-super-retention-verify-"))
  const dependency = join(fixtureRoot, "dependency")
  const product = join(fixtureRoot, "product")
  mkdirSync(dependency, { recursive: true })
  git(dependency, ["init", "-q", "-b", "main"])
  writeFileSync(join(dependency, "dep.ts"), "export const dep = 1\n")
  git(dependency, ["add", "dep.ts"])
  git(dependency, ["commit", "-q", "-m", "dep"])
  mkdirSync(product, { recursive: true })
  git(product, ["init", "-q", "-b", "main"])
  git(product, ["-c", "protocol.file.allow=always", "submodule", "add", "-q", dependency, "vendor/dep"])
  git(product, ["commit", "-q", "-m", "add vendor/dep"])
  const worktree = join(fixtureRoot, "candidate")
  const root = retainRoot(fixtureRoot)
  expect(await runCli(["--repo", product, "worktree", "add", worktree, "HEAD"], outputSink(), outputSink())).toBe(0)
  expect(
    await runCli(
      ["--repo", product, "--json", "worktree", "remove", worktree, "--retain", root],
      outputSink(),
      outputSink(),
    ),
  ).toBe(0)
  const entries = readdirSync(root)
  expect(entries).toHaveLength(1)
  const entry = join(root, entries[0] as string)
  const manifest = JSON.parse(readFileSync(join(entry, "manifest.json"), "utf8")) as { retainUntil: string }
  // The manifest records absolute paths, so a relocation is refused by design (gate 1). Mutation
  // cases therefore restore the entry in place from this snapshot rather than verifying a copy.
  pristine = join(fixtureRoot, "pristine")
  cpSync(entry, pristine, { recursive: true })
  base = { root, entry, retainUntil: manifest.retainUntil, artifactDir: join(fixtureRoot, "pass") }
}, 120_000)

/**
 * Rewrite the shared entry to its as-written bytes before every case, so a mutation case cannot
 * leak into the next read (see the `pristine` note above).
 */
beforeEach(() => {
  rmSync(base.entry, { recursive: true, force: true })
  cpSync(pristine as string, base.entry, { recursive: true })
  rmSync(base.artifactDir, { recursive: true, force: true })
})

function eligible(): Date {
  return new Date(Date.parse(base.retainUntil) + 1000)
}

function firstFile(root: string): string {
  for (const name of readdirSync(root, { recursive: true }) as string[]) {
    const path = join(root, name)
    if (statSync(path).isFile()) return path
  }
  throw new Error(`no file under ${root}`)
}

async function atRiskComponent(
  sidecarDir: string,
  rows: ReadonlyArray<{ oid: string; type: string; source: string }>,
): Promise<ComponentContents> {
  const writer = new SidecarWriter(sidecarDir, "txt")
  for (const row of [...rows].sort((left, right) => (left.oid < right.oid ? -1 : 1))) {
    writer.add(`${row.oid}\t${row.type}\t${row.source}`)
  }
  return {
    component: ".git",
    ledger: "built",
    rootsDigest: "0".repeat(64),
    effective: rows.length,
    independent: 0,
    atRisk: rows.length,
    atRiskSidecar: await writer.finish(),
    missingRoots: 0,
    missingRootsSample: [],
    elapsedMs: 0,
  }
}

async function sidecarRows(path: string): Promise<string[]> {
  const rows: string[] = []
  for await (const line of readLines(path)) rows.push(line)
  return rows
}

async function prepareRetirementFixture(artifactDir: string, createdLeasePaths: string[]): Promise<void> {
  const path = join(base.entry, "manifest.json")
  const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
  manifest["retainUntil"] = new Date(Date.now() - 1000).toISOString()
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
  const pre = await verifyRetainedEntry({
    entry: base.entry,
    root: base.root,
    namespaceRoots: [fixtureRoot as string],
    artifactDir: join(artifactDir, "control"),
  })
  expect(pre.verdict).toBe("candidate")
  if (pre.estate === undefined) throw new Error("candidate fixture has no estate census")
  for (const objects of pre.estate.objectDirs) {
    if (!objects.startsWith(`${fixtureRoot}/`)) throw new Error(`fixture escaped its namespace: ${objects}`)
    if (objects.startsWith(`${base.entry}/`)) continue
    const parent = join(dirname(objects), "yrd-worktree-mutations")
    const lockPath = join(parent, "writer.lock")
    if (existsSync(lockPath)) continue
    createdLeasePaths.push(existsSync(parent) ? lockPath : parent)
    using lease = tryAcquireFlock(lockPath)
    expect(lease?.held).toBe(true)
  }
}

function retirementArgs(artifactDir: string): string[] {
  return [
    "--repo",
    join(fixtureRoot as string, "product"),
    "--json",
    "worktree",
    "retention",
    "retire",
    base.entry,
    "--root",
    base.root,
    "--common",
    join(fixtureRoot as string, "product", ".git"),
    "--namespace",
    fixtureRoot as string,
    "--artifact-dir",
    artifactDir,
  ]
}

/** A native-schema record fixture; stored pass claims never replace the verifier's actual checks. */
function fixtureAuditRecord(proof: RetentionVerifyResult, original: Buffer): RetentionAuditRecord {
  if (proof.estate === undefined) throw new Error("fixture has no complete estate")
  const common = join(fixtureRoot as string, "product", ".git")
  return {
    schema: "git-super/retention-audit/1",
    runId: randomUUID(),
    original: {
      path: join(base.entry, "manifest.json"),
      sha256: createHash("sha256").update(original).digest("hex"),
      byteLength: original.length,
    },
    provenance: {
      observedAt: proof.clock,
      tool: { name: "git-super", version: "1.0.0" },
      common: { path: common, head: git(common, ["rev-parse", "HEAD"]) },
      estate: {
        namespaceRoots: [fixtureRoot as string],
        scanDigest: retentionEstateDigest(proof.estate),
        counts: {
          objectDirs: proof.estate.objectDirs.length,
          alternatesFiles: proof.estate.alternatesFiles,
          borrowers: proof.estate.borrowers.length,
          registries: proof.estate.registries.length,
          survivorIntoRemoval: proof.estate.survivorIntoRemoval.length,
        },
      },
    },
    checks: proof.gates.map((gate) => ({
      gate: gate.gate,
      outcome: gate.status,
      reason: `${gate.status}: ${gate.message}`,
      basis: "observed",
    })),
  }
}

function writeAuditRecordFixture(value: unknown): string {
  const bytes = `${JSON.stringify(value, null, 2)}\n`
  const path = join(base.entry, `retention-audit-${createHash("sha256").update(bytes).digest("hex")}.json`)
  writeFileSync(path, bytes, { flag: "wx" })
  return path
}

describe("retention verify gates 1-6", async () => {
  // AC33010: shared facts preserve full observed estate/coverage and reject stale or redirected evidence.
  // Existing envelope fixtures cannot detect a hash-valid foreign common payload or physical alias tampering.
  it.each([
    "none",
    "missing",
    "changed",
    "redirected",
    "foreign estate",
    "foreign coverage",
    "v1",
    "unknown version",
    "unknown payload version",
    "alias tamper",
  ])("shared certificate facts preserve %s binding", async (fault) => {
    let proof = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
    })
    expect(proof.verdict).toBe("candidate")
    const certificate = JSON.parse(readFileSync(proof.certificate!.path, "utf8")) as {
      schema: string
      certificateSchema: string
      estate?: unknown
      coverage: object
      commonFactsRef?: { path: string; sha256: string; bytes: number; count: number }
    }
    expect(certificate.schema).toBe("git-super/retention-certificate/2")
    expect(certificate.estate).toBeUndefined()
    const ref = certificate.commonFactsRef!
    expect(ref.count).toBe(1)
    const stable = join(base.artifactDir, "retirement-certificate.json")
    expect(statSync(stable).ino).toBe(statSync(proof.certificate!.path).ino)
    const original = proofFacts(proof).facts
    if (fault === "none") {
      const second = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: join(base.artifactDir, "held"),
        commonArtifactDir: proof.certificate!.commonArtifactDir,
        allowTemporaryArtifactDir: true,
        clock: eligible(),
      })
      expect(proofFacts(second).facts).toBe(original)
      const secondCertificate = JSON.parse(readFileSync(second.certificate!.path, "utf8")) as {
        commonFactsRef: { path: string }
      }
      expect(secondCertificate.commonFactsRef.path).toBe(ref.path)
    } else {
      if (fault === "missing") rmSync(ref.path)
      else if (fault === "changed") writeFileSync(ref.path, "changed")
      else if (fault === "redirected") {
        const target = ref.path + ".moved"
        renameSync(ref.path, target)
        symlinkSync(target, ref.path)
      } else if (fault === "alias tamper") writeFileSync(stable, "changed through alias")
      else {
        if (fault === "v1" || fault === "unknown version") {
          certificate.schema = certificate.certificateSchema =
            fault === "v1" ? "git-super/retention-certificate/1" : "git-super/retention-certificate/99"
          if (fault === "v1") {
            const payload = JSON.parse(readFileSync(ref.path, "utf8")) as { estate: object; coverage: object }
            certificate.estate = payload.estate
            certificate.coverage = { ...payload.coverage, ...certificate.coverage }
            delete certificate.commonFactsRef
          }
        } else {
          const payload = JSON.parse(readFileSync(ref.path, "utf8")) as {
            schema: string
            estate: { alternatesFiles: number }
            coverage: { witnessStores: string[] }
          }
          if (fault === "foreign estate") payload.estate.alternatesFiles += 1
          else if (fault === "unknown payload version") payload.schema = "git-super/retention-common-facts/99"
          else payload.coverage.witnessStores = []
          const bytes = JSON.stringify(payload) + "\n"
          ref.path = join(dirname(ref.path), "foreign.common-facts.jsonl")
          writeFileSync(ref.path, bytes)
          ref.bytes = Buffer.byteLength(bytes)
          ref.sha256 = createHash("sha256").update(bytes).digest("hex")
        }
        const bytes = JSON.stringify(certificate) + "\n"
        writeFileSync(proof.certificate!.path, bytes)
        proof = {
          ...proof,
          certificate: { ...proof.certificate!, digest: createHash("sha256").update(bytes).digest("hex") },
        }
      }
      expect(() => proofFacts(proof)).toThrow()
    }
  })

  it.each(["held-common", "held-original-shift", "missing-common-head"])(
    "audit preserves E and publishes no record for %s",
    async (kind) => {
      const artifactDir = mkdtempSync(join("/var/tmp", "git-super-audit-held-"))
      const createdLeasePaths: string[] = []
      let lease: ReturnType<typeof tryAcquireFlock> | undefined
      try {
        await prepareRetirementFixture(artifactDir, createdLeasePaths)
        const manifestPath = join(base.entry, "manifest.json")
        const original = readFileSync(manifestPath)
        const common = join(fixtureRoot as string, "product", ".git")
        const commonPath = join(common, "yrd-worktree-mutations", "writer.lock")
        let selectedCommon = common
        if (kind === "held-common") {
          lease = tryAcquireFlock(commonPath)
          expect(lease?.held).toBe(true)
        } else if (kind === "missing-common-head") {
          selectedCommon = join(fixtureRoot as string, "unborn-common")
          mkdirSync(selectedCommon)
          createdLeasePaths.push(selectedCommon)
          git(selectedCommon, ["init", "-q", "--bare"])
          const seed = tryAcquireFlock(join(selectedCommon, "yrd-worktree-mutations", "writer.lock"))
          expect(seed?.held).toBe(true)
          seed?.release()
        }
        let shifted = false
        let tick = 0
        const monotonic = () => {
          if (kind === "held-original-shift" && !shifted) {
            const probe = tryAcquireFlock(commonPath, { create: false, createParent: false, noFollow: true })
            if (probe === null) {
              writeFileSync(manifestPath, Buffer.concat([original, Buffer.from("\n")]))
              shifted = true
            } else probe.release()
          }
          return tick++
        }
        const result = await auditRetainedEntry({
          ...base,
          artifactDir,
          common: selectedCommon,
          namespaceRoots: [fixtureRoot as string],
          monotonic,
        })
        expect(result.state).not.toBe("updated")
        expect(readRetentionAudits(base.entry, manifestPath, GATE_ORDER)).toEqual([])
        expect(lstatSync(base.entry).isDirectory()).toBe(true)
        if (kind === "held-original-shift") {
          expect(shifted).toBe(true)
          expect(result.detail?.message).toContain("observations differ")
          expect(readFileSync(manifestPath)).toEqual(Buffer.concat([original, Buffer.from("\n")]))
        } else {
          expect(readFileSync(manifestPath)).toEqual(original)
          expect(result.detail?.code).toBe(kind === "held-common" ? "lease-held" : "audit-failed")
        }
      } finally {
        lease?.release()
        rmSync(artifactDir, { recursive: true, force: true })
        for (const path of createdLeasePaths) rmSync(path, { recursive: true, force: true })
      }
    },
  )

  it.each(["unexpired", "missing-history"])("audit records distinct blocked/unknown outcomes for %s", async (kind) => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-audit-outcome-"))
    const createdLeasePaths: string[] = []
    try {
      await prepareRetirementFixture(artifactDir, createdLeasePaths)
      const manifestPath = join(base.entry, "manifest.json")
      const value = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
      if (kind === "unexpired") value["retainUntil"] = new Date(Date.now() + 86_400_000).toISOString()
      else delete value["head"]
      writeFileSync(manifestPath, `${JSON.stringify(value, null, 2)}\n`)
      const original = readFileSync(manifestPath)
      const stdout = outputSink()
      const stderr = outputSink()
      const args = retirementArgs(artifactDir)
        .filter((argument) => argument !== "--json")
        .map((argument) => (argument === "retire" ? "audit" : argument))
      expect(await runCli(args, stdout, stderr), stderr.output).toBe(1)
      const records = readRetentionAudits(base.entry, manifestPath, GATE_ORDER)
      expect(records).toHaveLength(1)
      expect(records[0]?.record.checks[0]?.outcome).toBe(kind === "unexpired" ? "blocked" : "unknown")
      expect(stdout.output).toContain(kind === "unexpired" ? "1 blocked, 5 unknown" : "0 blocked, 6 unknown")
      const repeated = outputSink()
      expect(await runCli(args, repeated, outputSink())).toBe(1)
      expect(repeated.output).toContain("unchanged since")
      expect(repeated.output).toContain(kind === "unexpired" ? "1 blocked, 5 unknown" : "0 blocked, 6 unknown")
      expect(readRetentionAudits(base.entry, manifestPath, GATE_ORDER)).toHaveLength(1)
      for (const check of records[0]?.record.checks ?? []) {
        expect(check.reason).toMatch(/^(pass|blocked|unknown): /)
        expect(check).not.toHaveProperty("status")
      }
      expect(readFileSync(manifestPath)).toEqual(original)
    } finally {
      rmSync(artifactDir, { recursive: true, force: true })
      for (const path of createdLeasePaths) rmSync(path, { recursive: true, force: true })
    }
  })

  it("audit publishes no record for a bounded incomplete estate or missing namespace", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-audit-incomplete-"))
    try {
      const manifestPath = join(base.entry, "manifest.json")
      const original = readFileSync(manifestPath)
      let tick = 0
      const result = await auditRetainedEntry({
        ...base,
        artifactDir,
        common: join(fixtureRoot as string, "product", ".git"),
        namespaceRoots: [fixtureRoot as string],
        bounds: { estate: { maxAlternatesFiles: 60_000, scanMs: 0 } },
        monotonic: () => tick++,
      })
      expect(result.detail?.code).toBe("audit-failed")
      expect(result.detail?.message).toContain("estate unavailable")
      const args = retirementArgs(artifactDir).map((argument) => (argument === "retire" ? "audit" : argument))
      args.splice(args.indexOf("--namespace"), 2)
      const stderr = outputSink()
      expect(await runCli(args, outputSink(), stderr)).not.toBe(0)
      expect(stderr.output).toContain("--namespace")
      const empty = await auditRetainedEntry({
        ...base,
        artifactDir,
        common: join(fixtureRoot as string, "product", ".git"),
        namespaceRoots: [],
      })
      expect(empty.detail?.code).toBe("incomplete")
      expect(empty.detail?.message).toContain("No complete managed namespace")
      expect(readRetentionAudits(base.entry, manifestPath, GATE_ORDER)).toEqual([])
      expect(readFileSync(manifestPath)).toEqual(original)
    } finally {
      rmSync(artifactDir, { recursive: true, force: true })
    }
  })

  it("native legacy retirement preserves original and selected audit bytes in the checked external bundle", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-legacy-preserve-"))
    const createdLeasePaths: string[] = []
    try {
      await prepareRetirementFixture(artifactDir, createdLeasePaths)
      const modern = await verifyRetainedEntry({
        ...base,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: join(artifactDir, "fixture"),
      })
      expect(modern.verdict).toBe("candidate")
      const originalPath = join(base.entry, "manifest.json")
      const legacy = JSON.parse(readFileSync(originalPath, "utf8")) as Record<string, unknown>
      for (const field of ["repositories", "writerLocks", "createdWriterLocks", "notCompared"]) delete legacy[field]
      const original = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n`)
      writeFileSync(originalPath, original)
      const auditPath = writeAuditRecordFixture(fixtureAuditRecord(modern, original))
      const auditBytes = readFileSync(auditPath)
      // The old bundle's observed size fits exactly; preserving the two new evidence files must exceed it.
      const oldBundle = join(artifactDir, "fixture", "metadata")
      const oldBytes = (readdirSync(oldBundle, { recursive: true }) as string[]).reduce((sum, path) => {
        const stat = lstatSync(join(oldBundle, path))
        return sum + (stat.isFile() ? stat.size : 0)
      }, 0)
      const bounded = await verifyRetainedEntry({
        ...base,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: join(artifactDir, "budget"),
        bounds: { metadata: { maxBytes: oldBytes } },
      })
      expect(bounded.verdict).toBe("unknown")
      expect(bounded.gates.find((gate) => gate.gate === "copy-manifest")?.message).toContain("byte bound")
      expect(readFileSync(originalPath)).toEqual(original)
      expect(readFileSync(auditPath)).toEqual(auditBytes)
      const stdout = outputSink()
      const stderr = outputSink()
      expect(await runCli(retirementArgs(artifactDir), stdout, stderr), stderr.output || stdout.output).toBe(0)
      expect(() => lstatSync(base.entry)).toThrowError(expect.objectContaining({ code: "ENOENT" }))
      const certificate = JSON.parse(
        readFileSync(join(artifactDir, "held", "retirement-certificate.json"), "utf8"),
      ) as {
        audit: { path: string; sha256: string }
        wrapperRecords: readonly { path: string; sha256: string; metadataPath?: string }[]
      }
      expect(isAbsolute(certificate.audit.path)).toBe(false)
      const bundle = join(artifactDir, "held", "metadata")
      expect(readFileSync(join(bundle, certificate.audit.path))).toEqual(auditBytes)
      expect(certificate.audit.sha256).toBe(createHash("sha256").update(auditBytes).digest("hex"))
      const originalBinding = certificate.wrapperRecords.find((record) => record.path === originalPath)
      expect(originalBinding).toMatchObject({
        sha256: createHash("sha256").update(original).digest("hex"),
        metadataPath: "retention-evidence/manifest.json",
      })
      if (originalBinding?.metadataPath === undefined) throw new Error("certificate lost original metadata reference")
      expect(readFileSync(join(bundle, originalBinding.metadataPath))).toEqual(original)
    } finally {
      rmSync(artifactDir, { recursive: true, force: true })
      for (const path of createdLeasePaths) rmSync(path, { recursive: true, force: true })
    }
  })

  it("immutable audit validation and two-key matching preserve the original bytes", async () => {
    const proof = await verifyRetainedEntry({
      ...base,
      clock: eligible(),
      namespaceRoots: [fixtureRoot as string],
      allowTemporaryArtifactDir: true,
    })
    expect(proof.verdict).toBe("candidate")
    if (proof.estate === undefined) throw new Error("fixture has no complete estate")
    const originalPath = join(base.entry, "manifest.json")
    const original = readFileSync(originalPath)
    const common = join(fixtureRoot as string, "product", ".git")
    const record = fixtureAuditRecord(proof, original)
    const writeRecord = writeAuditRecordFixture
    const first = writeRecord(record)
    const second = writeRecord({
      ...record,
      runId: randomUUID(),
      provenance: {
        ...record.provenance,
        observedAt: new Date(Date.parse(record.provenance.observedAt) + 60_000).toISOString(),
        common: { path: common, head: "1".repeat(40) },
      },
    })
    const records = readRetentionAudits(base.entry, originalPath, GATE_ORDER)
    const byTime = [...records].sort(
      (a, b) => Date.parse(a.record.provenance.observedAt) - Date.parse(b.record.provenance.observedAt),
    )
    const matched = matchRetentionAudit(byTime, original, proof.estate)
    expect(matched.selected?.binding.path).toBe(second)
    expect(matchRetentionAudit([...byTime].reverse(), original, proof.estate).selected?.binding.path).toBe(second)
    expect(matched.stale).toEqual([])
    expect(matchRetentionAudit(records, Buffer.from("changed original"), proof.estate).selected).toBeUndefined()
    const changedEstate = matchRetentionAudit(records, original, {
      ...proof.estate,
      detail: "different bounded outcome",
    })
    expect(changedEstate.selected).toBeUndefined()
    expect(changedEstate.stale).toHaveLength(2)
    const legacy = JSON.parse(original.toString("utf8")) as Record<string, unknown>
    for (const field of ["repositories", "writerLocks", "createdWriterLocks", "notCompared"]) delete legacy[field]
    const checkLegacy = async (): Promise<Awaited<ReturnType<typeof verifyRetainedEntry>>> => {
      const bytes = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n`)
      writeFileSync(originalPath, bytes)
      writeRecord({
        ...record,
        original: {
          path: originalPath,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          byteLength: bytes.length,
        },
      })
      const checked = await verifyRetainedEntry({
        ...base,
        clock: eligible(),
        namespaceRoots: [fixtureRoot as string],
        allowTemporaryArtifactDir: true,
      })
      expect(readFileSync(originalPath)).toEqual(bytes)
      return checked
    }
    const checkedLegacy = await checkLegacy()
    expect(checkedLegacy.verdict, checkedLegacy.reasons.join("; ")).toBe("candidate")
    expect(checkedLegacy.gates.map((gate) => gate.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"])
    delete legacy["head"]
    const missingHistory = await checkLegacy()
    expect(missingHistory.verdict).toBe("unknown")
    expect(missingHistory.gates[0]?.status).toBe("unknown")
    writeFileSync(originalPath, original)
    const missingTool = writeRecord({
      ...record,
      provenance: { ...record.provenance, tool: { name: "git-super" } },
    })
    expect(() => readRetentionAudits(base.entry, originalPath, GATE_ORDER)).toThrowError("required tool version")
    rmSync(missingTool)
    const invalid = writeRecord({
      ...record,
      checks: record.checks.map((check, index) => (index === 0 ? { ...check, outcome: ["pass"] } : check)),
    })
    expect(() => readRetentionAudits(base.entry, originalPath, GATE_ORDER)).toThrowError("check outcome")
    rmSync(invalid)
    writeFileSync(first, "tampered")
    expect(() => readRetentionAudits(base.entry, originalPath, GATE_ORDER)).toThrowError("byte digest")
    expect(readFileSync(originalPath)).toEqual(original)
  })

  it("native legacy audit records provenance and retires through its generated immutable evidence", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-legacy-audit-"))
    const createdLeasePaths: string[] = []
    try {
      await prepareRetirementFixture(artifactDir, createdLeasePaths)
      const manifestPath = join(base.entry, "manifest.json")
      const legacy = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
      // These are strict modern parser metadata, not inputs to the six safety evaluators.
      for (const field of ["repositories", "writerLocks", "createdWriterLocks", "notCompared"]) delete legacy[field]
      writeFileSync(manifestPath, `${JSON.stringify(legacy, null, 2)}\n`)
      const original = readFileSync(manifestPath)
      const common = join(fixtureRoot as string, "product", ".git")
      const expectedHead = git(common, ["rev-parse", "HEAD"])
      const expectedTool = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
        version: string
      }
      const args = retirementArgs(artifactDir).map((argument) => (argument === "retire" ? "audit" : argument))
      for (let run = 0; run < 2; run += 1) {
        const stdout = outputSink()
        const stderr = outputSink()
        expect(await runCli(args, stdout, stderr), stderr.output || stdout.output).toBe(0)
        expect(readFileSync(manifestPath)).toEqual(original)
        const records = readdirSync(base.entry).filter((name) => /^retention-audit-[a-f0-9]{64}\.json$/.test(name))
        expect(records).toHaveLength(1)
        if (run === 1) expect(stdout.output).toContain("unchanged since")
        for (const name of records) {
          const bytes = readFileSync(join(base.entry, name))
          expect(name).toBe(`retention-audit-${createHash("sha256").update(bytes).digest("hex")}.json`)
          const record = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>
          expect(record["original"]).toEqual({
            path: manifestPath,
            sha256: createHash("sha256").update(original).digest("hex"),
            byteLength: original.length,
          })
          expect(record["schema"]).toBe("git-super/retention-audit/1")
        }
        const estate = await scanEstate([fixtureRoot as string], [base.entry])
        const nativeRecords = readRetentionAudits(base.entry, manifestPath, GATE_ORDER)
        for (const { record } of nativeRecords) {
          expect(record.provenance).toMatchObject({
            tool: { name: "git-super", version: expectedTool.version },
            common: { path: common, head: expectedHead },
            estate: {
              namespaceRoots: [fixtureRoot as string],
              scanDigest: retentionEstateDigest(estate),
              counts: {
                objectDirs: estate.objectDirs.length,
                alternatesFiles: estate.alternatesFiles,
                borrowers: estate.borrowers.length,
                registries: estate.registries.length,
                survivorIntoRemoval: estate.survivorIntoRemoval.length,
              },
            },
          })
          expect(Number.isFinite(Date.parse(record.provenance.observedAt))).toBe(true)
          expect(record.checks.map(({ outcome }) => outcome)).toEqual(GATE_ORDER.map(() => "pass"))
        }
      }
      // A changed declared estate is a new observation, while the old record remains stale evidence.
      const changedArgs = [...args, "--namespace", common]
      expect(await runCli(changedArgs, outputSink(), outputSink())).toBe(0)
      const changedRecords = readRetentionAudits(base.entry, manifestPath, GATE_ORDER)
      expect(changedRecords).toHaveLength(2)
      const changedEstate = await scanEstate([fixtureRoot as string, common], [base.entry])
      const changedMatch = matchRetentionAudit(changedRecords, original, changedEstate)
      expect(changedMatch.stale).toHaveLength(1)
      expect(changedMatch.selected?.record.provenance.estate.namespaceRoots).toEqual([fixtureRoot as string, common])
      // The producer's record must be usable by the real actuator, without a fixture-written receipt.
      const records = readRetentionAudits(base.entry, manifestPath, GATE_ORDER)
      const selected = matchRetentionAudit(records, original, changedEstate).selected
      if (selected === undefined) throw new Error("native audit did not produce matching evidence")
      const auditBytes = readFileSync(selected.binding.path)
      const stdout = outputSink()
      const stderr = outputSink()
      expect(
        await runCli([...retirementArgs(artifactDir), "--namespace", common], stdout, stderr),
        stderr.output || stdout.output,
      ).toBe(0)
      expect(existsSync(base.entry)).toBe(false)
      const certificate = JSON.parse(
        readFileSync(join(artifactDir, "held", "retirement-certificate.json"), "utf8"),
      ) as { audit: { path: string; sha256: string } }
      expect(isAbsolute(certificate.audit.path)).toBe(false)
      expect(certificate.audit.sha256).toBe(selected.binding.sha256)
      expect(readFileSync(join(artifactDir, "held", "metadata", certificate.audit.path))).toEqual(auditBytes)
      expect(readFileSync(join(artifactDir, "held", "metadata", "retention-evidence", "manifest.json"))).toEqual(
        original,
      )
    } finally {
      rmSync(artifactDir, { recursive: true, force: true })
      for (const path of createdLeasePaths) rmSync(path, { recursive: true, force: true })
    }
  })

  it("audit enumerates corruption and observation ties without publishing or relaxing retirement", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-audit-corruption-"))
    const createdLeasePaths: string[] = []
    try {
      await prepareRetirementFixture(artifactDir, createdLeasePaths)
      const manifestPath = join(base.entry, "manifest.json")
      const original = readFileSync(manifestPath)
      const args = retirementArgs(artifactDir).map((argument) => (argument === "retire" ? "audit" : argument))
      expect(await runCli(args, outputSink(), outputSink())).toBe(0)
      const first = readRetentionAudits(base.entry, manifestPath, GATE_ORDER)[0]
      if (first === undefined) throw new Error("native audit fixture produced no record")
      const observedAt = new Date(Date.parse(first.record.provenance.observedAt) + 60_000).toISOString()
      const newest = [0, 1]
        .map(() =>
          writeAuditRecordFixture({
            ...first.record,
            runId: randomUUID(),
            provenance: { ...first.record.provenance, observedAt },
          }),
        )
        .sort()[0]
      const bad: { path: string; check: string }[] = []
      const digest = writeAuditRecordFixture({ ...first.record, runId: randomUUID() })
      writeFileSync(digest, "changed audit bytes")
      bad.push({ path: digest, check: "digest" })
      const bytes = "{ invalid JSON\n"
      const json = join(base.entry, `retention-audit-${createHash("sha256").update(bytes).digest("hex")}.json`)
      writeFileSync(json, bytes)
      bad.push({ path: json, check: "JSON" })
      bad.push({ path: writeAuditRecordFixture({ schema: "invalid" }), check: "schema" })
      const redirected = join(base.entry, `retention-audit-${"f".repeat(64)}.json`)
      symlinkSync(manifestPath, redirected)
      bad.push({ path: redirected, check: "non-regular" })
      const before = readdirSync(base.entry).sort()
      const stdout = outputSink()
      const stderr = outputSink()
      expect(await runCli(args, stdout, stderr), stderr.output || stdout.output).toBe(2)
      const result = JSON.parse(stdout.output) as GitSuperResult
      const diagnostics = result.repositories.filter((row) => row.detail?.code === "audit-invalid")
      expect(diagnostics).toHaveLength(4)
      for (const { path, check } of bad) {
        expect(diagnostics).toContainEqual(
          expect.objectContaining({
            repository: path,
            detail: expect.objectContaining({ message: expect.stringContaining(check) }),
          }),
        )
      }
      expect(result.repositories).toContainEqual(
        expect.objectContaining({
          repository: newest,
          detail: expect.objectContaining({ code: "audit-valid-newest" }),
        }),
      )
      expect(stdout.output).toContain("observation tie")
      expect(readdirSync(base.entry).sort()).toEqual(before)
      expect(await runCli(retirementArgs(artifactDir), outputSink(), outputSink())).toBe(1)
      expect(readdirSync(base.entry).sort()).toEqual(before)
      expect(readFileSync(manifestPath)).toEqual(original)
    } finally {
      rmSync(artifactDir, { recursive: true, force: true })
      for (const path of createdLeasePaths) rmSync(path, { recursive: true, force: true })
    }
  })

  // Root-only containment misses aliases below an otherwise external artifact directory.
  it.each(["metadata-directory", "metadata-file", "sidecars", "certificate", "original-evidence", "audit-evidence"])(
    "preserves custody before writing through a %s artifact alias",
    async (kind) => {
      const artifactDir = mkdtempSync(join("/var/tmp", "git-super-descendant-artifact-"))
      try {
        let alias = join(artifactDir, kind === "sidecars" ? "sidecars" : "metadata")
        let target = base.entry
        if (kind === "original-evidence" || kind === "audit-evidence") {
          const modern = await verifyRetainedEntry({
            ...base,
            clock: eligible(),
            namespaceRoots: [fixtureRoot as string],
            artifactDir: join(artifactDir, "control"),
          })
          expect(modern.verdict).toBe("candidate")
          const manifestPath = join(base.entry, "manifest.json")
          const legacy = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
          for (const field of ["repositories", "writerLocks", "createdWriterLocks", "notCompared"]) delete legacy[field]
          const original = Buffer.from(`${JSON.stringify(legacy, null, 2)}\n`)
          writeFileSync(manifestPath, original)
          const audit = writeAuditRecordFixture(fixtureAuditRecord(modern, original))
          target = manifestPath
          alias = join(
            artifactDir,
            "metadata",
            "retention-evidence",
            kind === "original-evidence" ? "manifest.json" : basename(audit),
          )
        }
        if (kind === "metadata-file") {
          const copy = join(base.entry, "modules")
          const key = (readdirSync(copy, { recursive: true }) as string[]).find(
            (path) => path.endsWith("/config") && !path.split("/").includes("objects"),
          )
          if (key === undefined) throw new Error("native retained fixture has no non-object config")
          alias = join(artifactDir, "metadata", relative(copy, join(copy, key)))
          target = join(base.entry, "manifest.json")
        } else if (kind === "certificate") {
          alias = join(artifactDir, "retirement-certificate.json")
          target = join(base.entry, "manifest.json")
        }
        mkdirSync(dirname(alias), { recursive: true })
        symlinkSync(target, alias)
        const before = digestDirectory(base.entry)
        const proof = await verifyRetainedEntry({
          entry: base.entry,
          root: base.root,
          artifactDir,
          namespaceRoots: [fixtureRoot as string],
          clock: eligible(),
        })
        expect(digestDirectory(base.entry)).toBe(before)
        expect(proof.gates.find((gate) => gate.gate === "copy-manifest")).toMatchObject({ status: "blocked" })
        expect(proof.verdict).toBe("blocked")
      } finally {
        rmSync(artifactDir, { recursive: true, force: true })
      }
    },
  )

  it("publishes the computed certificate name without following its existing symlink", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-certificate-publication-"))
    try {
      const proof = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir,
        allowTemporaryArtifactDir: true,
        clock: eligible(),
      })
      expect(proof.verdict).toBe("candidate")
      const bytes = readFileSync(proof.certificate!.path, "utf8")
      const saved = JSON.parse(bytes) as { commonFactsRef?: { path: string }; coverage: object }
      const common = JSON.parse(readFileSync(saved.commonFactsRef!.path, "utf8")) as {
        estate: object
        coverage: object
      }
      const certificate = { ...saved, estate: common.estate, coverage: { ...common.coverage, ...saved.coverage } }
      delete certificate.commonFactsRef
      const path = proof.certificate!.path
      rmSync(path)
      const target = join(base.entry, "manifest.json")
      const before = readFileSync(target)
      symlinkSync(target, path)
      expect((await emitCertificate(certificate, artifactDir)).status).toBe("pass")
      expect(readFileSync(target)).toEqual(before)
      expect(readFileSync(path, "utf8")).toBe(bytes)
      expect((await emitCertificate(certificate, artifactDir)).status).toBe("pass")
    } finally {
      rmSync(artifactDir, { recursive: true, force: true })
    }
  })

  it.each(["missing", "inaccessible", "loop"])("preserves the typed %s prospective-ancestor failure", (failure) => {
    const root = mkdtempSync(join("/var/tmp", "git-super-prospective-path-"))
    const parent = join(root, "ancestor")
    mkdirSync(parent)
    let requested = join(parent, "future")
    try {
      if (failure === "inaccessible") {
        expect(process.getuid?.(), "native permission fault requires an unprivileged actor").not.toBe(0)
        chmodSync(parent, 0o000)
      } else {
        requested = join(root, "alias")
        symlinkSync(failure === "loop" ? requested : join(root, "missing-target"), requested)
      }
      expect(() => canonicalProspectivePath(requested)).toThrowError(
        expect.objectContaining({
          code: failure === "missing" ? "ENOENT" : failure === "inaccessible" ? "EACCES" : "ELOOP",
        }),
      )
    } finally {
      chmodSync(parent, 0o700)
      rmSync(root, { recursive: true, force: true })
    }
  })

  it("writes an external alias's proof at its canonical durable directory", async () => {
    const root = mkdtempSync(join("/var/tmp", "git-super-external-artifact-"))
    const target = join(root, "canonical")
    mkdirSync(target)
    const alias = join(root, "alias")
    symlinkSync(target, alias)
    try {
      const result = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: join(alias, "future", "pass"),
        clock: eligible(),
      })
      expect(result.verdict).toBe("candidate")
      expect(result.artifactDir).toBe(join(target, "future", "pass"))
      expect(result.certificate?.path.startsWith(`${target}/future/pass/`)).toBe(true)
    } finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  it.each(["held", "manifest", "census", "pointer-cleanup", "audit-bytes", "audit-identity"])(
    "reports the real %s boundary event",
    async (event) => {
      const artifactDir = mkdtempSync(join("/var/tmp", "git-super-retire-boundary-"))
      const createdLeasePaths: string[] = []
      let child: ReturnType<typeof Bun.spawn> | undefined
      let blocker: ReturnType<typeof tryAcquireFlock> = null
      const census = join(fixtureRoot as string, "boundary-survivor")
      const registry = join(fixtureRoot as string, "dependency", ".git", "git-super-retained-borrowers")
      const pointer = join(registry, "pointer.json")
      let auditPath: string | undefined
      try {
        await prepareRetirementFixture(artifactDir, createdLeasePaths)
        if (event === "audit-bytes" || event === "audit-identity") {
          const manifestPath = join(base.entry, "manifest.json")
          const legacy = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
          for (const field of ["repositories", "writerLocks", "createdWriterLocks", "notCompared"]) delete legacy[field]
          writeFileSync(manifestPath, `${JSON.stringify(legacy, null, 2)}\n`)
          const result = await auditRetainedEntry({
            ...base,
            artifactDir: join(artifactDir, "audit"),
            common: join(fixtureRoot as string, "product", ".git"),
            namespaceRoots: [fixtureRoot as string],
          })
          expect(result.detail?.code).toBe("audit-pass")
          auditPath = readRetentionAudits(base.entry, manifestPath, GATE_ORDER)[0]?.binding.path
          if (auditPath === undefined) throw new Error("native audit fixture produced no record")
        }
        if (event === "pointer-cleanup") {
          expect(process.getuid?.(), "native permission fault requires an unprivileged actor").not.toBe(0)
          expect(existsSync(registry)).toBe(false)
          mkdirSync(registry)
          writeFileSync(
            pointer,
            `${JSON.stringify({ retained: join(base.entry, "modules"), manifest: join(base.entry, "manifest.json") })}\n`,
          )
        }
        const common = join(fixtureRoot as string, "product", ".git", "yrd-worktree-mutations", "writer.lock")
        const lockPath =
          event === "held"
            ? join(fixtureRoot as string, "dependency", ".git", "yrd-worktree-mutations", "writer.lock")
            : common
        blocker = tryAcquireFlock(lockPath, { create: false, noFollow: true })
        expect(blocker?.held).toBe(true)
        const running = Bun.spawn(
          [
            process.execPath,
            join(import.meta.dirname, "../bin/git-super"),
            ...retirementArgs(join(artifactDir, "operation")),
          ],
          { cwd: process.cwd(), env: environment, stdout: "pipe", stderr: "pipe" },
        )
        child = running
        const stdout = new Response(running.stdout).text()
        const stderr = new Response(running.stderr).text()
        await vi.waitFor(
          () => expect(existsSync(join(artifactDir, "operation", "pre", "retirement-certificate.json"))).toBe(true),
          { timeout: 30_000, interval: 20 },
        )
        const manifestPath = join(base.entry, "manifest.json")
        if (event === "manifest") {
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
          manifest["retainUntil"] = new Date(Date.now() - 500).toISOString()
          writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
        } else if (event === "census") {
          mkdirSync(census)
          git(census, ["init", "-q", "-b", "main"])
          writeFileSync(join(census, "survivor"), "independent survivor\n")
          git(census, ["add", "survivor"])
          git(census, ["commit", "-q", "-m", "independent survivor"])
        } else if (event === "pointer-cleanup") {
          chmodSync(registry, 0o555)
        } else if (auditPath !== undefined) {
          const bytes = readFileSync(auditPath)
          if (event === "audit-bytes") writeFileSync(auditPath, Buffer.concat([bytes, Buffer.from("\n")]))
          else {
            const previous = lstatSync(auditPath)
            const replacement = join(dirname(auditPath), "replacement-audit.json")
            writeFileSync(replacement, bytes)
            renameSync(replacement, auditPath)
            expect(lstatSync(auditPath).ino).not.toBe(previous.ino)
          }
        }
        const preserved = readFileSync(manifestPath)
        if (event !== "held") blocker?.release()
        const code = await child.exited
        const body = await stdout
        expect(code, `${await stderr}\n${body}`).toBe(event === "pointer-cleanup" ? 2 : 1)
        const result = JSON.parse(body) as GitSuperResult
        if (event === "pointer-cleanup") {
          expect(result).toMatchObject({ state: "failed", partial: true, detail: { code: "retirement-partial" } })
          expect(() => lstatSync(base.entry)).toThrowError(expect.objectContaining({ code: "ENOENT" }))
          expect(existsSync(pointer)).toBe(true)
          expect(result.repositories).toContainEqual(
            expect.objectContaining({ repository: base.entry, state: "updated" }),
          )
          expect(result.repositories).toContainEqual(expect.objectContaining({ repository: pointer, state: "failed" }))
        } else {
          expect(result).toMatchObject({
            state: "unchanged",
            partial: false,
            detail: { code: event === "held" ? "lease-held" : "census-shifted" },
          })
          expect(existsSync(base.entry)).toBe(true)
          expect(readFileSync(manifestPath)).toEqual(preserved)
        }
        if (event === "manifest" || event === "census") {
          const readCertificate = (
            pass: string,
          ): { verdict: string; manifestSha256: string; estate: { objectDirs: string[] } } => {
            const certificate = JSON.parse(
              readFileSync(join(artifactDir, "operation", pass, "retirement-certificate.json"), "utf8"),
            ) as {
              verdict: string
              manifestSha256: string
              commonFactsRef: { path: string }
            }
            const commonFacts = JSON.parse(readFileSync(certificate.commonFactsRef.path, "utf8")) as {
              estate: { objectDirs: string[] }
            }
            return { ...certificate, estate: commonFacts.estate }
          }
          const pre = readCertificate("pre")
          const held = readCertificate("held")
          expect(held.verdict).toBe("candidate")
          if (event === "manifest") expect(held.manifestSha256).not.toBe(pre.manifestSha256)
          else {
            expect(pre.estate.objectDirs).not.toContain(join(census, ".git", "objects"))
            expect(held.estate.objectDirs).toContain(join(census, ".git", "objects"))
          }
        }
      } finally {
        blocker?.release()
        if (child !== undefined && child.exitCode === null) {
          child.kill()
          await child.exited
        }
        if (event === "pointer-cleanup" && existsSync(registry)) {
          chmodSync(registry, 0o700)
          rmSync(registry, { recursive: true, force: false })
        }
        for (const path of createdLeasePaths.reverse()) rmSync(path, { recursive: true, force: false })
        rmSync(census, { recursive: true, force: true })
        rmSync(artifactDir, { recursive: true, force: true })
      }
    },
    60_000,
  )

  it.each(["unexpired", "legacy-unrecorded", "incomplete", "lease-missing"])(
    "keeps a %s entry through the native retire CLI without changing its manifest",
    async (reason) => {
      const artifactDir = mkdtempSync(join("/var/tmp", "git-super-retire-keep-"))
      try {
        const path = join(base.entry, "manifest.json")
        const manifest = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>
        if (reason !== "unexpired") manifest["retainUntil"] = new Date(Date.now() - 1000).toISOString()
        if (reason === "legacy-unrecorded") delete manifest["entries"]
        writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`)
        if (reason === "incomplete") writeFileSync(firstFile(join(base.entry, "modules")), "changed fixture bytes")
        const before = readFileSync(path)
        const output = outputSink()
        const diagnostic = outputSink()
        const code = await runCli(
          [
            "--repo",
            join(fixtureRoot as string, "product"),
            "--json",
            "worktree",
            "retention",
            "retire",
            base.entry,
            "--root",
            base.root,
            "--common",
            join(fixtureRoot as string, "product", ".git"),
            "--namespace",
            fixtureRoot as string,
            "--artifact-dir",
            artifactDir,
          ],
          output,
          diagnostic,
        )
        expect(code, `${diagnostic.output}\n${output.output}`).toBe(1)
        expect(JSON.parse(output.output)).toMatchObject({
          state: "unchanged",
          partial: false,
          detail: { code: reason },
        })
        expect(existsSync(base.entry)).toBe(true)
        expect(readFileSync(path)).toEqual(before)
      } finally {
        rmSync(artifactDir, { recursive: true, force: true })
      }
    },
  )

  /**
   * @failure A verified native-writer entry has no governed retirement actuator.
   * @level l2
   * @consumer worktree retention retire (#31146)
   * A standalone candidate certificate remains insufficient to remove it.
   */
  it("retires an eligible native-writer entry through the explicit CLI and retains external proof", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-retire-proof-"))
    const createdLeasePaths: string[] = []
    try {
      const manifestPath = join(base.entry, "manifest.json")
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
      // The CLI uses the real clock; only this isolated fixture's floor moves.
      manifest["retainUntil"] = new Date(Date.now() - 1000).toISOString()
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
      const pre = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: join(artifactDir, "control"),
      })
      expect(pre.verdict).toBe("candidate")
      if (pre.estate === undefined) throw new Error("candidate fixture has no estate census")
      // Only this isolated fixture's external owners are provisioned. Certified E
      // stays untouched; a missing in-copy lease must still keep the entry.
      for (const objects of pre.estate.objectDirs) {
        if (!objects.startsWith(`${fixtureRoot}/`)) throw new Error(`fixture escaped its namespace: ${objects}`)
        if (objects.startsWith(`${base.entry}/`)) continue
        const parent = join(dirname(objects), "yrd-worktree-mutations")
        const path = join(parent, "writer.lock")
        if (existsSync(path)) continue
        createdLeasePaths.push(existsSync(parent) ? path : parent)
        using lease = tryAcquireFlock(path)
        expect(lease?.held).toBe(true)
      }
      const output = outputSink()
      const diagnostic = outputSink()
      const code = await runCli(
        [
          "--repo",
          join(fixtureRoot as string, "product"),
          "--json",
          "worktree",
          "retention",
          "retire",
          base.entry,
          "--root",
          base.root,
          "--common",
          join(fixtureRoot as string, "product", ".git"),
          "--namespace",
          fixtureRoot as string,
          "--artifact-dir",
          join(artifactDir, "retire"),
        ],
        output,
        diagnostic,
      )
      expect(code, `${diagnostic.output}\n${output.output}`).toBe(0)
      const result = JSON.parse(output.output) as {
        state: string
        partial: boolean
        detail: { evidence: string }
      }
      expect(result).toMatchObject({ state: "updated", partial: false })
      expect(() => lstatSync(base.entry)).toThrowError(expect.objectContaining({ code: "ENOENT" }))
      expect(existsSync(result.detail.evidence)).toBe(true)
    } finally {
      for (const path of createdLeasePaths.reverse()) rmSync(path, { recursive: true, force: false })
      rmSync(artifactDir, { recursive: true, force: true })
    }
  })

  it("reaches candidate only through gate 6 and never claims removal authority", async () => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
    })
    expect(result.verdict).toBe("candidate")
    expect(result.gates.map((gate) => gate.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"])
    expect(result.head).toMatch(/^[0-9a-f]{40}$/u)
    expect(result.manifestSha256).toMatch(/^[0-9a-f]{64}$/u)
    // The rendered, content-addressed certificate exists outside E.
    expect(result.certificate?.digest).toMatch(/^[0-9a-f]{64}$/u)
    expect(JSON.parse(readFileSync(result.certificate?.path as string, "utf8"))).toMatchObject({ verdict: "candidate" })
    expect(retentionRemovalBoundary(result).authorized).toBe(false)
    expect(retentionRemovalBoundary(result).reason).toContain("preliminary")
  })

  // 37792 (@cto 8c9ba37e): fetched-copy refs are not heads the ancestry proof must satisfy, and the
  // custody receipt counts them by namespace instead of dropping them in silence.
  it("counts fetched-copy refs it excludes from the head set in the custody receipt", async () => {
    // The ref is injected at the read seam: writing it into the store would change the entry's bytes, which gate 1
    // refuses by design, so the census sees the fetched copy without mutating the fixture.
    const gitDir = join(base.entry, "modules", "vendor", "dep")
    const head = git(base.entry, [`--git-dir=${gitDir}`, "rev-parse", "HEAD"])
    const run: typeof defaultGitRun = (args, options) => {
      const result = defaultGitRun(args, options)
      if (!args.includes("for-each-ref") || !args.includes("refs/") || result.code !== 0) return result
      return {
        ...result,
        stdout: `${result.stdout}refs/gitomic/fetched/origin/main/tmp\t${head}\tcommit\n`,
      }
    }
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      gitRun: run,
      // 37792 (@cto 1a773179): this case reads the head census's own receipt, so it forces the witness walk.
      remoteRedundancy: false,
    })
    expect(result.verdict).toBe("candidate")
    expect(result.gates.find((gate) => gate.gate === "positive-custody")).toMatchObject({
      status: "pass",
      message: expect.stringContaining("refs/gitomic/fetched/ 1"),
    })
  })

  // 37792 (@cto 1a773179): the first live apply showed 4 of 20 entries kept as "preliminary and held proofs differ"
  // because the redundancy BLOCK compares two live reads. It records how gate 5 was answered, not what the entry
  // holds, so it must not decide the pre/held comparison; the held pass re-proves gate 5 from its own read instead.
  it("keeps the pre/held comparison on the entry, not on the redundancy receipt", async () => {
    const proof = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
    })
    expect(proof.verdict).toBe("candidate")
    const path = proof.certificate?.path as string
    const certificate = JSON.parse(readFileSync(path, "utf8")) as {
      redundancy?: readonly Readonly<{ component: string; proof: RemoteRedundancyProof }>[]
    }
    expect(certificate.redundancy?.[0]?.proof.advertisedRefs).toEqual(expect.any(Number))
    // The same pass read the remote at another instant and saw another advertisement: everything else is identical.
    certificate.redundancy = [
      {
        component: "vendor/dep",
        proof: {
          remote: "origin",
          snapshotAt: "2026-11-23T00:00:00.000Z",
          snapshotMs: 1234,
          advertisedRefs: 99,
          reached: [],
        },
      },
    ]
    const moved = join(base.artifactDir, "retirement-certificate-moved.json")
    const bytes = `${JSON.stringify(certificate)}\n`
    writeFileSync(moved, bytes)
    const movedProof = {
      ...proof,
      certificate: {
        ...(proof.certificate as object),
        path: moved,
        digest: createHash("sha256").update(bytes).digest("hex"),
      },
    } as typeof proof
    expect(proofFacts(movedProof).facts).toBe(proofFacts(proof).facts)
  })

  // 37792 (@cto 1a773179): a copy whose every ref tip a timestamped live advertisement reaches needs no witness store,
  // so gate 5 answers from the snapshot and pays no custody phase at all.
  it("answers gate 5 from one live remote snapshot when the copy holds no local ref", async () => {
    const gitDir = join(base.entry, "modules", "vendor", "dep")
    const head = git(base.entry, [`--git-dir=${gitDir}`, "rev-parse", "HEAD"])
    const run: typeof defaultGitRun = (args, options) => {
      const result = defaultGitRun(args, options)
      if (!args.includes("for-each-ref") || !args.includes("refs/") || result.code !== 0) return result
      // The component store answers fetched refs only: nothing it holds is local to it.
      return { ...result, stdout: `refs/remotes/origin/main\t${head}\tcommit\n` }
    }
    const phases: string[] = []
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      gitRun: run,
      custodyPhases: (name) => phases.push(name),
    })
    expect(result.verdict).toBe("candidate")
    expect(result.gates.find((gate) => gate.gate === "positive-custody")).toMatchObject({
      status: "pass",
      message: expect.stringContaining("no witness store was read"),
    })
    // No connectivity check, no ref graph walk, no witness fsck: the fast path spawned none of them.
    expect(phases).toEqual([])
    expect(result.witnesses).toEqual([])
    // The module mirror's HEAD is detached at the gitlink commit, so that commit is the one tip the snapshot must
    // reach; no local branch is claimed, and the receipt names heads/main as what reaches it.
    expect(result.redundancy).toEqual([
      {
        component: "vendor/dep",
        proof: expect.objectContaining({
          remote: "origin",
          snapshotAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
          reached: [{ ref: "HEAD", tip: head, remoteRef: "refs/heads/main" }],
        }),
      },
    ])
    expect(JSON.parse(readFileSync(result.certificate?.path as string, "utf8"))).toMatchObject({
      verdict: "candidate",
      redundancy: [expect.objectContaining({ component: "vendor/dep" })],
    })
  })

  /** The fast-path fixture above: the component store answers fetched refs only, so its HEAD is the one tip proved. */
  function fastPathRun(): typeof defaultGitRun {
    const gitDir = join(base.entry, "modules", "vendor", "dep")
    const head = git(base.entry, [`--git-dir=${gitDir}`, "rev-parse", "HEAD"])
    return (args, options) => {
      const result = defaultGitRun(args, options)
      if (!args.includes("for-each-ref") || !args.includes("refs/") || result.code !== 0) return result
      return { ...result, stdout: `refs/remotes/origin/main\t${head}\tcommit\n` }
    }
  }

  // #42533 (@cto 4210a511): every live certificate (84 of 84) took the redundancy fast path, where the full object
  // ledger decided nothing. Gate 4 there checks only the roots, the certificate says the ledger was not built instead
  // of printing counts that read as "nothing at risk", and the roots' digest joins the facts the held pass compares.
  it("checks only the roots on the fast path and says the ledger was not built", async () => {
    const streamed: string[][] = []
    const stream: typeof defaultGitStream = (args, options) => {
      streamed.push([...args])
      return defaultGitStream(args, options)
    }
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      gitRun: fastPathRun(),
      gitStream: stream,
    })
    expect(result.verdict, JSON.stringify(result.gates)).toBe("candidate")
    expect(streamed.filter((args) => args.includes("--batch-all-objects"))).toEqual([])
    const certificate = JSON.parse(readFileSync(result.certificate?.path as string, "utf8")) as { components: unknown }
    expect(certificate.components).toEqual([
      {
        component: "vendor/dep",
        ledger: "not built: redundancy proved on the fast path",
        missingRoots: 0,
        rootsDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
      },
    ])
  })

  it("builds the full ledger when gate 5 falls to the witness walk", async () => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      gitRun: fastPathRun(),
      remoteRedundancy: false,
    })
    const certificate = JSON.parse(readFileSync(result.certificate?.path as string, "utf8")) as {
      components: Array<Record<string, unknown>>
    }
    expect(certificate.components[0]).toMatchObject({
      component: "vendor/dep",
      effective: expect.any(Number),
      independent: expect.any(Number),
      atRisk: expect.any(Number),
      missingRoots: 0,
      rootsDigest: expect.stringMatching(/^[0-9a-f]{64}$/u),
    })
    expect(certificate.components[0]?.ledger).toBeUndefined()
  })

  it("compares an untouched entry equal, and shifts it when a commit and a ref are written between the passes", async () => {
    const pass = (artifactDir: string, commonArtifactDir?: string) =>
      verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir,
        ...(commonArtifactDir === undefined ? {} : { commonArtifactDir }),
        allowTemporaryArtifactDir: true,
        clock: eligible(),
        gitRun: fastPathRun(),
      })
    const first = await pass(base.artifactDir)
    expect(first.verdict).toBe("candidate")
    const untouched = await pass(join(base.artifactDir, "held"), first.certificate!.commonArtifactDir)
    expect(proofFacts(untouched).facts).toBe(proofFacts(first).facts)
    // An agent commits into the copy being retired: a new commit and a branch naming it, with its reflog.
    const gitDir = join(base.entry, "modules", "vendor", "dep")
    const at = [`--git-dir=${gitDir}`, `--work-tree=${gitDir}`]
    const tree = git(base.entry, [...at, "rev-parse", "HEAD^{tree}"])
    const commit = git(base.entry, [...at, "commit-tree", tree, "-p", "HEAD", "-m", "late work"])
    git(base.entry, [...at, "update-ref", "--create-reflog", "-m", "late work", "refs/heads/late", commit])
    const shifted = await pass(join(base.artifactDir, "held-late"), first.certificate!.commonArtifactDir)
    // Gate 2's manifest digest already sees new files in the copied store, so the late work keeps the entry before
    // gate 4 runs; the roots digest is the second guard, proved at the scan in retention-contents.test.ts.
    expect(shifted.verdict).not.toBe("candidate")
  })

  // 37854 (@cto turn46-ref-observations): contents and the head census root the SAME ref list, so one verified copy
  // lists its refs ONCE per pass instead of once per gate.
  it("lists one copy's refs once for both gates in a single pass", async () => {
    const listings: string[] = []
    const run: typeof defaultGitRun = (args, options) => {
      const store = args.find((arg) => arg.startsWith("--git-dir="))
      // No `refs/` term here: the contents gate used to list without one, and that listing is exactly what this counts.
      if (args.includes("for-each-ref") && store !== undefined && store.includes("vendor/dep")) {
        listings.push(args.join(" "))
      }
      return defaultGitRun(args, options)
    }
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      gitRun: run,
    })
    expect(result.verdict).toBe("candidate")
    expect(listings).toHaveLength(1)
  })

  // 37854 (@cto turn46-ref-observations): two copies bearing the SAME component name never share one observation.
  it("keeps two copies of the same component name on separate ref observations", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-two-copies-"))
    const copies = ["alpha", "beta"].map((name) => {
      const dir = join(root, name)
      mkdirSync(dir, { recursive: true })
      git(dir, ["init", "-q", "-b", "main"])
      writeFileSync(join(dir, "f.ts"), `export const ${name} = 1\n`)
      git(dir, ["add", "f.ts"])
      git(dir, ["commit", "-q", "-m", name])
      return join(dir, ".git")
    })
    const observations: RefObservations = new Map()
    const deadline = Date.now() + 60_000
    const first = await componentHeads(defaultGitRun, copies[0] as string, deadline, Date.now, {
      observations,
      key: refObservationKey(root, copies[0] as string),
    })
    const second = await componentHeads(defaultGitRun, copies[1] as string, deadline, Date.now, {
      observations,
      key: refObservationKey(root, copies[1] as string),
    })
    expect(first.heads).toHaveLength(1)
    expect(second.heads).toHaveLength(1)
    expect(first.heads).not.toEqual(second.heads)
    expect(observations.size).toBe(2)
  })

  // 37854 (@cto turn46-ref-observations): the observation belongs to one phase. Reusing it inside that phase is the
  // saving; the held pass builds a fresh scope and must see a ref that moved and a tag that was re-pointed. HEAD stays
  // per worktree, so the checkout's own tip is always read live.
  it("keeps one phase's observation and re-reads moved refs and tags in the next", async () => {
    const root = mkdtempSync(join(tmpdir(), "git-super-moved-ref-"))
    const dir = join(root, "copy")
    mkdirSync(dir)
    git(dir, ["init", "-q", "-b", "main"])
    writeFileSync(join(dir, "f.ts"), "one\n")
    git(dir, ["add", "f.ts"])
    git(dir, ["commit", "-q", "-m", "one"])
    const first = git(dir, ["rev-parse", "HEAD"])
    git(dir, ["tag", "-a", "v1", "-m", "v1"])
    git(dir, ["branch", "release"])
    const gitDir = join(dir, ".git")
    const deadline = Date.now() + 60_000
    const phaseA: RefObservations = new Map()
    const before = await componentHeads(defaultGitRun, gitDir, deadline, Date.now, {
      observations: phaseA,
      key: refObservationKey(root, gitDir),
    })
    // The annotated tag is peeled to the commit it names, from the observed tag object id.
    expect([...before.heads].sort()).toEqual([first])

    writeFileSync(join(dir, "f.ts"), "two\n")
    git(dir, ["add", "f.ts"])
    git(dir, ["commit", "-q", "-m", "two"])
    const moved = git(dir, ["rev-parse", "HEAD"])
    git(dir, ["branch", "-f", "release", moved])
    git(dir, ["tag", "-f", "-a", "v1", "-m", "v1 moved"])

    const reused = await componentHeads(defaultGitRun, gitDir, deadline, Date.now, {
      observations: phaseA,
      key: refObservationKey(root, gitDir),
    })
    // Same phase keeps what it paid for: the stale `release` and tag tips are still in the set beside the live HEAD.
    expect([...reused.heads].sort()).toEqual([first, moved].sort())

    const phaseB: RefObservations = new Map()
    const reread = await componentHeads(defaultGitRun, gitDir, deadline, Date.now, {
      observations: phaseB,
      key: refObservationKey(root, gitDir),
    })
    expect([...reread.heads].sort()).toEqual([moved])
  })

  // #39402: an already-spent grant stops before walking the copy. No contents or census Git child may start.
  it("keeps an entry whose proof starts past the caller's deadline, starting no contents or census Git", async () => {
    const started: string[] = []
    const run: typeof defaultGitRun = (args, options) => {
      started.push(args.join(" "))
      return defaultGitRun(args, options)
    }
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      deadline: Date.now() - 1,
      gitRun: run,
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates.find((gate) => gate.gate === "copy-manifest")).toMatchObject({
      status: "unknown",
      message: expect.stringContaining("shared proof deadline is exhausted"),
    })
    expect(result.gates.find((gate) => gate.gate === "positive-custody")).toMatchObject({
      status: "unknown",
      message: "not evaluated: an earlier gate ended the pass before this one ran",
    })
    // `--batch-all-objects` is contents-only and `config --get core.worktree` is census-only: neither stage may spawn.
    expect(started.filter((call) => call.includes("--batch-all-objects"))).toEqual([])
    expect(started.filter((call) => call.startsWith("config"))).toEqual([])
    expect(retentionRemovalBoundary(result).authorized).toBe(false)
  })

  it("keeps the entry when its copy walk spends the proof deadline before writing metadata", async () => {
    let now = 0
    const deadline = 1_000
    const manifest = worktreeRemoval.manifest
    const walk = vi.spyOn(worktreeRemoval, "manifest").mockImplementationOnce((...args) => {
      now = deadline
      return manifest(...args)
    })
    const artifactDir = join(base.artifactDir, "copy-deadline")
    try {
      const result = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir,
        allowTemporaryArtifactDir: true,
        clock: eligible(),
        deadline,
        monotonic: () => now,
      })
      expect(walk).toHaveBeenCalledTimes(1)
      expect(result.verdict).toBe("unknown")
      expect(result.gates.find((gate) => gate.gate === "copy-manifest")).toMatchObject({
        status: "unknown",
        message: expect.stringContaining("shared proof deadline is exhausted"),
      })
      expect(existsSync(artifactDir)).toBe(false)
      expect(retentionRemovalBoundary(result).authorized).toBe(false)
    } finally {
      walk.mockRestore()
    }
  })

  // @cto turn44: the head census is bounded from its FIRST command, on the pass's own injected clock. The grant here is
  // live through contents and is spent the moment the census opens the component store, so exactly one census child
  // starts -- the configuration read, carrying the remaining budget -- and nothing spawns after it.
  it("bounds the head census from its first command and stops when the grant is spent inside it", async () => {
    const budgetMs = 60_000
    let now = Date.now()
    const deadline = now + budgetMs
    const calls: { call: string; timeoutMs: number | undefined }[] = []
    let spent = false
    const run: typeof defaultGitRun = (args, options) => {
      calls.push({ call: args.join(" "), timeoutMs: options?.timeoutMs })
      if (spent) throw new Error(`a Git child started after the shared deadline: ${args.join(" ")}`)
      const result = defaultGitRun(args, options)
      if (args[0] === "config" && args.includes("core.worktree")) {
        spent = true
        now = deadline + 1
      }
      return result
    }
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      deadline,
      monotonic: () => now,
      gitRun: run,
      // 37792 (@cto 1a773179): this case bounds the head census itself, so it forces the witness walk.
      remoteRedundancy: false,
    })
    const census = calls.filter((entry) => entry.call.startsWith("config"))
    expect(census).toHaveLength(1)
    expect(census[0]?.timeoutMs).toBe(budgetMs)
    expect(calls[calls.length - 1]?.call).toContain("core.worktree")
    expect(result.verdict).toBe("unknown")
    expect(result.gates.find((gate) => gate.gate === "positive-custody")).toMatchObject({
      status: "unknown",
      message: expect.stringContaining("head census unreadable"),
    })
    expect(retentionRemovalBoundary(result).authorized).toBe(false)
  })

  // @cto turn44: a census entered after the grant is spent starts NO Git child at all, and the refusal names the deadline
  // rather than a store that refused to be read.
  it("starts no Git child in a head census whose grant is already spent", async () => {
    const gitDir = join(base.entry, "modules", "vendor", "dep")
    const started: string[] = []
    const run: typeof defaultGitRun = (args, options) => {
      started.push(args.join(" "))
      return defaultGitRun(args, options)
    }
    await expect(componentHeads(run, gitDir, 1_000, () => 2_000)).rejects.toThrow(
      "component custody census unknown: shared proof deadline is exhausted",
    )
    expect(started).toEqual([])
  })

  // @cto turn44 positive control: an unexpired injected clock and deadline keep the existing candidate result and every
  // gate pass, so the new clock plumbing changes nothing on a live grant.
  it("keeps the candidate verdict on an unexpired injected clock and deadline", async () => {
    const now = Date.now()
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      deadline: now + 600_000,
      monotonic: () => now,
    })
    expect(result.verdict).toBe("candidate")
    expect(result.gates.map((gate) => gate.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"])
    expect(retentionRemovalBoundary(result).authorized).toBe(false)
  })

  // AC #33010: incomplete contents cannot be promoted to empty-risk custody. The custody
  // suite receives completed components; only this real verifier fixture proves its caller
  // preserves failed/partial scans before entering the new empty-risk path.
  it.each(["timeout", "throw"])("keeps an entry when its contents scan has a %s", async (fault) => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      gitRun: () => {
        if (fault === "throw") throw new Error("contents scan read failed")
        return { code: 1, stdout: "", stderr: "contents scan timed out", timedOut: true }
      },
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates.find((gate) => gate.gate === "candidate-contents")).toMatchObject({ status: "unknown" })
    expect(result.gates.find((gate) => gate.gate === "positive-custody")).toMatchObject({
      status: "unknown",
      message: "not evaluated: an earlier gate ended the pass before this one ran",
    })
    expect(result.certificate).toBeUndefined()
    expect(retentionRemovalBoundary(result).authorized).toBe(false)
  })

  it("reports gate 2 unknown when no external pass directory was supplied", async () => {
    const result = await verifyRetainedEntry({ entry: base.entry, root: base.root, clock: eligible() })
    expect(result.verdict).toBe("unknown")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "unknown" })
    expect(retentionRemovalBoundary(result).authorized).toBe(false)
  })

  it.each(["direct", "symlink"])(
    "refuses a %s pass directory inside the retention custody before writing",
    async (kind) => {
      const aliasRoot = mkdtempSync(join("/var/tmp", "git-super-artifact-alias-"))
      const alias = join(aliasRoot, "artifact-alias")
      if (kind === "symlink") symlinkSync(base.entry, alias)
      const inside = kind === "direct" ? join(base.root, "inside") : join(base.entry, "inside")
      const artifactDir = kind === "direct" ? inside : join(alias, "inside")
      try {
        const result = await verifyRetainedEntry({ entry: base.entry, root: base.root, artifactDir, clock: eligible() })
        expect(() => lstatSync(inside)).toThrowError(expect.objectContaining({ code: "ENOENT" }))
        expect(result.verdict).toBe("blocked")
        expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "blocked" })
        expect(result.gates[1]?.message).toContain("inside the retention custody")
      } finally {
        rmSync(aliasRoot, { recursive: true, force: true })
      }
    },
  )

  it("refuses eligibility at the retention floor (now == retainUntil)", async () => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: new Date(Date.parse(base.retainUntil)),
    })
    expect(result.verdict).toBe("blocked")
    expect(result.gates[0]).toMatchObject({ gate: "identity-eligibility", status: "blocked" })
  })

  it("refuses a changed byte inside the copied store", async () => {
    const target = firstFile(join(base.entry, "modules"))
    writeFileSync(target, `${readFileSync(target, "utf8")}changed`)
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("blocked")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "blocked" })
  })

  it("refuses an extra wrapper file beside the manifest", async () => {
    writeFileSync(join(base.entry, "notes.txt"), "unrecorded\n")
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("blocked")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "blocked" })
  })

  it("refuses an entry that is not a direct child of the declared root", async () => {
    const nested = join(base.entry, "nested")
    mkdirSync(nested, { recursive: true })
    const result = await verifyRetainedEntry({
      entry: nested,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("blocked")
    expect(result.gates[0]).toMatchObject({ gate: "identity-eligibility", status: "blocked" })
    expect(JSON.stringify(result.gates[0])).toContain("direct child")
  })

  it("refuses an entry with no manifest", async () => {
    rmSync(join(base.entry, "manifest.json"))
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("blocked")
    expect(result.gates[0]).toMatchObject({ gate: "identity-eligibility", status: "blocked" })
  })

  it("reports a legacy manifest as unknown rather than a violated condition", async () => {
    const manifestPath = join(base.entry, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    delete manifest["writerLocks"]
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates[0]).toMatchObject({ gate: "identity-eligibility", status: "unknown" })
  })

  it("refuses a present but malformed proof field", async () => {
    const manifestPath = join(base.entry, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    manifest["writerLocks"] = "not-an-array"
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("blocked")
    expect(result.gates[0]).toMatchObject({ gate: "identity-eligibility", status: "blocked" })
  })

  it("reports the estate and custody gates unknown without a declared namespace", async () => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates[2]).toMatchObject({ gate: "estate-inventory", status: "unknown" })
    expect(result.gates[3]).toMatchObject({ gate: "candidate-contents", status: "unknown" })
  })

  it("exposes the verdict through the CLI, refusing before the retention floor", async () => {
    const stdout = outputSink()
    const code = await runCli(
      [
        "--repo",
        base.root,
        "--json",
        "worktree",
        "retention",
        "verify",
        base.entry,
        "--root",
        base.root,
        "--artifact-dir",
        base.artifactDir,
      ],
      stdout,
      outputSink(),
    )
    expect(code).toBe(1)
    const result = JSON.parse(stdout.output) as { verdict: string; gates: Array<{ gate: string; status: string }> }
    expect(result.verdict).toBe("blocked")
    expect(result.gates[0]).toMatchObject({ gate: "identity-eligibility", status: "blocked" })
  })

  it("keeps the public CLI from certifying a temporary artifact directory", async () => {
    // The CLI reads the real clock, so bring the recorded retention floor into the past first;
    // only `retainUntil` changes, and gate 2 compares the copied subtree, not these bytes.
    const manifestPath = join(base.entry, "manifest.json")
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>
    manifest["retainUntil"] = new Date(Date.now() - 1000).toISOString()
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    const stdout = outputSink()
    const code = await runCli(
      [
        "--repo",
        base.root,
        "--json",
        "worktree",
        "retention",
        "verify",
        base.entry,
        "--root",
        base.root,
        "--namespace",
        fixtureRoot as string,
        "--artifact-dir",
        base.artifactDir,
      ],
      stdout,
      outputSink(),
    )
    // The fixture's pass directory is under the OS temporary directory, so gate 6 can never see
    // durable evidence: the public CLI reports unknown and never a candidate (exit 2).
    expect(code).toBe(2)
    const result = JSON.parse(stdout.output) as {
      verdict: string
      gates: Array<{ gate: string; status: string; message?: string }>
    }
    expect(result.verdict).toBe("unknown")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "unknown" })
    expect(result.gates[1]?.message).toContain("temporary")
  })

  it("non-object metadata over the per-entry bound is unknown with the observed bytes and the cap", async () => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      bounds: { metadata: { maxBytes: 1 } },
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "unknown" })
    expect(result.gates[1]?.message).toMatch(/non-object metadata/)
    expect(result.gates[1]?.message).toContain("bound")
  })

  it("defaults the per-entry non-object metadata bound to the contract's 256 MiB", async () => {
    expect(DEFAULT_NON_OBJECT_METADATA_BOUNDS.maxBytes).toBe(256 * 1024 * 1024)
  })

  it("does not expose a public temporary-artifact bypass flag", async () => {
    const stdout = outputSink()
    const code = await runCli(
      [
        "--repo",
        base.root,
        "--json",
        "worktree",
        "retention",
        "verify",
        base.entry,
        "--root",
        base.root,
        "--artifact-dir",
        base.artifactDir,
        "--allow-temporary-artifact",
      ],
      stdout,
      outputSink(),
    )
    expect(code).not.toBe(0)
    expect(stdout.output).toBe("")
  })

  it("requires the declared root instead of inferring it", async () => {
    const stdout = outputSink()
    const code = await runCli(["worktree", "retention", "verify", base.entry], stdout, outputSink())
    expect(code).not.toBe(0)
    expect(stdout.output).toBe("")
  })
})

describe("retention verify fix-forward #27443(b) gaps", async () => {
  it("follows alternate targets transitively and blocks a survivor that borrows into the removal set", async () => {
    const scene = mkdtempSync(join(tmpdir(), "estate-transitive-"))
    const roots = join(scene, "S")
    const target = join(scene, "T")
    const removal = join(scene, "E")
    mkdirSync(join(roots, "objects", "info"), { recursive: true })
    mkdirSync(join(target, "objects", "info"), { recursive: true })
    mkdirSync(join(removal, "kept", "objects", "info"), { recursive: true })
    writeFileSync(join(roots, "objects", "info", "alternates"), `${join(target, "objects")}\n`)
    writeFileSync(join(target, "objects", "info", "alternates"), `${join(removal, "kept", "objects")}\n`)
    const result = await scanEstate([roots], [removal])
    expect(result.status).toBe("blocked")
    expect(result.objectDirs).toContain(realpathSync(join(target, "objects")))
    expect(result.survivorIntoRemoval.some((edge) => edge.borrower === realpathSync(join(target, "objects")))).toBe(
      true,
    )
  })

  it("keeps a transitive alternate chain that never enters the removal set at pass", async () => {
    const scene = mkdtempSync(join(tmpdir(), "estate-transitive-pass-"))
    const roots = join(scene, "S")
    const target = join(scene, "T")
    mkdirSync(join(roots, "objects", "info"), { recursive: true })
    mkdirSync(join(target, "objects", "info"), { recursive: true })
    writeFileSync(join(roots, "objects", "info", "alternates"), `${join(target, "objects")}\n`)
    const result = await scanEstate([roots], [join(scene, "E")])
    expect(result.status).toBe("pass")
  })

  it("reports a malformed borrower registry record unknown", async () => {
    const scene = mkdtempSync(join(tmpdir(), "estate-registry-"))
    try {
      const roots = join(scene, "R")
      mkdirSync(join(roots, "git-super-retained-borrowers"), { recursive: true })
      writeFileSync(join(roots, "git-super-retained-borrowers", "broken.json"), "{ not json")
      const result = await scanEstate([roots], [join(scene, "E")])
      expect(result.status).toBe("unknown")
      expect(result.detail).toContain("not valid JSON")
    } finally {
      // A malformed registry left in the shared test root is not inert: it ends every real estate scan that reaches
      // it as unknown, so a dry-run over the host reads as unprovable (#34272).
      rmSync(scene, { recursive: true, force: true })
    }
  })

  // #39425: one run names every unreadable registry instead of stopping at the first, and finishes the walk.
  it("finishes the walk and names every unreadable borrower registry, staying unknown", async () => {
    const scene = mkdtempSync(join(tmpdir(), "estate-registries-"))
    try {
      const roots = join(scene, "R")
      const write = (holder: string, name: string, bytes: string) => {
        mkdirSync(join(roots, holder, "git-super-retained-borrowers"), { recursive: true })
        writeFileSync(join(roots, holder, "git-super-retained-borrowers", name), bytes)
      }
      write("a", "broken.json", "{ not json")
      write("b", "array.json", "[]")
      write("c", "unnamed.json", JSON.stringify({ retained: "x" }))
      write("d", "stale.json", JSON.stringify({ retained: "x", manifest: join(scene, "gone.json") }))
      // A store the walk reaches only after those registries: it is counted, so the walk did not stop.
      mkdirSync(join(roots, "z", "objects", "info"), { recursive: true })
      const result = await scanEstate([roots], [join(scene, "E")])
      expect(result.status).toBe("unknown")
      const real = realpathSync(roots)
      expect(result.unreadableRegistries.map(({ path }) => path)).toEqual([
        join(real, "a", "git-super-retained-borrowers", "broken.json"),
        join(real, "b", "git-super-retained-borrowers", "array.json"),
        join(real, "c", "git-super-retained-borrowers", "unnamed.json"),
        join(real, "d", "git-super-retained-borrowers", "stale.json"),
      ])
      expect(result.unreadableRegistries.map(({ reason }) => reason)).toEqual([
        expect.stringContaining("is not valid JSON"),
        expect.stringContaining("is not a JSON object"),
        expect.stringContaining("lacks a retained path and a manifest path"),
        expect.stringContaining("names an unreadable manifest"),
      ])
      expect(result.detail).toMatch(/^4 borrower registry director\(ies\) or record\(s\) unreadable/u)
      expect(result.objectDirs).toContain(join(real, "z", "objects"))
    } finally {
      rmSync(scene, { recursive: true, force: true })
    }
  })

  it("reads a valid borrower registry record and reconciles it with the manifest it names", async () => {
    const scene = mkdtempSync(join(tmpdir(), "estate-registry-good-"))
    try {
      const roots = join(scene, "R")
      const entry = join(scene, "entry")
      mkdirSync(join(roots, "git-super-retained-borrowers"), { recursive: true })
      mkdirSync(entry, { recursive: true })
      const manifestPath = join(entry, "manifest.json")
      writeFileSync(manifestPath, `${JSON.stringify({ retainUntil: "2020-01-01T00:00:00Z" })}\n`)
      writeFileSync(
        join(roots, "git-super-retained-borrowers", "good.json"),
        `${JSON.stringify({ retained: entry, manifest: manifestPath })}\n`,
      )
      const result = await scanEstate([roots], [join(scene, "E")])
      expect(result.status).toBe("pass")
      expect(result.registries).toHaveLength(1)
    } finally {
      rmSync(scene, { recursive: true, force: true })
    }
  })

  it("records the at-risk OID's own type in the sidecar and names the ref whose closure carries it", async () => {
    const scene = mkdtempSync(join(tmpdir(), "custody-type-"))
    const repo = join(scene, "witness")
    const sidecarDir = join(scene, "sidecars")
    mkdirSync(repo, { recursive: true })
    git(repo, ["init", "-q", "-b", "main"])
    writeFileSync(join(repo, "f.txt"), "hello\n")
    git(repo, ["add", "f.txt"])
    git(repo, ["commit", "-q", "-m", "c"])
    const blob = git(repo, ["rev-parse", "HEAD:f.txt"])
    const commit = git(repo, ["rev-parse", "HEAD"])
    const component = await atRiskComponent(sidecarDir, [{ oid: blob, type: "blob", source: "owned" }])
    const result = await scanCustody(repo, [component], [join(repo, ".git", "objects")], [], { sidecarDir })
    expect(result.status).toBe("pass")
    expect(result.witnesses[0]).toMatchObject({ ref: "refs/heads/main", tip: commit })
    expect(await sidecarRows(component.atRiskSidecar.path)).toEqual([`${blob}\tblob\towned`])
  })

  it("refuses a transient operation ref as a durable witness", async () => {
    const scene = mkdtempSync(join(tmpdir(), "custody-transient-"))
    const repo = join(scene, "witness")
    const sidecarDir = join(scene, "sidecars")
    mkdirSync(repo, { recursive: true })
    git(repo, ["init", "-q", "-b", "main"])
    writeFileSync(join(repo, "f.txt"), "hello\n")
    git(repo, ["add", "f.txt"])
    git(repo, ["commit", "-q", "-m", "c"])
    const blob = git(repo, ["rev-parse", "HEAD:f.txt"])
    git(repo, ["update-ref", "refs/rewritten/temporary-review", blob])
    git(repo, ["update-ref", "-d", "refs/heads/main"])
    const component = await atRiskComponent(sidecarDir, [{ oid: blob, type: "blob", source: "owned" }])
    const result = await scanCustody(repo, [component], [join(repo, ".git", "objects")], [], { sidecarDir })
    expect(result.status).toBe("blocked")
  })

  it("subtracts an external objects-symlink target from the at-risk set", async () => {
    const scene = mkdtempSync(join(tmpdir(), "contents-link-"))
    const source = join(scene, "source")
    const component = join(scene, "comp")
    mkdirSync(source, { recursive: true })
    mkdirSync(component, { recursive: true })
    git(source, ["init", "-q", "-b", "main"])
    writeFileSync(join(source, "f.txt"), "hello\n")
    git(source, ["add", "f.txt"])
    git(source, ["commit", "-q", "-m", "c"])
    const commit = git(source, ["rev-parse", "HEAD"])
    git(component, ["init", "-q", "-b", "main"])
    rmSync(join(component, ".git", "objects"), { recursive: true, force: true })
    symlinkSync(join(source, ".git", "objects"), join(component, ".git", "objects"))
    git(component, ["update-ref", "refs/heads/main", commit])
    const entries = {
      ".git/objects/info/alternates": { kind: "file", sha256: "0".repeat(64) },
    } as Record<string, ManifestEntry>
    const result = await scanContents(component, entries, [], {
      sidecarDir: mkdtempSync(join(tmpdir(), "contents-link-sidecars-")),
    })
    expect(result.status).toBe("pass")
    expect(result.components[0]).toMatchObject({ component: ".git", atRisk: 0 })
    expect(result.components[0]!.independent).toBeGreaterThan(0)
  })

  it("refuses a temporary artifact directory as durable evidence", async () => {
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: base.artifactDir,
      clock: eligible(),
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "unknown" })
    expect(result.gates[1]?.message).toContain("temporary")
  })

  it("still certifies durable evidence with no test seam", async () => {
    // Durable means outside the OS temporary directory. The refusal above and this candidate must
    // stay a pair: the correction for #27443(b) tightened the temporary path, never the durable one.
    // /var/tmp is the OS's persistent scratch, outside tmpdir() and writable on Linux and macOS
    // runners alike. The earlier dirname(tmpdir()) was `/` on Linux CI, where mkdtemp failed EACCES,
    // so the durable case was never exercised there.
    const durableRoot = mkdtempSync(join("/var/tmp", "git-super-retention-durable-"))
    try {
      const result = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: join(durableRoot, "pass"),
        clock: eligible(),
      })
      expect(result.verdict).toBe("candidate")
      expect(result.gates[5]).toMatchObject({ gate: "certificate", status: "pass" })
    } finally {
      rmSync(durableRoot, { recursive: true, force: true })
    }
  })

  // #33010 (@cto e497078d): a dangling line elsewhere in the estate is listed, not fatal; one inside the candidate
  // marks that store broken, and a broken store is never retired.
  it("lists a dangling alternates line elsewhere in the estate under coverage.excluded and still certifies", async () => {
    // A real survivor repository whose lender worktree was recycled: git itself warns on every read in it, so it
    // must also leave the custody witness set (fewer witnesses can only keep more, never retire more).
    const stray = join(fixtureRoot as string, "stray-33010")
    mkdirSync(stray, { recursive: true })
    git(stray, ["init", "-q", "-b", "main"])
    const strayObjects = join(stray, ".git", "objects")
    const gone = join(fixtureRoot as string, "recycled-33010", "objects")
    writeFileSync(join(strayObjects, "info", "alternates"), `${gone}\n`)
    try {
      const result = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: mkdtempSync(join(tmpdir(), "verify-dangling-")),
        allowTemporaryArtifactDir: true,
        clock: eligible(),
      })
      expect(result.verdict).toBe("candidate")
      expect(result.gates[2]).toMatchObject({ gate: "estate-inventory", status: "pass" })
      expect(result.gates[2]?.message).toContain("1 dangling alternates line(s) excluded")
      expect(result.coverage.excluded).toEqual([
        `${join(realpathSync(strayObjects), "info", "alternates")}: ${gone} (dangling: ${gone} does not exist)`,
      ])
    } finally {
      rmSync(stray, { recursive: true, force: true })
    }
  })

  it("refuses a candidate whose own store holds a dangling alternates line as broken", async () => {
    const files: string[] = []
    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) walk(path)
        else if (entry.name === "alternates" && basename(dir) === "info") files.push(path)
      }
    }
    walk(base.entry)
    expect(files.length).toBeGreaterThan(0)
    const objects = dirname(dirname(files[0] as string))
    const lender = alternateEntries(readFileSync(files[0] as string, "utf8"), objects)[0] as string
    const moved = `${lender}.moved-33010`
    renameSync(lender, moved)
    try {
      const result = await verifyRetainedEntry({
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: mkdtempSync(join(tmpdir(), "verify-broken-")),
        allowTemporaryArtifactDir: true,
        clock: eligible(),
      })
      expect(result.verdict).toBe("blocked")
      expect(result.gates[2]).toMatchObject({ gate: "estate-inventory", status: "blocked" })
      expect(result.gates[2]?.message).toContain("broken")
      expect(result.gates[2]?.message).toContain(lender)
      expect(result.coverage.excluded.some((line) => line.includes(lender))).toBe(true)
    } finally {
      renameSync(moved, lender)
    }
  })

  it("emits a byte-identical certificate and sidecars on a rerun of the same estate", async () => {
    const artifactDir = mkdtempSync(join(tmpdir(), "verify-rerun-"))
    const options = {
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      monotonic: () => 0,
    }
    const first = await verifyRetainedEntry(options)
    expect(first.verdict).toBe("candidate")
    const firstBytes = readFileSync(first.certificate?.path as string, "utf8")
    const sidecarsAfterFirst = readdirSync(join(artifactDir, "sidecars")).sort()
    expect(sidecarsAfterFirst.length).toBeGreaterThan(0)
    const second = await verifyRetainedEntry(options)
    expect(second.certificate?.digest).toBe(first.certificate?.digest)
    expect(readFileSync(second.certificate?.path as string, "utf8")).toBe(firstBytes)
    expect(readdirSync(join(artifactDir, "sidecars")).sort()).toEqual(sidecarsAfterFirst)
    // Content-addressed only: no temporary name (`.<prefix>-<pid>-<n>`) survives a pass.
    expect(sidecarsAfterFirst.every((name) => /^[0-9a-f]{64}\.txt$/u.test(name))).toBe(true)
  })

  it("reports unknown when a previously written sidecar was tampered with", async () => {
    const artifactDir = mkdtempSync(join(tmpdir(), "verify-tamper-"))
    const options = {
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir,
      allowTemporaryArtifactDir: true,
      clock: eligible(),
      monotonic: () => 0,
    }
    const first = await verifyRetainedEntry(options)
    expect(first.verdict).toBe("candidate")
    // Corrupt every sidecar: whichever ones a rerun re-derives, it must refuse to trust a name.
    for (const name of readdirSync(join(artifactDir, "sidecars"))) {
      writeFileSync(join(artifactDir, "sidecars", name), "tampered\n")
    }
    const second = await verifyRetainedEntry(options)
    expect(second.verdict).toBe("unknown")
    expect(second.reasons.join(" ")).toContain("read-back mismatch")
  })

  it("reports an uncreatable pass directory unknown, never a crash", async () => {
    const scene = mkdtempSync(join(tmpdir(), "verify-unwritable-"))
    writeFileSync(join(scene, "blocker"), "x")
    const result = await verifyRetainedEntry({
      entry: base.entry,
      root: base.root,
      namespaceRoots: [fixtureRoot as string],
      artifactDir: join(scene, "blocker", "pass"),
      allowTemporaryArtifactDir: true,
      clock: eligible(),
    })
    expect(result.verdict).toBe("unknown")
    expect(result.gates[1]).toMatchObject({ gate: "copy-manifest", status: "unknown" })
  })
})

describe("native retirement alongside supported materialization", async () => {
  it("keeps the materializer's actual object target at the durable primary while retirement runs", async () => {
    const artifactDir = mkdtempSync(join("/var/tmp", "git-super-retire-materializer-"))
    const createdLeasePaths: string[] = []
    let child: ReturnType<typeof Bun.spawn> | undefined
    let blocker: ReturnType<typeof tryAcquireFlock> = null
    try {
      await prepareRetirementFixture(artifactDir, createdLeasePaths)
      const product = join(fixtureRoot as string, "product")
      const checkout = join(fixtureRoot as string, "materialized-survivor")
      blocker = tryAcquireFlock(join(product, ".git", "yrd-worktree-mutations", "writer.lock"), { create: false })
      expect(blocker?.held).toBe(true)
      const running = Bun.spawn(
        [
          process.execPath,
          join(import.meta.dirname, "../bin/git-super"),
          ...retirementArgs(join(artifactDir, "operation")),
        ],
        { cwd: process.cwd(), env: environment, stdout: "pipe", stderr: "pipe" },
      )
      child = running
      const stdout = new Response(running.stdout).text()
      const stderr = new Response(running.stderr).text()
      await vi.waitFor(
        () => expect(existsSync(join(artifactDir, "operation", "pre", "retirement-certificate.json"))).toBe(true),
        { timeout: 30_000, interval: 20 },
      )
      blocker?.release()
      const diagnostic = outputSink()
      expect(
        await runCli(["--repo", product, "worktree", "add", checkout, "HEAD"], outputSink(), diagnostic),
        diagnostic.output,
      ).toBe(0)
      const code = await running.exited
      const body = await stdout
      expect([0, 1], `${await stderr}\n${body}`).toContain(code)
      const result = JSON.parse(body) as GitSuperResult
      expect(result.partial).toBe(false)
      if (code === 1) expect(lstatSync(base.entry).isDirectory()).toBe(true)
      else expect(() => lstatSync(base.entry)).toThrowError(expect.objectContaining({ code: "ENOENT" }))
      const objects = realpathSync(
        git(join(checkout, "vendor/dep"), ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
      )
      expect(alternateEntries(readFileSync(join(objects, "info", "alternates"), "utf8"), objects)).toContain(
        realpathSync(join(product, ".git", "modules", "vendor", "dep", "objects")),
      )
      expect(objects.startsWith(`${base.entry}/`)).toBe(false)
      expect((await scanEstate([fixtureRoot as string], [base.entry])).survivorIntoRemoval).toEqual([])
      git(join(checkout, "vendor/dep"), ["fsck", "--full"])
    } finally {
      blocker?.release()
      if (child !== undefined && child.exitCode === null) {
        child.kill()
        await child.exited
      }
      for (const path of createdLeasePaths.reverse()) rmSync(path, { recursive: true, force: false })
      rmSync(artifactDir, { recursive: true, force: true })
    }
  }, 90_000)
})

// #38246 (@cto 2026-11-24T21:28Z): the sweep's cheap gate. A copy the nothing-unpublished predicate proves holds
// nothing unique is retired without paying for the content and custody gates; a copy that holds a stash falls through
// to the full gate set exactly as before. A retirement batch is the only context that asks it.
describe("retention verify cheap gate (#38246)", () => {
  /**
   * A published copy: every head on a remote-tracking ref, and the remote still advertising it. The fixture has no
   * remote, so the seam answers for one — including the sweep's confirmation that the proving ref is still there.
   */
  let lastHead = ""
  const published: typeof defaultGitRun = (args, options) => {
    if (args.includes("ls-remote")) {
      return { code: 0, stdout: lastHead === "" ? "" : `${lastHead}\trefs/heads/main\n`, stderr: "" }
    }
    const result = defaultGitRun(args, options)
    if (result.code !== 0) return result
    if (args.includes("for-each-ref") && args.at(-1) === "refs/remotes") {
      return { ...result, stdout: "refs/remotes/origin/main\n" }
    }
    if (args.includes("rev-list") && args.includes("--not") && args.includes("--remotes")) {
      return { ...result, stdout: "" }
    }
    if (args.includes("remote") && args.includes("get-url")) {
      return { ...result, stdout: "https://example.test/hh-dev.git\n" }
    }
    // The predicate resolves each head before it asks the remote about it; remember the answer for ls-remote. A copy's
    // store is usually on a detached HEAD, so the head resolved is `HEAD`, not a branch name.
    if (args.includes("rev-parse") && !args.includes("--abbrev-ref")) lastHead = result.stdout.trim()
    return result
  }

  const batch = async (
    run: typeof defaultGitRun,
    entryTimings?: RetentionVerifyOptions["entryTimings"],
  ): Promise<RetentionVerifyResult> => {
    const estate = await scanEstate([fixtureRoot as string], [base.entry], undefined, Date.now)
    return await inspectRetainedEntryInBatch(
      {
        entry: base.entry,
        root: base.root,
        namespaceRoots: [fixtureRoot as string],
        artifactDir: base.artifactDir,
        allowTemporaryArtifactDir: true,
        clock: eligible(),
        gitRun: run,
        ...(entryTimings === undefined ? {} : { entryTimings }),
      },
      estate,
      [base.entry],
    )
  }

  it("retires a provably redundant copy without the content or custody gates", async () => {
    const timings = vi.fn()
    const proof = await batch(published, timings)
    expect(proof.verdict).toBe("candidate")
    expect(proof.cheapGate).toMatchObject({ state: "published" })
    expect(proof.cheapGate?.ms).toBeGreaterThanOrEqual(0)
    expect(proof.operations?.originLookup).toBeGreaterThanOrEqual(0)
    expect(proof.operations).not.toHaveProperty("witnessWalk")
    expect(proof.certificate).toBeUndefined()
    const skipped = proof.gates.filter((gate) => gate.gate !== "identity-eligibility")
    expect(skipped).toHaveLength(GATE_ORDER.length - 1)
    for (const gate of skipped) {
      expect(gate.status).toBe("unknown")
      expect(gate.message).toContain("not evaluated")
    }
    expect(proof.reasons).toHaveLength(1)
    expect(proof.reasons[0]).toContain("gates 2-6 skipped")
  })

  /**
   * @failure #33010 (@cto 5d68de61): the cheap gate returned before gate 3, so a published copy retired while a survivor
   *          still borrowed from it, or while its own store alternated into a path that is gone (@dev/luna5's audit found
   *          411 live entries of that kind). "Nothing unpublished" is not "nothing borrows this": each sends the entry to
   *          the full gates, where gate 3 keeps it.
   */
  it.each(["a survivor borrows into it", "its own store alternates into a path that is gone"])(
    "a published copy takes the full gates, and is kept, when %s",
    async (shape) => {
      const scanned = await scanEstate([fixtureRoot as string], [base.entry], undefined, Date.now)
      const entryReal = realpathSync(base.entry)
      const store = join(entryReal, "modules", "vendor", "dep", "objects")
      const gone = join(fixtureRoot as string, "removed-worktree", "objects")
      const estate =
        shape === "a survivor borrows into it"
          ? {
              ...scanned,
              status: "blocked" as const,
              survivorIntoRemoval: [{ borrower: join(fixtureRoot as string, "outside", "objects"), target: store }],
              detail: `1 survivor borrower(s) into ${entryReal}`,
            }
          : {
              ...scanned,
              danglingAlternates: [
                { store, alternatesFile: join(store, "info", "alternates"), line: gone, target: gone },
              ],
            }
      const proof = await inspectRetainedEntryInBatch(
        {
          entry: base.entry,
          root: base.root,
          namespaceRoots: [fixtureRoot as string],
          artifactDir: base.artifactDir,
          allowTemporaryArtifactDir: true,
          clock: eligible(),
          gitRun: published,
        },
        estate,
        [base.entry],
      )
      expect(proof.cheapGate).toBeUndefined()
      expect(proof.verdict).not.toBe("candidate")
      expect(proof.gates.find((gate) => gate.gate === "estate-inventory")?.status, JSON.stringify(proof.reasons)).toBe(
        "blocked",
      )
    },
  )

  it("falls through to the full gates when a store holds a stash", async () => {
    const run: typeof defaultGitRun = (args, options) => {
      const result = published(args, options)
      if (result.code === 0 && args.includes("refs/stash")) return { ...result, stdout: "refs/stash\n" }
      return result
    }
    const proof = await batch(run)
    expect(proof.cheapGate?.state).toBe("unpublished")
    expect(proof.cheapGate?.reason).toMatch(/holds refs\/stash/u)
    // The full gate set still ran and still decided: the copy is proved, not skipped on a guess.
    expect(proof.gates.find((gate) => gate.gate === "positive-custody")?.status).toBe("pass")
    expect(proof.certificate).toBeDefined()
  })

  it("falls back to the full gates when the remote no longer advertises the proving ref", async () => {
    // @cto 2026-11-24T22:12Z: the copy's refs/remotes are the snapshot retention wrote. A branch deleted since still
    // reads as published on it, and its commits may now exist nowhere, so the sweep confirms each proving ref first.
    const run: typeof defaultGitRun = (args, options) => {
      const result = published(args, options)
      if (result.code === 0 && args.includes("ls-remote")) return { ...result, stdout: "" }
      return result
    }
    const proof = await batch(run)
    expect(proof.cheapGate?.state).toBe("unknown")
    expect(proof.cheapGate?.reason).toMatch(/no longer advertises/u)
    // The full gate set ran and decided the entry, so a stale snapshot changes the cost and never the decision.
    expect(proof.gates.find((gate) => gate.gate === "positive-custody")?.status).toBe("pass")
    expect(proof.certificate).toBeDefined()
  })

  it("accepts a proving ref the remote has moved forward, because it still reaches the head", async () => {
    const run: typeof defaultGitRun = (args, options) => {
      const result = published(args, options)
      if (result.code === 0 && args.includes("ls-remote")) {
        return { ...result, stdout: `${"f".repeat(40)}\trefs/heads/main\n` }
      }
      // The advertised commit is a descendant of the head: merge-base --is-ancestor exits 0.
      if (args.includes("merge-base") && args.includes("--is-ancestor")) return { ...result, code: 0, stdout: "" }
      return result
    }
    const proof = await batch(run)
    expect(proof.cheapGate?.state).toBe("published")
    expect(proof.verdict).toBe("candidate")
  })
})
