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
    test("a directory that vanishes mid-walk is tolerated only when the walk is recorded for a delta", async () => {
      const namespace = tmp("git-super-estate-vanish-")
      objectDir(join(namespace, "stays"), ".git")
      const doomed = join(namespace, "doomed")
      mkdirSync(join(doomed, "inner"), { recursive: true })
      let calls = 0
      // The clock runs once at the start and once per popped directory: call 3 comes after the root listed `doomed`
      // and before `doomed` is read, whichever order the directory read returns.
      const clock = (): number => {
        calls += 1
        if (calls === 3) rmSync(doomed, { recursive: true, force: true })
        return 0
      }
      const record = newEstateWalkRecord()
      const recorded = await scanEstate([namespace], [], { ...DEFAULT_ESTATE_BOUNDS, workers: 1 }, clock, record)
      expect(recorded.status).toBe("pass")
      expect(recorded.detail).toContain("vanished during the walk")
      mkdirSync(join(doomed, "inner"), { recursive: true })
      calls = 0
      expect((await scanEstate([namespace], [], { ...DEFAULT_ESTATE_BOUNDS, workers: 1 }, clock)).status).toBe(
        "unknown",
      )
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
        let calls = 0
        const clock = (): number => {
          if (++calls === (scenario === "namespace root" ? 2 : 3)) {
            renameSync(changedPath, join(outside, "former-directory"))
            if (scenario === "symlink") {
              const target = join(outside, "external-file")
              writeFileSync(target, "replacement")
              symlinkSync(target, changedPath)
            } else {
              writeFileSync(changedPath, "replacement")
            }
          }
          return 0
        }

        const scan = await scanEstate(
          [namespace],
          selected,
          { ...DEFAULT_ESTATE_BOUNDS, workers: 1 },
          clock,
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
