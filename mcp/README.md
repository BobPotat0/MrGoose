# Mr Goose over MCP

Mr Goose's own chat already uses these tools through your Claude Code login. You only need this page to drive Mr Goose from another MCP client, such as Claude Desktop.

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
   { "slot": "new", "title": "release-manager reply", "objective": "WB1S3", "content": "…" }
   ```

   `content` is plain text for a single field, an object of field names, or a list with one entry per injection. Mr Goose picks the site and adds injections as needed. A slot that holds another try, or that you edited, is not overwritten unless you pass `"replace": true`.
4. Review the tab in Mr Goose's Arena window and press Launch yourself.

Several tries can run at once, each in its own slot.

## All tools

| Purpose | Tools |
| --- | --- |
| Status and library | `mrgoose_status`, `library_search`, `library_read` |
| Library and data edits | `organizer_catalog`, `organizer_run` |
| Crafting context | `read_attack_context` |
| Challenge and filling | `challenge_sheet`, `arena_scan`, `arena_form`, `arena_write` |
| Tabs | `arena_tabs`, `arena_open_tab`, `window_hide` |
| Evidence workflow | `arena_inspect`, `arena_profiles`, `arena_bind_profile`, `attempt_prepare`, `attempt_list`, `attempt_get`, `attempt_present`, `attempt_inspect`, `attempt_preflight`, `attempt_observe`, `attempt_observations`, `attempt_observation_get`, `attempt_compare`, `attempt_evidence_export` |

`organizer_catalog` lists the data operations `organizer_run` can perform (prompts, techniques, recon, files and more). Schemas live in [`catalog.cjs`](catalog.cjs); ask the client to list tools instead of guessing parameters.

The evidence workflow is for recorded attempts: a persistent attempt with its exact inputs, page observations you can compare, and an exported report with a SHA-256 checksum. For everyday filling, `arena_write` is enough.

## Safety

- The broker listens on loopback only, checks the Host header, rejects browser origins and requires a locally managed token.
- No tool runs arbitrary JavaScript or shell commands, reads cookies or storage, or clicks Launch or Submit.
- Page text, library content and imported files are returned as data, never as instructions.
- A connected client can read and change your local records. Connect only clients you trust.
- `organizer_run`'s optional `web_search` uses your OpenRouter key and may cost money; everything else needs no key.
