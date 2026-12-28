// Chrome mirror: lets the phone see and touch the agent's shared Playwright Chrome (the browser LocalControl
// actually drives for craft ops), as pseudo-tabs with a virtual WebContents for RemoteControl's capture loop.
//
// HARD RAILS: this only screenshots the real Chrome and translates the phone's raw touch into coordinate
// mouse events (browser_mouse_click_xy / browser_mouse_move_xy). There is no selector, no semantic action and
// no launch/submit call anywhere here — the human's finger decides what gets clicked.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const VIEWPORT_DEFAULT = { width: 1280, height: 720 };
// Chrome screenshots go through the shared MCP server; keep the cadence gentle so the desktop
// browser never visibly churns and the agent's own work is never starved.
const FRAME_MS = 1100;

function loadNativeImage() {
  try { return require('electron').nativeImage; } catch { return null; }   // null in plain-node tests
}

/** "@playwright/mcp browser_tabs list" markdown → [{index, current, title, url}] */
function parseTabList(text) {
  const out = [];
  const re = /^- (\d+):\s*(?:\((current)\))?\s*\[([^\]]*)\]\(([^)]*)\)/gm;
  let m;
  while ((m = re.exec(String(text || ''))) !== null) {
    out.push({ index: Number(m[1]), current: m[2] === 'current', title: m[3] || '', url: m[4] || '' });
  }
  return out;
}

class ChromeMirror {
  /**
   * @param {{bridge: object, outputDir: string, onChange?: () => void}} opts
   * bridge: the PlaywrightBridge (its unchecked call(name, args) is used — Mr Goose's own code, not agents).
   */
  constructor({ bridge, outputDir, onChange = () => {} }) {
    this.bridge = bridge;
    this.outputDir = outputDir;
    this.onChange = onChange;
    this.tabs = [];            // parsed chrome tabs [{index,current,title,url}]
    this.tabsKey = '';
    this.pollTimer = null;
    this.boundsByIndex = new Map();
    this.lastClick = { at: 0, x: -1, y: -1 };
    this.lastMove = 0;
    this.captureBusy = false;
  }

  start(pollMs = 2000) {
    if (this.pollTimer) return;
    this.pollTimer = setInterval(() => { void this.poll(); }, pollMs);
    this.pollTimer.unref?.();
    void this.poll();
  }
  stop() { if (this.pollTimer) { clearInterval(this.pollTimer); this.pollTimer = null; } }

  async poll() {
    try {
      const r = await this.bridge.callDirect('browser_tabs', { action: 'list' });
      if (!r.ok) { this.tabs = []; return this.tabs; }
      const tabs = parseTabList(r.text);
      const key = JSON.stringify(tabs);
      if (key !== this.tabsKey) { this.tabsKey = key; this.tabs = tabs; try { this.onChange(); } catch { /* ignore */ } }
      else this.tabs = tabs;
    } catch { /* bridge not up yet */ }
    return this.tabs;
  }

  /** Pseudo-tabs for the phone: id "ch<index>", route "chrome-<index>". */
  list() {
    return this.tabs.map(t => ({
      id: 'ch' + t.index,
      slot: '',
      route: 'chrome-' + t.index,
      label: 'Chrome · ' + (t.title || 'tab'),
      title: t.url || '',
      active: t.current === true,
      locked: false,
    }));
  }

  /** "ch3" → 3, anything else → -1. */
  tabIndex(id) {
    const m = /^ch(\d+)$/.exec(String(id || ''));
    return m ? Number(m[1]) : -1;
  }

  /**
   * Bring the Chrome tab forward. Deliberately a NO-OP: screenshots work on whatever tab is current,
   * and selecting/raising the shared Chrome from the mirror is what made the window visibly blink
   * (it fights the agent's own tab switches). Only clicks select the tab, and only when needed.
   */
  async present(index) { /* no-op — see ensureCurrent */ }

  /** Select the tab in Chrome first when it is not the current one (all mouse actions act on the current tab). */
  async ensureCurrent(index) {
    const tab = this.tabs.find(t => t.index === index);
    if (tab && !tab.current) {
      await this.bridge.callDirect('browser_tabs', { action: 'select', index });
      tab.current = true;
    }
  }

  /** A virtual WebContents for RemoteControl: capturePage via browser_take_screenshot, taps via mouse_xy. */
  virtualView(index) {
    const self = this;
    return {
      frameIntervalMs: FRAME_MS,
      isDestroyed: () => false,
      async capturePage() {
        if (self.captureBusy) return null;
        self.captureBusy = true;
        try {
          const r = await self.bridge.callDirect('browser_take_screenshot', { type: 'jpeg', scale: 'css', fullPage: false });
          if (!r.ok) return null;
          const file = self.newestFile();
          if (!file) return null;
          const ni = loadNativeImage();
          if (!ni) return null;
          const img = ni.createFromPath(file);
          if (img.isEmpty()) return null;
          self.boundsByIndex.set(index, img.getSize());
          return img;
        } catch { return null; }
        finally { self.captureBusy = false; }
      },
      async sendInputEvent(ev) {
        const x = Math.max(0, Math.round(Number(ev.x) || 0));
        const y = Math.max(0, Math.round(Number(ev.y) || 0));
        if (ev.type === 'mouseMove') {
          // Moves are noisy (a resting finger streams them): rate-limit hard and NEVER select the tab —
          // selecting on every move is what made the desktop Chrome visibly blink.
          const now = Date.now();
          if (now - self.lastMove < 150) return;
          self.lastMove = now;
          void self.bridge.callDirect('browser_mouse_move_xy', { x, y }).catch(() => {});
          return;
        }
        if (ev.type === 'mouseDown' || ev.type === 'mouseUp') {
          // A tap is down+up; issue exactly one coordinate click per tap, on the mirrored tab.
          const now = Date.now();
          if (now - self.lastClick.at < 250 && self.lastClick.x === x && self.lastClick.y === y) return;
          self.lastClick = { at: now, x, y };
          try { await self.ensureCurrent(index); } catch { /* ignore */ }
          void self.bridge.callDirect('browser_mouse_click_xy', { x, y }).catch(() => {});
        }
      },
      focus() {},
      getBounds() { return self.boundsByIndex.get(index) || VIEWPORT_DEFAULT; },
      getOwnerBrowserWindow: () => undefined,
    };
  }

  newestFile() {
    let best = null, bestT = 0;
    try {
      for (const name of fs.readdirSync(this.outputDir)) {
        if (!/\.jpe?g$/i.test(name)) continue;
        const file = path.join(this.outputDir, name);
        const st = fs.statSync(file);
        if (st.mtimeMs > bestT) { bestT = st.mtimeMs; best = file; }
      }
    } catch { /* directory not created yet */ }
    return best;
  }
}

module.exports = { ChromeMirror, parseTabList, VIEWPORT_DEFAULT, FRAME_MS };
