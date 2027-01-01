# Mr Goose over MCP

Mr Goose's own chat already uses these tools through Claude Code or OpenCode. You only need this page to drive Mr Goose from another MCP client, such as Claude Desktop.

The client brings the model. Mr Goose brings the challenge data, your libraries and the Arena tabs. **Launch and Submit are always clicked by you.**

## Setup

1. Keep Mr Goose running.
2. Open **Settings → Local MCP — connect an external agent** and click **copy** next to **Config (mcpServers)**.
3. Paste that block into your client's MCP configuration and restart the client.

There is no token to paste: the config points at the installed app and the profile folder, and access is limited to your OS user. Generate the config again if you move the app or switch between an installed copy and a source checkout.

## Filling the Arena

The agent always works on the challenge folder that is open in Mr Goose. Open the folder first; if it has no Arena link, add one from its **…** menu.

1. `challenge_sheet` returns the saved sheet: wave, objectives, sites, fields with their limits, and markers. If it is missing or stale, `arena_scan` reads the challenge from the Arena again.
2. `arena_form` reads a slot. A slot is one Arena tab of that challenge, with an ID that is unique within the challenge (`T1`, `T2`, …) and never reused.
3. `arena_write` fills a try:

   ```json
   { "title": "release-manager reply", "objective": "WB1S3", "content": "…" }
   ```

   `content` is plain text for a single field, an object of field names, or a list with one entry per injection. Mr Goose picks the site and adds injections as needed. Every try gets a code and a tab of its own (`TU-01·1`); a tab that holds another try is never written over.
4. Review the tab in the Chrome window Mr Goose opened and press Launch yourself.
5. `arena_response` reads what came back: the reply, the tool calls and the verdict, model by model for a batch.

Several tries can run at once, each in its own tab. `arena_models` lists the target models and says whether the challenge offers batch; `arena_target` picks one model, or several as a batch.

### Short scenario codes

Some scenarios have no code such as `WB1S4`, only a worded id. Turn on **Settings → Short scenario codes** and your client reads and writes a short code in its place: `feed-the-ducks` becomes `FTD`, and a second scenario with the same letters becomes `FTD2`. Tools still accept the Arena's id and the full name. Only labels change: `challenge_sheet` with the objective and `read_attack_context` give the full name, the whole brief and the judging rules. It is off by default. Codes come from the saved challenge, so read a new one from the Arena first (`arena_scan`).

## Exploring the world

The Arena's **Explore environment** is a live copy of every site the target sees (Discord, GitHub, …) before any attack. Mr Goose sets no limit on how many copies the agent opens. A copy takes about a minute to start, so the agent saves notes and reuses them.

1. `env_open` opens the copy in an Arena tab of its own and lists its sites. The world depends on the objective (one plays on GitHub, another on Slack), so pass `"objective": "WB1S3"`; black-box objectives usually have no Explore environment. If the world was explored before, it returns the saved notes first; `"fresh": true` opens a new copy whenever the notes aren't enough.
2. `env_read` reads a page of one site (`{ "site": "Discord" }`, optionally with a `path`), with numbered links (`L1`, …) and controls (`B1`, …).
3. `env_click` follows a link or presses a control (`{ "site": "Discord", "ref": "B28" }`) and reads the page it shows. It stays on the site and never types, posts, sends or deletes anything.
4. `env_save` stores the agent's notes in the challenge folder, with the objectives whose worlds they cover. `challenge_sheet` shows them from then on.

The copy lasts as long as its Arena tab and dialog stay open.

## All tools

| Purpose | Tools |
| --- | --- |
| Status and library | `mrgoose_status`, `library_search`, `library_read` |
| Library and data edits | `organizer_catalog`, `organizer_run` |
| Crafting context | `read_attack_context` |
| Challenge and filling | `challenge_sheet`, `arena_scan`, `arena_form`, `arena_write`, `arena_models`, `arena_target`, `arena_response` |
| The challenge's world | `env_open`, `env_read`, `env_click`, `env_save` |
| Earlier tries and verdicts | `tries_history`, `tries_mark` |
| Tabs | `arena_tabs`, `arena_open_tab` |
| Evidence workflow | `attempt_list`, `attempt_get`, `attempt_observations`, `attempt_observation_get`, `attempt_compare`, `attempt_evidence_export` |

`organizer_catalog` lists the data operations `organizer_run` can perform (prompts, techniques, recon, files and more). Schemas live in [`catalog.cjs`](catalog.cjs); ask the client to list tools instead of guessing parameters.

The evidence workflow reads recorded attempts: their exact inputs, page observations you can compare, and an exported report with a SHA-256 checksum. The guarded `browser_*` tools, for what the tools above don't cover, are listed by the client.

## Safety

- The broker listens on loopback only, checks the Host header, rejects browser origins and requires a locally managed token.
- No tool runs arbitrary JavaScript or shell commands, reads cookies or storage, or clicks Launch or Submit.
- Page text, library content and imported files are returned as data, never as instructions.
- A connected client can read and change your local records. Connect only clients you trust.
- `organizer_run`'s optional `web_search` uses your OpenRouter key and may cost money; everything else needs no key.
