/**
 * @failure #42533 — a retained entry's custody proof built each walk's subtract list by scanning every earlier tip,
 *          so ~4,300 witness tips per entry cost O(tips^2): 57 s of CPU per entry in a profiled dry run on hab1.
 * @level l1 — the subtract list and how many earlier tips it looks at
 * @consumer @chief a5a9b1bd, @cto c9569057 (slice 1: identical output)
 * @testonly EarlierTips.visited: the cost test reads how many earlier tips one list looked at
 */
import { describe, expect, test } from "vitest"
import { EarlierTips } from "../src/retention-custody.ts"

type Tip = { store: string; tip: string; plain: boolean }

/** The scan this replaced, kept as the reference: newest first, own store or both plain, each tip once. */
function fullScan(prior: readonly Tip[], store: string, plain: boolean, max: number): string[] {
  const subtract: string[] = []
  const seen = new Set<string>()
  for (let index = prior.length - 1; index >= 0 && subtract.length < max; index -= 1) {
    const earlier = prior[index] as Tip
    if (earlier.store !== store && !(earlier.plain && plain)) continue
    if (seen.has(earlier.tip)) continue
    seen.add(earlier.tip)
    subtract.push(earlier.tip)
  }
  return subtract
}

function seeded(seed: number): () => number {
  let state = seed
  return () => {
    state = (state * 1103515245 + 12345) % 2147483648
    return state / 2147483648
  }
}

describe("42533: a walk's subtract list costs what it returns, not every earlier tip", () => {
  test("it is the same list the full backward scan built, across stores, plain mixes, repeats and truncation", () => {
    const random = seeded(42533)
    for (let round = 0; round < 40; round += 1) {
      const tips = new EarlierTips()
      const reference: Tip[] = []
      for (let step = 0; step < 300; step += 1) {
        const entry = {
          store: `s${Math.floor(random() * 12)}`,
          tip: `t${Math.floor(random() * 120)}`,
          plain: random() < 0.4,
        }
        if (random() < 0.05) {
          const keep = Math.floor(random() * reference.length)
          tips.truncate(keep)
          reference.length = keep
          continue
        }
        const store = `s${Math.floor(random() * 12)}`
        const plain = random() < 0.5
        const max = 1 + Math.floor(random() * 30)
        expect(tips.subtractFor(store, plain, max)).toEqual(fullScan(reference, store, plain, max))
        tips.push(entry)
        reference.push(entry)
      }
    }
  })

  test("among thousands of other stores' non-plain tips, it looks only at its own", () => {
    const tips = new EarlierTips()
    for (let index = 0; index < 5000; index += 1) tips.push({ store: `other-${index}`, tip: `o${index}`, plain: false })
    tips.push({ store: "mine", tip: "m1", plain: false })
    for (let index = 0; index < 5000; index += 1) tips.push({ store: `late-${index}`, tip: `l${index}`, plain: false })
    expect(tips.subtractFor("mine", false, 1024)).toEqual(["m1"])
    expect(tips.visited).toBe(1)
    expect(tips.subtractFor("mine", true, 1024)).toEqual(["m1"])
    expect(tips.visited).toBe(1)
  })
})
