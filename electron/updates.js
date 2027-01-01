const fs = require('node:fs');
const path = require('node:path');

function createUpdater({ app, beforeInstall, getWindow, engine, onChange = () => {}, env = process.env }) {
  let state = { state: 'unavailable', message: 'Updates are available in release builds.' };
  // Development only (never in an installed app): MRGOOSE_UPDATE_PREVIEW=1 shows the update pop-up with sample data,
  // so its three states can be looked at without publishing a release. Nothing is downloaded or installed.
  if (!app.isPackaged && env.MRGOOSE_UPDATE_PREVIEW === '1') {
    const set = next => { state = next; try { onChange(state); } catch { /* window gone */ } };
    const sample = { version: '9.9.9', from: typeof app.getVersion === 'function' ? app.getVersion() : '', message: '' };
    state = { state: 'available', ...sample };
    return { status: () => state, check: async () => state, install: async () => false,
      download: async () => { if (state.state !== 'available') return state; set({ ...sample, state: 'downloading', percent: 0 });
        let percent = 0; const timer = setInterval(() => { percent += 20; if (percent >= 100) { clearInterval(timer); set({ ...sample, state: 'ready', message: 'Ready to restart.' }); } else set({ ...sample, state: 'downloading', percent }); }, 600);
        return state; } };
  }
  if (app.isPackaged && process.platform === 'linux' && !env.APPIMAGE) {
    state = { state: 'unavailable', message: 'Updates are available in AppImage builds or via your package manager.' };
    return { status: () => state, check: async () => state, download: async () => state, install: async () => false };
  }
  // The Mac builds are not signed yet, and an unsigned Mac app cannot update itself; the releases carry no Mac feed either.
  // Say where the new version is instead of failing the check.
  if (app.isPackaged && process.platform === 'darwin') {
    state = { state: 'unavailable', message: 'This Mac build does not update itself. Download new versions from the releases page.' };
    return { status: () => state, check: async () => state, download: async () => state, install: async () => false };
  }
  if (!app.isPackaged || !fs.existsSync(path.join(process.resourcesPath, 'app-update.yml'))) {
    return { status: () => state, check: async () => state, download: async () => state, install: async () => false };
  }
  const updater = engine || require('electron-updater').autoUpdater;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;
  updater.allowPrerelease = false;
  updater.allowDowngrade = false;
  state = { state: 'idle', message: '' };
  const set = next => { state = next; try { onChange(state); } catch { /* window gone */ } };
  // what the pop-up shows: the new version and the one running
  let about = {};
  updater.on('update-available', info => { about = { from: typeof app.getVersion === 'function' ? app.getVersion() : '' }; set({ state: 'available', version: info.version, message: '', ...about }); });
  updater.on('update-not-available', () => set({ state: 'current', message: 'You are up to date.' }));
  updater.on('download-progress', info => set({ ...state, state: 'downloading', percent: Math.round(info.percent) }));
  updater.on('update-downloaded', info => set({ state: 'ready', version: info.version, message: 'Ready to restart.', ...about }));
  // Do not expose provider URLs, credentials or raw network errors in the renderer.
  updater.on('error', () => set({ state: 'error', message: 'Could not fetch the release. Try again later.' }));
  return {
    status: () => state,
    async check() {
      if (['checking', 'downloading', 'ready'].includes(state.state)) return state;
      set({ state: 'checking', message: '' });
      try { await updater.checkForUpdates(); } catch { set({ state: 'error', message: 'No accessible release feed. Try again after a release is published.' }); }
      return state;
    },
    async download() {
      if (state.state !== 'available') return state;
      set({ ...state, state: 'downloading', percent: 0 });
      try { await updater.downloadUpdate(); } catch { set({ state: 'error', message: 'Download failed. Check for updates to retry.' }); }
      return state;
    },
    /** `confirmed`: the operator already pressed "Restart now" in the app's own pop-up, so the system question is skipped. */
    async install(confirmed = false) {
      if (state.state !== 'ready') return false;
      if (confirmed === true) { await beforeInstall(); updater.quitAndInstall(false, true); return true; }
      const { dialog } = require('electron');
      const answer = await dialog.showMessageBox(getWindow(), { type: 'question', buttons: ['Later', 'Restart and update'], defaultId: 0, cancelId: 0,
        title: 'Update MrGoose', message: 'Restart to install the update?', detail: 'Active model requests and browser tabs will close. Saved libraries and conversations stay in your data directory.' });
      if (answer.response !== 1) return false;
      await beforeInstall(); updater.quitAndInstall(false, true); return true;
    },
  };
}
module.exports = { createUpdater };
