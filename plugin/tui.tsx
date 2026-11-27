import type { SessionInfo, SessionMessageInfo } from "@opencode/client"
import { Plugin, usePlugin } from "@opencode/plugin/tui"
import { Show, createMemo, createSignal, onCleanup } from "solid-js"

const MARKER = "JOB COMPLETED"
const MAX = 25
const CONTINUE_PREFIX = "Continue where you left off."
const SCOPED_AGENT = "endurance"
const STATE_KEY = "fmerizzi.endurance"
const LEGACY_STATE_KEY = "opencode.continue"

type Assistant = Extract<SessionMessageInfo, { type: "assistant" }>
type Idle = Extract<SessionMessageInfo, { type: "idle" }>

export type ContinueState = {
  status?: string
  round?: number
  max?: number
  started?: number
  taskUserID?: string
  reason?: string
  error?: string
}

type Status = {
  count: number
  max: number
  tokens: number
  done: boolean
  running: boolean
  capped: boolean
  failed: boolean
  paused: boolean
  elapsed: string
}

type Tokens = {
  input?: number
  output?: number
  reasoning?: number
  cache?: { read?: number; write?: number }
}

function isDone(text: string): boolean {
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  return lines.length > 0 && lines[lines.length - 1] === MARKER
}

export function readEnduranceState(
  metadata: Record<string, unknown> | undefined,
): ContinueState | undefined {
  for (const key of [STATE_KEY, LEGACY_STATE_KEY]) {
    const raw = metadata?.[key]
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) continue
    const value = raw as Record<string, unknown>
    const status =
      value.status === "running" ||
      value.status === "done" ||
      value.status === "capped" ||
      value.status === "failed" ||
      value.status === "paused"
        ? value.status
        : undefined
    if (status === undefined) continue
    const round =
      typeof value.round === "number" && Number.isFinite(value.round)
        ? Math.max(0, Math.floor(value.round))
        : undefined
    const max =
      typeof value.max === "number" && Number.isFinite(value.max) && value.max > 0
        ? Math.floor(value.max)
        : undefined
    const started =
      typeof value.started === "number" && Number.isFinite(value.started) ? value.started : undefined
    return {
      status,
      round,
      max,
      started,
      taskUserID: typeof value.taskUserID === "string" ? value.taskUserID : undefined,
      reason: typeof value.reason === "string" ? value.reason : undefined,
      error: typeof value.error === "string" ? value.error : undefined,
    }
  }
}

function readState(session: SessionInfo | undefined): ContinueState | undefined {
  return readEnduranceState(session?.metadata)
}

function goalActive(metadata: Record<string, unknown> | undefined): boolean {
  const goal = metadata?.["opencode.goal"]
  return (
    typeof goal === "object" &&
    goal !== null &&
    (goal as { status?: unknown }).status === "active"
  )
}

function lastPromptIndex(messages: SessionMessageInfo[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user" || message.type === "synthetic") return i
  }
  return -1
}

function lastRealUserIndex(messages: SessionMessageInfo[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "user" && !message.text.startsWith(CONTINUE_PREFIX)) return i
  }
  return -1
}

function lastIdleAfter(messages: SessionMessageInfo[], start: number): Idle | undefined {
  for (let i = messages.length - 1; i > start; i--) {
    const message = messages[i]
    if (message.type === "idle") return message
  }
  return
}

function formatDuration(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const seconds = total % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
  }
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`
}

export function formatTokens(value: number): string {
  const scaled = (input: number, unit: string) => {
    const rounded = Math.round(input * 10) / 10
    return `${Number.isInteger(rounded) ? rounded : rounded.toFixed(1)}${unit}`
  }
  const total = Math.max(0, Math.round(value))
  if (total < 1000) return String(total)
  if (total < 1_000_000) {
    const thousands = total / 1000
    return thousands >= 999.95 ? "1M" : scaled(thousands, "k")
  }
  return scaled(total / 1_000_000, "M")
}

export function tokenTotal(tokens: Tokens | undefined): number {
  if (!tokens) return 0
  return (
    (tokens.input ?? 0) +
    (tokens.output ?? 0) +
    (tokens.reasoning ?? 0) +
    (tokens.cache?.read ?? 0) +
    (tokens.cache?.write ?? 0)
  )
}

function lastAssistantOverall(messages: SessionMessageInfo[]): Assistant | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (message.type === "assistant") return message
  }
  return
}

function lastAssistantAfterPrompt(messages: SessionMessageInfo[]): Assistant | undefined {
  const start = lastPromptIndex(messages)
  for (let i = messages.length - 1; i > start; i--) {
    const message = messages[i]
    if (message.type === "assistant") return message
  }
  return
}

function assistantText(message: Assistant | undefined): string {
  if (!message) return ""
  let text = ""
  for (const part of message.content) {
    if (part.type === "text") text += (text ? "\n" : "") + part.text
  }
  return text
}

function continuationCount(messages: SessionMessageInfo[]): number {
  const lastRealUser = lastRealUserIndex(messages)
  let count = 0
  for (let i = lastRealUser + 1; i < messages.length; i++) {
    const message = messages[i]
    if (
      (message.type === "user" || message.type === "synthetic") &&
      message.text.startsWith(CONTINUE_PREFIX)
    ) {
      count++
    }
  }
  return count
}

function StatusView(props: { sessionID?: string }) {
  const ctx = usePlugin()
  const [version, setVersion] = createSignal(0)
  const [now, setNow] = createSignal(Date.now())
  const [failures, setFailures] = createSignal<Record<string, true>>({})

  const ticker = setInterval(() => setNow(Date.now()), 1000)
  onCleanup(() => clearInterval(ticker))

  const bump = () => {
    // Let the client-side session store apply the event before we read it.
    setTimeout(() => setVersion((value) => value + 1), 0)
  }

  const setFailure = (sessionID: string, failed: boolean) => {
    setFailures((previous) => {
      if (failed) {
        if (previous[sessionID]) return previous
        return { ...previous, [sessionID]: true }
      }
      if (!previous[sessionID]) return previous
      const next = { ...previous }
      delete next[sessionID]
      return next
    })
  }

  const offs = [
    ctx.data.on("session.execution.started", (event) => {
      setFailure(event.data.sessionID, false)
      bump()
    }),
    ctx.data.on("session.execution.succeeded", (event) => {
      setFailure(event.data.sessionID, false)
      bump()
    }),
    ctx.data.on("session.execution.failed", (event) => {
      setFailure(event.data.sessionID, true)
      bump()
    }),
    ctx.data.on("session.execution.interrupted", (event) => {
      // A user abort stops the loop deliberately; only inactivity counts as a
      // failed run for the footer.
      setFailure(event.data.sessionID, event.data.reason === "inactivity")
      bump()
    }),
    ctx.data.on("session.metadata.updated", bump),
    ctx.data.on("session.inbox.enqueued", bump),
    ctx.data.on("session.agent.selected", bump),
    ctx.data.on("session.status", bump),
    ctx.data.on("session.idle", bump),
    ctx.data.on("session.usage.updated", bump),
    ctx.data.on("session.deleted", (event) => {
      setFailure(event.data.sessionID, false)
      bump()
    }),
  ]
  onCleanup(() => offs.forEach((off) => off()))

  const status = createMemo<Status | undefined>(() => {
    version()
    const current = now()
    const sessionID = props.sessionID
    if (!sessionID) return

    const session = ctx.data.session.get(sessionID)
    if (!session) return
    if (session.parentID) return
    if (goalActive(session.metadata)) return

    const messages = ctx.data.session.message.list(sessionID)
    const assistant = lastAssistantAfterPrompt(messages)
    const fallbackAssistant = assistant ?? lastAssistantOverall(messages)
    const agent = session.agent ?? fallbackAssistant?.agent
    if (agent !== SCOPED_AGENT) return

    const state = readState(session)
    const realUserIndex = lastRealUserIndex(messages)
    const realUser = realUserIndex >= 0 ? messages[realUserIndex] : undefined
    const newTask = Boolean(realUser && realUser.id !== state?.taskUserID)
    const active = newTask ? undefined : state
    const count = newTask
      ? 0
      : Math.max(0, Math.floor(active?.round ?? continuationCount(messages)))
    const max = active?.max && active.max > 0 ? active.max : MAX
    const running = ctx.data.session.status(sessionID) === "running"

    const done = Boolean(active?.status === "done" || isDone(assistantText(assistant)))
    const paused = !newTask && active?.status === "paused"
    const capped = !done && (count >= max || (!newTask && active?.status === "capped"))

    // Live failures come from events because a failed turn may not persist an
    // idle message. Historical failures fall back to the assistant record and
    // the trailing idle outcome. "aborted" is excluded from the assistant
    // fallback so a deliberate user abort stays quiet.
    const historicalFailure =
      assistant?.error !== undefined
        ? assistant.error.type !== "aborted"
        : assistant?.finish === "error"

    const startIndex = realUserIndex >= 0 ? realUserIndex : lastPromptIndex(messages)
    const messageStart = startIndex >= 0 ? messages[startIndex].time.created : undefined
    const stateStart = !newTask && active?.started ? active.started : undefined
    const start = messageStart ?? stateStart

    // Tokens are scoped to the current endurance run: everything the assistant spent
    // after the last real user prompt. Cache reads/writes are included to match
    // OpenCode's own TokenUsage.total().
    let tokens = 0
    if (startIndex >= 0) {
      for (let i = startIndex + 1; i < messages.length; i++) {
        const message = messages[i]
        if (message.type === "assistant") tokens += tokenTotal(message.tokens)
      }
    }

    const lastIdle = lastIdleAfter(messages, startIndex)
    const failed =
      (!newTask && active?.status === "failed") ||
      failures()[sessionID] === true ||
      historicalFailure ||
      lastIdle?.outcome === "failed"
    const interrupted =
      lastIdle?.outcome === "interrupted" || assistant?.error?.type === "aborted"
    const finished = done || failed || capped || paused || interrupted

    let end = current
    if (finished && start !== undefined) {
      end = start
      for (let i = startIndex + 1; i < messages.length; i++) {
        const message = messages[i]
        if (message.type === "assistant") {
          end = Math.max(end, message.time.completed ?? message.time.created)
        } else if (message.type === "idle") {
          end = Math.max(end, message.time.created)
        }
      }
    }

    return {
      count,
      max,
      tokens,
      done,
      running,
      capped: capped && !done,
      failed,
      paused,
      elapsed: start === undefined ? "" : formatDuration(end - start),
    }
  })

  const errorColor = () => ctx.theme.text.feedback?.error?.base ?? ctx.theme.text.base
  const tokenColor = () => ctx.theme.text.feedback?.warning?.base ?? ctx.theme.text.base
  const color = (value: Status) => {
    const feedback = ctx.theme.text.feedback
    if (value.capped) return feedback?.error?.base ?? ctx.theme.text.base
    if (value.done) return feedback?.info?.base ?? ctx.theme.text.base
    if (value.running) return feedback?.success?.base ?? ctx.theme.text.base
    return feedback?.warning?.base ?? ctx.theme.text.muted
  }

  return (
    <Show when={status()} fallback={<box flexShrink={0} />}>
      {(value) => (
        <box flexDirection="row" flexShrink={0} gap={1}>
          <text fg={value().failed ? errorColor() : color(value())}>●</text>
          <text fg={value().failed ? errorColor() : ctx.theme.text.muted}>
            {value().failed ? "!" : value().done ? "✓" : `${value().count}/${value().max}`}
          </text>
          <Show when={value().elapsed}>
            <text fg={ctx.theme.text.muted}>-</text>
          </Show>
          <Show when={value().elapsed}>
            <text fg={ctx.theme.text.muted}>{value().elapsed}</text>
          </Show>
          <Show when={value().tokens > 0}>
            <text fg={ctx.theme.text.muted}>-</text>
          </Show>
          <Show when={value().tokens > 0}>
            <text fg={tokenColor()}>{formatTokens(value().tokens)} tok</text>
          </Show>
        </box>
      )}
    </Show>
  )
}

export default Plugin.define({
  id: "fmerizzi.endurance.tui",
  setup(ctx) {
    return ctx.ui.slot({
      // The TPS meter claims `after: "prompt.footer.status"`. Anchoring
      // before the next sibling puts us to its right without depending on
      // plugin load order.
      before: "prompt.footer.file",
      render: (input) => <StatusView sessionID={input.sessionID} />,
    })
  },
})
