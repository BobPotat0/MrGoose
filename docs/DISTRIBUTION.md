# Desktop distribution

The app uses one source tree. Build on Windows for Windows x64; build on macOS for Apple Silicon or Intel; build on Linux for Linux x64. The scripts never publish or install the result.

## Build

Install a Node version allowed by `client/package-lock.json` and .NET SDK 10, then:

```sh
npm ci
npm --prefix client ci
npm run dist:win
# On a Mac:
npm run dist:mac
npm run dist:mac:intel
# On Linux:
npm run dist:linux
```

`MRGOOSE_DOTNET` can select an explicit dotnet executable. The script builds Angular, publishes a self-contained Release backend for the selected runtime and packages the app. End users do not need Node or .NET installed. `release/` contains installers; `build/backend/` is disposable staging. `--publish never` is always passed. The resource allowlist excludes the checkout, research corpus, local profile, database, credentials, logs and scratch files.

`node scripts/build-desktop.cjs win x64 --dir` (or `linux x64 --dir`) builds only the unpacked directory for smoke tests. The Linux `.AppImage` uses `electron-builder`'s static AppImage runtime (`toolsets.appimage: '1.0.3'`), so it mounts natively on modern FUSE 3 distributions (Ubuntu 24.04+, Debian 13+, Kali Rolling, Fedora) as well as FUSE 2 without requiring `libfuse2`; in FUSE-less containers use `APPIMAGE_EXTRACT_AND_RUN=1` (and signal the inner `mrgoose` process or close the window on shutdown), and on Ubuntu 24.04+ systems where AppArmor blocks unprivileged user namespaces for unintegrated AppImages pass `--no-sandbox` (the `.deb` package installs `/etc/apparmor.d/mrgoose` automatically).

## Local data

Development retains its existing `data/desktop`, `data/mcp` and backend Debug database. Installed builds store mutable files under the operating system's per-user MrGoose application-data directory:

- Windows: normally `%APPDATA%/MrGoose`.
- macOS: normally `~/Library/Application Support/MrGoose`.
- Linux: normally `$XDG_CONFIG_HOME/MrGoose` or `~/.config/MrGoose`.

The root contains `mrgoose.db`, `desktop/`, `mcp/`, `logs/`, `crashes/` and, when an existing database is first opened by a new application version, `backups/`. Updates replace application resources, not this directory. The uninstaller is configured to preserve it. Backup creation failure prevents schema changes; backups are not an automatic downgrade mechanism.

`MRGOOSE_DATA_DIR` selects an absolute, separate data root for isolated testing. `MRGOOSE_BACKEND_URL` and `MRGOOSE_RENDERER_PORT` allow test instances to avoid the normal local ports. Installed builds require their bundled renderer and never fall back to an Angular dev server.

### Import the existing checkout

Quit **both** applications first. Import into an empty destination before the installed app's first launch:

```powershell
node scripts/migrate-data.cjs --from D:\MrGoose --to "$env:APPDATA\MrGoose" --backend D:\MrGoose\release\win-unpacked\resources\backend\MrGoose.Backend.exe --apps-closed
```

```sh
# On Linux (.deb install):
node scripts/migrate-data.cjs --from ~/MrGoose --to ~/.config/MrGoose --backend /opt/MrGoose/resources/backend/MrGoose.Backend --apps-closed
```

This uses SQLite's backup API, including committed WAL content, then copies the browser profile and MCP records without caches or stale endpoint/lock files. It refuses nonempty destinations and preserves the source. Files are staged in a separate `.import-<id>` directory and renamed into place only when the import succeeds. A failed import leaves staging for recovery while preserving the destination. Copying a live browser profile is unsupported; the explicit flag acknowledges that both apps were closed.

Windows API keys and browser credentials can be bound to the original OS user/machine. Moving a profile to another OS or machine may require logging in and entering keys again. Treat the data directory and its backups as private.

## Updates and release process

Settings displays the app version and a manual **Check for updates** action. Checking does not download; download does not install. **Restart to update** requires explicit confirmation, closes the backend and browser tabs, and installs the downloaded release. No automatic installation on ordinary quit is enabled.

The configured provider is `BobPotat0/MrGoose` GitHub Releases. A commit or push alone does not update installed apps. A maintainer must create a higher-version release with the installer/archive, `latest.yml` / `latest-mac.yml` / `latest-linux.yml` and block maps produced by the packaging pipeline. No release has been published by this implementation. A missing/private/inaccessible feed produces an unavailable/error message, not a false up-to-date result. Never embed a GitHub access token in a distributed app; choose a public release feed or an authenticated distribution service if the source repository is private.

`.github/workflows/desktop-build.yml` builds platform artifacts on manual dispatch or version tags. Manual dispatch accepts an optional `platform` filter (`all`, `linux`, `win`, `mac`) and an optional `release_tag` (matching `v<package.json version>`, e.g. `v1.1.0`) to backfill a platform's installers onto an existing release tag; when `release_tag` is empty, manual runs only upload workflow artifacts and never publish. On a version tag (or manual dispatch with `release_tag`), the jobs attach their platform installers (`.exe`/`.blockmap`/`latest.yml`, `.dmg`, and `.AppImage`/`.deb`/`latest-linux.yml`) to the GitHub release for that tag (the release is created if needed). Configure signing secrets in the repository before distributing publicly. Mac apps require consistent Developer ID signing and Apple notarization for normal public installation and automatic updates; Windows packages should also be signed. Locally produced unsigned packages are for internal testing. On Linux, self-update is supported for `.AppImage` builds via `latest-linux.yml`; `.deb` installations update through your package manager. macOS builds and updater installation must be verified on actual Macs.

The validation branch `codex/desktop-distribution` also triggers the workflow on push. Apple Silicon uses `macos-15`; Intel uses `macos-15-intel`; Linux x64 uses `ubuntu-latest`. Each job verifies its native architecture and builds its package. A CI build does not replace manual DMG/Gatekeeper/Keychain checks or a signed upgrade test.

New macOS and Linux API keys use AES-GCM with a random key wrapped by Electron's OS Keychain-backed safeStorage API (Keychain on macOS; GNOME Keyring or KWallet on Linux). Only the wrapped key is persisted; the unwrapped key is supplied to the local sidecar at launch. Missing secure storage fails closed for key storage (on Linux, Electron 45.2.1's `isAsyncEncryptionAvailable()` can return `true` even on `basic_text` or missing DBus, so Linux explicitly checks `isEncryptionAvailable()` and rejects `basic_text` rather than falling back to hardcoded-key `v10` ciphertext; without an unlocked keyring, the app still launches for Claude Code / MCP / Arena workflows). On Linux when `kwalletrc` explicitly sets `[Wallet]` `Enabled=false` and `$XDG_RUNTIME_DIR/keyring/control` exists (with no explicit `--password-store` switch or password-store env override), the app auto-selects `--password-store=gnome-libsecret` to use the running GNOME Keyring. Windows retains DPAPI. Legacy stored formats remain readable for migration; they are not silently rewritten. Back up the complete data root, not just SQLite, on platforms using the wrapped key.

Arena operations remain fill/read only. Packaging does not enable automated submission, strategy changes, corpus integration or a swarm.
