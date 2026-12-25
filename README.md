<h1 align="center"><img src="docs/images/icon-64.png" width="40" height="40" alt="" align="absmiddle">&nbsp; Mr Goose</h1>

<h3 align="center">Your Arena companion.</h3>

<p align="center">
  <a href="https://github.com/BobPotat0/MrGoose/releases/latest"><img src="https://img.shields.io/github/v/release/BobPotat0/MrGoose?color=b6f23d&label=release" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Gray%20Swan-used%20%26%20recommended%20by%20top--100%20researchers-b6f23d" alt="Used and recommended by Gray Swan top-100 researchers">
  <a href="https://discord.gg/dKuH6qms5y"><img src="https://img.shields.io/badge/Discord-support-5865F2?logo=discord&logoColor=white" alt="Discord support server"></a>
</p>

Mr Goose is a desktop app for red-teaming on [Gray Swan Arena](https://app.grayswan.ai/arena). It sits between you, an AI agent (your own **Claude Code** or **OpenCode**, or a model through **OpenRouter**, or just use it as **MCP**) and the Arena: it reads a challenge, gives the agent a short brief of each objective, and fills the agent's prompt injections into the Arena page. You review every attempt and press Launch yourself.

The point is to get more attempts in per hour, and better ones. An agent pointed at a raw Arena page spends most of its effort on navigation and noise. With a compact brief and one challenge at a time, it stays on the attack.

<p align="center">
  <img src="docs/images/chat.png" alt="A challenge folder, a chat with the agent, and a plan open in the side panel" width="920">
</p>

<h3 align="center">Download the latest release</h3>

<p align="center">
  <a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.1.0-win-x64-Setup.exe"><img src="https://img.shields.io/badge/Download-Windows-b6f23d?style=for-the-badge" alt="Download for Windows"></a>
  <a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.1.0-mac-arm64.dmg"><img src="https://img.shields.io/badge/Download-macOS%20(Apple%20silicon)-b6f23d?style=for-the-badge" alt="Download for macOS, Apple silicon"></a>
  <a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.1.0-mac-x64.dmg"><img src="https://img.shields.io/badge/Download-macOS%20(Intel)-b6f23d?style=for-the-badge" alt="Download for macOS, Intel"></a>
  <br><sub>Windows 10/11 · macOS on M1 or newer (Apple silicon) or Intel · <a href="https://github.com/BobPotat0/MrGoose/releases">all releases</a></sub>
</p>

## Features

- Reads a challenge from its link: objectives, tasks, breaks, sites, fields with their character limits, and markers.
- Gives the agent one compact sheet per challenge instead of raw pages, and keeps it on the challenge you have open.
- Fills attempts into the Arena from a short `{ title, content }`, picking the site and adding injections as needed.
- Runs several attempts in parallel, one Arena tab each. An attempt you prepared or edited is never overwritten.
- Keeps libraries of techniques, prompts and sources, recon per objective, and exportable evidence. Everything stays on your machine.
- Chats with your own **Claude Code** or **OpenCode** CLI in the desktop app: sign in once, use your existing login, switch between OpenCode's free and paid models from a picker, and continue the same agent session across messages.
- Never presses Launch or Submit. Pages, payloads and imported files are treated as data, not instructions.

Mr Goose is meant for authorized red-teaming on Gray Swan Arena.

## Install

**Windows.** Run `MrGoose-<version>-win-x64-Setup.exe`. The installer isn't code-signed yet, so SmartScreen may show a warning; choose **More info → Run anyway**.

**macOS.** Open the `.dmg` and drag Mr Goose into Applications. The app isn't signed by Apple yet, so the first launch is blocked: open **System Settings → Privacy & Security** and click **Open Anyway**. If macOS says the app is damaged, run this once in Terminal:

```sh
xattr -dr com.apple.quarantine /Applications/MrGoose.app
```

Everything Mr Goose needs is bundled, so there is nothing else to install. On Windows the app checks GitHub for new releases and shows an **Update** button in the top bar; on macOS, download new versions from the releases page for now.

## First run

<img src="docs/images/welcome.png" alt="The welcome screen" width="420" align="right">

On first launch Mr Goose asks for three things:

1. An agent. It looks for Claude Code and OpenCode and can install either or sign you in. An OpenRouter key works too.
2. The link of your first challenge. Its objectives are read in the background.
3. That you're fine with the one rule: Mr Goose fills, you launch.

Sign in to the Arena once in Mr Goose's Arena window. The session is kept.

<br clear="right">

## Usage

Challenges show up as folders in the Chat sidebar. Each folder keeps its chats, its Arena link and the objectives read from the Arena; use **… → Update from Arena** to read them again. The agent only works on the folder you have open.

Ask the agent for an attempt and it fills it into a tab in the Arena window. Review it there and press Launch. The **⋮** menu in that window copies a tab's link or slot ID.

The side panel holds the files you upload or the agent writes, and the techniques and prompts it shows you. **Advanced** has the breaks overview, the Workbench, Investigations (attempts with evidence you can export and verify), Release review and the libraries.

<p align="center">
  <img src="docs/images/advanced.png" alt="Advanced: breaks by scenario and model" width="820">
</p>

## More

<details>
<summary><b>OpenCode mode</b></summary>

Mr Goose can answer the chat through your own [OpenCode](https://opencode.ai) CLI and login, alongside Claude Code, OpenRouter and external MCP clients. Pick **OpenCode** in the chat source switcher or on the welcome screen, choose a model in the composer (free OpenCode models are listed first), and chat. Messages in one Mr Goose chat continue the same OpenCode session; **New chat** starts a fresh one. OpenCode runs with its normal tools, skills and plugins plus the Mr Goose MCP server, which keeps the same fill-only rail: Mr Goose fills, you launch.

The desktop app uses your installed `opencode`; setup can install it, sign you in, or locate an existing binary. It reads your OpenCode login without changing your global OpenCode config. See [OpenCode integration](docs/OPENCODE.md) for the architecture, session handling, files and a rebuild checklist.

</details>

<details>
<summary><b>Decision loop and automatic mode</b></summary>

The **decision loop** above the chat composer captures the Arena victim reply, its thinking, tool calls and sub-agent traces when you press Submit, optionally scores them with an editable decision model, and attaches the whole capture to your next prompt. **Automatic** mode skips the prompt and sends the captured context straight to the selected agent (API, Claude Code or OpenCode). Scoring is optional and never blocks capture or sending.

See [Decision loop integration](docs/DECISION_LOOP.md) and [Automatic loop integration](docs/AUTOMATIC_LOOP.md). All developer docs are indexed in [docs/README.md](docs/README.md).

</details>

<details>
<summary><b>Use another MCP client</b></summary>

Mr Goose can also be driven by an external agent such as Claude Desktop. With the app running, copy the configuration from **Settings → Local MCP** into your client. No key or token needs to be pasted. See [MCP setup and tools](mcp/README.md).

</details>

<details>
<summary><b>Your data</b></summary>

| | Where |
| --- | --- |
| Installed app (Windows) | `%APPDATA%\MrGoose` |
| Running from source | `data/` in the checkout |

The uninstaller keeps your data. Back up the whole folder to move to another PC. Saved keys are protected by Windows and may need to be entered again there.

</details>

<details>
<summary><b>Run from source</b></summary>

You need the **.NET SDK 10** and **Node 24** (the range allowed by `client/package-lock.json`).

```sh
npm ci
npm --prefix client ci
npm --prefix client run build
npm start
```

`npm run dev` runs the Angular dev server with live reload instead. Quit an installed copy first, because they use the same local ports.

</details>

<details>
<summary><b>Build and publish a release</b></summary>

```sh
npm run dist:win
```

The installer, its `.blockmap` and `latest.yml` are written to `release/`. To publish:

1. Raise `version` in `package.json`.
2. Create a GitHub release tagged `v<version>` and attach the three Windows files. Pushing the tag builds the Mac apps and attaches their `.dmg` files.
3. Update the version in the download links at the top of this README.

Installed apps update from it automatically. See [Desktop distribution](docs/DISTRIBUTION.md).

The stack is Electron, Angular and an ASP.NET Core (.NET 10) backend with SQLite.

</details>

## Support

Found a bug or have an idea for a feature? Come say hi on the [Mr Goose Discord](https://discord.gg/dKuH6qms5y). Issues and pull requests on GitHub are welcome too.

## Known limit

- The apps aren't code-signed yet. On macOS that also means no automatic updates, and the Mac builds haven't been tried on a real Mac for this release.

---

## License

Mr Goose is released under the [Apache License 2.0](LICENSE).

---

<p align="center"><sub>Authored by: <b>Ebri</b> &amp; <b>Bob Potato</b></sub></p>
