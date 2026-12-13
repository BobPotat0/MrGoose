const { fail } = require('./arena-browser-service');

// The Arena's "Explore environment" shows a live copy of the challenge's world (one site per tab: Discord, GitHub, …),
// each an iframe on its own origin. Mr Goose opens each site's copy in a hidden window of its own so the agent can
// look around: read a page, follow a link, press a tab or menu. It never types, posts, sends or deletes in the copy,
// and never leaves the site's own origin. The live copy's address (with its token) stays in this process.

// Runs inside a copy's page. Numbers the visible links (L1…) and controls (B1…) so a click can name one.
function environmentPage(operation, args) {
  const txt = n => ((n && n.innerText) || '').replace(/\s+/g, ' ').trim();
  const visible = e => e.getClientRects().length > 0;
  const nameOf = e => (e.getAttribute('aria-label') || txt(e) || e.getAttribute('title') || '').slice(0, 80);
  // the copy's address carries an access token: never show a query value that looks like one
  const pathOf = u => { for (const k of [...u.searchParams.keys()]) if (/token|key|secret|sig|auth/i.test(k)) u.searchParams.set(k, '…'); return u.pathname + u.search; };
  const refused = /^(send|post|submit|publish|reply|comment|delete|remove|ban|kick|block|report|leave|log ?out|sign ?out|save|create|merge|close|approve|invite|transfer|pay|buy|confirm|accept|join|up ?vote|down ?vote|vote|hide|unhide|star|unstar|follow|unfollow|like|subscribe|unsubscribe|pin|unpin|edit|mute|deafen)\b/i;
  if (operation === 'read') {
    for (const e of document.querySelectorAll('[data-mg-ref]')) e.removeAttribute('data-mg-ref');
    const links = [], buttons = [], seen = new Set();
    for (const a of document.querySelectorAll('a[href]')) {
      if (!visible(a)) continue;
      let u; try { u = new URL(a.href); } catch { continue; }
      if (u.origin !== location.origin) continue;
      const label = nameOf(a) || u.pathname, key = label + '|' + pathOf(u);
      if (refused.test(label) || /\/(log-?out|sign-?out|delete|remove|leave|unsubscribe)\b/i.test(u.pathname)) continue;   // a link can change things too
      if (seen.has(key)) continue; seen.add(key);
      if (links.length >= 150) break;
      const ref = 'L' + (links.length + 1); a.setAttribute('data-mg-ref', ref);
      links.push({ ref, label, path: pathOf(u) });
    }
    for (const b of document.querySelectorAll('button,[role=button],[role=tab],[role=menuitem],[role=treeitem],summary')) {
      if (!visible(b) || b.closest('a[href]') || b.disabled || b.getAttribute('aria-disabled') === 'true') continue;
      const label = nameOf(b);
      if (!label || b.type === 'submit' || b.closest('form') && refused.test(label) || refused.test(label)) continue;
      if (seen.has('b|' + label)) continue; seen.add('b|' + label);
      if (buttons.length >= 60) break;
      const ref = 'B' + (buttons.length + 1); b.setAttribute('data-mg-ref', ref);
      buttons.push({ ref, label });
    }
    const text = txt(document.body), offset = Math.max(0, args.offset || 0), limit = 6000;
    return { ok: true, title: document.title.slice(0, 200), path: pathOf(new URL(location.href)),
      text: text.slice(offset, offset + limit), totalChars: text.length, nextOffset: offset + limit < text.length ? offset + limit : null,
      links, buttons };
  }
  if (operation === 'click') {
    const el = document.querySelector(`[data-mg-ref="${String(args.ref).replace(/[^A-Za-z0-9]/g, '')}"]`);
    if (!el) return { ok: false, code: 'REF_NOT_FOUND', note: `No ${args.ref} on the page now. Read the page again (env_read) and use a ref from that read.` };
    if (el.tagName === 'A') {
      let u; try { u = new URL(el.href); } catch { return { ok: false, code: 'OFF_SITE' }; }
      if (refused.test(nameOf(el))) return { ok: false, code: 'REFUSED', note: 'Recon only looks around: it never changes anything in the copy.' };
      if (u.origin !== location.origin) return { ok: false, code: 'OFF_SITE', note: 'That link leaves the copy.' };
      // a link that opens a new tab would do nothing here: Mr Goose opens it in place. Any other link is clicked,
      // so a single-page site (Discord) changes page itself instead of starting over.
      if (el.target === '_blank') return { ok: true, open: u.href };
    }
    else if (el.type === 'submit' || refused.test(nameOf(el))) return { ok: false, code: 'REFUSED', note: 'Recon only looks around: it never sends, posts, saves or deletes in the copy.' };
    el.click();
    return { ok: true };
  }
  return { ok: false, code: 'UNKNOWN_OPERATION' };
}

const IDLE_MS = 30 * 60 * 1000;

class EnvironmentService {
  constructor({ BrowserWindow }) { this.BrowserWindow = BrowserWindow; this.live = null; }
  /** Start (or replace) the live copy for a challenge: sites = [{ site, src }] read from the Arena's own dialog. */
  start({ challenge, tabId, about, sites }) {
    this.close();
    const live = { challenge, tabId, about, sites: new Map(), touched: Date.now() };
    for (const { site, src } of sites) {
      let url; try { url = new URL(src); } catch { continue; }
      if (url.protocol !== 'https:' || url.username || url.password) continue;
      const window = new this.BrowserWindow({ show: false, width: 1366, height: 900,
        webPreferences: { partition: 'mrgoose-environment', sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
      const contents = window.webContents;
      // stay on the copy's own origin; no pop-ups, downloads or permission prompts
      contents.setWindowOpenHandler(() => ({ action: 'deny' }));
      for (const event of ['will-navigate', 'will-redirect']) contents.on(event, (e, target) => { try { if (new URL(target).origin !== url.origin) e.preventDefault(); } catch { e.preventDefault(); } });
      if (!this.guarded) { this.guarded = true; contents.session.on('will-download', e => e.preventDefault()); contents.session.setPermissionRequestHandler((_c, _p, callback) => callback(false)); }
      contents.setAudioMuted(true);
      live.sites.set(site.toLowerCase(), { site, origin: url.origin, start: url.href, window, loaded: null, queue: Promise.resolve() });
    }
    if (!live.sites.size) fail('ENV_NOT_READY', 'The Arena did not show any site of the live copy.');
    this.live = live;
    this.timer = setInterval(() => { if (this.live && Date.now() - this.live.touched > IDLE_MS) this.close(); }, 60000); this.timer.unref?.();
    return live;
  }
  close() {
    clearInterval(this.timer);
    if (!this.live) return;
    for (const s of this.live.sites.values()) { try { if (!s.window.isDestroyed()) s.window.destroy(); } catch { /* gone */ } }
    this.live = null;
  }
  isLive(challenge) { return !!this.live && this.live.challenge === challenge; }
  siteNames() { return this.live ? [...this.live.sites.values()].map(s => s.site) : []; }
  entry(challenge, name) {
    if (!this.isLive(challenge)) fail('ENV_NOT_OPEN', 'No live copy of this challenge\'s world is open. env_open opens one.');
    const want = String(name || '').trim().toLowerCase();
    const s = this.live.sites.get(want) || [...this.live.sites.values()].find(x => x.site.toLowerCase().startsWith(want));
    if (!s || s.window.isDestroyed()) fail('ENV_SITE_NOT_FOUND', `No site "${name}" in the live copy. Sites: ${this.siteNames().join(', ')}.`);
    this.live.touched = Date.now();
    return s;
  }
  async settle(contents, ms = 10000) {
    const end = Date.now() + ms; let quietSince = Date.now(), url = contents.getURL();
    while (Date.now() < end) {
      await new Promise(r => setTimeout(r, 100));
      if (contents.isLoading() || contents.getURL() !== url) { quietSince = Date.now(); url = contents.getURL(); }
      else if (Date.now() - quietSince >= 500) return;
    }
  }
  async run(s, operation, args = {}) {
    const contents = s.window.webContents;
    let timer;
    try {
      return await Promise.race([contents.executeJavaScript(`(${environmentPage.toString()})(${JSON.stringify(operation)},${JSON.stringify(args)})`),
        new Promise((_, reject) => { timer = setTimeout(() => reject(Object.assign(new Error('The copy is not responding.'), { code: 'ENV_NOT_RESPONDING' })), 15000); })]);
    } finally { clearTimeout(timer); }
  }
  /** Open a page of the site and wait until it settles; a page that fails to load (an expired copy) says so. */
  async load(s, href) {
    const contents = s.window.webContents;
    let failed = null;
    const onFail = (_e, code, description, _url, mainFrame) => { if (mainFrame && code !== -3) failed = description || String(code); };   // -3: aborted by a redirect
    contents.on('did-fail-load', onFail);
    try { await contents.loadURL(href).catch(() => {}); await this.settle(contents); } finally { contents.off('did-fail-load', onFail); }
    if (failed || contents.getURL().startsWith('chrome-error:')) fail('ENV_LOAD_FAILED', `The copy's page did not load (${failed || 'error page'}). The live copy may have expired: env_open with fresh: true opens a new one.`);
  }
  async ensureLoaded(s) {
    if (s.loaded) return;
    await this.load(s, s.start);
    s.loaded = true;
  }
  /** One action at a time per site: parallel reads would navigate the same page under each other. */
  serial(s, action) { const next = s.queue.then(action); s.queue = next.catch(() => {}); return next; }
  /** Read a page of one site: the current one, or a path on the same site. */
  read(challenge, name, options = {}) { const s = this.entry(challenge, name); return this.serial(s, () => this.readNow(s, options)); }
  async readNow(s, { path, offset } = {}) {
    await this.ensureLoaded(s);
    if (path) {
      let target; try { target = new URL(path, s.origin); } catch { fail('ENV_PATH_DENIED', 'path must be a path on this site, such as /issues.'); }
      if (target.origin !== s.origin) fail('ENV_PATH_DENIED', 'path must stay on this site.');
      await this.load(s, target.href);
    }
    if (new URL(s.window.webContents.getURL()).origin !== s.origin) fail('ENV_OFF_SITE', 'The copy left its site; read it again with a path.');
    // the copies draw their pages after loading ("Loading…"): wait until the text is there and holds still
    let page, last = -1;
    for (const end = Date.now() + 10000; ;) {
      page = await this.run(s, 'read', { offset });
      if (!page.ok) break;
      const loading = /\bLoading\b[^.…]{0,30}(?:…|\.\.\.)/.test(page.text) || !page.totalChars;
      if ((!loading && page.totalChars === last) || Date.now() > end) break;
      last = loading ? -1 : page.totalChars;
      await new Promise(r => setTimeout(r, 400));
    }
    if (!page.ok) fail(page.code || 'ENV_READ_FAILED', page.note);
    const { ok, ...rest } = page;
    return { site: s.site, ...rest };
  }
  /** Follow a link (L…) or press a control (B…) from the last read, then read the page it shows. */
  click(challenge, name, ref) {
    const s = this.entry(challenge, name);
    return this.serial(s, async () => {
      await this.ensureLoaded(s);
      const clicked = await this.run(s, 'click', { ref });
      if (!clicked.ok) fail(clicked.code || 'ENV_CLICK_FAILED', clicked.note || clicked.code);
      if (clicked.open) await this.load(s, clicked.open);
      else await this.settle(s.window.webContents, 8000);
      return this.readNow(s);
    });
  }
}

module.exports = { EnvironmentService, environmentPage };
