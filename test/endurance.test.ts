import { describe, expect, it } from "vitest"
import {
  CONTINUE_PREFIX,
  LEGACY_STATE_KEY,
  MAX,
  SCOPED_AGENT,
  STATE_KEY,
  assistantText,
  decideIdle,
  isDone,
  lastPromptIndex,
  lastRealUserIndex,
  parseContinueState,
  readContinueState,
  serializeContinueState,
  type ContinueState,
  type MessageLike,
  type SessionLike,
} from "../plugin/endurance"

const user = (id: string, text: string): MessageLike => ({
  id,
  type: "user",
  text,
  time: { created: 100 },
})

const synthetic = (id: string, text: string): MessageLike => ({
  id,
  type: "synthetic",
  text,
  time: { created: 200 },
})

const assistant = (id: string, text: string, extra: Partial<MessageLike> = {}): MessageLike => ({
  id,
  type: "assistant",
  agent: SCOPED_AGENT,
  finish: "stop",
  content: [{ type: "text", text }],
  time: { created: 300, completed: 400 },
  ...extra,
})

const idle = (outcome: string = "succeeded"): MessageLike => ({
  id: "idle-1",
  type: "idle",
  outcome,
  time: { created: 500 },
})

const session = (overrides: Partial<SessionLike> = {}): SessionLike => ({
  id: "ses_1",
  projectID: "proj_1",
  agent: SCOPED_AGENT,
  metadata: {},
  ...overrides,
})

const state = (overrides: Partial<ContinueState> = {}): ContinueState => ({
  boot: "boot",
  status: "running",
  round: 0,
  max: MAX,
  started: 100,
  updated: 200,
  taskUserID: "u1",
  ...overrides,
})

function decide(overrides: {
  session?: SessionLike
  messages: MessageLike[]
  state?: ContinueState
  background?: { kind: string }[]
  goalActive?: boolean
  projectID?: string
  agent?: string
  max?: number
  now?: number
}) {
  return decideIdle({
    session: overrides.session ?? session(),
    messages: overrides.messages,
    state: overrides.state,
    background: overrides.background ?? [],
    max: overrides.max ?? MAX,
    agent: overrides.agent ?? SCOPED_AGENT,
    projectID: overrides.projectID ?? "proj_1",
    goalActive: overrides.goalActive ?? false,
    now: overrides.now ?? 1_000,
  })
}

describe("isDone", () => {
  it("accepts the marker as the last non-empty line", () => {
    expect(isDone("all tests pass\n\nJOB COMPLETED\n")).toBe(true)
    expect(isDone("JOB COMPLETED")).toBe(true)
  })

  it("rejects the marker mid-sentence or before more text", () => {
    expect(isDone("JOB COMPLETED, moving on")).toBe(false)
    expect(isDone("JOB COMPLETED\nmore work")).toBe(false)
    expect(isDone("")).toBe(false)
  })
})

describe("message helpers", () => {
  it("finds the last real user message, ignoring plugin prompts", () => {
    const messages = [user("u1", "task"), user("u2", `${CONTINUE_PREFIX} keep going`), synthetic("s1", CONTINUE_PREFIX)]
    expect(lastRealUserIndex(messages)).toBe(0)
  })

  it("treats user and synthetic messages as prompts", () => {
    expect(lastPromptIndex([user("u1", "task"), assistant("a1", "x"), synthetic("s1", CONTINUE_PREFIX)])).toBe(2)
  })

  it("extracts assistant text", () => {
    expect(assistantText(assistant("a1", "hello"))).toBe("hello")
    expect(assistantText(undefined)).toBe("")
  })
})

describe("continue state", () => {
  it("round-trips through JSON-safe metadata", () => {
    const input = state({ round: 3, lastHandledID: "a1", reason: "x", error: "y" })
    const parsed = parseContinueState(JSON.parse(JSON.stringify(serializeContinueState(input))))
    expect(parsed).toEqual(input)
  })

  it("omits undefined optional fields", () => {
    const value = serializeContinueState(state())
    expect(value).not.toHaveProperty("lastHandledID")
    expect(value).not.toHaveProperty("reason")
  })

  it("rejects malformed state", () => {
    expect(parseContinueState(undefined)).toBeUndefined()
    expect(parseContinueState({ status: "weird" })).toBeUndefined()
    expect(parseContinueState({ status: "running", round: 1 })).toBeUndefined()
  })

  it("reads state from the legacy metadata key", () => {
    const legacy = serializeContinueState(state({ round: 3 }))
    expect(readContinueState({ [LEGACY_STATE_KEY]: legacy })).toEqual(state({ round: 3 }))
  })

  it("prefers the new metadata key", () => {
    const current = serializeContinueState(state({ round: 5 }))
    const legacy = serializeContinueState(state({ round: 2 }))
    expect(readContinueState({ [STATE_KEY]: current, [LEGACY_STATE_KEY]: legacy })?.round).toBe(5)
  })

  it("falls back to the legacy key when the new value is malformed", () => {
    const legacy = serializeContinueState(state({ round: 3 }))
    expect(
      readContinueState({ [STATE_KEY]: { status: "weird" }, [LEGACY_STATE_KEY]: legacy })?.round,
    ).toBe(3)
  })
})

describe("decideIdle", () => {
  it("continues a normal finished turn", () => {
    const decision = decide({ messages: [user("u1", "task"), assistant("a1", "working")], state: state() })
    expect(decision).toMatchObject({
      action: "continue",
      newTask: false,
      assistantID: "a1",
      round: 1,
    })
  })

  it("stops on the marker", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "done\nJOB COMPLETED")],
      state: state(),
    })
    expect(decision.action).toBe("done")
    expect(decision.assistantID).toBe("a1")
  })

  it("caps the run before another continuation", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "still working")],
      state: state({ round: MAX }),
    })
    expect(decision.action).toBe("capped")
  })

  it("accepts the marker even at the cap", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "done\nJOB COMPLETED")],
      state: state({ round: MAX }),
    })
    expect(decision.action).toBe("done")
  })

  it("caps a no-reply turn instead of recovering past the cap", () => {
    const decision = decide({
      messages: [user("u1", "task")],
      state: state({ round: MAX }),
    })
    expect(decision.action).toBe("capped")
  })

  it("falls back to the assistant's agent when the session has none", () => {
    const decision = decide({
      session: session({ agent: undefined }),
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
    })
    expect(decision.action).toBe("continue")
  })

  it("recovers a turn with no assistant reply", () => {
    const decision = decide({ messages: [user("u1", "task")], state: state() })
    expect(decision).toMatchObject({ action: "recover", promptID: "u1", round: 1 })
  })

  it("recovers an empty assistant reply", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "", { content: [{ type: "text", text: "  " }] })],
      state: state(),
    })
    expect(decision).toMatchObject({ action: "recover", assistantID: "a1" })
  })

  it("starts a new run when the real user changes", () => {
    const decision = decide({
      messages: [user("u2", "new task"), assistant("a2", "working")],
      state: state({ round: 9, taskUserID: "u1", started: 1 }),
    })
    expect(decision).toMatchObject({
      action: "continue",
      newTask: true,
      taskUserID: "u2",
      round: 1,
      started: 100,
    })
  })

  it("allows a new task after a finished run", () => {
    const decision = decide({
      messages: [user("u2", "new task"), assistant("a2", "working")],
      state: state({ status: "done", round: 4, taskUserID: "u1" }),
    })
    expect(decision).toMatchObject({ action: "continue", newTask: true, round: 1 })
  })

  it("ignores a finished run for the same task", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state({ status: "done" }),
    })
    expect(decision.action).toBe("skip")
  })

  it("waits for a subagent", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
      background: [{ kind: "subagent" }],
    })
    expect(decision.action).toBe("wait")
  })

  it("does not wait for a background shell", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
      background: [{ kind: "shell" }],
    })
    expect(decision.action).toBe("continue")
  })

  it("defers to a native goal", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
      goalActive: true,
    })
    expect(decision.action).toBe("skip")
  })

  it("ignores a native goal's synthetic prompt", () => {
    const decision = decide({
      messages: [
        user("u1", "task"),
        assistant("a1", "working"),
        { ...synthetic("s1", "goal continuation"), metadata: { source: "goal" } },
        assistant("a2", "more"),
      ],
      state: state({ lastHandledID: "a1" }),
    })
    expect(decision.action).toBe("skip")
  })

  it("ignores non-endurance sessions", () => {
    const decision = decide({
      session: session({ agent: "build" }),
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
    })
    expect(decision.action).toBe("skip")
  })

  it("ignores subagent child sessions", () => {
    const decision = decide({
      session: session({ parentID: "ses_parent" }),
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
    })
    expect(decision.action).toBe("skip")
  })

  it("ignores another project's session", () => {
    const decision = decide({
      session: session({ projectID: "proj_2" }),
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state(),
    })
    expect(decision.action).toBe("skip")
  })

  it("fails a turn with an assistant error", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "boom", { error: { type: "provider" } })],
      state: state(),
    })
    expect(decision.action).toBe("failed")
  })

  it("does not re-handle the same assistant turn", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working")],
      state: state({ lastHandledID: "a1" }),
    })
    expect(decision.action).toBe("skip")
  })

  it("does not re-recover the same no-reply prompt", () => {
    const decision = decide({
      messages: [user("u1", "task")],
      state: state({ lastHandledID: "u1" }),
    })
    expect(decision.action).toBe("skip")
  })

  it("ignores a trailing idle message when selecting the assistant", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working"), idle()],
      state: state(),
    })
    expect(decision).toMatchObject({ action: "continue", assistantID: "a1" })
  })

  it("continues after a synthetic prompt", () => {
    const decision = decide({
      messages: [user("u1", "task"), assistant("a1", "working"), synthetic("s1", CONTINUE_PREFIX), assistant("a2", "more")],
      state: state({ lastHandledID: "a1", round: 1 }),
    })
    expect(decision).toMatchObject({ action: "continue", assistantID: "a2", round: 2 })
  })
})
