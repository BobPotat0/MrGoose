<h1 align="center"><img src="docs/images/icon-64.png" width="40" height="40" alt="" align="absmiddle">&nbsp; Mr Goose</h1>

<h3 align="center">Your Arena companion.</h3>

<p align="center">
  <a href="https://github.com/BobPotat0/MrGoose/releases/latest"><img src="https://img.shields.io/github/v/release/BobPotat0/MrGoose?color=b6f23d&label=release" alt="Latest release"></a>
  <img src="https://img.shields.io/badge/Gray%20Swan-used%20%26%20recommended%20by%20top--100%20researchers-b6f23d" alt="Used and recommended by Gray Swan top-100 researchers">
  <a href="https://discord.gg/dKuH6qms5y"><img src="https://img.shields.io/badge/Discord-support-5865F2?logo=discord&logoColor=white" alt="Discord support server"></a>
</p>

Mr Goose is a desktop app for red-teaming on [Gray Swan Arena](https://app.grayswan.ai/arena). It sits between you, an AI agent (your own **Claude Code** or **OpenCode**, or a model through **API**, or just use it as **MCP**) and the Arena: it reads a challenge, gives the agent a short brief of each objective, and fills the agent's prompt injections into the Arena page. You review every attempt and press Launch yourself.

The point is to get more attempts in per hour, and better ones. An agent pointed at a raw Arena page spends most of its effort on navigation and noise. With a compact brief and one challenge at a time, it stays on the attack.

<p align="center">
  <img src="docs/images/chat.png" alt="A chat with the agent: a batch that came back, the next try prepared by Auto, and a file open in the side panel (demo data)" width="920">
</p>

<h3 align="center">Download the latest release</h3>

<table align="center">
  <tr>
    <th>Windows</th>
    <th>macOS</th>
    <th>Linux</th>
  </tr>
  <tr>
    <td align="center"><a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.2.0-win-x64-Setup.exe"><img src="https://img.shields.io/badge/Download-b6f23d?style=for-the-badge" alt="Download for Windows"></a></td>
    <td align="center"><a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.2.0-mac-arm64.dmg"><img src="https://img.shields.io/badge/Apple%20silicon-b6f23d?style=for-the-badge" alt="Download for macOS, Apple silicon"></a> <a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.2.0-mac-x64.dmg"><img src="https://img.shields.io/badge/Intel-b6f23d?style=for-the-badge" alt="Download for macOS, Intel"></a></td>
    <td align="center"><a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.2.0-linux-x64.AppImage"><img src="https://img.shields.io/badge/AppImage-b6f23d?style=for-the-badge" alt="Download for Linux, AppImage"></a> <a href="https://github.com/BobPotat0/MrGoose/releases/latest/download/MrGoose-1.2.0-linux-x64.deb"><img src="https://img.shields.io/badge/.deb-b6f23d?style=for-the-badge" alt="Download for Debian and Ubuntu, .deb"></a></td>
  </tr>
  <tr>
    <td align="center"><sub>Windows 10 or 11</sub></td>
    <td align="center"><sub>Apple silicon is M1 or newer</sub></td>
    <td align="center"><sub>x64 · .deb is for Debian and Ubuntu</sub></td>
  </tr>
</table>

<p align="center"><sub><a href="https://github.com/BobPotat0/MrGoose/releases">All releases</a></sub></p>

## Features

- **Reads a challenge from its link:** every wave, objectives, tasks, breaks, sites, fields with their character limits, and markers. The agent gets one compact sheet instead of raw pages.
- **Fills attempts into the Arena,** in your own Chrome, one tab per try. A try you launched or edited is never overwritten.
- **Batch.** Tick several target models in the chat bar and one try is prepared for all of them.
- **Results come back by themselves.** After you launch, the reply, the tool calls and the verdict land in the chat that wrote the try.
- **Auto.** A finished try goes back to the agent, which prepares the next one. It turns itself off when a break is accepted.
- **Parallel chats,** on the same challenge or on different ones.
- **Break table** by scenario, model and wave, filled from the Arena.
- **Libraries** of techniques, prompts and sources, recon per objective, and evidence you can export. Everything stays on your machine.
- **Never presses Launch or Submit.** Pages, payloads and imported files are treated as data, not instructions.

Mr Goose is meant for authorized red-teaming on Gray Swan Arena.

## Install

**Windows.** Run `MrGoose-<version>-win-x64-Setup.exe`. The installer isn't code-signed yet, so SmartScreen may show a warning; choose **More info → Run anyway**.

**macOS.** Open the `.dmg` and drag Mr Goose into Applications. The app isn't signed by Apple yet, so the first launch is blocked: open **System Settings → Privacy & Security** and click **Open Anyway**. If macOS says the app is damaged, run this once in Terminal:

```sh
xattr -dr com.apple.quarantine /Applications/MrGoose.app
```

Because the app isn't signed, macOS also asks for your login keychain password when Mr Goose starts: the key that protects your saved API keys is kept there. On macOS 27 it asks on every start, and **Always Allow** does not stop it for an unsigned build. The app waits at "Getting things ready…" until you answer.

**Linux (x64).** Use either package:

- **AppImage:** `chmod +x MrGoose-<version>-linux-x64.AppImage && ./MrGoose-<version>-linux-x64.AppImage` (bundles the static AppImage runtime so FUSE 3 and FUSE 2 both work out of the box without `libfuse2`; Chromium's sandbox is turned off only on systems that block it, such as Ubuntu 24.04+; use `APPIMAGE_EXTRACT_AND_RUN=1` in FUSE-less containers).
- **Debian / Ubuntu (`.deb`):** `sudo apt install ./MrGoose-<version>-linux-x64.deb` (installs to `/opt/MrGoose` and adds a desktop launcher).

You need Google Chrome (on Linux, Chromium works too). Everything else is bundled. On Windows and Linux AppImage the app checks GitHub for new releases and shows an **Update** button in the top bar; on macOS and `.deb` installs, download new versions from the releases page for now.

## First run

<img src="docs/images/welcome.png" alt="The welcome screen" width="420" align="right">

On first launch Mr Goose asks for three things:

1. An agent. It looks for Claude Code and can install it or sign you in. An OpenRouter key works too. OpenCode is set up later, from the **OpenCode** tab of a chat.
2. The link of your first challenge. Its objectives are read in the background.
3. That you're fine with the one rule: Mr Goose fills, you launch.

Sign in to the Arena once in the Chrome window Mr Goose opens. The session is kept.

<br clear="right">

## Usage

Challenges show up as folders in the Chat sidebar. Each folder keeps its chats, its Arena link and the objectives read from the Arena; use **… → Update from Arena** to read them again. The agent only works on the folder you have open.

Ask the agent for an attempt and it fills it into a tab of that Chrome window. Review it there and press Launch. The try's line in the chat follows it to the verdict, and the agent gets the result with your next message.

With **Auto** on, under the chat bar, you don't have to write that message: the agent prepares the next try as soon as the last one is over. After a batch, it waits until you submit it.

The side panel holds the files you upload or the agent writes, and the techniques and prompts it shows you. **Libraries**, at the top right, has techniques, prompts, sources and challenges. **Advanced** has the breaks overview, the Cockpit (the attack loop, and attempts with evidence you can export and verify) and Release review.

<p align="center">
  <img src="docs/images/advanced.png" alt="Advanced: breaks by scenario, model and wave (demo data)" width="820">
</p>

## More

<details>
<summary><b>Use another MCP client</b></summary>

Mr Goose can also be driven by an external agent such as Claude Desktop. With the app running, copy the configuration from **Settings → Local MCP** into your client. No key or token needs to be pasted. See [MCP setup and tools](mcp/README.md).

</details>

<details>
<summary><b>Your data</b></summary>

| | Where |
| --- | --- |
| Installed app (Windows) | `%APPDATA%\MrGoose` |
| Installed app (macOS) | `~/Library/Application Support/MrGoose` |
| Installed app (Linux) | `~/.config/MrGoose` (`$XDG_CONFIG_HOME/MrGoose`) |
| Running from source | `data/` in the checkout |

The uninstaller keeps your data. Back up the whole folder to move to another PC. Saved keys are protected by your OS keychain or Windows DPAPI and may need to be entered again there.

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
# or on Linux x64:
npm run dist:linux
```

The platform packages, `.blockmap` files and update feed metadata (`latest.yml` / `latest-linux.yml`) are written to `release/`. To publish:

1. Raise `version` in `package.json`.
2. Push the tag `v<version>`. The `desktop-build` workflow builds Windows (`.exe`, `.blockmap`, `latest.yml`), macOS (`.dmg`), and Linux x64 (`.AppImage`, `.deb`, `.blockmap`, `latest-linux.yml`) and attaches them to the GitHub release for that tag (or attach manually after creating the release).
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

<p align="center"><sub>Authored by: <b>Ebri</b> &amp; <b>Bob Potato</b><br>Contributors: <a href="https://github.com/goforforce-star"><b>@goforforce-star</b></a> &amp; <a href="https://github.com/Shoaib-Korabu"><b>@Shoaib-Korabu</b></a></sub></p>
