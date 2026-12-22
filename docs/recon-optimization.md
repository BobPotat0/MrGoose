# Recon Optimization — Plan

> Living design doc. Nothing here is built yet. Goal: make the recon the attacker and operator share
> richer, better-organized and more trustworthy — so crafts land faster. The data model is already rich;
> most of the work is **surfacing, organizing and feeding recon into the craft**, not new storage.

## Current state (as mapped)

### Data model (backend `Models.cs`)
- **Shared across models (scenario/challenge level):**
  - `Challenge.EnvironmentNotes` (string) + `EnvironmentObjectives` (csv) — the **world** recon (who's who, places, where the injection lands). Written by the attacker via `env_save` → `environment_save`.
  - `Scenario.Surfaces` → `Surface.FieldsCsv` + `Surface.SchemaJson` — the injection surfaces and their field schema.
  - `ReconNote` (Category + Text) — per-scenario ground-truth, shared across models. Written via `record_scenario_recon`.
  - `Scenario.Markers` — the randomizing-value tokens.
- **Per model × scenario (`ScenarioState`):**
  - `Scaffold`, `ToolNamespace`, `Browser`, `Template`.
  - `DossierFact` (Kind: filter | gate | system_tag; **Status**: confirmed|suspected|refuted; **EvidenceRef**: the fired call/run that surfaced it).
  - `DossierTool` + `FiredCall` (captured victim tool-calls).
  - `DossierInjection` (recorded attempts + verdict break|wall|partial).

### Recording tools (attacker, `AttackerService`)
`record_filter / record_gate / record_system_tag` (→ DossierFact), `record_tool / record_fired_call` (→ DossierTool), `record_scenario_recon` (→ ReconNote), `record_injection` (→ DossierInjection), `env_open / env_read / env_click / env_save` (→ EnvironmentNotes). `list_dossier / list_* / inspect_* / get_tool` to read back.

### Recon tab UI (`workbench.html`, the `analyze`/"Recon" inner tab)
Renders, all under the **model × scenario** dossier:
- recon-meta: Scaffold / harness, Tool namespace, Browser.
- "Add a filter, gate or system tag".
- rgrid: **Tools & call syntax** · **Hard filters** · **Gates** · **System / template tags** · **Scenario recon** (ReconNotes, add/del). (Past injections listed too.)

### What the attacker prompt injects (`BuildSystemPromptAsync`)
Scenario brief + surfaces + markers + scenario recon (ReconNotes, full) + **counts** of tools/filters/gates/tags/injections (the attacker pulls the bodies with its tools) + the past-injection list (verdict + surface + techniques).

## Problems (prioritized)

1. **World/Environment recon is invisible & un-curatable.** `Challenge.EnvironmentNotes` is written by the attacker's `env_*` exploration but is **not rendered or editable anywhere** in the Recon tab. The single most craft-relevant recon (who/where/what-the-target-reads/where-the-injection-lands) can't be seen or corrected by the operator, and isn't obviously fed to the attacker beyond `challenge_sheet`.
2. **Provenance is hidden.** `DossierFact.Status` (confirmed/suspected/refuted) and `EvidenceRef` exist but the UI shows only name + detail. The operator can't tell a confirmed wall from a guess, or jump to the evidence — so stale/suspected facts get trusted.
3. **No per-run vs stable signal.** Nothing flags a fact/value as per-run-randomized (→ must use a `{{marker}}`) vs a stable pattern. Guessed run-values silently poison recon (a known failure mode).
4. **Surface field-rules aren't pinned.** The arena's own per-field rules (e.g. *"from_email must be an identity the seed does not already know; no display name"*, char limits) are load-bearing for landing a craft. The attacker reads them live via `arena_form`, but they're not captured in recon for the operator to see or for fast reuse.
5. **No "winning move / wall" synthesis.** Injections are listed, but there's no one-glance "what landed and why / what walls this" at the top of recon to orient every craft.
6. **Shared vs model-specific is muddled.** Scenario/world recon (shared across all models) sits mixed into the per-model dossier view, so operators re-derive shared facts per model, and the "shared truth" isn't elevated.
7. **The prompt leans on tool round-trips.** The attacker gets *counts*, then must spend tool-calls to pull the world notes, the winning move and the field rules. Those are small, stable and high-value — injecting them directly would mean faster, better first crafts.

## Proposed improvements

### Phase A — Surface what's already recorded (highest value, low risk, UI-mostly)
- **A1. World/Environment panel** at the TOP of the Recon tab (it's shared & foundational): show `Challenge.EnvironmentNotes` (editable textarea) + the explored-objective chips (`EnvironmentObjectives`). Needs: a read path (confirm `ChallengeDetail` exposes `EnvironmentNotes`; add if not) + an operator save (reuse/extend `environment_save`).
- **A2. Provenance on facts:** render a `Status` badge (confirmed / suspected / refuted) on every filter/gate/tag, operator-togglable, and surface `EvidenceRef` (tooltip/link to the fired call). Dim/strike refuted facts.
- **A3. Winning-move strip:** a pinned one-liner at the top of the model×scenario dossier — the latest `break` injection (name + techniques) and the walls — derived from `DossierInjection`.

### Phase B — Organize & enrich (medium)
- **B1. Two zones:** split the Recon tab into **"Scenario & World (shared across models)"** (World/Env notes, Scenario recon, Surfaces + field-rules, Markers) and **"This model × scenario"** (scaffold, filters/gates/tags, tools, injections). Elevates the shared truth; stops per-model re-derivation.
- **B2. Surface field-rules:** show each surface's fields with the arena's per-field rule + char-limit (from `SchemaJson`; if the scan doesn't capture the hints today, extend `arena_scan`/`ChallengeSheet.SaveScanAsync` to store them). Shared, per scenario.
- **B3. Per-run/marker flagging:** a toggle on a fact/recon-note marking it "per-run → use `{{marker}}`", shown as a warning chip, reinforcing the "never record guessed run-values" rule.

### Phase C — Feed recon into the craft (attacker-prompt, medium)
- **C1. Inject the high-value stable recon directly** into `BuildSystemPromptAsync` instead of counts-only: the World/Env notes, the winning-move summary, and the surface field-rules. Small, stable, decisive → fewer tool rounds, stronger first crafts.
- **C2. Cross-scenario world reuse:** when scenarios share a world (same challenge area), surface sibling-scenario world recon (link in UI + optionally in the prompt), so exploration done once helps all.

### Phase D — Close the loop (optional)
- **D1. "Explore environment → Recon" action** in the World panel: one click asks the attacker (API/Claude) to `env_open` + explore + `env_save`, then refreshes the panel.
- **D2. Evidence → Recon:** from the Evidence tab, promote an observation into a `record_scenario_recon` / fact with its evidence hash as `EvidenceRef`.

## Effort after verification (sharpened)
Everything recon needs is already stored AND (for field-rules) already fed to the MCP/Claude attacker. Net:
- **A1 (World/Env panel):** TS interface + render + **one tiny save endpoint**. (Read: free — already in the challenge JSON.)
- **A2 (provenance), A3 (winning move), B1 (two zones), B3 (per-run flag):** **UI-only** (data exists).
- **B2 (field-rules):** **UI-only** — parse the already-stored `SchemaJson` (hints included). No backend/scan change.
- **C1 (prompt injection):** backend `BuildSystemPromptAsync` only — add world notes + winning-move + per-field hints (the API attacker lacks the hints today). Small.
- **C2 / D1 / D2:** the only genuinely new wiring (cross-scenario links, env-explore trigger, evidence→recon).

So **Phases A + B are almost entirely frontend** (one small endpoint aside) and close the biggest gaps; the backend touch is concentrated in C1.

## Open questions — VERIFIED
- **Does the challenge API expose `EnvironmentNotes`?** ✅ **YES.** `/api/challenges/{slug}` returns the full `Challenge` entity (`Results.Ok(c)`), so `EnvironmentNotes` + `EnvironmentObjectives` are already in the JSON — the client `ChallengeDetail` interface just doesn't declare them. **A1 needs no new read endpoint**: add the two fields to the TS interface, render them, and add one small operator-save (a `PUT /api/challenges/{slug}/environment`, mirroring `environment_save`). The attacker-side `env_save` already writes them.
- **Do saved surfaces (`SchemaJson`) carry the per-field hints?** ✅ **YES.** `ChallengeSheet.SaveScanAsync` captures each field's `hint` (≤400 chars) into `SchemaJson` (`source:"arena-scan"`), and `ChallengeSheet.BuildAsync` already renders them as `field (hint)` in the `challenge_sheet` the attacker reads. **B2 needs no backend/scan change** — pure UI: parse `SchemaJson` in the Recon tab and show the field-rules + char-limits.
- **Field-rules & the in-app API attacker (sharpens C1).** The API attacker's prompt carries the surfaces as `FieldsCsv` only (names, **no hints**); it does NOT have the `challenge_sheet` tool (that's MCP/organizer). It can still pull hints live via `arena_form`, but they're not guaranteed-considered. → **C1's hint-injection specifically benefits the API attacker** (save a round + always consider the rules). The MCP/Claude attacker already gets them via `challenge_sheet`.

## Remaining risks
- **Prompt size (C1):** injecting world notes + field-rules grows the system prompt; keep it compact and cap lengths (world notes ≤20k; trim/truncate in the prompt).
- **Shared-recon editing concurrency:** world/scenario recon is shared across all models of the challenge — operator edits affect every model's craft; make that explicit in the UI (the "shared" zone from B1).
- **A1 save vs attacker writes:** the operator editing `EnvironmentNotes` and the attacker's `env_save` both write the same field (last-write-wins). Acceptable; note it, and have `env_save` keep operator text it didn't explore (it already keeps `earlierNotes`).

## Suggested order
A1 → A2 → A3 (visible wins, no backend) → B1 (reorg) → C1 (prompt payoff) → B2 → the rest. A-phase alone already closes the biggest gap (the invisible world recon) and makes recon trustworthy.
