/**
 * @failure Gate 3 misses a dangling alternate, a survivor borrowing into the removal set, or an
 * unprovable managed namespace, and a partial estate reads as complete.
 * @level l1
 * @consumer the read-only retention verifier, gate 3; #27443(b)
 * @testonly none
 */
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { afterEach, describe, expect, test } from "vitest"
import {
  BATCH_ESTATE_BOUNDS,
  canonicalEstateScan,
  DEFAULT_ESTATE_BOUNDS,
  estateDelta,
  newEstateWalkRecord,
  scanEstate,
  type EstateWalkRecord,
} from "../src/retention-estate.ts"

const cleanup: string[] = []
afterEach(() => {
  for (const path of cleanup.splice(0)) rmSync(path, { recursive: true, force: true })
})

function tmp(prefix: string): string {
  const path = mkdtempSync(join(tmpdir(), prefix))
  cleanup.push(path)
  return path
}

/**
 * A stand-in for the fd the estate walk lists directories with (#42533): before its first listing it runs `script`
 * and, when given, writes `errorLine` the way fd names a directory it could not read; then it runs the real fd. This is
 * how a test changes the tree after fd listed a parent and before fd reads the child.
 */
function fdThatFirst(script: string, errorLine?: string): string {
  const dir = tmp("git-super-fake-fd-")
  const once = join(dir, "ran")
  const fd = join(dir, "fd")
  writeFileSync(
    fd,
    `#!/bin/sh\nif [ ! -e '${once}' ]; then\n: > '${once}'\n${script}\n` +
      (errorLine === undefined ? "" : `printf '%s\\n' '${errorLine}' >&2\n`) +
      `fi\nexec fd "$@"\n`,
    { mode: 0o755 },
  )
  return fd
}

/** One Git object directory with the pack/info shape the estate walk recognises. */
function objectDir(parent: string, name: string): string {
  const objects = join(parent, name, "objects")
  mkdirSync(join(objects, "pack"), { recursive: true })
  mkdirSync(join(objects, "info"), { recursive: true })
  return objects
}

function borrow(objects: string, target: string): void {
  writeFileSync(join(objects, "info", "alternates"), `${target}\n`)
}

describe("retention estate scan — gate 3 (#27443(b))", async () => {
  test("canonical estate facts ignore walk order while preserving edges, bounds, duplicates and future values", async () => {
    const namespace = tmp("git-super-estate-canonical-")
    const otherRoot = tmp("git-super-estate-other-")
    const lender = objectDir(namespace, "lender")
    borrow(objectDir(namespace, "borrower-a"), lender)
    borrow(objectDir(namespace, "borrower-b"), lender)
    const scan = await scanEstate([namespace, otherRoot], [dirname(lender)])
    expect(scan.status).toBe("blocked")
    expect(scan.borrowers).toHaveLength(2)
    expect(scan.survivorIntoRemoval).toHaveLength(2)
    expect(scan.detail).toContain(join(namespace, "borrower-a", "objects"))
    const permuted = {
      ...scan,
      roots: [...scan.roots].reverse(),
      objectDirs: [...scan.objectDirs].reverse(),
      borrowers: [...scan.borrowers].reverse(),
      registries: [...scan.registries].reverse(),
      survivorIntoRemoval: [...scan.survivorIntoRemoval].reverse(),
    }
    expect(canonicalEstateScan(permuted)).toBe(canonicalEstateScan(scan))
    expect(canonicalEstateScan({ ...scan, borrowers: [...scan.borrowers, ...scan.borrowers] })).not.toBe(
      canonicalEstateScan(scan),
    )
    expect(
      canonicalEstateScan({
        ...scan,
        borrowers: scan.borrowers.map((edge, index) => (index === 0 ? { ...edge, borrower: "/changed" } : edge)),
      }),
    ).not.toBe(canonicalEstateScan(scan))
    expect(canonicalEstateScan({ ...scan, status: "unknown", detail: "scan hit its bound" })).not.toBe(
      canonicalEstateScan(scan),
    )
    expect(canonicalEstateScan({ ...scan, future: { z: 1, a: 2 } })).toBe(
      canonicalEstateScan({ ...permuted, future: { a: 2, z: 1 } }),
    )
    expect(canonicalEstateScan({ ...scan, ordered: [1, 2] })).not.toBe(
      canonicalEstateScan({ ...scan, ordered: [2, 1] }),
    )
  })

  test("an estate whose borrows stay inside N passes and reports the reverse links", async () => {
    const namespace = tmp("git-super-estate-")
    const lender = objectDir(namespace, "lender")
    const borrower = objectDir(namespace, "borrower")
    borrow(borrower, lender)
    const scan = await scanEstate([namespace], [tmp("git-super-estate-removal-")])
    expect(scan.status).toBe("pass")
    expect(scan.alternatesFiles).toBe(1)
    expect(scan.borrowers).toEqual([{ borrower, target: lender }])
  })

  test("a survivor borrowing into the removal set blocks with both paths named", async () => {
    const namespace = tmp("git-super-estate-")
    const removal = tmp("git-super-estate-removal-")
    const holder = objectDir(removal, "kept")
    const borrower = objectDir(namespace, "live")
    borrow(borrower, holder)
    const scan = await scanEstate([namespace], [removal])
    expect(scan.status).toBe("blocked")
    expect(scan.detail).toContain(borrower)
    expect(scan.survivorIntoRemoval).toEqual([{ borrower, target: holder }])
  })

  test("a missing namespace root is unknown, never a silent skip", async () => {
    const scan = await scanEstate([join(tmpdir(), "git-super-estate-does-not-exist-xyz")], [])
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("cannot be proven complete")
  })

  // #33010 (@cto e497078d): a line naming a path that does not exist cannot be a loan from any store that does, so
  // it is excluded BY NAME and the pass continues; it never ends the inventory for every other entry.
  test("a dangling alternates line is excluded by name and counted, and the pass completes", async () => {
    const namespace = tmp("git-super-estate-")
    const borrower = objectDir(namespace, "borrower")
    const gone = join(namespace, "gone", "objects")
    borrow(borrower, gone)
    const scan = await scanEstate([namespace], [])
    expect(scan.status).toBe("pass")
    expect(scan.danglingAlternates).toEqual([
      { store: borrower, alternatesFile: join(borrower, "info", "alternates"), line: gone, target: gone },
    ])
    expect(scan.detail).toContain("1 dangling alternates line(s) excluded")
  })

  test("a relative dangling line is resolved against its own objects directory before it is excluded", async () => {
    const namespace = tmp("git-super-estate-")
    const borrower = objectDir(namespace, "borrower")
    borrow(borrower, "../../gone/objects")
    const scan = await scanEstate([namespace], [])
    expect(scan.status).toBe("pass")
    expect(scan.danglingAlternates).toMatchObject([
      { line: "../../gone/objects", target: join(namespace, "gone", "objects") },
    ])
  })

  test("exclusion is per line: a store's other lines still count as loans, so its lender stays refused", async () => {
    const namespace = tmp("git-super-estate-")
    const removal = tmp("git-super-estate-removal-")
    const candidate = objectDir(removal, "C")
    const borrower = objectDir(namespace, "X")
    writeFileSync(join(borrower, "info", "alternates"), `${join(namespace, "gone", "objects")}\n${candidate}\n`)
    const scan = await scanEstate([namespace], [removal])
    expect(scan.status).toBe("blocked")
    expect(scan.survivorIntoRemoval).toEqual([{ borrower, target: candidate }])
    expect(scan.danglingAlternates).toHaveLength(1)
  })

  test("an alternate naming an existing non-directory still ends the pass as unknown", async () => {
    const namespace = tmp("git-super-estate-")
    const borrower = objectDir(namespace, "borrower")
    const file = join(namespace, "not-a-store")
    writeFileSync(file, "x")
    borrow(borrower, file)
    const scan = await scanEstate([namespace], [])
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("non-directory alternate")
  })

  // #33010 (@cto dc77f630 conditions 1 and 3): a batch reuses one scan, so a lease-held delta must catch every
  // change to the SET of object dirs, alternates files and registries since the scan, including writes by a writer
  // that never takes the lease (a hand-run clone or worktree add).
  // #33010 (@cto 2026-11-25): the lease-held delta is scoped BY REFERENCE, not by location. Every alternates file
  // the scan recorded is stat'd, only a moved or new one is read, and the batch stops only when it names an entry
  // this window still deletes. A new object directory that borrows nothing selected is churn: the queue-worktree and
  // ghostty build clone that used to stop the batch for a 560 s walk of 10,132,305 directories on the live estate.
  describe("estate delta under the lease", async () => {
    const scene = async (): Promise<{
      namespace: string
      lender: string
      record: EstateWalkRecord
      scan: Awaited<ReturnType<typeof scanEstate>>
    }> => {
      const namespace = tmp("git-super-estate-delta-")
      const lender = objectDir(namespace, "lender")
      borrow(objectDir(namespace, "borrower"), lender)
      objectDir(join(namespace, "deep", "repo"), ".git")
      objectDir(namespace, "lendex")
      const record = newEstateWalkRecord()
      const scan = await scanEstate([namespace], [], DEFAULT_ESTATE_BOUNDS, Date.now, record)
      expect(scan.status).toBe("pass")
      return { namespace, lender, record, scan }
    }

    test("an untouched estate is unchanged, and says what it stat'd and what it pruned", async () => {
      const { namespace, lender, record, scan } = await scene()
      writeFileSync(join(namespace, "deep", "build-output.txt"), "noise\n")
      mkdirSync(join(namespace, "deep", "node_modules", "pkg"), { recursive: true })
      expect(await estateDelta(record, scan, { selected: [lender] })).toEqual({
        status: "unchanged",
        changedDirs: 0,
        filesStatted: record.alternates.size,
        filesRead: 0,
        discoveredStores: 0,
        prunedDirs: 1,
        prunedNames: ["node_modules"],
        walkedDirs: expect.any(Number),
        vanishedStores: 0,
      })
    })

    test("a new store borrowing a selected entry ends the batch, naming the alternates file", async () => {
      const { namespace, lender, record, scan } = await scene()
      const repo = join(namespace, "deep", "repo", ".git", "objects")
      borrow(repo, lender)
      const delta = await estateDelta(record, scan, { selected: [lender] })
      expect(delta.status).toBe("changed")
      expect(delta.status === "changed" && delta.detail).toContain(join(repo, "info", "alternates"))
    })

    // #43140 (@cto cdf0aac0): discovery walks at unlimited depth, so a store FIRST created below the old depth 4 is
    // found by the delta instead of forcing a fresh estate scan between chunks.
    test("a new store born deeper than the old depth 4 ends the batch", async () => {
      const { namespace, lender, record, scan } = await scene()
      const parent = join(namespace, "d1", "d2", "d3", "d4", "d5")
      mkdirSync(parent, { recursive: true })
      const repo = objectDir(parent, ".")
      borrow(repo, lender)
      const delta = await estateDelta(record, scan, { selected: [lender] })
      expect(delta.status).toBe("changed")
      expect(delta.status === "changed" && delta.detail).toContain(join(repo, "info", "alternates"))
    })

    // The write keeps the byte length and resets mtime, so only the inode/ctime stamp can see it — and it still
    // stops, because the line it now carries names a selected entry.
    test("a rewritten alternates file of the same length ends the batch by its change time", async () => {
      const { namespace, record, scan } = await scene()
      const file = join(namespace, "borrower", "objects", "info", "alternates")
      const bytes = readFileSync(file, "utf8")
      const stamp = statSync(file)
      writeFileSync(file, bytes.replace("lender", "lendex"))
      utimesSync(file, stamp.atime, stamp.mtime)
      const delta = await estateDelta(record, scan, { selected: [join(namespace, "lendex")] })
      expect(delta.status).toBe("changed")
      expect(delta.status === "changed" && delta.detail).toContain(file)
    })

    // Accepted requirement: the reused scan detects every changed alternates declaration. A symlink's own
    // lstat cannot see writes to its target; a broken borrower can gain a valid loan while remaining broken.
    test("an alternates symlink target gaining a loan into a selected entry ends the batch", async () => {
      const namespace = tmp("git-super-estate-delta-link-")
      const lender = objectDir(namespace, "lender")
      const borrower = objectDir(namespace, "borrower")
      const target = join(namespace, "alternates-target")
      writeFileSync(target, `${join(namespace, "gone", "objects")}\n`)
      symlinkSync(target, join(borrower, "info", "alternates"))
      const record = newEstateWalkRecord()
      const scan = await scanEstate([namespace], [dirname(lender)], DEFAULT_ESTATE_BOUNDS, Date.now, record)
      expect(scan.status).toBe("pass")
      expect(scan.danglingAlternates).toHaveLength(1)
      writeFileSync(target, `${join(namespace, "gone", "objects")}\n${lender}\n`)
      expect((await estateDelta(record, scan, { selected: [dirname(lender)] })).status).toBe("changed")
    })

    test("a new repository in a new directory is churn until it borrows a selected entry", async () => {
      const { namespace, lender, record, scan } = await scene()
      const clone = objectDir(join(namespace, "fresh", "clone"), ".git")
      expect((await estateDelta(record, scan, { selected: [lender] })).status).toBe("unchanged")
      borrow(clone, lender)
      const delta = await estateDelta(record, scan, { selected: [lender] })
      expect(delta.status).toBe("changed")
      expect(delta.status === "changed" && delta.detail).toContain(join(clone, "info", "alternates"))
    })

    /**
     * @failure #33010 (@cto c9e2666a): yrd-submit candidate worktrees and closed environments vanish during a window
     *          all night; a vanished store outside the selection ending the batch retired 0 of 14 on three of seven
     *          applies. A gone store lends and borrows nothing, so it is counted, not a stop.
     */
    test("a vanished object directory outside the selection is counted churn, not a stop", async () => {
      const { namespace, lender, record, scan } = await scene()
      rmSync(join(namespace, "deep", "repo", ".git"), { recursive: true })
      const delta = await estateDelta(record, scan, { selected: [lender] })
      expect(delta).toMatchObject({ status: "unchanged", vanishedStores: 1 })
    })

    test("a vanished object directory inside a selected entry still ends the batch, naming it", async () => {
      const { namespace, record, scan } = await scene()
      const store = join(namespace, "deep", "repo", ".git")
      rmSync(store, { recursive: true })
      const delta = await estateDelta(record, scan, { selected: [join(namespace, "deep")] })
      expect(delta.status).toBe("changed")
      expect(delta.status === "changed" && delta.detail).toContain("inside a selected entry vanished")
    })

    // Live estate 2026-11-10: a worktree closed during the 7-minute walk made the whole batch scan unknown.
    // The directory goes after fd listed its parent and before fd reads it: fd names it with ENOENT.
    test("a directory that vanishes mid-walk is tolerated only when the walk is recorded for a delta", async () => {
      const namespace = tmp("git-super-estate-vanish-")
      objectDir(join(namespace, "stays"), ".git")
      const doomed = join(namespace, "doomed")
      mkdirSync(join(doomed, "inner"), { recursive: true })
      const vanishing = (): string =>
        fdThatFirst(`rm -rf '${doomed}'`, `[fd error]: ${doomed}: No such file or directory (os error 2)`)
      const record = newEstateWalkRecord()
      const recorded = await scanEstate(
        [namespace],
        [],
        { ...DEFAULT_ESTATE_BOUNDS, fd: vanishing() },
        Date.now,
        record,
      )
      expect(recorded.status).toBe("pass")
      expect(recorded.detail).toContain("vanished during the walk")
      mkdirSync(join(doomed, "inner"), { recursive: true })
      const unrecorded = await scanEstate([namespace], [], { ...DEFAULT_ESTATE_BOUNDS, fd: vanishing() })
      expect(unrecorded.status).toBe("unknown")
      expect(unrecorded.detail).toContain(`cannot read ${doomed}: No such file or directory (ENOENT, os error 2)`)
    })

    // #39402: a queued scratch directory became a plain file during a live estate scan.
    test.each(["recorded scratch", "unrecorded scratch", "symlink", "selected entry", "namespace root"] as const)(
      "classifies a directory replacement at %s",
      async (scenario) => {
        const namespace = tmp("git-super-estate-replaced-")
        const outside = tmp("git-super-estate-former-")
        const lender = objectDir(namespace, "lender")
        const doomed = join(namespace, "doomed")
        mkdirSync(doomed)
        const record = newEstateWalkRecord()
        const changedPath = scenario === "namespace root" ? namespace : doomed
        const selected = scenario === "selected entry" ? [doomed] : [lender]
        // The directory is replaced after fd listed its parent and before fd reads it: fd names it with ENOTDIR. A
        // replaced namespace root is named by fd itself, as a search path that is not a directory.
        const target = join(outside, "external-file")
        const replace =
          `mv '${changedPath}' '${join(outside, "former-directory")}'\n` +
          (scenario === "symlink"
            ? `printf replacement > '${target}'\nln -s '${target}' '${changedPath}'`
            : `printf replacement > '${changedPath}'`)
        const fd = fdThatFirst(
          replace,
          scenario === "namespace root" ? undefined : `[fd error]: ${changedPath}: Not a directory (os error 20)`,
        )

        const scan = await scanEstate(
          [namespace],
          selected,
          { ...DEFAULT_ESTATE_BOUNDS, fd },
          Date.now,
          scenario === "unrecorded scratch" ? undefined : record,
        )
        if (scenario !== "recorded scratch") {
          expect(scan.status).toBe("unknown")
          expect(scan.detail).toContain("ENOTDIR")
          return
        }
        expect(scan.status).toBe("pass")
        expect(scan.detail).toContain("vanished during the walk")
        renameSync(doomed, join(outside, "former-file"))
        const borrower = objectDir(namespace, "doomed")
        borrow(borrower, lender)
        const delta = await estateDelta(record, scan, { selected })
        expect(delta.status).toBe("changed")
        expect(delta.status === "changed" && delta.detail).toContain(join(borrower, "info", "alternates"))
      },
    )

    // The window no longer walks 10 M directories, so a store the scan never saw is found by the bounded discovery
    // walk of the namespace root. Whatever it borrows decides whether it is churn.
    test("a store moved into an already-read directory is found by discovery and ignored while it borrows nothing selected", async () => {
      const { namespace, lender, record, scan } = await scene()
      const moved = objectDir(join(namespace, "deep", "moved-in"), ".git")
      const delta = await estateDelta(record, scan, { selected: [lender] })
      expect(delta.status).toBe("unchanged")
      expect(delta.status === "unchanged" && delta.discoveredStores).toBe(1)
      borrow(moved, lender)
      expect((await estateDelta(record, scan, { selected: [lender] })).status).toBe("changed")
    })

    // @cto 2026-11-25: a stat or read that fails on an alternates file is a stop naming that file, never a skip.
    // A directory where the file was is a read failure any user gets (EISDIR), so this holds as root too.
    test("an alternates file the window cannot read ends the batch by its name", async () => {
      const { namespace, lender, record, scan } = await scene()
      const file = join(namespace, "borrower", "objects", "info", "alternates")
      rmSync(file)
      mkdirSync(file)
      const delta = await estateDelta(record, scan, { selected: [lender] })
      expect(delta.status).toBe("changed")
      expect(delta.status === "changed" && delta.detail).toContain(file)
    })

    test("a changed borrower registry record ends the batch", async () => {
      const namespace = tmp("git-super-estate-delta-registry-")
      const registry = join(namespace, "common", "git-super-retained-borrowers")
      mkdirSync(registry, { recursive: true })
      const manifest = join(namespace, "manifest.json")
      writeFileSync(manifest, "{}\n")
      writeFileSync(join(registry, "a.json"), JSON.stringify({ retained: join(namespace, "kept"), manifest }))
      const record = newEstateWalkRecord()
      const scan = await scanEstate([namespace], [], DEFAULT_ESTATE_BOUNDS, Date.now, record)
      expect(scan.status).toBe("pass")
      writeFileSync(join(registry, "b.json"), JSON.stringify({ retained: join(namespace, "other"), manifest }))
      expect((await estateDelta(record, scan, { selected: [] })).status).toBe("changed")
    })
  })

  test("the scan bound is an unknown verdict carrying the observed count, not a truncation", async () => {
    const namespace = tmp("git-super-estate-")
    const borrower = objectDir(namespace, "borrower")
    borrow(borrower, objectDir(namespace, "lender"))
    const scan = await scanEstate([namespace], [], { maxAlternatesFiles: 0, scanMs: 180_000 })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("cap 0")
  })

  // #41781 (@cto a0d40855): on 2026-12-07 the batch scan stopped at 900 s after 264,207 alternates files, so a backlog of
  // 14,182 expired stores could never retire. The batch bound now allows an hour, and past it still refuses by name.
  describe("the batch bound fits a scan past 900 s and still refuses by name past an hour (#41781)", () => {
    const elapsed = (ms: number) => {
      let calls = 0
      return () => (calls++ === 0 ? 0 : ms)
    }
    const estate = () => {
      const namespace = tmp("git-super-estate-batch-")
      borrow(objectDir(namespace, "borrower"), objectDir(namespace, "lender"))
      return namespace
    }

    test("a batch scan 900 s in, as today's was, still reads the estate", async () => {
      const scan = await scanEstate([estate()], [], BATCH_ESTATE_BOUNDS, elapsed(900_001))
      expect(scan.status).not.toBe("unknown")
    })

    test("a batch scan past an hour is an unknown verdict naming the bound", async () => {
      const scan = await scanEstate([estate()], [], BATCH_ESTATE_BOUNDS, elapsed(3_600_001))
      expect(scan.status).toBe("unknown")
      expect(scan.detail).toContain("estate declaration scan exceeded 3600000 ms")
    })
  })

  // #34270 (@chief 431033e5): the walk is a bounded pool. Only the overlap may change, never the node set, so the
  // concurrent scan is compared against `workers: 1`, the serial walk the scan used before this change.
  describe("the concurrent walk reads the same estate as the serial one (#34270)", async () => {
    const scene = (): { namespace: string; removal: string; store: string; linked: string } => {
      const namespace = tmp("git-super-estate-pool-")
      const removal = tmp("git-super-estate-pool-removal-")
      const store = objectDir(join(namespace, "a", "repo"), ".git")
      const linked = objectDir(join(namespace, "b", "far", "elsewhere"), ".git")
      // An `objects` link at a third depth, borrowing the store the walk also reaches directly.
      mkdirSync(join(namespace, "c", "link-holder"), { recursive: true })
      symlinkSync(store, join(namespace, "c", "link-holder", "objects"))
      // A borrower registry two levels deeper than either store, naming a manifest of its own.
      const registry = join(namespace, "d", "e", "git-super-retained-borrowers")
      mkdirSync(registry, { recursive: true })
      const manifest = join(namespace, "d", "e", "manifest.json")
      writeFileSync(manifest, "{}\n")
      writeFileSync(join(registry, "one.json"), JSON.stringify({ retained: linked, manifest }))
      // A survivor borrowing into the removal set, with a dangling line beside it.
      const survivor = objectDir(join(namespace, "f", "survivor"), ".git")
      const kept = objectDir(removal, "kept")
      writeFileSync(join(survivor, "info", "alternates"), `${join(namespace, "gone", "objects")}\n${kept}\n`)
      return { namespace, removal, store, linked }
    }

    test("overlapping roots discover each object link and registry once, independent of worker count", async () => {
      const { namespace, removal, store, linked } = scene()
      const roots = [namespace, join(namespace, "a"), join(namespace, "d", "e"), namespace]
      const concurrentRecord = newEstateWalkRecord()
      const concurrent = await scanEstate(roots, [removal], DEFAULT_ESTATE_BOUNDS, Date.now, concurrentRecord)
      const serialRecord = newEstateWalkRecord()
      const serial = await scanEstate(
        roots,
        [removal],
        { ...DEFAULT_ESTATE_BOUNDS, workers: 1 },
        Date.now,
        serialRecord,
      )

      // The fixture must carry every shape, or the equality below would be vacuously true.
      expect(concurrent.status).toBe("blocked")
      expect(concurrent.registries).toHaveLength(1)
      expect(concurrent.danglingAlternates).toHaveLength(1)
      expect(concurrent.objectDirs).toEqual(expect.arrayContaining([store, linked]))
      expect(concurrent.borrowers).toHaveLength(3)
      expect(concurrent.borrowers.map((edge) => edge.target)).toContain(store)

      expect(canonicalEstateScan(concurrent)).toBe(canonicalEstateScan(serial))
      // The evidence used by the held delta must match entry for entry too.
      for (const field of ["alternates", "objectLinks", "registries"] as const) {
        expect([...concurrentRecord[field].entries()].sort()).toEqual([...serialRecord[field].entries()].sort())
      }
      expect((await estateDelta(concurrentRecord, concurrent, { selected: [] })).status).toBe("unchanged")
      expect((await estateDelta(serialRecord, serial, { selected: [] })).status).toBe("unchanged")
    })

    test("a directory the walk cannot list still ends the pass as unknown, at any worker count", async () => {
      const namespace = tmp("git-super-estate-unreadable-")
      objectDir(join(namespace, "readable", "repo"), ".git")
      const locked = join(namespace, "locked")
      objectDir(locked, "repo")
      chmodSync(locked, 0o000)
      try {
        for (const scan of [
          await scanEstate([namespace], []),
          await scanEstate([namespace], [], { ...DEFAULT_ESTATE_BOUNDS, workers: 1 }),
        ]) {
          expect(scan.status).toBe("unknown")
          expect(scan.detail).toContain(`cannot read ${locked}`)
        }
      } finally {
        chmodSync(locked, 0o755)
      }
    })

    // @cto 7a5c26cd B2: the object-store probe runs outside visit's own try blocks. A probe that fails there must be a
    // verdict naming the directory, exactly as the serial walk answered, never a rejected scan.
    test("an `objects` probe that fails ends the pass as unknown instead of throwing", async () => {
      const namespace = tmp("git-super-estate-probe-")
      objectDir(join(namespace, "readable", "repo"), ".git")
      const broken = join(namespace, "broken", "objects")
      mkdirSync(join(broken, "info"), { recursive: true })
      // `pack` is a symlink loop, so stat reports ELOOP: not an absence the walk may skip, and not a crash either.
      symlinkSync(join(broken, "pack"), join(broken, "pack"))
      for (const scan of [
        await scanEstate([namespace], []),
        await scanEstate([namespace], [], { ...DEFAULT_ESTATE_BOUNDS, workers: 1 }),
      ]) {
        expect(scan.status).toBe("unknown")
        // The probe runs while `broken` is being listed, so that directory is the one the verdict names.
        expect(scan.detail).toContain(`cannot read ${join(namespace, "broken")}`)
        expect(scan.detail).toContain(join(broken, "pack"))
      }
    })

    // @cto R1: an alternates file reached through a dangling symlink is a read failure, not an absence. Answering
    // "absent" would proceed with no alternates while estateDelta's sync stamp throws on the same link, so every batch
    // on such an estate would end "changed" with nothing naming the cure.
    test("an alternates file that is a dangling symlink ends the pass as unknown", async () => {
      const namespace = tmp("git-super-estate-dangling-alternates-")
      const objects = objectDir(namespace, "repo")
      const alternates = join(objects, "info", "alternates")
      symlinkSync(join(namespace, "gone", "alternates-target"), alternates)
      for (const scan of [
        await scanEstate([namespace], []),
        await scanEstate([namespace], [], { ...DEFAULT_ESTATE_BOUNDS, workers: 1 }),
      ]) {
        expect(scan.status).toBe("unknown")
        expect(scan.detail).toContain(alternates)
      }
    })
  })
})

// #42533 (@cto eaf8f3cd): the walk lists directories with fd. This is the scan it must produce on an estate holding every
// shape the old readdir walk handled, written out once: before the old walk was deleted, both walks produced it field
// by field here and on 873k live directories (evidence /hh/var/@dev2/42533-b/compare-*.log).
describe("estate walk listed by fd (#42533)", () => {
  function store(parent: string): string {
    return objectDir(join(parent, ".git"), "")
  }

  test("finds every store, link, borrower and registry the full scan must, with no depth bound and no pruning", async () => {
    const root = realpathSync(tmp("git-super-estate-fd-"))
    const lender = store(join(root, "lender"))
    const deep = store(join(root, "a", "b", "c", "d", "e", "f", "deep-repo"))
    writeFileSync(join(deep, "info", "alternates"), `${lender}\n`)
    store(join(root, "proj", "node_modules", "dep"))
    const inPackages = store(join(root, "proj", "node_modules", ".bun", "pkg@1", "node_modules", "pkg"))
    writeFileSync(join(inPackages, "info", "alternates"), `${lender}\n`)
    // A directory named `objects` that is not a store is walked from inside: fd stops at the name, the walk does not.
    const inside = store(join(root, "app", "objects", "nested", "repo"))
    writeFileSync(join(inside, "info", "alternates"), `${lender}\n`)
    store(join(root, ".hidden", "repo"))
    writeFileSync(join(root, ".gitignore"), "ignored/\n")
    store(join(root, "ignored", "repo"))
    mkdirSync(join(root, "linked"))
    symlinkSync(lender, join(root, "linked", "objects"))
    const registry = join(root, "lender", ".git", "git-super-retained-borrowers")
    mkdirSync(registry)
    writeFileSync(join(root, "manifest.json"), "{}")
    mkdirSync(join(root, "retained-copy"))
    writeFileSync(
      join(registry, "r1.json"),
      JSON.stringify({ retained: join(root, "retained-copy"), manifest: join(root, "manifest.json") }),
    )
    // Names match exactly, as the old walk compared them: `Objects` is an ordinary directory.
    store(join(root, "Objects", "x", "case-repo"))
    // A symlinked directory is not followed; its target is walked where it lives.
    store(join(root, "dirlink-target", "repo"))
    symlinkSync(join(root, "dirlink-target"), join(root, "dirlink"))
    const record = newEstateWalkRecord()

    const scan = await scanEstate([root], [], BATCH_ESTATE_BOUNDS, Date.now, record)

    expect(scan.status).toBe("pass")
    const objects = (path: string): string => join(root, path, ".git", "objects")
    expect(scan.objectDirs).toEqual(
      [
        objects(".hidden/repo"),
        objects("Objects/x/case-repo"),
        objects("a/b/c/d/e/f/deep-repo"),
        objects("app/objects/nested/repo"),
        objects("dirlink-target/repo"),
        objects("ignored/repo"),
        objects("lender"),
        objects("proj/node_modules/.bun/pkg@1/node_modules/pkg"),
        objects("proj/node_modules/dep"),
      ].sort(),
    )
    expect(scan.borrowers.map((edge) => `${edge.borrower} -> ${edge.target}`).sort()).toEqual(
      [
        `${deep} -> ${lender}`,
        `${inPackages} -> ${lender}`,
        `${inside} -> ${lender}`,
        `${join(root, "linked", "objects")} -> ${lender}`,
        `${join(root, "retained-copy")} -> ${join(root, "lender", ".git")}`,
      ].sort(),
    )
    expect(scan.registries).toEqual([registry])
    expect(scan.alternatesFiles).toBe(3)
    expect([...record.objectLinks]).toEqual([[join(root, "linked", "objects"), lender]])
    expect([...record.alternates.keys()].sort()).toEqual(scan.objectDirs.map((dir) => join(dir, "info", "alternates")))
  })

  test("roots inside another root are listed once: fd gets only the outermost", async () => {
    const root = realpathSync(tmp("git-super-estate-fd-nested-"))
    const inner = join(root, "wt")
    const repo = store(join(inner, "repo"))
    const dir = tmp("git-super-fd-args-")
    const calls = join(dir, "calls")
    const fd = join(dir, "fd")
    writeFileSync(fd, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${calls}'\nexec fd "$@"\n`, { mode: 0o755 })
    const scan = await scanEstate([root, inner], [], { ...BATCH_ESTATE_BOUNDS, fd })
    expect(scan.status).toBe("pass")
    expect(scan.objectDirs).toEqual([repo])
    const listed = readFileSync(calls, "utf8").trim().split("\n")
    expect(listed).toHaveLength(1)
    expect(listed[0]?.endsWith(` ${root}`)).toBe(true)
  })

  test("an unreadable directory makes the scan unknown, naming it", async () => {
    const root = tmp("git-super-estate-fd-locked-")
    store(join(root, "repo"))
    const locked = join(root, "locked")
    mkdirSync(join(locked, "inner"), { recursive: true })
    chmodSync(locked, 0o000)
    try {
      const scan = await scanEstate([root], [], BATCH_ESTATE_BOUNDS, Date.now, newEstateWalkRecord())
      expect(scan.status).toBe("unknown")
      expect(scan.detail).toContain(`cannot read ${locked}: Permission denied (EACCES, os error 13)`)
    } finally {
      chmodSync(locked, 0o755)
    }
  })

  test("fd missing refuses the scan by name, with no fallback walk", async () => {
    const root = tmp("git-super-estate-fd-missing-")
    store(join(root, "repo"))
    const scan = await scanEstate([root], [], { ...BATCH_ESTATE_BOUNDS, fd: join(root, "no-such-fd") })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain(
      `the estate walk lists directories with fd, and ${join(root, "no-such-fd")} could not run`,
    )
  })

  // #42533: the GitHub runner's fd-find 10.3 names a replaced search path in single quotes, where fd 10.5 uses double
  // quotes; the run at git-super 8a70fad4 read it as "a line it cannot place" and failed the namespace-root case.
  test.each(['"', "'"])("reads fd's not-a-directory search path quoted with %s as ENOTDIR", async (quote) => {
    const namespace = tmp("git-super-estate-quoted-")
    // A real directory passes the walk's own pre-check; the fake fd then names it, as fd does for a root replaced
    // between that check and its own read.
    const replaced = namespace
    const dir = tmp("git-super-fake-fd-")
    const fd = join(dir, "fd")
    const line = `[fd error]: Search path ${quote}${replaced}${quote} is not a directory.`
    writeFileSync(fd, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(line)} >&2\nexit 1\n`, { mode: 0o755 })
    const scan = await scanEstate([replaced], [], { ...BATCH_ESTATE_BOUNDS, fd })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain("ENOTDIR")
    expect(scan.detail).not.toContain("cannot place")
  })

  test.each([
    ["exits non-zero without naming a directory", "exit 3", "exited 3 without naming a directory"],
    ["writes an error line the walk cannot place", "echo 'something odd' >&2", "a line it cannot place"],
  ])("fd that %s refuses the scan by name", async (_case, script, detail) => {
    const root = tmp("git-super-estate-fd-odd-")
    store(join(root, "repo"))
    const dir = tmp("git-super-fake-fd-")
    const fd = join(dir, "fd")
    writeFileSync(fd, `#!/bin/sh\n${script}\n`, { mode: 0o755 })
    const scan = await scanEstate([root], [], { ...BATCH_ESTATE_BOUNDS, fd })
    expect(scan.status).toBe("unknown")
    expect(scan.detail).toContain(detail)
  })
})
