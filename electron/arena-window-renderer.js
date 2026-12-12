// Arena window chrome: tab strip, toolbar, home page. All page content is shown by the native view below.
const api = window.arenaWindow;
const $ = id => document.getElementById(id);
const error = $('error');
if (api.platform === 'darwin') document.body.classList.add('mac');
let current = { tabs: [], home: true };

async function action(callback) {
  try { error.textContent = ''; return await callback(); }
  catch (e) {
    const code = String(e?.message || '');
    error.textContent = code.includes('ATTEMPT_TAB_LOCKED') ? 'This tab holds a prepared attempt, so it stays on its page. Open a new tab to browse.'
      : code.includes('URL_DENIED') ? 'That address can\'t be opened.' : 'That didn\'t work. Try again.';
    setTimeout(() => { error.textContent = ''; }, 5000);
  }
}
const svg = (d, size) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); s.setAttribute('viewBox', '0 0 24 24'); if (size) { s.style.width = size; s.style.height = size; } for (const p of d) { const e = document.createElementNS('http://www.w3.org/2000/svg', 'path'); e.setAttribute('d', p); s.append(e); } return s; };
const hostOf = url => { try { return new URL(url).host; } catch { return ''; } };
const titleOf = tab => tab.label || tab.title || hostOf(tab.url) || 'New tab';

function renderTabs() {
  const nav = $('tabs');
  nav.replaceChildren();
  for (const tab of current.tabs) {
    const active = tab.active && !current.home;
    const el = document.createElement('div');
    el.className = 'tab' + (active ? ' active' : '') + (tab.attemptId ? ' agent' : '');
    el.setAttribute('role', 'tab'); el.setAttribute('aria-selected', String(active)); el.title = tab.url;
    const mark = document.createElement('span'); mark.className = tab.loading ? 'spin' : 'dot';
    const title = document.createElement('span'); title.className = 'title'; title.textContent = titleOf(tab);
    const close = document.createElement('button'); close.className = 'x'; close.append(svg(['M6 6l12 12M18 6L6 18']));
    close.setAttribute('aria-label', 'Close ' + titleOf(tab));
    close.onclick = e => { e.stopPropagation(); action(() => api.close(tab.id)); };
    el.onclick = () => action(() => api.select(tab.id));
    el.onauxclick = e => { if (e.button === 1) action(() => api.close(tab.id)); };   // middle-click closes
    el.oncontextmenu = e => { e.preventDefault(); action(() => api.menu(tab.id, e.clientX, e.clientY)); };   // same menu as ⋮
    el.append(mark, title, close);
    nav.append(el);
  }
  if (current.home) {
    const el = document.createElement('div'); el.className = 'tab active'; el.setAttribute('role', 'tab'); el.setAttribute('aria-selected', 'true');
    const mark = document.createElement('span'); mark.className = 'dot';
    const title = document.createElement('span'); title.className = 'title'; title.textContent = 'New tab';
    el.append(mark, title); nav.append(el);
  }
}

function renderToolbar() {
  const tab = current.home ? null : current.tabs.find(t => t.active);
  const locked = !!tab?.attemptId;
  $('back').disabled = !tab || locked || !tab.canGoBack;
  $('forward').disabled = !tab || locked || !tab.canGoForward;
  $('reload').disabled = !tab || locked;
  $('more').disabled = !tab || current.home;
  $('loading').hidden = !tab?.loading;
  const addr = $('addr'), display = $('display'), lock = $('lock');
  if (document.activeElement !== addr) addr.value = tab?.url || '';
  display.replaceChildren();
  if (tab?.url) {
    try { const u = new URL(tab.url); const b = document.createElement('b'); b.textContent = u.host; display.append(b, document.createTextNode(u.pathname === '/' ? '' : u.pathname + u.search)); }
    catch { display.textContent = tab.url; }
  }
  lock.classList.toggle('secure', !!tab?.url?.startsWith('https://'));
  lock.classList.toggle('locked', locked);
  lock.parentElement.title = locked ? 'Prepared attempt: this tab stays on its page until you launch it' : '';
}

let homeInfo = null;
async function renderHome() {
  const home = $('home');
  home.hidden = !current.home;
  if (!current.home) return;
  if (!homeInfo) homeInfo = await api.homeInfo().catch(() => ({ tiles: [] }));
  const tiles = $('tiles'); tiles.replaceChildren();
  for (const t of homeInfo.tiles || []) {
    const b = document.createElement('button'); b.className = 'tile';
    const name = document.createElement('b'); name.textContent = t.label;
    const sub = document.createElement('span'); sub.textContent = t.url.replace(/^https?:\/\//, '');
    b.append(name, sub); b.onclick = () => action(() => api.open(t.url));
    tiles.append(b);
  }
  const open = $('open'), list = $('openlist'); list.replaceChildren();
  open.hidden = !current.tabs.length;
  for (const tab of current.tabs) {
    const r = document.createElement('button'); r.className = 'row' + (tab.attemptId ? ' agent' : '');
    const dot = document.createElement('span'); dot.className = 'dot';
    const name = document.createElement('span'); name.className = 'name'; name.textContent = titleOf(tab);
    r.append(dot, name);
    if (tab.attemptId) { const tag = document.createElement('span'); tag.className = 'tag'; tag.textContent = 'prepared · not launched'; r.append(tag); }
    r.onclick = () => action(() => api.select(tab.id));
    list.append(r);
  }
}

function render(state) { current = state; renderTabs(); renderToolbar(); void renderHome(); }

api.onState(render);
api.onFocusAddress(() => { const el = current.home ? $('homeaddr') : $('addr'); el.focus(); el.select(); });
action(async () => render(await api.state()));

$('new').onclick = () => action(() => api.home());
$('back').onclick = () => { const t = current.tabs.find(x => x.active); if (t) action(() => api.history(t.id, 'back')); };
$('forward').onclick = () => { const t = current.tabs.find(x => x.active); if (t) action(() => api.history(t.id, 'forward')); };
$('reload').onclick = () => { const t = current.tabs.find(x => x.active); if (t) action(() => api.history(t.id, t.loading ? 'stop' : 'reload')); };
$('more').onclick = () => { const t = current.tabs.find(x => x.active); if (t && !current.home) { const r = $('more').getBoundingClientRect(); action(() => api.menu(t.id, r.left, r.bottom + 4)); } };
$('addr').addEventListener('focus', e => e.target.select());
$('addr').addEventListener('keydown', e => { if (e.key === 'Escape') { e.target.blur(); renderToolbar(); } });
$('addrform').onsubmit = e => {
  e.preventDefault();
  const value = $('addr').value.trim(); if (!value) return;
  const t = current.home ? null : current.tabs.find(x => x.active);
  $('addr').blur();
  action(() => (t && !t.attemptId ? api.navigate(t.id, value) : api.open(value)));
};
$('homeform').onsubmit = e => { e.preventDefault(); const value = $('homeaddr').value.trim(); if (value) { $('homeaddr').value = ''; action(() => api.open(value)); } };
