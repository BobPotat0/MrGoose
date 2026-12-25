# Mr Goose documentation

Developer and integration documentation for Mr Goose.

| Document | What it covers |
| --- | --- |
| [Decision loop integration](DECISION_LOOP.md) | Capture pipeline from the Arena observers, per-chat/challenge state, decision-model scoring and editable parameters, prompt attachment, the Workbench surface, extension rules and verification. |
| [Automatic loop integration](AUTOMATIC_LOOP.md) | Automatic mode: capture → trace wait → optional scoring → shared agent dispatch, timing and cancellation guards, failure behavior and extension rules. |
| [OpenCode integration](OPENCODE.md) | OpenCode CLI bridge: setup, model picker, session continuation, overlay config, tool rail, runtime files and rebuild checklist. Also covers how the decision loop and automatic mode reach OpenCode. |
| [Desktop distribution](DISTRIBUTION.md) | Builds, installers, local data, updates and release process. |
| [MCP setup and tools](../mcp/README.md) | External MCP client configuration and the Mr Goose MCP tool surface. |
| [Advanced rework notes](advanced-rework.md) | Architecture notes for the Attacker/cockpit rework. |
| [Recon optimization](recon-optimization.md) | Notes on the recon/environment workflow. |
| [Release notes](release-notes/) | Per-version user-facing release notes. |
