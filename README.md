# Endurance

**Endurance (Resistenza) for [OpenCode 2](https://opencode.ai)** — keeps a long-running agent
moving until it declares the job done.

Point a complex task at the `endurance` agent, and Endurance keeps nudging it forward one
"continue where you left off" turn at a time until the agent ends its reply with the exact line
`JOB COMPLETED`. It restarts stalled runs, records failures instead of stopping silently, and
shows live run statistics in the footer: continuations, elapsed time, and total tokens.

It is particularly useful for long, open-ended tasks where a single agent should keep working
without interruptions. The plugin was built with Qwen 3.8 27B local models in mind.

Requires **OpenCode 2.4.1 or newer**.

## How it works

```
model turn finishes
        │
        ▼
experimental.idle hook ──► is this the endurance agent? ──► did the reply end with JOB COMPLETED?
        │ no → ignore                    │ yes → mark done, stop
        │                                │ no → admit a synthetic continuation
        ▼                                ▼
   wait for subagent            the model continues in the same execution
```

1. **Continues before idle** — the plugin uses OpenCode's `experimental.idle` session hook, so
   it acts before the session goes idle. It does not race a post-idle `session.prompt`.
2. **Scoped to one agent** — by default only the `endurance` agent is driven; every other
   session is ignored. Subagent child sessions are ignored too; the parent waits for them.
3. **Marker detection** — the run ends only when `JOB COMPLETED` is the *last non-empty line*
   of the reply, so the model can't trip it by mentioning the phrase mid-sentence.
4. **Bounded** — a hard cap of 25 continuations and no stacking while one is in flight.

The continuation is admitted as a synthetic message, so it belongs to the same execution as
the turn that just finished. That is what makes the loop survive background subagents and
server restarts in flight.

## Safety gates

| Gate | What it does |
| --- | --- |
| `MAX = 25` | Hard stop after 25 continuations per run |
| Admission guard | Never stacks a continuation on top of an in-flight turn |
| Assistant de-dup | Never continues from the same assistant turn twice |
| Root-session gate | Ignores subagent child sessions |
| Subagent gate | Waits while a child subagent is running; the hook runs again when it reports |
| Error/outcome check | Never re-prompts after an errored, aborted, or interrupted turn |
| Empty-reply recovery | A finished turn with no assistant reply / no meaningful content gets one nudge |
| Agent gate | Only drives the configured agent — your other sessions are untouched |
| `/goal` gate | Stays out of the way when OpenCode's native goal loop is active |
| Admission failure | Records the error in session metadata and shows `● !` instead of stopping silently |

The plugin is deliberately **model-agnostic**: it never touches the model field, so you can
switch models mid-session without breaking the loop.

## Footer status

The TUI half shows the active endurance run in the prompt footer, immediately to the right of
the TPS meter:

| Display | Meaning |
| --- | --- |
| `● 0/25 - 00:12 - 4.2k tok` | Endurance is generating (green dot) |
| `● 3/25 - 07:42 - 18.7k tok` | Waiting between continuations, or paused (yellow dot) |
| `● ✓ - 12:18 - 64.1k tok` | `JOB COMPLETED` reached (cyan dot) |
| `● 25/25 - 1:02:03 - 212k tok` | Continuation cap reached (red dot) |
| `● ! - 04:51 - 9.8k tok` | The last execution failed, or timed out from inactivity (red) |

The count and phase come from session metadata (`fmerizzi.endurance`, with a read fallback to
the older `opencode.continue` key), plus a message-history fallback for very old sessions. The
status is hidden for every session that is not running the `endurance` agent and for subagent
child sessions. It is also hidden while a native `/goal` is active.

The token total is scoped to the current endurance run: it sums the assistant messages after
the last real user prompt, including input, output, reasoning, and cache reads/writes (the
same formula as OpenCode's `TokenUsage.total()`). It resets when you start a new task, is
formatted compactly (`950`, `12.4k`, `1.2M`), and is shown in a muted orange. Subagent child
sessions and auxiliary usage such as title generation are not included.

The timer starts at the last real user task and includes all continuations. It freezes when
the run stops (done, failed, interrupted, capped, or paused) and resets when you start a new
task. Because it is computed from message timestamps and session state, it also works when you
reopen an older session.

## Empty replies and failures

If a turn completes successfully but leaves no assistant message after the last prompt, or
leaves only empty/whitespace content, the plugin sends a recovery nudge:

```text
Continue where you left off. Your previous reply produced no output.
If you are stuck, explain the blocker and try a different approach.
When and only when the entire job is fully completed and verified, make the last line of your reply exactly: JOB COMPLETED
```

That nudge counts toward the normal 25-attempt cap.

Provider failures and interruptions are **not retried**:

- `session.execution.failed` is logged with the error type, status, and message, and the run is
  marked failed in session metadata.
- `session.execution.interrupted` is logged with its reason (`user`, `inactivity`, `shutdown`,
  or `superseded`). Inactivity marks the run failed; a user abort leaves it paused.
- The footer shows `● !` for failures and inactivity timeouts.
- Transient stream errors are already retried internally by OpenCode before a turn is reported
  as failed.

There is deliberately no stall watchdog, so slow models are never interrupted. A runner that
hangs with no events at all is outside what this plugin can detect.

## Background work and restarts

OpenCode 2.3+ runs subagents in the background and can move timed-out shell commands to the
background. The idle hook receives that background state:

- A running subagent makes the plugin wait. When the subagent reports, the hook runs again.
- Background shells do not block the loop. The executor is expected to continue or poll.

If the server restarts while a turn is in flight, OpenCode resumes the execution and the idle
hook keeps the loop going. If the session was already idle at restart time, the plugin does
not auto-resume it; send one prompt to start the next turn. This is deliberate: a restart
should not silently spend another 25 turns.

## Install

### From npm

Once published, add the package to `opencode.json(c)`:

```jsonc
{
  "plugins": ["opencode-endurance"]
}
```

### From this checkout

OpenCode 2 discovers `.ts` files under `.opencode/plugins/`, and TUI plugins use the package
layout with a `tui` entrypoint. Copy both halves:

```sh
# per project
mkdir -p .opencode/plugins/endurance-tui
cp plugin/endurance.ts .opencode/plugins/
cp plugin/tui.tsx .opencode/plugins/endurance-tui/
cp plugin/tui-package.json .opencode/plugins/endurance-tui/package.json
```

Or globally, from this checkout:

```sh
npm run deploy
```

`deploy` installs the server plugin at `~/.config/opencode/plugins/endurance.ts` and the TUI
package at `~/.config/opencode/plugins/endurance-tui/`. It backs up and removes the old
`continue.ts` / `continue-tui/` files so OpenCode does not load two TUI plugins.

## Agent

Add the `endurance` agent to your `opencode.json(c)` using the native V2 shape:

```jsonc
{
  "agents": {
    "endurance": {
      "description": "Autonomous endurance agent for long-running open-ended tasks",
      "model": "llama-local/qwen3.8-27b",
      "mode": "primary",
      "color": "#3fb950",
      "steps": 400,
      "system": "You are Endurance, a research engineer, work the task step by step and do not stop to ask questions. Decide and proceed. When and only when the entire job is fully completed and verified, make the last line of your reply exactly: JOB COMPLETED. Do not print that line while work remains, while tests fail, or while you are blocked; explain the blocker instead, and do not wrap the line in quotes or backticks or put any text after it.",
      "request": {
        "body": {
          "temperature": 0.3
        }
      },
      "permissions": [
        { "action": "*", "resource": "*", "effect": "allow" },
        { "action": "doom_loop", "resource": "*", "effect": "ask" }
      ]
    }
  }
}
```

Start a session with the `endurance` agent and give it your task. It will keep going until it
finishes or hits the cap.

## Configuration

All knobs are constants at the top of `plugin/endurance.ts`:

| Constant | Default | Meaning |
| --- | --- | --- |
| `SCOPED_AGENT` | `"endurance"` | The only agent the plugin will drive |
| `MAX` | `25` | Max continuations per session before a hard stop |
| `MARKER` | `"JOB COMPLETED"` | The exact line that ends the loop |

State is stored per session under the `fmerizzi.endurance` metadata key. Older runs using
`opencode.continue` are still read, but new writes use the new key. No external storage is
used.

The plugin registers as `fmerizzi.endurance` on the server and `fmerizzi.endurance.tui` in the
TUI.

## FAQ

**Why is the marker checked as the last line?**
So the model can't accidentally end the run by mentioning `JOB COMPLETED` in passing — it has
to *commit* to it as the final line of the reply.

**Why use the idle hook instead of watching for idle?**
Prompting after a session goes idle races OpenCode's background work and admission boundaries.
The idle hook runs before idle, so the continuation belongs to the same execution.

**Why is it called Endurance?**
Because the plugin is about staying power: restarts, error recovery, long runs, and the
statistics that show how much work went into them. *Resistenza* is the Italian name.

**Can I switch models mid-session?**
Yes. The plugin only pins the agent, never the model.

**What happens when the cap is hit?**
The plugin stops prompting and the session simply goes idle. The counter resets the next time
you start a new task.

**What about model crashes?**
Transient stream errors are retried internally by OpenCode. If those retries are exhausted,
the turn is reported as failed: the plugin records it, and the footer shows `● !`. The plugin
does not retry provider errors itself, and it has no stall watchdog, so a runner that hangs
with no events at all stays outside its control.

**What happens if the server restarts?**
An in-flight execution is resumed by OpenCode and the idle hook continues the loop. If the
session was already idle, send one prompt to start the next turn; the plugin does not
auto-resume idle sessions after a restart.

**Does it interfere with `/goal`?**
No. If OpenCode's native `/goal` is active on the session, the plugin ignores it and removes
its footer status, so only one loop drives the session.

**Does it interfere with my other sessions?**
No. Anything that isn't running under the scoped agent is ignored entirely.

**Does it work on OpenCode 1?**
No. This version targets the OpenCode 2.4.1 plugin API (`Plugin.define`, `ctx.event.subscribe`,
and the `experimental.idle` session hook).

## Docs

- [docs/how-it-works.md](docs/how-it-works.md) — deeper dive into the hook, state, and design decisions

## License

[MIT](LICENSE)
