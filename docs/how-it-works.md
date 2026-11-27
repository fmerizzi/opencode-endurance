# How it works

A deeper look at the internals of the `Endurance` plugin.

## Event flow

The plugin registers one session hook and a small event subscription:

```
experimental.idle ─────────────► continue the endurance agent before the session goes idle
session.execution.failed ──────► log, mark the run failed, no retry
session.execution.interrupted ─► log; inactivity marks failed, user abort pauses
session.deleted ───────────────► drop in-flight bookkeeping
```

There is no `chat.params` hook. The agent is read from the session itself when the idle hook
fires.

### Why the idle hook

OpenCode 2.3+ runs subagents in the background and can keep timed-out shell commands running.
A plugin that waits for `session.execution.succeeded` or `session.idle` and then calls
`session.prompt` can land at a boundary where the session is not ready: the prompt is queued,
stranded, or rejected. Because the old loop marked the assistant turn as handled before the
prompt, one such failure stopped the loop until the user sent another message.

The `experimental.idle` hook runs when the session has finished model work and has no pending
input, just before it goes idle. Input admitted there — such as `session.synthetic(...)` — runs
in the same execution instead of letting the session go idle. That is the only continuation
path now.

The native `/goal` plugin uses the same pattern and is a useful reference implementation.

### Background work

`event.background` lists work still running for the session or its descendants:

- **Subagent** — return and let the hook run again when the child reports. The parent must not
  race the child's result.
- **Shell** — do not block. A long-running shell (a dev server, a training job) is not a reason
  to stop the loop. The executor can poll it or continue other work.
- **Code Mode / image / video** — treated like shells: informational only.

## Gates

The pure `decideIdle()` function walks these gates, in order:

1. **Root session** — a session with a `parentID` is a subagent child; ignore it.
2. **Project gate** — only the plugin instance for the session's project acts. Global plugins
   run once per location, so without this gate two instances could continue the same session.
3. **`/goal` gate** — if `session.metadata["opencode.goal"].status === "active"`, the native
   goal loop owns the session; ignore it.
4. **Subagent gate** — if `event.background` contains a subagent, wait.
5. **Agent gate** — the effective agent is `session.agent`, falling back to the last
   assistant's agent. Anything other than `endurance` is ignored. Switching away stops the loop;
   switching back resumes it.
6. **Current task** — the last real user message (one that does not start with
   `Continue where you left off.`) identifies the run. A new real user task resets the round
   count, start time, and handled-turn marker.
7. **Terminal state** — for the same task, `done`, `capped`, and `failed` runs are not touched.
8. **No reply** — if the last assistant is older than the latest prompt, the turn produced no
   assistant message. Recover once, de-duplicated by the prompt id.
9. **Error gate** — an assistant with `error` or `finish === "error"` is never re-prompted.
10. **De-dup gate** — the same assistant turn is never continued twice. This absorbs duplicate
    hook calls and background wakes.
11. **Marker check** — if the reply's last non-empty line is `JOB COMPLETED`, mark the run done.
12. **Cap gate** — at `MAX` continuations, mark the run capped and stop.
13. **Empty reply** — no non-empty text, reasoning, or tool part → recovery prompt.
14. **Continue** — admit one synthetic continuation and increment the round only after admission
    succeeds.

`session.prompt` is never used for continuations, so the plugin does not create user turns or
race prompt admission.

## Per-session state

State lives in session metadata, not a process map:

```ts
{
  boot: string              // server process identifier, diagnostics only
  status: "running" | "done" | "capped" | "failed" | "paused"
  round: number             // continuations admitted this run
  max: number
  started: number           // epoch ms of the current run
  updated: number
  taskUserID?: string       // the real user message that started the run
  lastHandledID?: string    // assistant id, or prompt id for a no-reply recovery
  reason?: string
  error?: string
}
```

It is stored under the `fmerizzi.endurance` key; older runs using `opencode.continue` are still
read. Every write merges the current session metadata
first, so keys owned by other plugins (including `opencode.goal`) are preserved. Metadata is
the source of truth for the TUI and for the round count.

### New tasks

A new real user message resets `round` to 0, sets `started` to now, clears the handled id, and
sets the run status to `running`. A new task can start after a done, capped, or failed run.
Plugin continuations (`Continue where you left off.`) never count as new tasks.

### Restarts

If the server restarts while an execution is in flight, OpenCode resumes that execution and the
idle hook continues the loop. If the session was already idle at restart time, the hook does not
run for it. The plugin deliberately does not scan and auto-resume idle sessions; send one prompt
to start the next turn. This avoids silently spending another 25 turns after a restart.

## Marker semantics

`isDone()` splits the reply on newlines, trims each line, drops empties, and checks whether the
**last** remaining line exactly equals `MARKER`.

```
"…all tests pass.\nJOB COMPLETED"      → done
"…JOB COMPLETED, moving on to tests"   → NOT done
"JOB COMPLETED"                        → done
```

Requiring the marker as the final line means the model has to commit to it — a passing mention
mid-sentence can't end the run. The `endurance` agent's system prompt states the same rule up
front, so it applies from the first turn rather than only after a continuation nudge.

## TUI status

The TUI half lives in `plugin/tui.tsx` and is a separate `@opencode/plugin/tui` entrypoint. It
never talks to the server plugin directly; it derives everything from session data:

- **Agent gate** — `session.agent`, falling back to the assistant after the latest prompt.
  Anything other than `endurance` renders nothing.
- **Child gate** — sessions with a `parentID` render nothing.
- **Count** — `fmerizzi.endurance.round`; older runs fall back to `opencode.continue`, then to
  counting user and synthetic messages
  that start with `Continue where you left off.` for runs created before metadata existed.
- **Done** — run status `done`, with the text marker as a fallback.
- **Capped** — run status `capped` or `round >= max`.
- **Failed** — run status `failed`, a live `execution.failed` signal, a historical assistant
  error, or a failed idle outcome. `aborted` is excluded so a deliberate user abort stays quiet.
- **Paused** — run status `paused`; the timer freezes and the footer stays yellow.
- **Elapsed** — `started` from metadata, falling back to the last real user message's
  `time.created`; when the run is finished it freezes at the last assistant `time.completed` or
  idle `time.created`. The format is `MM:SS`, or `H:MM:SS` past an hour.
- **Tokens** — sums `assistant.tokens` for messages after the last real user prompt:
  `input + output + reasoning + cache.read + cache.write`, matching OpenCode's
  `TokenUsage.total()`. The total resets with a new task and is formatted compactly
  (`950`, `12.4k`, `1.2M`) in a muted orange. Child-session and auxiliary usage is excluded.
- **`/goal`** — when a native goal is active, the plugin's footer is hidden so there is only one
  status for the session.

The component subscribes to execution, idle, inbox, agent, status, usage, and
`metadata.updated` events and bumps a Solid signal so the footer refreshes after each
transition. It registers at
`before: "prompt.footer.file"` rather than `after: "prompt.footer.status"`. The TPS meter is an
`after: "prompt.footer.status"` claim, so anchoring before the next footer sibling puts the
Endurance status to its right without depending on plugin load order.

## Known failure visibility

OpenCode retries transient stream errors internally. Only terminal failures are reported to the
plugin. Those are logged, written to session metadata as `status: "failed"`, and surfaced in the
footer as `● !`; they are not retried. An admission failure (the synthetic continuation cannot
be admitted) is also recorded, so the footer shows `!` instead of stopping silently.

There is no stall watchdog. A request that hangs with no events at all is not interrupted, so a
slow model is never cut off.

## Extension ideas

- **Custom markers per agent** — make `MARKER` a plugin option read from `ctx.options`.
- **Per-agent scoping** — drive multiple agents, each with its own cap and marker.
- **Progress logging** — emit a short summary of the last turn per continuation.
- **Stall watchdog** — optionally interrupt a run that produces no activity for N minutes.
  Omitted by design so slow models are never cut off.
