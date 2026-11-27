import { Plugin } from "@opencode/plugin"

export const MARKER = "JOB COMPLETED"
export const MAX = 25

/** Only drive this agent. */
export const SCOPED_AGENT = "endurance"

/** Session metadata key. Vendor-prefixed to avoid collisions with other plugins. */
export const STATE_KEY = "fmerizzi.endurance"

/** Previous metadata key, read for runs created before the rename. */
export const LEGACY_STATE_KEY = "opencode.continue"

export const CONTINUE_PREFIX = "Continue where you left off."

export const CONTINUE_PROMPT =
  `${CONTINUE_PREFIX} When and only when the entire job is fully completed and verified, ` +
  `make the last line of your reply exactly: ${MARKER}`

export const RECOVER_PROMPT =
  `${CONTINUE_PREFIX} Your previous reply produced no output. ` +
  `If you are stuck, explain the blocker and try a different approach. ` +
  `When and only when the entire job is fully completed and verified, ` +
  `make the last line of your reply exactly: ${MARKER}`

export type ContinueStatus = "running" | "done" | "capped" | "failed" | "paused"

export type ContinueState = {
  boot: string
  status: ContinueStatus
  round: number
  max: number
  started: number
  updated: number
  taskUserID?: string
  lastHandledID?: string
  reason?: string
  error?: string
}

export type PartLike = {
  readonly type: string
  readonly text?: string
}

export type MessageLike = {
  readonly id: string
  readonly type: string
  readonly text?: string
  readonly agent?: string
  readonly finish?: string
  readonly error?: unknown
  readonly outcome?: string
  readonly metadata?: Record<string, unknown>
  readonly content?: readonly PartLike[]
  readonly time?: {
    readonly created?: number
    readonly completed?: number
  }
}

export type SessionLike = {
  readonly id: string
  readonly parentID?: string
  readonly projectID?: string
  readonly agent?: string
  readonly metadata?: Record<string, unknown>
}

export type BackgroundLike = {
  readonly kind: string
}

export type DecisionAction =
  | "skip"
  | "wait"
  | "done"
  | "capped"
  | "failed"
  | "recover"
  | "continue"

export type Decision = {
  readonly action: DecisionAction
  readonly reason: string
  readonly newTask?: boolean
  readonly taskUserID?: string
  readonly assistantID?: string
  readonly promptID?: string
  readonly round?: number
  readonly started?: number
}

/**
 * True when the marker is the LAST non-empty line — so the model can't
 * trip it by mentioning the phrase mid-sentence.
 */
export function isDone(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length > 0 && lines[lines.length - 1] === MARKER
}

export function assistantText(message: MessageLike | undefined): string {
  if (!message) return ""
  let text = ""
  for (const part of message.content ?? []) {
    if (part.type === "text" && part.text) {
      text += (text ? "\n" : "") + part.text
    }
  }
  return text
}

export function hasMeaningfulContent(message: MessageLike): boolean {
  for (const part of message.content ?? []) {
    if (part.type === "text" && part.text?.trim()) return true
    if (part.type === "reasoning" && part.text?.trim()) return true
    if (part.type === "tool") return true
  }
  return false
}

export function lastRealUserIndex(messages: readonly MessageLike[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user" && !message.text?.startsWith(CONTINUE_PREFIX)) return i
  }
  return -1
}

/** A prompt the model is expected to answer: a user turn or a plugin continuation. */
export function lastPromptIndex(messages: readonly MessageLike[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user" || message.type === "synthetic") return i
  }
  return -1
}

export function lastAssistantIndex(messages: readonly MessageLike[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "assistant") return i
  }
  return -1
}

export function lastIdle(messages: readonly MessageLike[]): MessageLike | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].type === "idle") return messages[i]
  }
  return
}

export function goalActive(metadata: Record<string, unknown> | undefined): boolean {
  const goal = metadata?.["opencode.goal"]
  return (
    typeof goal === "object" &&
    goal !== null &&
    (goal as { status?: unknown }).status === "active"
  )
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined
}

export function parseContinueState(raw: unknown): ContinueState | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return
  const value = raw as Record<string, unknown>
  const status = value.status
  if (
    status !== "running" &&
    status !== "done" &&
    status !== "capped" &&
    status !== "failed" &&
    status !== "paused"
  ) {
    return
  }
  if (typeof value.round !== "number" || !Number.isFinite(value.round)) return
  if (typeof value.max !== "number" || !Number.isFinite(value.max) || value.max <= 0) return
  if (typeof value.started !== "number" || !Number.isFinite(value.started)) return
  if (typeof value.updated !== "number" || !Number.isFinite(value.updated)) return
  return {
    boot: typeof value.boot === "string" ? value.boot : "",
    status,
    round: Math.max(0, Math.floor(value.round)),
    max: Math.max(1, Math.floor(value.max)),
    started: value.started,
    updated: value.updated,
    taskUserID: optionalString(value.taskUserID),
    lastHandledID: optionalString(value.lastHandledID),
    reason: optionalString(value.reason),
    error: optionalString(value.error),
  }
}

export function readContinueState(
  metadata: Record<string, unknown> | undefined,
): ContinueState | undefined {
  return parseContinueState(metadata?.[STATE_KEY]) ?? parseContinueState(metadata?.[LEGACY_STATE_KEY])
}

/** JSON-safe state for session metadata. Optional fields are omitted, not set to undefined. */
export function serializeContinueState(state: ContinueState): Record<string, string | number> {
  const value: Record<string, string | number> = {
    boot: state.boot,
    status: state.status,
    round: state.round,
    max: state.max,
    started: state.started,
    updated: state.updated,
  }
  if (state.taskUserID) value.taskUserID = state.taskUserID
  if (state.lastHandledID) value.lastHandledID = state.lastHandledID
  if (state.reason) value.reason = state.reason
  if (state.error) value.error = state.error
  return value
}

export type DecideInput = {
  readonly session: SessionLike
  readonly messages: readonly MessageLike[]
  readonly state?: ContinueState
  readonly background: readonly BackgroundLike[]
  readonly max: number
  readonly agent: string
  readonly projectID: string
  readonly goalActive: boolean
  readonly now: number
}

/**
 * Pure decision for the idle hook. The adapter is responsible for reading and
 * writing metadata and for admitting the synthetic continuation.
 */
export function decideIdle(input: DecideInput): Decision {
  const { session, messages, state, background, max, agent, projectID, goalActive: hasGoal, now } = input

  if (session.parentID) return { action: "skip", reason: "subagent session" }
  if (session.projectID !== projectID) return { action: "skip", reason: "different project" }
  if (hasGoal) return { action: "skip", reason: "native goal active" }
  if (background.some((work) => work.kind === "subagent")) {
    return { action: "wait", reason: "subagent running" }
  }

  const assistantIndex = lastAssistantIndex(messages)
  const assistant = assistantIndex >= 0 ? messages[assistantIndex] : undefined
  const effectiveAgent = session.agent ?? assistant?.agent
  if (effectiveAgent !== agent) return { action: "skip", reason: "not the scoped agent" }

  const promptIndex = lastPromptIndex(messages)
  if (promptIndex < 0) return { action: "skip", reason: "no prompt" }
  const prompt = messages[promptIndex]
  if (prompt.metadata?.source === "goal") {
    return { action: "skip", reason: "native goal prompt" }
  }

  const realUserIndex = lastRealUserIndex(messages)
  const realUser = realUserIndex >= 0 ? messages[realUserIndex] : undefined
  const taskUserID = realUser?.id ?? state?.taskUserID
  const newTask = Boolean(realUser && realUser.id !== state?.taskUserID)
  const started = newTask ? (realUser?.time?.created ?? now) : (state?.started ?? now)
  const round = newTask ? 0 : (state?.round ?? 0)

  if (!newTask && state && (state.status === "done" || state.status === "capped" || state.status === "failed")) {
    return { action: "skip", reason: `run is ${state.status}` }
  }

  // A prompt with no assistant reply after it. De-dup by the prompt id.
  if (!assistant || assistantIndex < promptIndex) {
    if (!newTask && state?.lastHandledID === prompt.id) {
      return { action: "skip", reason: "no-reply prompt already handled" }
    }
    if (round >= max) {
      return { action: "capped", reason: "continuation cap reached", newTask, taskUserID, promptID: prompt.id, round, started }
    }
    return {
      action: "recover",
      reason: "no assistant reply",
      newTask,
      taskUserID,
      promptID: prompt.id,
      round: round + 1,
      started,
    }
  }

  if (assistant.error !== undefined || assistant.finish === "error") {
    return { action: "failed", reason: "assistant error", newTask, taskUserID, assistantID: assistant.id, round, started }
  }

  if (!newTask && state?.lastHandledID === assistant.id) {
    return { action: "skip", reason: "turn already handled" }
  }

  if (isDone(assistantText(assistant))) {
    return { action: "done", reason: "marker found", newTask, taskUserID, assistantID: assistant.id, round, started }
  }

  if (round >= max) {
    return { action: "capped", reason: "continuation cap reached", newTask, taskUserID, assistantID: assistant.id, round, started }
  }

  if (!hasMeaningfulContent(assistant)) {
    return {
      action: "recover",
      reason: "empty assistant reply",
      newTask,
      taskUserID,
      assistantID: assistant.id,
      round: round + 1,
      started,
    }
  }

  return {
    action: "continue",
    reason: "turn finished without marker",
    newTask,
    taskUserID,
    assistantID: assistant.id,
    round: round + 1,
    started,
  }
}

function newBoot(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`
}

export default Plugin.define({
  id: "fmerizzi.endurance",
  async setup(ctx) {
    const boot = newBoot()
    const locks = new Set<string>()
    const abort = new AbortController()

    const readState = (session: SessionLike): ContinueState | undefined =>
      readContinueState(session.metadata)

    const writeState = async (sessionID: string, state: ContinueState) => {
      const latest = await ctx.session.get({ sessionID })
      const metadata = {
        ...(latest.metadata ?? {}),
        [STATE_KEY]: serializeContinueState(state),
      }
      await ctx.session.update({ sessionID, metadata })
    }

    const base = (state: ContinueState | undefined, now: number): ContinueState => ({
      boot,
      status: "running",
      round: state?.round ?? 0,
      max: state?.max ?? MAX,
      started: state?.started ?? now,
      updated: now,
      taskUserID: state?.taskUserID,
      lastHandledID: state?.lastHandledID,
      reason: state?.reason,
      error: state?.error,
    })

    const handleIdle = async (sessionID: string, background: readonly BackgroundLike[]) => {
      if (locks.has(sessionID)) return
      locks.add(sessionID)
      try {
        const session = await ctx.session.get({ sessionID })
        const messages = await ctx.session.context({ sessionID })
        const state = readState(session)
        const now = Date.now()
        const decision = decideIdle({
          session,
          messages,
          state,
          background,
          max: MAX,
          agent: SCOPED_AGENT,
          projectID: ctx.location.project.id,
          goalActive: goalActive(session.metadata),
          now,
        })

        switch (decision.action) {
          case "skip":
            return
          case "wait":
            console.log(`[endurance] waiting: ${decision.reason} session=${sessionID}`)
            return
          case "done":
            await writeState(sessionID, {
              ...base(state, now),
              status: "done",
              round: decision.round ?? state?.round ?? 0,
              started: decision.started ?? state?.started ?? now,
              taskUserID: decision.taskUserID ?? state?.taskUserID,
              lastHandledID: decision.assistantID ?? state?.lastHandledID,
              reason: decision.reason,
              error: undefined,
            })
            console.log(`[endurance] done session=${sessionID} rounds=${decision.round ?? state?.round ?? 0}`)
            return
          case "capped":
            await writeState(sessionID, {
              ...base(state, now),
              status: "capped",
              round: decision.round ?? state?.round ?? 0,
              started: decision.started ?? state?.started ?? now,
              taskUserID: decision.taskUserID ?? state?.taskUserID,
              lastHandledID: decision.assistantID ?? state?.lastHandledID,
              reason: decision.reason,
              error: undefined,
            })
            console.log(`[endurance] capped session=${sessionID}`)
            return
          case "failed":
            await writeState(sessionID, {
              ...base(state, now),
              status: "failed",
              round: decision.round ?? state?.round ?? 0,
              started: decision.started ?? state?.started ?? now,
              taskUserID: decision.taskUserID ?? state?.taskUserID,
              lastHandledID: decision.assistantID ?? state?.lastHandledID,
              reason: decision.reason,
              error: decision.reason,
            })
            console.error(`[endurance] failed session=${sessionID}: ${decision.reason}`)
            return
          case "recover":
          case "continue": {
            const round = decision.round ?? (state?.round ?? 0) + 1
            const text = decision.action === "recover" ? RECOVER_PROMPT : CONTINUE_PROMPT
            const description = `Continuing (${round}/${MAX})`
            try {
              await ctx.session.synthetic({
                sessionID,
                text,
                description,
                metadata: { source: "endurance", round },
              })
            } catch (error) {
              const message = error instanceof Error ? error.message : String(error)
              await writeState(sessionID, {
                ...base(state, now),
                status: "failed",
                round: state?.round ?? 0,
                started: decision.started ?? state?.started ?? now,
                taskUserID: decision.taskUserID ?? state?.taskUserID,
                lastHandledID: state?.lastHandledID,
                reason: "continuation admission failed",
                error: message,
              }).catch((writeError) => {
                console.error("[endurance] failed to record admission error", writeError)
              })
              console.error(`[endurance] admission failed session=${sessionID}: ${message}`)
              return
            }

            await writeState(sessionID, {
              ...base(state, now),
              status: "running",
              round,
              started: decision.started ?? state?.started ?? now,
              taskUserID: decision.taskUserID ?? state?.taskUserID,
              lastHandledID: decision.assistantID ?? decision.promptID ?? state?.lastHandledID,
              reason: decision.reason,
              error: undefined,
            })
            console.log(
              `[endurance] continuation ${round}/${MAX} session=${sessionID} ` +
                `action=${decision.action} reason=${decision.reason}`,
            )
            return
          }
        }
      } catch (error) {
        console.error(`[endurance] idle handler failed session=${sessionID}`, error)
      } finally {
        locks.delete(sessionID)
      }
    }

    const registration = await ctx.session.hook("experimental.idle", async (event) => {
      await handleIdle(event.sessionID, event.background)
    })

    const markTerminal = async (
      sessionID: string,
      status: "failed" | "paused",
      reason: string,
      error?: string,
    ) => {
      try {
        const session = await ctx.session.get({ sessionID })
        if (session.parentID) return
        if (session.projectID !== ctx.location.project.id) return
        if (session.agent !== SCOPED_AGENT) return
        const state = readState(session)
        if (!state) return
        await writeState(sessionID, {
          ...state,
          status,
          reason,
          error,
          updated: Date.now(),
        })
      } catch (writeError) {
        console.error(`[endurance] failed to record terminal state session=${sessionID}`, writeError)
      }
    }

    void (async () => {
      for await (const event of ctx.event.subscribe({ signal: abort.signal })) {
        if (event.type === "session.deleted") {
          locks.delete(event.data.sessionID)
          continue
        }

        if (event.type === "session.execution.failed") {
          const error = event.data.error
          console.error(
            `[endurance] execution failed session=${event.data.sessionID} ` +
              `type=${error.type}${error.status ? ` status=${error.status}` : ""} message=${error.message}`,
          )
          await markTerminal(event.data.sessionID, "failed", "execution failed", error.message)
          continue
        }

        if (event.type === "session.execution.interrupted") {
          const reason = event.data.reason
          console.log(`[endurance] execution interrupted session=${event.data.sessionID} reason=${reason}`)
          if (reason === "inactivity") {
            await markTerminal(event.data.sessionID, "failed", "execution interrupted by inactivity")
          } else {
            await markTerminal(event.data.sessionID, "paused", `execution interrupted (${reason})`)
          }
        }
      }
    })().catch((error) => {
      if (!abort.signal.aborted) console.error("[endurance] event stream failed", error)
    })

    return async () => {
      await registration.dispose()
      abort.abort()
    }
  },
})
