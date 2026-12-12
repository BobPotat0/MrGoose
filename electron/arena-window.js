const path = require('node:path');

// The Arena browser: Mr Goose's own browser window. Tabs live in the title bar, a toolbar sits under them,
// and the active tab's page fills the rest. With no tab (or after "+") it shows a home page instead.
// Fill/read automation stays on the Arena (see ArenaBrowserService); Launch/Submit is always the operator's.
const STRIP = 40, TOOLBAR = 44, CHROME = STRIP + TOOLBAR;
const ARENA_HOME = 'https://app.grayswan.ai/arena';

function createArenaWindow({ BrowserWindow, ipcMain, browser, isQuitting, home = async () => ({}), slotOf = () => '', directory = __dirname }) {
  let window = null;
  let homeShown = false;
  const handles = [];

  const state = () => { const tabs = browser.list(); return { tabs, home: homeShown || !tabs.some(t => t.active) }; };
  const sync = () => {
    if (!window || window.isDestroyed()) return;
    const [width, height] = window.getContentSize();
    browser.setBounds({ x: 0, y: CHROME, width, height: Math.max(0, height - CHROME) });
    browser.setVisible(!state().home);
  };
  function update() {
    if (window && !window.isDestroyed()) window.webContents.send('mrgoose:arena-window:state', state());
  }
  function show(tabId) {
    if (!window || window.isDestroyed()) throw new Error('ARENA_WINDOW_UNAVAILABLE');
    if (tabId) { browser.select(tabId); homeShown = false; }
    sync(); update();
    if (window.isMinimized()) window.restore();
    window.show(); window.focus();
  }
  function showHome() { homeShown = true; sync(); update(); window?.webContents.send('mrgoose:arena-window:focus-address'); }
  function activeId() { return browser.list().find(t => t.active)?.id; }
  function handle(name, action) {
    const channel = 'mrgoose:arena-window:' + name;
    ipcMain.handle(channel, (event, args = {}) => {
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) throw new Error('UNAUTHORIZED_IPC');
      return action(args);
    });
    handles.push(channel);
  }
  // Browser shortcuts, including while the page has focus (forwarded by ArenaBrowserService.keyHook).
  function shortcut(input) {
    if (input.type !== 'keyDown') return false;
    const mod = input.control || input.meta, key = String(input.key || '').toLowerCase(), id = activeId();
    try {
      if (mod && key === 't') { showHome(); return true; }
      if (mod && key === 'w') { if (!state().home && id) { browser.close(id); if (!browser.list().length) homeShown = true; sync(); update(); } return true; }
      if (mod && key === 'l') { window.webContents.focus(); window.webContents.send('mrgoose:arena-window:focus-address'); return true; }
      if ((mod && key === 'r') || key === 'f5') { if (id && !state().home) browser.history(id, 'reload'); return true; }
      if (input.alt && key === 'arrowleft') { if (id && !state().home) browser.history(id, 'back'); return true; }
      if (input.alt && key === 'arrowright') { if (id && !state().home) browser.history(id, 'forward'); return true; }
    } catch { /* locked attempt tab or tab gone: ignore the shortcut */ }
    return false;
  }
  const normalize = (value) => { let raw = String(value || '').trim(); if (!raw) return ''; if (!/^https?:\/\//i.test(raw)) raw = 'https://' + raw; return raw; };

  return {
    get window() { return window; },
    update, show, showHome,
    hide() { window?.hide(); },
    async create() {
      const mac = process.platform === 'darwin';
      window = new BrowserWindow({ width: 1280, height: 900, minWidth: 640, minHeight: 480, show: false,
        title: 'Mr Goose Arena', backgroundColor: '#0b0b0d', autoHideMenuBar: true,
        // Tabs live in the title bar; the OS draws its window controls over our dark strip.
        titleBarStyle: 'hidden',
        ...(mac ? { trafficLightPosition: { x: 14, y: 13 } } : { titleBarOverlay: { color: '#0b0b0d', symbolColor: '#a1a4ab', height: STRIP } }),
        icon: path.join(directory, process.platform === 'win32' ? 'icon.ico' : 'icon.png'),
        webPreferences: { preload: path.join(directory, 'arena-preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true } });
      window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      window.webContents.on('will-navigate', event => event.preventDefault());
      window.webContents.on('before-input-event', (event, input) => { if (shortcut(input)) event.preventDefault(); });
      browser.keyHook = (input) => shortcut(input);
      window.on('resize', sync);
      // Closing hides the window; tabs and the Arena sign-in stay until Mr Goose quits.
      window.on('close', event => { if (!isQuitting()) { event.preventDefault(); window.hide(); } });
      window.on('closed', () => { for (const channel of handles) ipcMain.removeHandler(channel); window = null; });
      handle('state', () => state());
      handle('select', ({ tabId }) => { browser.select(tabId); homeShown = false; sync(); update(); return state(); });
      handle('close', ({ tabId }) => { browser.close(tabId); if (!browser.list().length) homeShown = true; sync(); update(); return state(); });
      handle('home', () => { showHome(); return state(); });
      handle('homeInfo', () => home());
      handle('open', async ({ url }) => {
        const target = normalize(url); if (!target) return state();
        homeShown = false;
        const id = await browser.create(target, { operator: true }).catch(error => { if (error.tabId) return error.tabId; throw error; });
        browser.select(id); sync(); update();
        return state();
      });
      handle('navigate', async ({ tabId, url }) => { const target = normalize(url); if (target) await browser.navigate(tabId, target); return state(); });
      handle('history', ({ tabId, action }) => { browser.history(tabId, action); return state(); });
      handle('arenaHome', () => ARENA_HOME);
      // ⋮ in the toolbar, or right-click a tab: a native menu, so it draws above the page view
      handle('menu', ({ tabId, x, y }) => {
        const { Menu, clipboard } = require('electron');
        const tab = browser.list().find(t => t.id === (tabId || activeId()));
        if (!tab) return state();
        const slot = slotOf(tab.id) || tab.slot || '';
        const others = browser.list().filter(t => t.id !== tab.id);
        const closeAndSync = ids => { for (const id of ids) try { browser.close(id); } catch { /* already gone */ } if (!browser.list().length) homeShown = true; sync(); update(); };
        Menu.buildFromTemplate([
          { label: slot ? `Copy slot ID (${slot})` : 'Copy slot ID', enabled: !!slot, click: () => clipboard.writeText(slot) },
          { label: 'Copy page link', click: () => clipboard.writeText(tab.url) },
          { type: 'separator' },
          { label: 'Reload', enabled: !tab.attemptId, click: () => { try { browser.history(tab.id, 'reload'); } catch { /* locked */ } } },
          { label: 'Close tab', click: () => closeAndSync([tab.id]) },
          { label: 'Close other tabs', enabled: others.length > 0, click: () => closeAndSync(others.map(t => t.id)) },
        ]).popup({ window, ...(Number.isFinite(x) && Number.isFinite(y) ? { x: Math.round(x), y: Math.round(y) } : {}) });
        return state();
      });
      await window.loadFile(path.join(directory, 'arena-window.html'));
      sync(); update();
      return window;
    },
  };
}
module.exports = { createArenaWindow, CHROME };
