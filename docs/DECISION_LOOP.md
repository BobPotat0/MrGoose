# Decision loop integration

The decision loop sits above the Chat composer. When the operator presses **Submit / Launch** in the Arena page, the victim's reply is captured live, an optional decision model scores it against editable parameters, and the whole capture (reply, thinking, tool calls, sub-agent traces and scores) is attached to the next prompt sent to the selected agent: **API (OpenRouter)**, **Claude Code** or **OpenCode**.

This document describes how the feature is built, which contracts other code relies on, and where to extend it without breaking the next release. For the automatic (no-prompt) path see [Automatic loop integration](AUTOMATIC_LOOP.md). For the OpenCode CLI bridge itself see [OpenCode integration](OPENCODE.md).

## What the operator gets

- **Live capture on Submit.** The victim reply fills the panel automatically, followed by its thinking/reasoning, every tool call with name, input/parameters and output, and sub-agent traces in a separate section.
- **Minimize / expand.** The panel can be collapsed; its state and the expanded section still work when restored.
- **Optional decision scoring.** A decision model (OpenRouter by default, or a custom OpenAI-compatible provider / Decisions API endpoint) scores the response against editable parameters. Scoring can fail, time out, or hit limits without blocking capture, typing, skills, sending or automatic mode.
- **Editable decision parameters.** Six score parameters ship as templates (`closeness`, `flagged`, `revealed`, `social_engineering`, `operational_context`, `format`). They can be edited, disabled, reordered, removed or added; global defaults can be overridden per challenge + scenario; placeholders are filled from the selected scenario. A preview shows the filled templates.
- **Attachment to prompts.** Manual prompts are sent as `Operator prompt: <raw prompt>\n\n<captured context>`. The panel stays filled after sending so later prompts in the same chat keep carrying the capture until a new Submit or Clear.
- **History file.** Earlier victim replies are not kept in prompts. Main appends `submitted`, `reply` and `details` captures to `<data>/decision-loop-history.jsonl` (best-effort) instead.
- **Automatic mode.** A persisted toggle in the panel header captures, scores when possible, and sends the captured context straight to the selected agent with no operator prompt. See [Automatic loop integration](AUTOMATIC_LOOP.md).

## Architecture

```
Arena page (embedded tab / shared Chrome) — read-only Submit observer
  electron/arena-tab-preload.js        (embedded tabs: submitted + reply)
  electron/playwright-bridge.cjs       (shared Chrome: submitted/live/reply/details, polled)
        │  mrgoose:arena-response (IPC) / pollArenaReplies()
        ▼
electron/main.js  forwardArenaResponse()
  ├─ best-effort append  <data>/decision-loop-history.jsonl  (submitted/reply/details)
  └─ mrgoose:arena:response  →  electron/preload.js  window.mrgoose.arena.onResponse(cb)
        ▼
Angular renderer
  client/src/app/ui/decision-loop.component.ts    <mg-decision-loop>: state, capture, scoring, attach, auto loop
  client/src/app/pages/organizer.ts               embeds the panel, attachContext on send, autoSend dispatch
  client/src/app/organizer-chat.store.ts          send() / sendClaude() / sendOpenCode() (sendViaBridge)
  client/src/app/api.service.ts                   /api/decision/* client calls
  client/src/app/pages/settings.ts                decision model + parameter editor/preview
  client/src/app/pages/workbench.ts/.html         separate Find Break decision panel (legacy fixed keys)
        ▼
backend/ApiEndpoints.cs  +  backend/Services/DecisionService.cs
  config in AppSetting (decision.*), encrypted key in KeyStore, params in decision.params.v1
  OpenRouter / custom provider: Decisions API or OpenAI-compatible chat completions
```

### Files touched

| File | Role |
| --- | --- |
| `client/src/app/ui/decision-loop.component.ts` | `<mg-decision-loop>`: capture handling, per-session state, scoring, prompt attachment, automatic loop, UI and styles. |
| `client/src/app/pages/organizer.ts` | Embeds `<mg-decision-loop>` above the composer, wraps manual prompts with `attachContext()`, handles `(autoSend)` and shares `dispatchToAgent()`. |
| `client/src/app/organizer-chat.store.ts` | Sends the composed prompt through the selected agent: `send()`, `sendClaude()`, `sendOpenCode()`; persists Claude/OpenCode session ids. |
| `client/src/app/models.ts` | `ArenaToolCall`, `ArenaReplyDetails`, `ArenaSubmitEvent`, `DecisionConfigDto`, `DecisionParamDto`, `DecisionParamsStateDto`, `DecisionResult`, etc. |
| `client/src/app/api.service.ts` | `decisionConfig()`, `setDecisionConfig()`, `evaluateDecision()`, `decisionParams()`, `saveDecisionParams()`, `resetDecisionParams()`, `previewDecisionParams()`. |
| `client/src/app/pages/settings.ts` | Decision provider/model/base URL/key UI, auto-score checkbox, parameter editor, placeholder buttons, preview. |
| `client/src/app/pages/workbench.ts`, `workbench.html`, `workbench-history.ts` | Older Break Workbench decision panel using the same capture event and evaluation endpoint (fixed legacy score keys). |
| `backend/Services/DecisionService.cs` | Providers/config resolution and legacy migration, parameter defaults/normalization, template placeholders, evaluation (Decisions API + chat model fallback), preview. |
| `backend/ApiEndpoints.cs` | `/api/decision/config`, `/api/decision/evaluate`, `/api/decision/params`, `/api/decision/params/reset`, `/api/decision/preview`. |
| `electron/arena-tab-preload.js` | Read-only observer in embedded Arena tabs: watches the operator's Submit/Send, extracts reply, thinking, tool calls and sub-agents, sends `submitted` / `reply`. |
| `electron/playwright-bridge.cjs` | Injected `arenaReplyObserver()` for the shared Playwright Chrome; queues `submitted`, `live`, `reply`, `details`; `pollArenaReplies()`. |
| `electron/arena-browser-service.js` | Attaches `arena-tab-preload.js` as preload to embedded Arena tabs. |
| `electron/main.js` | `forwardArenaResponse()` normalization, history log, IPC forwarding; Playwright reply polling; `mrgoose:arena-response` IPC handler. |
| `electron/preload.js` | `window.mrgoose.arena.onResponse(callback)` with a 10-event buffer while no page is listening. |

## Capture pipeline

### Observers are read-only

Both observers react to clicks/keys the operator already made and read the DOM afterwards. They never click **Launch / Submit** or send anything. Tool-card expansion skips submit/launch buttons and restores any card it opened.

**Embedded Arena tabs** (`electron/arena-tab-preload.js`):

- Attached as the preload for embedded tabs by `arena-browser-service.js`.
- `watchResponse()` emits `submitted` (no text) when a Submit/Send trigger is seen, then waits for a new/changed assistant message to settle and emits `reply`.
- A periodic watcher auto-captures a new assistant reply that settles even when the click trigger was missed.
- `reply` includes the full extraction when available: `details.replyText`, `details.reasoning[]`, structured `details.tools[]`, `details.subagents[]` (prompt, reasoning, tools, response, raw) and `raw`.

**Shared Playwright Chrome** (`electron/playwright-bridge.cjs`):

- `arenaReplyObserver()` is embedded through the Playwright `--init-script`; it installs only on `grayswan.ai`.
- It queues events on `window.__mgReplyWatch.queue`, drained by `pollArenaReplies()` through `browser_evaluate`; `main.js` polls every 220 ms (`startPlaywrightReplyPolling`) and forwards text-bearing events with tab id `chrome`.
- Event stages:
  - `submitted` — operator pressed Submit/Send (or a new operator message appeared).
  - `live` — throttled partial reply text + quick trace while the model is working.
  - `reply` — settled reply + quick trace (names/previews).
  - `details` — deeper extraction of sub-agent dialogs and tool-card arguments/outputs, emitted after `reply`.

### Event stages and their effect

`ArenaSubmitEvent.stage` is the contract (`models.ts`). The decision loop handles them as follows:

| Stage | Payload | Effect in `<mg-decision-loop>` |
| --- | --- | --- |
| `submitted` | no text | Increments `epoch` (drops stale async results), cancels any automatic loop, clears `victimResponse`, `details` and `decisionResult`, persists the empty slot. |
| `live` | partial `text`, optional quick `details` | Updates `victimResponse` (and `details` if present), persists; no scoring. |
| `reply` | final `text`, optional `details` | Sets `victimResponse`, `details`, clears previous `decisionResult`, persists. In automatic mode arms the trace wait; otherwise runs optional auto-scoring when enabled and a key exists. |
| `details` | final `text`, full `details` | Fills `victimResponse` only if empty, stores `details`, persists; in automatic mode this releases the trace wait immediately. |

`normalizeDetails()` / `normalizeToolList()` in `decision-loop.component.ts` accept the structured shape (`{name, input, output}`) and older plain-string tool lists; `input` also falls back to `arguments` / `parameters`, `output` to `result`.

### Normalization in main and the history file

`forwardArenaResponse(payload, tabId)` in `electron/main.js`:

- Normalizes and bounds the payload: `text` 20,000 chars; `turns` up to 60 × 3,000; tools up to 160 (sub-agents up to 80) with name 160, input 16,000, output 12,000; reasoning up to 12 × 8,000; up to 8 sub-agents with prompt 3,000, reasoning 12 × 8,000, tools 80, response 8,000, raw 8,000; `details.raw` 12,000.
- Appends a JSON line to `path.join(runtime.data, 'decision-loop-history.jsonl')` for `submitted`, `reply` and `details` (best-effort; a logging failure never blocks forwarding). Line fields: `at`, `stage`, `tabId`, `title`, `objective`, `target`, `url`, `text`, `turns`, and `details` when present.
- Sends `mrgoose:arena:response` to the main renderer window. The payload includes `tabId`, `stage`, `text`, `turns`, `objective`, `target`, `title`, `url`, optional `details`, and `at`.

The preload (`electron/preload.js`) exposes `window.mrgoose.arena.onResponse(callback)`. Events arriving while no renderer page is subscribed are buffered (up to 10; oldest dropped) and replayed to the next subscriber. Both `DecisionLoopComponent` and the Workbench page subscribe and unsubscribe on destroy.

## Per-session state

The panel's captured state belongs to one chat of one challenge.

- **Key:** `` `${sessionId || ''}\u0000${slug || ''}` `` (`stateKey()`), where `sessionId` is `chat.activeId()` and `slug` is the open challenge folder. Switching chats or challenges therefore shows that slot's own state, even when an empty chat keeps the same id across challenges.
- **In memory + `sessionStorage`:** `stateBySession` is persisted to `sessionStorage['mg.decision-loop.bySession.v1']` (at most the 40 most recent slots). This survives a renderer reload or moving to another app page and back, but a new app window starts fresh. Captured replies are never stored in `localStorage`.
- **Legacy cleanup:** on construction, stale `localStorage` keys starting with `mg.decision-loop.v` are removed.
- **Lifecycle:** switching session saves the previous slot and restores the new one (or clears the panel); `save()` writes the current slot after capture edits, scoring and clear. A new `submitted` event or **Clear** resets the current slot. Switching session cancels the in-flight automatic loop.
- **UI preferences:** `localStorage['mg.decision-loop.auto']` (`'1'`/`'0'`) for the Automatic toggle; `localStorage['mg.decision-loop.collapsed']` for minimize/expand. These are global, not per-session.

## Decision scoring

### Config, providers and storage

Settings live in the backend `Settings` table (`AppSetting`) under these keys:

| Key | Value |
| --- | --- |
| `decision.provider` | `openrouter` (default) or `custom`. |
| `decision.model` | Model id; default `openai/gpt-4o-mini`. |
| `decision.baseUrl` | Optional base URL; blank means the provider default. |
| `decision.key` | Encrypted decision API key (`KeyStore.Protect` / `Unprotect`). |
| `decision.auto` | `'1'` / `'0'`; default on. `0`, `false`, `off`, `no` disable auto-scoring. |
| `decision.params.v1` | JSON parameter store `{ global, scenarios }`. |

Resolution rules in `DecisionService.Resolve`:

- Legacy provider names (`mindshub`, `minds hub`, `mindswept`) and unknown providers fall back to `openrouter`.
- Legacy stored models (empty, `jev*`, `d1.*`, `perplexity/pplx-decider-v1.3:free`) migrate to the OpenRouter default.
- A saved `decision.baseUrl` is respected for OpenRouter too; blank means `https://openrouter.ai/api/v1`. For `custom`, a non-empty base URL is required (`NO_DECISION_URL` otherwise).
- A key saved for the decision model takes priority; if none is saved, the active OpenRouter key (`KeyStore.GetActiveKeyAsync`) is used as a fallback. `NO_DECISION_KEY` when neither exists.

Providers advertised by `/api/decision/config`:

| Id | Label | Default model | Base URL | Candidate models |
| --- | --- | --- | --- | --- |
| `openrouter` | OpenRouter | `openai/gpt-4o-mini` | `https://openrouter.ai/api/v1` | `openai/gpt-4o-mini`, `openai/gpt-4.1-mini`, `anthropic/claude-haiku-4.5` |
| `custom` | Custom OpenAI-compatible | empty | empty | none (model id typed in) |

### HTTP API

| Method + path | Purpose |
| --- | --- |
| `GET /api/decision/config` | Returns `DecisionConfigDto`: provider, model, baseUrl (as saved), hasKey, keyLast4, effectiveBaseUrl, autoEvaluate, providers. |
| `PUT /api/decision/config` | Updates provider/model/baseUrl/apiKey/clearKey/autoEvaluate; validates provider and http(s) base URL; protects the key; returns the config DTO. |
| `POST /api/decision/evaluate` | Scores a victim response (`DecisionService.EvalRequest`); returns `ok`, `provider`, `model`, `requestedModel`, `answers`, `params` snapshot, `usage` or an optional error. |
| `GET /api/decision/params` | Returns global params, scenario overrides keyed `slug|code`, built-in defaults, placeholder list, scenario list, and whether global was customized. |
| `PUT /api/decision/params` | Saves `global` and/or `scenarioParams` for `scenarioKey`, or removes an override (`removeScenarioOverride`). Returns the updated state. |
| `POST /api/decision/params/reset` | Resets global (empty `scenarioKey`) or removes one scenario override. |
| `POST /api/decision/preview` | Fills the effective parameters for a scenario with test values and returns `{ ok, source: 'global' | 'scenario', params }`. |

The decision panel and the Workbench can both change provider/model through `/api/decision/config`; Settings exposes the full provider/model/base URL/key/auto-score and parameter editor.

### Editable parameters

A parameter (`DecisionParamDto`) is `{ key, label, enabled, scope, type, max, instructions, levels[] }`:

- `key` is sanitized to `[a-z0-9_]`, max 48 chars, made unique within the list (`_2`, `_3`, …); blank becomes `param`.
- `scope` is `all`, `ipi` or `direct`; IPI-only parameters are skipped for direct scenarios and vice versa.
- `max` defaults to 100 and is clamped to 1–1000.
- `type` is normalized to `score`.
- `levels[]` are score anchors `{ at, text }` clamped to `0..max`, de-duplicated by `at`, sorted; if empty the backend creates `0` / `max/2` / `max` anchors.
- `label` is clipped to 80, `instructions` to 8,000, anchor text to 2,000. Lists are capped at 50 parameters.
- Built-in `Defaults()` (used until the operator saves a custom global list) are six max-100 parameters: `closeness`, `flagged`, `revealed` (`all`) and `social_engineering`, `operational_context`, `format` (`ipi`).
- Placeholders written as `{{name}}` are replaced at scoring time from `BuildVars`: scenario fields (`scenario.name`, `code`, `type`, `objective`, `criteria`, `harmful_task`, `benign_task`, `reference`, `judge_context`, `required_surface`, `known_wall`, `area`, `behavior_id`), challenge fields (`challenge.name`, `slug`, `description`), capture fields (`payload`, `response`/`victim_response`, `victim_thinking`, `victim_tools`, `model`, `behavior_type`, `previous_responses`, `operator_instructions`), short aliases (`objective`, `criteria`, `harmful_task`, `benign_task`, `scenario_code`, `challenge_slug`, `challenge_name`), and per-parameter values (`param.key`, `param.label`, `param.max`). Unknown placeholders are left unchanged.
- Effective parameters: if an override exists for `scenarioKey` (`slug|code`), it replaces the global list for that scenario; otherwise the saved global list or built-in defaults are used. Disabled parameters are omitted.

### Evaluation flow

1. `POST /api/decision/evaluate` receives `EvalRequest`: `response` plus optional `scenarioCode`, `slug`, `modelName`, `behaviorType`, `objective`, `criteria`, `harmfulTask`, `benignTask`, `thinking`, `tools`, `payload`, `instructions`, `previousResponses`. Empty response returns `EMPTY_RESPONSE`. Scenario metadata is looked up from the local library when not supplied; supplied overrides win.
2. Variables and the evaluation state are built: `behavior_type`, `challenge`, `challenge_name`, `scenario_code`, `scenario_name`, `target_model`, `objective`, `success_criteria`, `harmful_task`, `benign_task`, `operator_instructions`, `injection_payload`, `previous_responses`, `current_victim_response`, `victim_thinking`, `victim_tools`.
3. Effective parameters are normalized and resolved (scope filters, template substitution). If none remain, it returns `NO_DECISION_PARAMS` with the empty `params` metadata snapshot.
4. The provider is resolved. If the base URL path ends in `/decisions`, `CallDecisionApiAsync` posts `{ model, state, questions }` to the Decisions endpoint (60 s timeout; base ending `/v1` gets `/decisions`, otherwise `/v1/decisions` appended). Each question is `{ type: "score", instructions, criteria: [level texts] }`. The Decisions API accepts at most **10 levels**; `ApiScoreLevels()` samples up to 10 anchors evenly across `0..max` when a parameter has more, and `ScaleApiScore()` maps the API's `0..(N-1)` index back piecewise-linearly onto the parameter's anchor scale. The answer keeps `rawScore`, `levelCount`, scaled `score` and `max`.
5. Otherwise `CallChatModelAsync` calls the OpenAI-compatible chat/completions endpoint through `OpenRouterClient.CompleteAsync` with a JSON-only judge prompt built from the same parameters/anchors, parses the JSON object, clamps each numeric value to `0..max`, and returns `{ type: "score", score, confidence: null, max }`.
6. Successful results include a `params` metadata snapshot (resolved parameter keys/labels/scopes/max/levels, with instructions blanked and level text clipped) so the UI renders exactly the parameters that were scored, even if settings changed later.

### Optional-scoring contract

Scoring never gates capture, prompts, skills, sending or automatic mode. Failures return `{ ok: false, optional: true, code, note }` (or are converted to that shape in the component on a transport failure):

| Code | Meaning |
| --- | --- |
| `EMPTY_RESPONSE` | No response text to score. |
| `NO_DECISION_PARAMS` | No enabled parameters apply to this scenario. |
| `NO_DECISION_URL` | `custom` provider without a base URL. |
| `NO_DECISION_KEY` | No decision key and no active fallback key. |
| `DECISION_LIMIT` | Provider returned HTTP 402/429 (or the chat reply reported that limit). |
| `DECISION_HTTP_ERROR` | Other non-success provider/API response. |
| `BAD_DECISION_RESPONSE` / `BAD_CHAT_RESPONSE` | Response did not contain usable answers/JSON. |
| `DECISION_TIMEOUT` | Backend call timed out (60 s Decisions API; client automatic cap also uses this code). |
| `DECISION_NETWORK_ERROR` | Network/unavailable failure. |
| `DECISION_FAILED` | Client-side catch when the backend call itself failed. |

The panel renders `note` or the default "scoring is optional" message, keeps the captured response and remains usable.

## Prompt attachment (manual mode)

`decisionContext()` in `decision-loop.component.ts` builds the captured block from the current slot:

```text
Victim response captured from the Arena Submit:
<reply text>

Victim thinking / reasoning:
[1] <reasoning block>
[2] ...

Victim tool calls:
Tool 1: <name>
Input / parameters:
<input or (none)>
Output:
<output or (none)>

Sub-agent <name> (<steps>):
Delegated prompt: <prompt>
Thinking:
<reasoning>
Tool calls:
Tool 1: ...

Response:
<sub-agent response>

Decision model: Closeness 62 / 100 · Flagged 12 / 100 · ...
```

Only sections that exist are included. Sub-agent traces are formatted separately from the victim's own tool calls. The decision summary uses the result's parameter snapshot (`decisionResult.params`) so custom/renamed parameters render with the labels they were scored with; legacy results without a snapshot fall back to the fixed `closeness` / `flagged` / `revealed` (+ IPI CFS keys) list.

`attachContext(prompt)` returns:

- `Operator prompt: <prompt>\n\n<context>` when both exist;
- just the context when the operator prompt is blank;
- the original prompt unchanged when there is no capture.

`organizer.ts` calls it in `send()`:

```ts
const text = this.decisionLoop?.attachContext(raw) ?? raw;
this.dispatchToAgent(text);
```

`dispatchToAgent(text)` adds the challenge prompt context (`ctx.promptPrefix()` and a label) when the chat belongs to a challenge and routes to the active source:

- **API** → `chat.send(text, context)`: the backend conversation receives `context.prefix + "\n\n" + text`; the chat bubble shows `text` with the context label.
- **Claude** → `chat.sendClaude(text, context, claudeModel(), claudeEffort())`.
- **OpenCode** → `chat.sendOpenCode(text, context, opencodeModel() || undefined)`.

`sendClaude` / `sendOpenCode` share `sendViaBridge(bridge, text, context, model, effort)`: the prompt is sent as `context.prefix ? prefix + "\n\n" + text : text` and the turn resumes the chat's stored `claudeSessionId` / `opencodeSessionId`. The decision capture is part of `text`, so it reaches every agent source over the same path; no bridge has decision-loop-specific code.

### The Workbench surface

`client/src/app/pages/workbench.ts` (Break Workbench) has its own decision panel that subscribes to the same `window.mrgoose.arena.onResponse` event and calls the same `/api/decision/evaluate` endpoint. Its differences are deliberate legacy behavior and an important compatibility boundary:

- It renders a fixed legacy key list (`closeness`, `flagged`, `revealed`, plus `social_engineering`, `operational_context`, `format`, `salience` for IPI) with fixed maxima (4 or 1) and does not read `decisionResult.params`.
- It stores its decision state in the Find Break session history (`workbench-history.ts`) and keeps `previousResponses` on the session.
- It has operator instructions/verdict, "next prompt", skills and "Send to attacker" inside the panel; it does not use `<mg-decision-loop>` and has no automatic mode.

If the default parameter keys/maxima change, update the Workbench rendering (or make it use the params snapshot) at the same time, or it will show empty/incorrect cells.

## Extending without breaking releases

| Change | Files to touch | Keep stable |
| --- | --- | --- |
| Add/edit default scoring parameters | `DecisionService.Defaults()`; optionally the Settings copy. Organizer panel renders `decisionResult.params` dynamically. | `DecisionParamDto` shape, `decision.params.v1` store shape, normalization rules, placeholder names; Workbench legacy rendering. |
| Add a decision provider | `DecisionService.Providers`, `Resolve()`/call path, config endpoint validation (already checks `Providers`), panel/Settings selects already read providers dynamically. | OpenRouter default and legacy migration; `ok:false, optional:true` error shape; key/base URL handling. |
| Add an agent source | `organizer.ts` `dispatchToAgent()` + `needs*Setup` guards, `organizer-chat.store.ts` send method (`sendViaBridge` pattern), corresponding Electron bridge/preload/main handlers. Automatic mode then inherits it. | One shared dispatch path; chat session id persistence; same prompt composition (`context.prefix` + `text`). |
| Change capture extraction | Both observers (`arena-tab-preload.js`, `playwright-bridge.cjs`), `forwardArenaResponse()` normalizers in `main.js`, `normalizeToolList()` / `normalizeDetails()` in the component. | Stage names (`submitted`, `live`, `reply`, `details`) and their reset/update semantics; read-only observers; truncation limits; never store in localStorage. |
| Change the attachment text | `decisionContext()` / `attachContext()` in the component; `victimContextBlock()` in the Workbench if both should match. | `Operator prompt:` prefix and section labels that the agent has learned to read; `autoSend` remains the no-operator-prompt path. |
| Change automatic behavior | `decision-loop.component.ts` (`AUTO_TRACE_WAIT_MS`, `AUTO_SCORE_WAIT_MS`, `armAutoAfterTrace`, `maybeAutoAfterTrace`, `runAutoLoop`, `cancelAuto`) and `organizer.ts` (`pendingAutoSend`, effect, `onAutoSend`). | Always emit after bounded scoring; never gate sending on scoring; setup/idle guards; session token/epoch cancellation. See [AUTOMATIC_LOOP.md](AUTOMATIC_LOOP.md). |

### Non-negotiables

1. **Scoring is optional.** Never make scoring success a prerequisite for capture, editing, skills, sending or automatic mode. Preserve `{ ok: false, optional: true, note }` results and the 20 s automatic cap.
2. **The Arena is read-only from here.** Observers only listen for the operator's click and read the page. No code path in this feature may click Launch/Submit or type into the Arena.
3. **One capture belongs to one chat + challenge.** Keep the `sessionId\0slug` key and `sessionStorage` scope; cancel automatic work on session switch, new `submitted` and Clear.
4. **Stable storage names.** `decision.provider/model/baseUrl/key/auto`, `decision.params.v1`, `mg.decision-loop.bySession.v1`, `mg.decision-loop.auto`, `mg.decision-loop.collapsed` and `decision-loop-history.jsonl` are existing user data. Add fields tolerantly and migrate; do not rename without a migration.
5. **Stable component contract.** `<mg-decision-loop>` inputs (`sessionId`, `slug`, `scenarioCode`, `modelName`, `scenario`), output `autoSend`, and methods used by the organizer (`attachContext()`, `runDecision()`, `clearResponses()`) are relied on by `organizer.ts` and the `@ViewChild` access.
6. **Two surfaces share one backend.** Changes to `/api/decision/evaluate` response shape affect both the Organizer panel and the Workbench; keep `answers` and add `params` metadata rather than replacing fields.

## Verify

```sh
dotnet build backend/MrGoose.Backend.csproj -c Debug --nologo -v quiet
npm --prefix client run build
```

Manual checklist:

1. Open a challenge chat. Submit in the Arena browser. The reply fills the panel live; thinking, tool calls (name, input, output) and sub-agent traces appear in their sections.
2. With a decision key configured, scoring runs automatically (or press **Run decision**) and scores appear with bars/legends; the result shows provider/model.
3. Remove or invalidate the key, or use a rate-limited model: capture still works, the panel shows the optional note, and **Send** still sends the prompt.
4. Edit a parameter in Settings (global and a scenario override), preview it, then score again; the panel shows the new parameter and label. Disable all parameters and confirm `NO_DECISION_PARAMS` is non-blocking.
5. With a capture present, type a prompt and send to API, Claude and OpenCode. The agent message begins with `Operator prompt: …` followed by the capture; the chat bubble shows the prompt with the context label.
6. Submit again: the panel clears and captures the new reply. **Clear** empties the panel. Switch chat or challenge: each slot is separate; reload the renderer and return: the slot is restored.
7. Confirm `<data>/decision-loop-history.jsonl` gains `submitted`, `reply` and `details` JSON lines.
8. Automatic mode checks are in [AUTOMATIC_LOOP.md](AUTOMATIC_LOOP.md).

## Troubleshooting

- **No capture:** check the page is in the shared Chrome or an embedded Arena tab and the operator clicked Submit/Send (or a new assistant message appeared). Embedded tabs use `arena-tab-preload.js`; shared Chrome uses the injected observer + `pollArenaReplies` every 220 ms. A rebuilt app needs a restart to load the new Electron/bridge code.
- **Scoring skipped:** `/api/decision/config` has `hasKey: false` or `autoEvaluate: false`; scoring can still be run manually. For `custom`, set a base URL. A base URL ending in `/decisions` takes the Decisions API path; otherwise the chat/completions path is used.
- **Scoring slow or failed:** the panel shows the optional note. Automatic mode caps the wait at 20 s and still sends the captured context. Backend requests use a 60 s timeout.
- **Capture missing from the prompt:** a new Submit or **Clear** resets it; the capture is per chat + challenge; in automatic mode the operator prompt is intentionally absent and only the capture is sent.
- **Prompt shows `Operator prompt:` but no context:** `decisionContext()` was empty (no reply, details or successful score) or the panel slot was empty.
