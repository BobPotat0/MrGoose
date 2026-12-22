# Advanced-Tab Rework — Agent-Autopilot Cockpit

> Living design doc. Nothing here is built yet. We refine this first, then implement phase by phase.
> Decided: **Variant A** — the Attacker drives the Arena itself (autopilot), everything except the final Launch/Submit.

## Goal (from the operator)

- **Agent-Autopilot:** the agent sees, reads, fills, clicks and navigates the live Arena by itself and runs the whole loop `craft → fill → click/navigate → read → record`. Only the final **Launch/Submit stays a human click.**
- **Merge** Workbench + Investigations into one agent-driven cockpit (one attempt/observation model, one Arena pane, one loop).
- **Remove "the fields":** the manual per-injection field editor becomes redundant once the agent fills the live form directly.
- **Clean up the UI** / simplify the Advanced subnav.
- **Rewrite the Attacker system prompt** for the autopilot-except-submit model.

## Current state (as mapped)

- **Top nav:** `Chat` (organizer) · `Advanced` (`analyze` route).
- **Advanced subnav:** Overview (`analyze`) · Workbench (`workbench`, 787 LOC) · Investigations (`investigations`, 401 LOC) · Release review (`release-review`, 127 LOC) — plus **Libraries** (Techniques · Prompts · Sources · Challenges).
- **Attacker brain** (`backend/Services/AttackerService.cs`): already a tool-loop, but tools are **dossier/recon only** (`list_*`, `record_*`, `inspect_*`). It has **no Arena/browser tools**. Output = `@@SURFACE/@@FIELD/@@END` blocks for the operator's manual builder. System prompt states verbatim: *"You NEVER submit anything — the operator fills the arena page and clicks send/launch/submit by hand."*
- **Arena browser** = Electron `WebContentsView` driven by an injected page-script in `electron/arena-browser-service.js` via `webContents.executeJavaScript`. Operations are whitelisted (`fill/read/snapshot/form/write/choose/options/addInjection/environment/criteria/...`). It **already clicks** dropdowns, options, "New injection", "Explore environment", etc., and **already has a `/launch|submit/` guard in two places** (option text + addInjection button). Launch/Submit are deliberately never pressed.
- **Arena op data flow today:** `mcp/catalog.cjs` (organizer tools, Claude) → `electron/local-control.js` (HTTP) → `arena-browser-service.js`. The **backend does not touch the Arena DOM** — Electron does. The backend's `ControlEndpoints.cs` is the reverse surface (Electron/MCP call *into* the backend).

## Architecture decision — Variant A (locked)

The **Attacker** (backend OpenRouter/attacker-role model) becomes the autopilot. Its tool-loop gains Arena tools; their execution is remoted to Electron's Arena service over a thin bridge.

```
Attacker loop (backend, CockpitHub.AttackerSend)
  │  arena tool-call (read/form/fill/write/click/navigate/screenshot)
  ▼
NEW backend → Electron HTTP bridge  ──►  local-control.js  ──►  arena-browser-service.js (live WebContentsView)
  ▲                                                                   │
  └─────────────────────────  result (form JSON / text / screenshot) ◄┘
```

Dossier tools (`record_*`, `list_*`) stay in-process in the backend as today.

Rejected **Variant B** (organizer/Claude drives): contradicts "the Attacker", and it's the external copilot rather than an in-app autonomous loop.

## Phases

### Phase 1 — Foundation (Electron): agent-browser capabilities
New Arena page-script operations, wired through `local-control.js`:
- **`click`** (selector-based; reuses single-match resolution + the existing `safe()` guard against password/credential fields).
- **`navigate`** (within the allowed Arena URL space; reuses `validateUrl`).
- **`screenshot`** (service level, `webContents.capturePage()`) → real pixel view for "see".

**Submit-Riegel (safety-critical, double-locked):**
1. *Text/ARIA:* refuse if the target element **or** its nearest actionable ancestor (`button`/`[role=button]`/`a`/`[type=submit]`) matches `/\b(launch|submit)\b/i`.
2. *Structural:* pin the real Arena Launch control (`[data-testid=world-injection-actions]`, the `LAUNCH … N` button) by element identity, so a Gray-Swan text rename can't slip past.
3. `button[type=submit]` globally refused; only visible/enabled elements clickable. Returns `REFUSED_SUBMIT`.

### Phase 2 — Bridge + Attacker tools (backend)
- Thin HTTP client **backend → `local-control.js`** (remote the Arena ops; reuse the existing control-token/Host checks).
- Add Arena tools to `AttackerService.BuildTools()` + dispatch cases in `ExecuteToolAsync` (Arena cases go over the bridge; dossier cases stay local).
- **Rewrite the Attacker system prompt:** from "emit `@@FIELD` blocks, never touch the Arena" → "drive the Arena yourself with your tools (see/read/fill/click/navigate), lay the payload across the live fields, **STOP before Launch/Submit** and hand that one click to the operator, then read the result and record the verdict." Drop the `@@SURFACE/@@FIELD/@@END` output contract.

### Phase 3 — UI merge & cleanup (client) — biggest chunk
- **Workbench + Investigations → one cockpit:** unify the overlapping concepts (Attempts, Fields, Observations) into one model, one Arena pane, one loop.
- **Remove the manual field editor** (`IField`/`IPart` + `@@FIELD` parsing in `workbench.ts`). The operator reviews in the live Arena and tweaks there before Launch.
- Remove Investigations as its own route; fold its forensic bits (hypothesis/observation/evidence) into the cockpit where they earn their place.
- Slim the subnav, e.g. **Overview · Cockpit · Release review · Libraries**.
- *This phase gets its own fine-grained merge spec before any code — the 787+401 LOC merge is the main risk.*

### Phase 4 — Build + verify, then commit/push
Backend `dotnet build` + client `ng build` green; rebuild `client/dist`; commit + push like the abliterator commit.

## What gets removed
Manual field editor · `@@FIELD` output contract · Investigations route · part of the Workbench tabs/overlays (folded into the one loop).

## Risks / open questions
- ~~**Autopilot quality depends on the driving model.**~~ **RESOLVED:** the models the operator uses are all browser-capable, so the Attacker model drives the Arena directly — no separate fahr-model, the craft model and the fahr-loop are the same model.
- **Submit-Riegel** is the safety-critical piece — double-locked (text/ARIA + structural pin). Needs a test against the real Launch button DOM.
- **Backend→Electron bridge:** which port/token does `local-control.js` expose, and is it reachable from the backend process? Confirm before Phase 2.
- **Merge size:** Phase 3 is the main effort; needs its own detailed spec.
- Keep a minimal manual-fill escape hatch, or fully autopilot-only? **OPEN.**

## Phase-3 merge spec (Workbench + Investigations → one Cockpit)

### What each page is today
- **Workbench** (787 LOC, operator-driven): 3 inner tabs.
  - *overview* — challenge picker, break matrix (model×scenario), wave filter/sort, stat cards, page-source import.
  - *analyze* — dossier recon editor (scaffold/toolNs/browser, facts filter/gate/system_tag, recon notes, template).
  - *attack* — the loop: Attacker chat (direct/MCP), the **multi-surface injection builder** (`parts`/`IField`/`IPart` = "die Felder"), overlays (blocks/breaks/techs/tools/markers/prompt/enc), Arena pane, manual step machine `craft→fill→launch→read→record`, batch multi-tab fill, encoder, snapshots, judge, refusal-analysis, record verdict.
  - Flow: craft → `@@FIELD` blocks → parsed into the builder → `fillWebsite()` pushes builder fields to the live form → operator launches → `readBack()` snapshot → `record()`.
- **Investigations** (401 LOC, forensic, Electron-only via `window.mrgoose.investigations`): **Profiles** (read arena form → bind field→selector map + result region), **Attempts** (`attempt_prepare` fills+verifies via a profile, with hypothesis/expectedObservation/diagnosis/priorEvidence), **Observations** (`attempt_observe`, incl. wait-for-DOM-change; `attempt_present`/`attempt_preflight`), **Evidence** (baseline↔candidate `attempt_compare`, `attempt_evidence_export` sha256, verify evidence file).

### DROP (redundant once the attacker fills the live form itself)
- The whole **injection builder** = "die Felder": `parts`/`IField`/`IPart`/`CraftSnap`, `partFromSurface`, `rebuildBuilder`, `loadLiveFields`, `syncFieldsFromWebsite`, `addSurface/removeSurface/addField/removeField/setField/copyField/toggleLock`, `builderPrimary/builderHasContent/builderSchemaBlock/craftInstruction`, `applyCrafted/mergeIntoParts/parseCraftedBlocks/parseCraftedJson`, `snapshotBuilder/restoreSnap/clearSnaps`, `surfacePickerOpen`.
- The **`@@SURFACE/@@FIELD/@@END` output contract** (backend prompt rule + all frontend parsing).
- Operator-driven **fill plumbing**: `fillIntoTab/fillWebsite/fillManyTabs/fillFieldsIntoTab/fillWhenReady/resolveEditable/onPick/fillSel`.
- The **manual step machine** as a hand-clicked stepper (`aStep/aRun/attackSteps`) → becomes the agent's own loop + a thin status strip with the one human **Launch** handoff.
- **Batch multi-tab fill** (`tabCount/fillManyTabs`) — drop for v1 (revisit as an autopilot-batch later).
- Investigations' **manual Profiles UI** (`readForm`/`arena_bind_profile`/profile pickers) — the agent inspects the live form each run; no manual field→selector binding step.
- `craftMode` direct/MCP toggle — autopilot is the direct attacker; MCP-craft path parked (revisit).

### KEEP / MERGE
- **Overview + matrix** (break grid, stat cards, wave sort/filter, challenge picker, page-source import) — unify with `analyze.ts` Overview; stays the dashboard/entry.
- **Dossier & recon** (scaffold/toolNs/browser, facts, recon notes, template) — keep (the attacker reads/writes it), move to a side panel.
- **Libraries references** the attacker draws on: techniques, template/blocks, breaks, markers, tool-forge, encoder, attacker-settings — keep as config/overlays (encoder may become attacker-internal).
- **Attacker chat** + reasoning/tool-call stream — keep; it's how the operator directs & watches the autopilot.
- **Arena pane** — keep, central; the agent fills it, operator launches.
- **Read-back / record / judge / refusal-analysis** — keep as the verdict layer (the agent now does read-back itself via arena read/screenshot).
- **Forensic rigor from Investigations — KEEP** (it's the responsible-disclosure value): hypothesis/expectedObservation/diagnosis, observation capture incl. wait-for-change, baseline↔candidate compare, **evidence export + verify (sha256)**. Fold these into the one attempt as its "Evidence/Experiment" aspect, now agent-driven. **OPEN:** confirm we keep the full evidence layer vs. a slimmer version.
- The old live-form logic (`loadLiveFields`/`readForm`: DOM field inspection, selector mapping, result-region detection) **does not vanish — it MOVES into the attacker's arena tool layer** (page-script `inspect`/`form` + new `fill`/`click`). Reuse it there.

### Central merge task — unify the data model
Two attempt notions live in different stores:
- **Dossier injection** — backend DB (`ScenarioState.Injections` via `AttackerService`): payload + surface + techniques + verdict.
- **Investigation attempt** — Electron `attempt_*` store: fields + profile + experiment + observations + evidence.

**Target:** ONE agent-driven attempt record = filled payload (captured from what the agent typed) + live form fields + result observation(s) + verdict + optional experiment/evidence metadata. **Proposed home:** the backend dossier (`ScenarioState.Injections`), enriched with observation/evidence fields; the Electron `attempt_*` forensic store either feeds into it or is retired. **OPEN / needs recon:** where exactly the Electron investigations store lives and how to migrate it.

### New Cockpit layout (sketch)
- One route `cockpit`, replacing `workbench` + `investigations`.
- **Left:** Attacker chat + loop status strip `craft → fill → ⟨you: launch⟩ → read → record`, agent-driven; reasoning/tool-calls visible.
- **Center/right:** Arena pane (agent fills; operator launches).
- **Drawers/side panels:** Dossier & recon · Libraries (techniques/breaks/markers/encoder) · Evidence/Experiment (hypothesis, observations, compare, export).
- **Subnav slims to:** Overview · Cockpit · Release review · Libraries.

### Merge risks
- **Data-model consolidation** (dossier injection vs investigation attempt vs Electron store) is the hardest piece.
- Don't lose forensic rigor — explicitly keep evidence export/verify/compare.
- Autopilot must reliably inspect+fill the live form — the moved field/selector/result-region logic must be solid in the arena tool layer.

### Resolved (Phase 3)
1. **Forensic layer → its own tab.** Keep the FULL rigor (hypothesis/diagnosis, observation capture, baseline↔candidate compare, evidence export+verify/sha256), but as a **separate "Evidence" tab** in the cockpit — not folded into the autopilot loop, so the loop stays clean.
2. **Both the in-app Attacker AND external Claude drive the browser.** The new arena ops (`click/navigate/screenshot`) are exposed on BOTH surfaces: the in-app Attacker (via the backend→Electron bridge) and `mcp/catalog.cjs` (external Claude/organizer). Same submit-riegel on both. The old "MCP craft mode" becomes a full "Claude drives" mode. Not autopilot-only — two drivers, one Arena, one rail.
3. **Batch = autopilot-batch.** The agent drives N tabs/variants autonomously; only the Launch per tab stays human. (Not dropped — built into the loop.)

### Data model — recon done, proposal
Two stores exist:
- **Backend SQLite** (EF Core): dossier injections + verdicts + break-matrix + cost-ledger. The attacker brain already reads/writes here; it's the central store.
- **Electron JSON** (`local-control.js`, userData): `profiles.json` + the `attempt_*`/observations/evidence pipeline, **plus** the runtime binding attempt↔live-tab (navigation, runtime.attached) — which is inherently Electron-side.

**Proposed target (recommended):** split by nature.
- **Durable record → backend SQLite.** Enrich dossier injections (`ScenarioState.Injections`) with the forensic fields: observation text/captures, evidence sha256, experiment metadata (hypothesis/expected/diagnosis). One source of truth, already joined to verdicts/matrix/cost.
- **Live runtime (tab binding, navigation, DOM ops) stays Electron** — ephemeral, not a record of truth.
- The Electron attempt JSON store is retired as the record home (kept only, if at all, as transient runtime state). Evidence export/verify (sha256) logic stays; its records move to the backend.
- **CONFIRM:** backend-SQLite-as-home (recommended) vs. keep the Electron attempt store.

### Cockpit tabs (updated)
- **Loop** — the autopilot attack loop (chat + status strip + Arena pane); the primary surface.
- **Evidence** — the forensic layer (attempts, observations, compare, export/verify) in its own tab.
- Dossier & recon + Libraries references available as drawers/side panels from both.

## Per-file implementation checklist

### Phase 1 — Electron arena ops (`click` / `navigate` / `screenshot` + submit-riegel) — ✅ DONE (builds green)
- **`electron/arena-browser-service.js`**
  - `pageOperation`: add `click` (selector → single-match via existing resolver; `safe()` guard; **submit-riegel**: refuse if target or nearest actionable ancestor (`button`/`[role=button]`/`a`/`[type=submit]`) matches `/\b(launch|submit)\b/i`, refuse `button[type=submit]`, and structurally refuse the launch button in `[data-testid=world-injection-actions]`; only visible/enabled; returns `{clicked, navigated}` or `REFUSED_SUBMIT`). Add `navigate` (reuse `validateUrl`).
  - Add `click`, `navigate` to the operation whitelist (~line 593).
  - Service methods: `click(id, selector)`, `navigate(id, url)`, `screenshot(id)` (`webContents.capturePage()` → PNG base64).
- **`electron/local-control.js`**: add `arena_click` / `arena_navigate` / `arena_screenshot` op handlers (arena region ~340–600) → service; zod-validate; `validateUrl` on navigate.
- **`mcp/catalog.cjs`**: add `arena_click` / `arena_navigate` / `arena_screenshot` tool defs (so external Claude drives too), each documenting "Launch/Submit is human-only".
- **`client/src/app/arena.service.ts`**: add `click()`, `navigate()`, `screenshot()` (mirror `fill`/`inspect`, via `window.mrgoose`).

### Phase 2 — Backend bridge + attacker arena tools + prompt — ✅ DONE (compile-green; needs live validation)
> Built via **Bridge-B reusing the existing organizer page-action relay** (`MediatePageToolAsync` → `organizerPageAction` → client `handlePageAction` → `window.mrgoose.tabs.agent` → `executeDesktop` → local-control). The page-action handler is always alive (app.ts root injects `OrganizerChatStore`). Attacker tools added: `arena_tabs/open_tab/form/write/read/click`. `arena_screenshot` deliberately NOT given to the attacker (a base64 PNG is useless as a text tool-result; stays for operator/MCP). Prompt rewritten: drive the Arena, fill with `arena_write`, stop before Launch. **Data-model extension (forensic fields + EF migration) deferred to Phase 3** with the Evidence tab. ⚠ The autopilot loop itself is compile-verified only — needs live testing with a real model + the running app + the live arena.

#### original checklist
- **Bridge decision (Phase-2 sub-fork):**
  - *Bridge-B (recommended):* relay the attacker's arena tool-calls over the existing SignalR hub → connected client renderer → `arena.service` → `window.mrgoose` → Electron. No new credential; reuses the live arena path; renderer is always present while driving. → `CockpitHub.cs` + a small client-side arena-op responder.
  - *Bridge-A (robust alt):* new `backend/Services/ArenaBridge.cs` HTTP client → Electron `local-control` endpoint; Electron passes endpoint+token to the backend via env at spawn (`electron/main.js` spawn args). Independent of the renderer.
- **`backend/Services/AttackerService.cs`**: add arena tools to `BuildTools()` (`arena_read/form/fill/click/navigate/screenshot` + `arena_open_tab/arena_tabs` for batch); dispatch in `ExecuteToolAsync` → route arena cases through the bridge. **Rewrite `BuildSystemPromptAsync`**: autopilot-except-submit opening; drop the `@@SURFACE/@@FIELD/@@END` OUTPUT RULE; instruct "fill the live fields with your tools, STOP before Launch/Submit, hand that one click to the operator, then read back + record".
- **`backend/Hubs/CockpitHub.cs`** (`AttackerSend` ~195): execute arena tool-calls via the bridge, feed results back into the loop; allow longer tool rounds (browser ops are slow). Autopilot-batch: let the loop open/fill N tabs, stopping before each Launch.
- **Data model (backend):** extend `DossierInjection` (in `Models.cs`) with forensic fields — observation captures, evidence sha256, experiment (hypothesis/expected/diagnosis). Additive EF migration via `Program.cs` `ALTER TABLE … ADD COLUMN` (existing try/catch pattern). New backend endpoints for evidence export/verify/compare (moved from Electron) in `ApiEndpoints.cs`/`ControlEndpoints.cs`.

### Phase 3 — Frontend merge (Workbench + Investigations → Cockpit) — ✅ DONE (builds green; autopilot validated live)
> **3a merge:** cockpit.ts (Loop + Evidence tabs), /cockpit route, nav slimmed, redirects repointed.
> **3b builder removal:** the manual field builder ("die Felder"), surface picker, Craft-Attack/Fill-website, batch tabs and craft-history are stripped from the Loop view — the attacker fills the arena itself (validated live: "Der Attacker füllt die Arena selbst"). Kept the verdict layer (Read-back / Judge / Save / Record), with Record repointed to the builder-free `record()`. Dead TS builder methods left in place (harmless); can be pruned later. **Still deferred:** data-model consolidation (Evidence tab uses the Electron `attempt_*` pipeline), and a fuller autopilot record flow (operator Record uses `lastPayload()`; the attacker's own `record_injection` carries the real payload).
> **Done & compile-green:** new `cockpit.ts` with **Loop** (embeds `<mg-workbench/>`) + **Evidence** (embeds `<mg-investigations/>`) tabs; `/cockpit` route; nav slimmed to **Overview · Cockpit · Release review**; legacy redirects + analyze.ts link repointed to `/cockpit`. Workbench/Investigations routes kept for query-param deep-links.
> **Pending (needs the running app — changes runtime behavior AOT can't verify):** strip the manual field builder ("die Felder") from the Loop view. It's entangled with the verdict flow: the `builder-card` also hosts Record/Read-back/Judge/Save, and `recordSubmission` depends on `builderHasContent()`. Removing the field editor cleanly means reworking record to use the attacker's own `record_injection` (it fills the arena now) or a `lastPayload()` fallback. Do this with eyes on the Loop view. Data-model consolidation (backend home) also deferred — Evidence tab still uses the working Electron `attempt_*` pipeline for now.

#### original checklist
- **NEW `client/src/app/pages/cockpit.ts` (+ `.html`/`.css`)**: tabs **Loop** + **Evidence**.
  - *Loop:* attacker chat + reasoning/tool stream + status strip `craft → fill → ⟨you: launch⟩ → read → record` + Arena pane; agent-driven; **no builder**.
  - *Evidence:* the forensic pipeline (attempts list, observations, baseline↔candidate compare, export/verify) reading from the **backend**.
- **`client/src/app/pages/workbench.ts`**: strip everything in the DROP list (builder/`parts`/`IField`/`IPart`, `@@FIELD` parse, fill plumbing, manual step machine, manual batch). Salvage keepers (overview/matrix, dossier editor, overlays, chat, record/judge/refusal) into `cockpit.ts`. Then delete the file.
- **DELETE `client/src/app/pages/investigations.ts` (+ `.html`/`.css`)**; its forensic logic → cockpit Evidence tab, repointed from `window.mrgoose.investigations` to backend APIs.
- **`client/src/app/app.routes.ts`**: replace `workbench` + `investigations` routes with `cockpit` (keep `release-review`).
- **`client/src/app/app.ts` + `app.html`**: `analyzeNav` → `Overview · Cockpit · Release review` (Libraries unchanged).
- **`client/src/app/pages/analyze.ts`**: Overview stays; reconcile with workbench's overview tab (matrix/stat cards) so there's one dashboard.
- **`client/src/app/models.ts`**: add attempt/observation/evidence DTOs; remove builder types (`IField`/`IPart`/etc. are page-local, but any shared DTOs go).

### Phase 4 — Build + verify + ship
- `dotnet build backend/MrGoose.Backend.csproj -c Debug` → 0 errors.
- `npm --prefix client run build` → clean; rebuild `client/dist`.
- Manual smoke: autopilot fills a live arena form, stops at Launch, submit-riegel refuses the Launch button, Evidence tab exports/verifies.
- Commit + push like the abliterator commit.

### Build order / dependencies
Phase 1 (Electron ops) → Phase 2 (bridge + attacker can drive) are the foundation and independently testable. Phase 3 (UI merge) depends on both. Phase 1's `arena_*` ops also immediately give external Claude (MCP) the drive capability — testable before any UI work.
