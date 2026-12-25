# OpenCode integration

Mr Goose can answer the organiser chat through the operator's own **OpenCode CLI** and login. It sits next to the in-app OpenRouter agent, Claude Code and external MCP clients: pick **OpenCode** in the chat source switcher (or on the welcome screen), choose a model, and chat.

This document describes how the integration works in code so it can be rebuilt, audited or debugged if anything is lost.

## What the operator gets

- An **OpenCode** tab in the organiser chat (`API | Claude | OpenCode | MCP`) and an OpenCode option on the welcome screen.
- A setup card that checks for the OpenCode CLI and a signed-in provider. It can run the official installer or `opencode auth login` in a visible terminal, and accepts a manually located `opencode` binary.
- A searchable **model picker** in the composer. It lists what `opencode models --standalone` reports, uses the refreshed models.dev catalog for names/free/reasoning metadata, and puts free models first (OpenCode's own free models, then other free models, then the rest). The selection is remembered; empty means OpenCode's default model.
- **Same OpenCode session** across messages in one Mr Goose chat. The chat stores the OpenCode session id (`opencodeSessionId`) and passes it back as `--session` on every later turn. **New chat** clears it, so only starting a new chat starts a new OpenCode session.
- Streamed chat events: assistant text, expandable thinking blocks, tool activity lines (Mr Goose MCP tools and OpenCode's own tools), a final message, and a Stop button that kills the running turn.
- No API key is stored by Mr Goose for this mode. It uses the operator's existing OpenCode login. Mr Goose never edits the operator's global OpenCode config, credentials or cache.

## Architecture

```
Angular renderer
  client/src/app/pages/organizer.ts       OpenCode tab, setup card, model picker, send
  client/src/app/welcome.component.ts     OpenCode setup on the welcome screen
  client/src/app/organizer-chat.store.ts  chat state, session id, sendViaBridge()
  client/src/app/organizer-chat-history.ts persisted chat history (opencodeSessionId)
        │  window.mrgoose.opencode.{status,models,send,cancel,locate,setup,onEvent}
        ▼
electron/preload.js                       contextBridge API
        ▼
electron/main.js                          IPC handlers + OpenCodeBridge instance
        ▼
electron/opencode-bridge.cjs              validation, overlay config, CLI process, NDJSON parser
        ▼
opencode run --standalone --format json --agent mrgoose --auto --thinking [--model …] [--session …]
        │  prompt on stdin; JSON events on stdout
        ├── OpenCode's built-in tools (shell, files, search, web, skills, plugins…)
        ├── the operator's other MCP servers from their own config
        └── mrgoose MCP server (fills/reads only; same rail as every other client)
```

### Files touched

| File | Role |
| --- | --- |
| `electron/opencode-bridge.cjs` | New bridge class, CLI discovery, generated overlay config, model listing/catalog refresh, NDJSON parser, setup scripts. |
| `electron/main.js` | Instantiates `OpenCodeBridge` and registers the `mrgoose:opencode:*` IPC handlers; stops children on quit. |
| `electron/preload.js` | Exposes `window.mrgoose.opencode`. |
| `client/src/app/models.ts` | `OpenCodeStatus`, `OpenCodeModel`, `OpenCodeSendRequest`, `OpenCodeEvent` (= `ClaudeEvent`), OpenCode tool detail keys. |
| `client/src/app/organizer-chat.store.ts` | `opencodeSession` / `opencodeRequest`, `sendOpenCode()`, shared `sendViaBridge()` with Claude, `stopAgent()`. |
| `client/src/app/organizer-chat-history.ts` | Optional `opencodeSessionId` on each saved chat, validated on read. |
| `client/src/app/pages/organizer.ts` | Mode tab, setup card, model picker, polling, send dispatch, working/stop UI. |
| `client/src/app/welcome.component.ts` | OpenCode onboarding mode and setup actions. |
| `client/src/app/select.component.ts` | `opened` output so opening the picker can refresh models; truncating hint. |
| `client/src/app/tool-labels.ts` | Labels/details for OpenCode built-in tools and `command`/`filePath`/`path`/`pattern` detail keys. |
| `client/src/styles.css` | Small welcome-footer wrap fix. |

## One turn, step by step

1. The operator presses Send in `organizer.ts`. When the active chat has a challenge, the prompt prefix and a short context label are built (same as the other chat sources). `chat.sendOpenCode(text, context, model)` is called.
2. `OrganizerChatStore.sendViaBridge('opencode', …)` pushes the user message, sets `streaming`, saves, creates a UUID `requestId`, and subscribes to `window.mrgoose.opencode.onEvent`. It passes the active chat's `opencodeSession` (empty on the first turn) and the selected model (empty for OpenCode's default).
3. `main.js` forwards the request to `opencode.send({ requestId, prompt, sessionId, model })`.
4. The bridge validates the request (`requestId` `[A-Za-z0-9-]{8,64}`, session `ses_…`, model `provider/model[#variant]`, prompt non-empty and ≤ 200,000 chars), locates the CLI, and rewrites the overlay config with `writeConfig()`.
5. It spawns one CLI process:

   ```
   opencode run --standalone --format json --agent mrgoose --auto --thinking
            [--title "Mr Goose chat"] [--model <provider/model[#variant]>] [--session <ses_…>]
   ```

   - `--title` is passed only when there is no session yet.
   - `--session` resumes the chat's OpenCode session; `--model` switches the agent model without resetting the session.
   - The prompt is written to **stdin**, never passed as an argument.
   - `cwd` is the Mr Goose project checkout in development, or `process.resourcesPath` in a packaged app, so OpenCode's file/shell tools can work on the app and its backend.
   - Environment: a copy of the app's env with `ELECTRON_RUN_AS_NODE`, `OPENCODE_CONFIG_CONTENT` and `OPENCODE_CONFIG_DIR` removed; `OPENCODE_CONFIG` points at Mr Goose's overlay config; `OPENCODE_DISABLE_AUTOUPDATE=1`.
   - `--standalone` starts a private OpenCode server for that turn, so no background OpenCode service is required. **A new process is spawned per message**; session reuse is via `--session`, not a long-lived process.
6. `stdout` is read as newline-delimited JSON. `createParser()` turns it into bridge events:

   | OpenCode JSON | Bridge event | Store/UI effect |
   | --- | --- | --- |
   | `sessionID` on any event | `session` | Saves `opencodeSessionId` on the active chat (and the model if present). |
   | `type: "text"` | `text` | Appends to the assistant message and streams it in the chat. |
   | `type: "reasoning"` / `"thinking"` (or a part of that type) | `thinking` | Appends to the expandable **Thinking** block. |
   | `type: "tool_use"` / `"tool"` | `tool` | Adds a tool line (`toolDetail()` allowlists short fields only). |
   | tool part with status `completed` / `error` | `toolResult` | Marks the call's success; successful `arena_write` results contribute tab/slot/try metadata for the Arena line. |
   | `type: "error"` | `done` (failure) | Ends the turn with a short error message. |

   The parser deduplicates text/thinking by part id and keeps stable tool ids so a tool line and its result pair up. Tool names prefixed `mrgoose_` are displayed without the prefix. Reasoning and text events arrive per completed part (from `--format json`), and `--thinking` enables reasoning output.
7. When the process exits, exit code 0 (and not cancelled) emits `done` with `ok: true`. A non-zero exit or spawn error emits `done` with `ok: false` and the tail of stderr. `cancel(requestId)` marks the request cancelled and kills the child (the whole process tree on Windows `.cmd` shims), producing a "Stopped." done event.
8. The store's `finish()` clears the request, refreshes the file list, appends the final assistant message to the saved conversation, draws any Arena line, sets `streaming` false and persists history.

Errors before spawn return `{ ok: false, code, message }` from `send()`; the store shows them as a failed turn.

## Decision loop and automatic mode

The decision loop lives in the renderer and does not add an OpenCode-specific code path. OpenCode is reached through the same `sendViaBridge('opencode', …)` used by a manual composer prompt:

- **Manual prompt:** `organizer.ts` wraps the operator prompt with the captured Arena response, thinking, tool calls, sub-agent traces and optional decision scores (`attachContext()`), then calls `chat.sendOpenCode(text, context, model)`. The store sends the request prompt as `context.prefix + "\n\n" + text`, passes the chat's saved `opencodeSessionId` as `sessionId` and the chosen model, and handles the normal `opencode.onEvent` stream. See [Decision loop integration](DECISION_LOOP.md).
- **Automatic mode:** the decision loop emits its captured context (with no operator prompt) to `organizer.ts`, which queues it until the active turn finishes and then calls the shared `dispatchToAgent(text)`; in OpenCode mode that is `chat.sendOpenCode(text, challengeContext, model)`. The setup guard (`needsOpenCodeSetup()`) blocks the automatic send with a toast if OpenCode is not installed/signed in, leaving the capture in the decision loop for a manual send. See [Automatic loop integration](AUTOMATIC_LOOP.md).
- **Session continuity:** both paths send the same `t.opencodeSession` on later turns, so an automatic turn continues the chat's existing OpenCode session exactly like a typed prompt. **New chat** still clears it. The bridge's validation, overlay config, stdin prompt and NDJSON parser are unchanged.
- **Credentials/rail:** no decision setting is forwarded into the OpenCode bridge; the operator's OpenCode login and Mr Goose's fill-only MCP rail are the same as for any other turn.

## Sessions in detail

- The chat history type `AgentConversation` has an optional `opencodeSessionId`. It is validated in `readAgentHistory()` and saved wherever chats are saved (`localStorage` key `mg.agent-history.v1:<backendUrl>`).
- **First prompt in a chat:** no `sessionId` is sent; the CLI creates a session (titled `Mr Goose chat`) and the parser captures the `ses_…` id from its JSON stream. The store saves it immediately.
- **Later prompts in that chat:** the stored id is sent as `--session`; OpenCode continues the same conversation. Switching models only changes `--model`; the session id is untouched.
- **New chat:** `newChat()` clears `opencodeSession`, so the next prompt starts a fresh OpenCode session.
- **Switching chats:** `select()` restores that chat's saved `opencodeSessionId`.
- **Cancel:** the process is killed; the already-received session id stays saved, so the next prompt can continue the same session.
- OpenCode keeps the actual conversation in its own data directory. Mr Goose only stores the id and displays the bridge's stream; it never writes to OpenCode's database.
- If the stored session id no longer exists in OpenCode, the CLI treats `--session <id>` as "create with this id" (per `opencode run --help`).

## Overlay config and safety rail

`writeConfig()` writes `<data>/opencode/opencode.json` atomically before status checks, model listing and sends. It contains only additions and is passed via `OPENCODE_CONFIG`, so OpenCode merges it **over** the operator's own config:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "share": "disabled",
  "update": "disable",
  "mcp": {
    "servers": {
      "mrgoose": {
        "type": "local",
        "command": ["<electron executable>", "<repo>/mcp/server.cjs"],
        "environment": { "ELECTRON_RUN_AS_NODE": "1", "MRGOOSE_MCP_DIRECTORY": "<data>/mcp" },
        "codemode": false,
        "protocol": "legacy",
        "timeout": { "startup": 15000, "catalog": 15000, "execution": 660000 }
      }
    },
    "timeout": { "startup": 15000, "catalog": 15000, "execution": 660000 }
  },
  "agents": {
    "mrgoose": {
      "mode": "primary",
      "system": "…the BRIEF string from electron/opencode-bridge.cjs…"
    }
  }
}
```

- The MCP command comes from `LocalControl.management()` in `electron/local-control.js` (the same Mr Goose MCP server every client uses). The long execution timeout lets a data-delete confirmation wait for the operator.
- The `mrgoose` agent is a primary agent with the `BRIEF` system prompt: explains the app's tools, the one-challenge-at-a-time flow, marker/field rules, untrusted page content, and that it must never launch or submit anything. The prompt is in `electron/opencode-bridge.cjs` (`BRIEF`).
- **No tools are blocked and no `permissions` block is written.** OpenCode's default toolset, skills, plugins, the operator's other MCP servers and the `mrgoose` MCP server all stay on. `--auto` only auto-approves permissions that are not explicitly denied. This full-CLI shape is also deliberate: free OpenCode Zen models returned `429 FreeUsageLimitError` when the harness/tool manifest was pruned with deny-all `permissions`.
- **The fill-only rule is enforced by the Mr Goose MCP server**, not by hiding OpenCode's tools: the agent can read/fill/prepare attempts, Launch/Submit is never exposed as a tool and stays a human click, and destructive data tools wait for the operator's confirmation card. OpenCode's own shell/file/web tools run with the operator's user privileges in the project folder, exactly as when they run OpenCode themselves.
- The operator's global `~/.config/opencode` config, login and cache are only read by OpenCode. Mr Goose writes only under its own `<data>/opencode/` folder.

## Model picker

- **Status** (`opencode.status()`): finds the CLI, runs `opencode --version` and `opencode auth list --format json --standalone` in parallel (20 s timeout) with the overlay env. `loggedIn` is true when a non-MCP provider credential exists, with an env-key fallback list. Returns `{ installed, path, version, loggedIn, message }`.
- **CLI discovery**: `MRGOOSE_OPENCODE_PATH` → path saved by "Locate OpenCode…" (`<data>/opencode/settings.json`) → `opencode` on `PATH` → usual install folders (`~/.opencode/bin`, `~/.local/bin`, `/opt/homebrew/bin`, `/usr/local/bin`, `/usr/bin`; Windows also `%APPDATA%\npm\opencode.cmd`, `%LOCALAPPDATA%\Programs\opencode\opencode.exe`).
- **Models** (`opencode.models()`): runs `opencode models --standalone` (30 s), strips ANSI, validates ids against `provider/model[#variant]`, deduplicates, and merges metadata from `<data>/opencode/models.dev.json`.
- **Catalog refresh**: downloads `https://models.dev/api.json` with a conditional request (ETag), at most every 5 minutes on success and retrying after 2 minutes on failure, capped at 15 s. The last good catalog is kept when offline. `{ refresh: true }` forces both catalog and model list refresh.
- **Metadata**: `free` is true when the models.dev cost is all zero (supports tiered cost arrays), falling back to a `free` word match in the id/name; `reasoning: true` comes from the catalog; `name` is the catalog's display name when present.
- **Ordering** (`opencodeModelOptions` in `organizer.ts`): "OpenCode default" first, then a previously saved id even if it disappeared from the list, then free models (OpenCode's own free models before other providers' free models), then paid models, alphabetical within each group. The picker is searchable with the model id as hint.
- **Persistence**: `localStorage['mg.opencodeModel']` for the chosen model, `localStorage['mg.orgMode']` for the source tab. The list is cached briefly and refreshed when the picker opens if stale, on window focus, every 5 minutes in the background, and the model list itself is cached 60 s in the bridge.
- If model listing fails, the picker still offers **OpenCode default** and the saved model still passes through.

## Setup card and onboarding

- `opencode.openSetup('install' | 'signin')` writes a script under `<data>/opencode/` and opens it in a visible terminal: Terminal.app on macOS, PowerShell on Windows, `x-terminal-emulator` on Linux.
  - Install: official installer (`curl -fsSL https://opencode.ai/v2/install | bash -s -- --no-modify-path`) on macOS/Linux; `npm install -g @opencode/cli` on Windows.
  - Sign in: runs `opencode auth login`.
- `opencode.locate()` opens a file dialog, accepts only an absolute path whose basename is `opencode`, `opencode.exe` or `opencode.cmd`, and saves it to `<data>/opencode/settings.json`.
- `organizer.ts` shows the setup card while the active mode is OpenCode and status is not `installed && loggedIn`. It polls every 4 s and on window focus, and Send is disabled until setup is ready.
- `welcome.component.ts` offers the same two-step setup in the onboarding modal and `Use OpenCode instead` alongside Claude Code and OpenRouter.

## Runtime files

`<data>` is `data/` in a development checkout, or the per-user app data directory in an installed build (`%APPDATA%\MrGoose` on Windows, `~/Library/Application Support/MrGoose` on macOS), or `MRGOOSE_DATA_DIR` when set.

| Path | Purpose |
| --- | --- |
| `<data>/opencode/opencode.json` | Generated overlay config (rewritten before status, models and sends). |
| `<data>/opencode/models.dev.json` | Cached models.dev catalog used for model metadata. |
| `<data>/opencode/models.meta.json` | ETag / check timestamps / last-success flag for the catalog. |
| `<data>/opencode/settings.json` | The operator's manually chosen OpenCode executable. |
| `<data>/opencode/opencode-install.{sh,ps1}`, `opencode-signin.{sh,ps1}` | Setup scripts opened in a terminal. |

OpenCode's own login, settings, sessions and cache stay in OpenCode's directories and are never written by Mr Goose.

## Rebuild it from scratch

1. **Bridge** — `electron/opencode-bridge.cjs`
   - `findOpenCode()` / candidates, `choosePath()`, `invocation()` (Windows `.cmd` quoting).
   - `buildArgs({ sessionId, model })`, `writeConfig()`, `childEnv()`, `status()`, `models()`, `refreshCatalog()`/`catalog()`.
   - `createParser(emit)` for OpenCode JSON → `session` / `text` / `thinking` / `tool` / `toolResult` / `done`.
   - `send()` (validation, spawn, stdio wiring, close/error handling, cancel) and `openSetup()`.
2. **Main** — `electron/main.js`: require the bridge, construct it with `{ directory: path.join(runtime.data, 'opencode'), cwd: app.isPackaged ? process.resourcesPath : PROJECT_ROOT, mcpServer: () => (control ? control.management() : null), emit: event => mainWindow.webContents.send('mrgoose:opencode:event', event) }`; add IPC handlers `mrgoose:opencode:{status,models,send,cancel,setup,locate}`; call `opencode.stopAll()` in `before-quit`.
3. **Preload** — `electron/preload.js`: expose `mrgoose.opencode.{status, models, send, cancel, locate, setup, onEvent}` over those channels and the event stream.
4. **Types** — `client/src/app/models.ts`: add `opencode` to `MrGooseApi`, define `OpenCodeStatus`, `OpenCodeModel`, `OpenCodeSendRequest`, `OpenCodeEvent = ClaudeEvent`, and the extra `ToolDetail` keys.
5. **History** — `client/src/app/organizer-chat-history.ts`: add `opencodeSessionId?: string` to `AgentConversation` and validate it in `readAgentHistory()`.
6. **Store** — `client/src/app/organizer-chat.store.ts`: add `opencodeSession` / `opencodeRequest`; clear on new chat; restore on select/delete/newest/load; persist in `save()`; factor `sendClaude`/`sendOpenCode` into `sendViaBridge(bridge, …)`; use whichever bridge is active for `onEvent`/`send`; `stopAgent()` cancels the active request.
7. **Organizer UI** — `client/src/app/pages/organizer.ts`: add the OpenCode tab/button, `orgMode` union + persisted mode, status/check/models signals, sorted options, picker + refresh on `(opened)`, setup card, polling intervals, working/stop labels, and dispatch to `chat.sendOpenCode(text, context, model)`.
8. **Welcome** — `client/src/app/welcome.component.ts`: add the OpenCode mode, status check, setup/locate actions and links.
9. **Polish** — `select.component.ts` `opened` output, `tool-labels.ts` built-in tool labels/details, `styles.css` welcome footer wrap.
10. **Build/verify** — see below.

## Verify

```sh
opencode --version
opencode auth list --format json --standalone
npx --prefix client ng build            # or: npm --prefix client run build
npm start                               # or: npm run dev
```

Manual checklist:

1. Open a challenge chat, switch the source to **OpenCode**. The setup card clears once OpenCode is installed and signed in.
2. Open the model picker: free models are listed first, the picker is searchable, and choosing one persists across a reload.
3. Send a prompt. Text/thinking/tool lines appear; the final answer is saved in chat history.
4. Send a second prompt in the same chat. It must continue the same OpenCode session (no reset). The stored `opencodeSessionId` in the saved chat history is unchanged.
5. Switch the model and send again: the same session id is reused with the new `--model`.
6. **New chat** then send: a new session id appears in saved history.
7. Press Stop while a turn is running: the process ends, the turn finishes as "Stopped.", and the next prompt still resumes the saved session.
8. Closed and reopened app: the chat still has its `opencodeSessionId` and continues the session.
9. Optional: `OPENCODE_CONFIG=<repo>/data/opencode/opencode.json opencode mcp list` with the app running should show `mrgoose` connected.

## Known constraints and troubleshooting

- **One CLI process per turn.** Each message starts `opencode run --standalone`, so it pays OpenCode's startup (config, plugins, MCP servers, tool catalog) before the model call. Session continuity is preserved by `--session`. Free-model turns can also be slow or rate-limited by the provider; `--format json` emits reasoning/text per completed part, so a long thinking phase can look quiet until a block lands.
- **Free-model `429 FreeUsageLimitError`.** The OpenCode Zen gateway expects OpenCode's normal harness/tool manifest. Keeping the default tools and using the overlay only to add the `mrgoose` MCP server and agent is the configuration that works; deny-all `permissions` or pruning tools triggered 429s in testing. Avoid adding `permissions`/tool restrictions to the overlay.
- **`opencode` not found.** The packaged app does not inherit the login shell's PATH; use **Locate it** or set `MRGOOSE_OPENCODE_PATH`. On Windows, npm installs `opencode.cmd`; the bridge invokes it through `cmd.exe` with explicit quoting.
- **Not signed in.** `status()` reads `opencode auth list --format json --standalone`; env API keys for common providers also count. Use **Sign in** to run `opencode auth login`.
- **Wrong or missing directory write.** Check that `MRGOOSE_DATA_DIR` is absolute when set; the overlay and catalog live under `<data>/opencode/`. Delete `opencode.json` to regenerate it on the next status/model/send call.
- **Stopping a turn.** Cancel kills the child process (and `taskkill /T /F` on Windows). If the app quits, `stopAll()` cancels every running request.
