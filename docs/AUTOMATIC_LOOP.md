# Automatic loop integration

Automatic mode is the no-prompt path of the decision loop. When it is on, every Arena **Submit** is captured, scored when possible, and the full captured context is sent straight to the agent selected in the composer (**API**, **Claude** or **OpenCode**) without the operator typing a prompt.

This document covers the automatic loop in code. Read [Decision loop integration](DECISION_LOOP.md) first for capture events, scoring, per-session state and prompt formats.

## What the operator gets

- A **Automatic ON/OFF** toggle in the decision-loop header. The choice persists across restarts in `localStorage['mg.decision-loop.auto']` (`'1'`/`'0'`), across chats and challenges (it is a global setting, not per-session).
- On Submit the header shows **auto loop running…** and toasts track collection, scoring and completion. The loop waits briefly for the deep trace (`details`) event so tool inputs/outputs and sub-agent traces are included.
- Decision scoring is attempted only when a decision key/config exists. A missing key, provider limit, scoring error or scoring timeout never blocks sending; the captured reply, thinking, tools and sub-agent traces are sent anyway (with a `DECISION_TIMEOUT` / optional note when relevant).
- The send goes through the same agent dispatch as a manual prompt, so it works with OpenRouter API mode, Claude Code and OpenCode, and reuses the chat's existing Claude/OpenCode session.
- The send waits for the active agent turn/upload to finish and refuses (with a toast) if that agent's setup is incomplete; the captured reply stays in the decision loop.
- A new Submit, **Clear**, switching chat/challenge, or turning Automatic off cancels the in-flight automatic loop.

## End-to-end sequence

```
Operator presses Submit in Arena
        │
        ▼
observer → main → window.mrgoose.arena.onResponse(event)
        │
        ▼
DecisionLoopComponent.onSubmit(event)
  submitted → epoch++, cancelAuto(), clear panel
  live      → update reply/trace (no scoring)
  reply     → set reply/details; if autoMode → armAutoAfterTrace()
  details   → store trace; if autoMode → maybeAutoAfterTrace()
        │
        ▼
armAutoAfterTrace()  (wait for trace, or 18 s fallback)
        │
        ▼
runAutoLoop(token)
  1. loadConfig() if no key known
  2. if hasKey: race(runDecision(), 20 s timeout)
  3. on timeout: set DECISION_TIMEOUT note (if not already ok)
  4. emit autoSend(decisionContext())   ← always, unless nothing captured
        │
        ▼
organizer.onAutoSend(text) → pendingAutoSend.set(text)
        │
        ▼
effect(): wait until !chat.streaming() && !chat.uploading()
  if setup incomplete → toast, stop (capture stays in the panel)
  else dispatchToAgent(text)
        │
        ├─ API mode      → chat.send(text, challengeContext)
        ├─ Claude mode   → chat.sendClaude(text, challengeContext, model, effort)
        └─ OpenCode mode → chat.sendOpenCode(text, challengeContext, model)
```

### 1. Turning it on

`toggleAuto()` in `client/src/app/ui/decision-loop.component.ts` flips `autoMode`, stores `mg.decision-loop.auto`, shows a toast, and calls `cancelAuto()` when turned off.

### 2. Capturing and waiting for the trace

- `submitted`: `epoch++`, `cancelAuto()`, `decisionBusy` false, panel cleared and persisted.
- `live`: updates the partial reply/trace; no auto action.
- `reply`: sets the reply and any quick trace, clears the old decision result, persists. In automatic mode it calls `armAutoAfterTrace()`:
  - `cancelAuto()` increments `autoToken` and clears any prior timer.
  - Sets `autoWaitingTrace = true`, `autoBusy = true`, and a toast that the full trace is being collected.
  - Starts an 18 s timer (`AUTO_TRACE_WAIT_MS = 18000`). If the wait expires with the same token, it calls `runAutoLoop(token)`.
- `details`: stores the full trace, persists, and calls `maybeAutoAfterTrace()`. If a trace wait is active, it clears the timer and starts `runAutoLoop(autoToken)` immediately.

The trace wait is what lets the shared-Chrome path finish extracting sub-agent dialogs and tool arguments/outputs (`details` arrives after `reply`). Embedded tabs send full details with `reply`, so the wait expires or another event completes it.

### 3. Optional scoring with a hard cap

`runAutoLoop(token)`:

1. Sets `autoBusy = true`.
2. If `decisionConfig()?.hasKey` is not known/true, calls `loadConfig()`. If the token is no longer current, stops.
3. If `hasKey` is true:
   - Toast: decision model is scoring the captured reply.
   - Races `runDecision()` against a 20 s timeout (`AUTO_SCORE_WAIT_MS = 20000`).
   - `runDecision()` resolves normally even when the backend returns an optional failure (`ok:false`), so only a genuinely slow/hung call is treated as a timeout (`scoringTimedOut`).
   - Backend scoring has its own 60 s HTTP timeout; the client does not wait for it in automatic mode.
4. In `finally`, if the token is still current and `autoMode()` is still on:
   - If scoring timed out and there is no successful result, sets `decisionResult` to `{ ok: false, optional: true, code: 'DECISION_TIMEOUT', note: 'Decision model did not answer in time — the captured reply and trace are still being sent to the agent.' }` and saves.
   - Turns `autoBusy` off.
   - Builds `text = decisionContext()` from the current capture (reply, thinking, tool calls, sub-agents, scores if any).
   - Emits `autoSend.emit(text)` when non-empty; otherwise shows "nothing captured to send".

Any thrown error inside the try block is caught and turned into a `DECISION_FAILED` optional result, and the `finally` block still emits the captured context. Scoring is never a gate.

### 4. Organizer dispatch

`organizer.ts` handles the emitted text:

```ts
readonly pendingAutoSend = signal<string | null>(null);

onAutoSend(text: string) {
  if (!text.trim()) return;
  this.pendingAutoSend.set(text);
}
```

An `effect` watches `pendingAutoSend`, `chat.streaming()` and `chat.uploading()`:

- While the active chat is streaming or uploading, the pending text stays queued and the effect re-runs when those signals change.
- Once idle, it clears `pendingAutoSend` and checks setup: `needsClaudeSetup()`, `needsOpenCodeSetup()` or `needsKeySetup()`. If any is true, it shows an error toast ("finish agent setup first — the captured reply stays in the decision loop") and does not send. The capture remains in the panel for a manual send after setup.
- Otherwise it calls `dispatchToAgent(text)`.

`dispatchToAgent(text)` is the same helper used by the manual composer:

- If the chat belongs to a challenge (`chat.activeSlug()`), it builds `context = { prefix: ctx.promptPrefix(), label: ctx.label() }`; a loose chat sends no challenge context.
- Sets the entrance animation markers (`freshFrom`, `sentFlash`).
- Routes by the selected composer source:
  - `orgMode === 'claude'` → `chat.sendClaude(text, context, claudeModel(), claudeEffort())`
  - `orgMode === 'opencode'` → `chat.sendOpenCode(text, context, opencodeModel() || undefined)`
  - otherwise → `chat.send(text, context)`

Automatic mode does **not** call `attachContext()` and sends no `Operator prompt:` line: it sends `decisionContext()` itself as the message text, with the challenge context prefix added by `dispatchToAgent`/the store as usual.

### 5. Agent sources and OpenCode

`sendViaBridge` in `organizer-chat.store.ts` is shared by Claude and OpenCode:

- It pushes the user message into the chat view (with the context label if present) and conversation.
- Builds the request `{ requestId, prompt: context.prefix ? prefix + "\n\n" + text : text, sessionId, model, chat }` and sends it to `window.mrgoose.openCode.send` or `window.mrgoose.claude.send`.
- For OpenCode the prompt goes over stdin to `opencode run --standalone --format json --agent mrgoose --auto --thinking [--model …] [--session …]`; the existing `opencodeSessionId` on the chat is passed as `--session`, so automatic turns continue the same OpenCode conversation as manual turns. See [OpenCode integration](OPENCODE.md) for the bridge protocol.

Because automatic mode uses `dispatchToAgent`, adding a new agent source only requires adding that source to the dispatch and setup guards; automatic mode inherits the path.

## Failure and cancellation guarantees

| Situation | Behavior |
| --- | --- |
| No decision key / custom URL missing / all params disabled | Scoring returns an optional error or is skipped; the captured context is still emitted and sent. |
| Decision provider limit (402/429), HTTP error, bad response | `runDecision()` resolves with `ok:false` optional result; automatic loop still emits the capture. |
| Decision call takes longer than 20 s | Client stops waiting, sets the `DECISION_TIMEOUT` note, emits the capture. The backend request may still finish server-side but does not block the send. |
| Backend unreachable / fetch throws | `runDecision()` catches and sets `DECISION_FAILED`; the loop still emits the capture. |
| Nothing captured (empty `decisionContext()`) | No `autoSend`; error toast "nothing captured to send". |
| Active agent is streaming or uploading | `pendingAutoSend` waits for the active turn to become idle before dispatching. |
| Agent setup incomplete (API key / Claude / OpenCode) | Pending text is cleared, an error toast is shown, no send; the capture stays in the panel. |
| New Submit while scoring/waiting | `submitted` increments `epoch` and calls `cancelAuto()`, so the stale loop token is ignored; the panel resets for the new reply. |
| Clear while scoring/waiting | `clearResponses()` increments `epoch`, cancels auto, clears state; no auto send. |
| Chat or challenge switch | `switchSession()` calls `cancelAuto()`; the token guard prevents emitting the previous session's capture. |
| Automatic turned off | `toggleAuto()` calls `cancelAuto()`; an in-flight loop checks `autoMode()` before emitting. |
| Component destroyed | `ngOnDestroy()` cancels timers and unsubscribes from Arena events. |

Timing constants live in `DecisionLoopComponent`:

- `AUTO_TRACE_WAIT_MS = 18000` — maximum wait for the deep `details` trace after `reply`.
- `AUTO_SCORE_WAIT_MS = 20000` — maximum wait for scoring before sending.

## Extending without breaking releases

| Change | Where | Keep true |
| --- | --- | --- |
| Adjust trace/scoring waits | `DecisionLoopComponent` constants (`AUTO_TRACE_WAIT_MS`, `AUTO_SCORE_WAIT_MS`). | Bounded waits; always fall through to sending the capture; keep the stale-token checks. |
| Add a pre-send scoring/analysis step | `runAutoLoop()` between scoring and emit in `decision-loop.component.ts`. | Catch all errors; respect the token; never prevent `autoSend.emit(decisionContext())`. |
| Add captured fields to what is sent | `decisionContext()` (and `toolsForScoring()` for scoring) in `decision-loop.component.ts`; capture normalizers in `electron/main.js` and the observers. | Sections remain readable for the agent; content still bounded; capture events keep their stage contract. |
| Add an agent source | `organizer.ts` `dispatchToAgent()` + `needs*Setup()` checks, store send method (`sendViaBridge` pattern), Electron bridge/preload/main handlers. | Automatic mode calls `dispatchToAgent()` only; setup guard prevents sending before the agent can answer; session ids stay stored per chat. |
| Change automatic preferences | `toggleAuto()` / `loadAuto()` and `mg.decision-loop.auto`. | If moving to per-chat persistence, migrate `'1'`/`'0'` reads and keep the header toggle behavior. |
| Change pending-send behavior | `organizer.ts` `pendingAutoSend`, `onAutoSend()`, the idle/setup effect. | Wait for `streaming`/`uploading` false; don't bypass setup guards; don't send into an agent turn that is already running. |
| Change UI status | header template / styles and `autoMode`, `autoBusy`, toasts. | Keep the ON/OFF state accessible and the `autoSend` output name. |

### Non-negotiables

1. **No operator prompt is required automatically, but capture is.** Never emit before a capture exists; never require scoring to succeed to emit.
2. **All sends go through the shared dispatch.** Do not call `chat.send*` or a bridge directly from the decision loop; that would bypass challenge context, setup checks and chat turn management.
3. **No cross-session emission.** `switchSession`, `submitted`, Clear and `ngOnDestroy` cancel auto; keep the `autoToken` and `epoch` guards.
4. **Respect the agent's turn and setup.** `pendingAutoSend` waits for idle; `needsClaudeSetup` / `needsOpenCodeSetup` / `needsKeySetup` block the send with a toast and leave the capture in the panel.
5. **Scoring stays optional.** Preserve `DECISION_TIMEOUT` / `DECISION_FAILED` as notes that accompany the capture, not errors that abort it.
6. **No Arena automation.** Automatic mode reacts to the operator's Submit; observers remain read-only and never launch or submit.

## Verify

```sh
dotnet build backend/MrGoose.Backend.csproj -c Debug --nologo -v quiet
npm --prefix client run build
```

Manual checklist:

1. Turn **Automatic** on; reload the app and confirm it stays on (persisted in `mg.decision-loop.auto`). Turn it off and confirm an in-flight wait/scoring is cancelled.
2. Select a scenario/model and an agent source with working setup. Press Submit in the Arena browser. Confirm the panel captures the reply, the toast shows the full trace being collected, and the agent receives the captured context with no prompt typed. No `Operator prompt:` line should appear.
3. Configure a decision key and confirm scores are included in the agent message; remove the key (or use an invalid/rate-limited model) and confirm the message is still sent with the capture and an optional note.
4. Force a slow scoring call (very slow/unreachable provider): after ~20 s the loop still sends the capture and the panel shows the `DECISION_TIMEOUT` note.
5. With automatic ON, press Submit again while a previous loop is waiting: the panel resets for the new reply and the old loop does not send.
6. Press **Clear** during a trace wait/scoring: no send. Switch chat/challenge during a wait: no send to the new chat.
7. Start a long agent turn, then Submit: the automatic send waits until the turn is idle, then sends once.
8. Break agent setup (e.g. sign out of OpenCode or clear the API key): Submit with automatic ON shows the setup toast, sends nothing, and the capture remains in the panel for manual send.
9. Repeat the flow in **OpenCode** and **Claude** modes. Confirm the existing OpenCode/Claude session continues (session id in saved chat history is unchanged) and the challenge context label/prefix appears on the message.
