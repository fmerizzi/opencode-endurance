import { describe, expect, it } from "vitest"
import { formatTokens, readEnduranceState, tokenTotal } from "../plugin/tui"

describe("readEnduranceState", () => {
  it("reads the current metadata key", () => {
    expect(
      readEnduranceState({ "fmerizzi.endurance": { status: "running", round: 2 } }),
    ).toMatchObject({ status: "running", round: 2 })
  })

  it("falls back to the legacy metadata key", () => {
    expect(
      readEnduranceState({ "opencode.continue": { status: "done", round: 4 } }),
    ).toMatchObject({ status: "done", round: 4 })
  })

  it("prefers the current key when both exist", () => {
    expect(
      readEnduranceState({
        "fmerizzi.endurance": { status: "done", round: 5 },
        "opencode.continue": { status: "running", round: 1 },
      }),
    ).toMatchObject({ status: "done", round: 5 })
  })

  it("falls back when the current key is malformed", () => {
    expect(
      readEnduranceState({
        "fmerizzi.endurance": { status: "weird" },
        "opencode.continue": { status: "running", round: 3 },
      }),
    ).toMatchObject({ status: "running", round: 3 })
  })
})

describe("tokenTotal", () => {
  it("is zero without usage", () => {
    expect(tokenTotal(undefined)).toBe(0)
  })

  it("matches OpenCode's total, including cache", () => {
    expect(
      tokenTotal({
        input: 100,
        output: 20,
        reasoning: 5,
        cache: { read: 40, write: 3 },
      }),
    ).toBe(168)
  })

  it("treats missing fields as zero", () => {
    expect(tokenTotal({ input: 7 })).toBe(7)
    expect(tokenTotal({ cache: { read: 2 } })).toBe(2)
  })
})

describe("formatTokens", () => {
  it("prints small counts exactly", () => {
    expect(formatTokens(0)).toBe("0")
    expect(formatTokens(950)).toBe("950")
  })

  it("uses k for thousands", () => {
    expect(formatTokens(1000)).toBe("1k")
    expect(formatTokens(12_450)).toBe("12.5k")
  })

  it("rolls a rounded thousand up to a million", () => {
    expect(formatTokens(999_949)).toBe("999.9k")
    expect(formatTokens(999_950)).toBe("1M")
  })

  it("uses M for millions", () => {
    expect(formatTokens(1_000_000)).toBe("1M")
    expect(formatTokens(1_250_000)).toBe("1.3M")
  })

  it("never formats a negative count", () => {
    expect(formatTokens(-12)).toBe("0")
  })
})
