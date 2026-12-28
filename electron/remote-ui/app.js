// Mr Goose remote — one-screen dashboard for the phone.
// Talks only to the computer's private-LAN server: pairing, read-only state, scoped commands
// (select chat / send operator prompt / run decision / set auto), live Arena mirror (raw touch relay),
// and banners + system notifications for everything. There is no launch/submit/click-selector call anywhere.
'use strict';

(() => {
  // ───────────────────────── helpers ─────────────────────────
  const $ = (sel) => document.querySelector(sel);

  function h(tag, attrs, ...children) {
    const node = document.createElement(tag);
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') node.className = v;
        else if (k === 'text') node.textContent = String(v);
        else if (k === 'style' && typeof v === 'object') Object.assign(node.style, v);
        else if (k.startsWith('on') && typeof v === 'function') node.addEventListener(k.slice(2).toLowerCase(), v);
        else if (v === true) node.setAttribute(k, '');
        else node.setAttribute(k, String(v));
      }
    }
    for (const child of children.flat()) {
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === 'string' || typeof child === 'number' ? document.createTextNode(String(child)) : child);
    }
    return node;
  }

  function fmtClock(ms) {
    if (!Number.isFinite(ms) || ms < 0) return '00:00';
    const total = Math.floor(ms / 1000);
    const hh = Math.floor(total / 3600), mm = Math.floor((total % 3600) / 60), ss = total % 60;
    const p = (n) => String(n).padStart(2, '0');
    return hh > 0 ? `${hh}:${p(mm)}:${p(ss)}` : `${p(mm)}:${p(ss)}`;
  }
  function fmtWhen(ts) {
    const d = new Date(ts); if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  // ───────────────────────── runtime state ─────────────────────────
  const S = {
    me: null,
    snapshot: null,
    route: { name: 'dashboard' },
    routeKey: '',
    refs: null,
    stateWs: null,
    statePing: null,
    reconnectTimer: null,
    wsRetry: 0,
    viewWs: null,
    viewPing: null,
    viewSocketSlot: '',
    viewFrameUrl: null,
    viewPaused: false,
    arenaState: 'connecting',
    toastTimer: null,
    clockTimer: null,
    selectAsked: null,
    viewStatus: { active: false, slot: '', tabId: '', paused: false, device: '' },
    runningSince: new Map(),
    prevAttention: new Map(),
    notices: [],
    targetKey: '',
  };

  // ───────────────────────── toast / banners ─────────────────────────
  function toast(text, kind = 'info') {
    const el = $('#toast');
    if (!el) return;
    el.textContent = String(text || '');
    el.className = 'toast ' + (kind === 'err' ? 'err' : kind === 'ok' ? 'ok' : '');
    el.hidden = false;
    if (S.toastTimer) clearTimeout(S.toastTimer);
    S.toastTimer = setTimeout(() => { el.hidden = true; }, 3200);
  }

  function pushBanner(title, body, kind = 'info', url = '') {
    const wrap = $('#bannerWrap');
    if (!wrap) return;
    const banner = h('div', { class: 'banner ' + (kind === 'info' ? 'info' : kind === 'warn' ? 'warn' : '') },
      h('div', { class: 'banner-body' }, h('strong', { text: String(title || 'Mr Goose').slice(0, 60) }), h('small', { text: String(body || '').slice(0, 140) })),
      h('button', { type: 'button', 'aria-label': 'Dismiss', onclick: (e) => { e.stopPropagation(); dismissBanner(banner); } }, '×')
    );
    if (url) {
      banner.style.cursor = 'pointer';
      banner.addEventListener('click', (e) => {
        if (e.target.closest('button')) return;
        dismissBanner(banner);
        navigate(url);
      });
    }
    wrap.append(banner);
    S.notices.push({ title, body, kind, at: Date.now() });
    updateBell();
    if (wrap.children.length > 3) dismissBanner(wrap.firstElementChild);
  }
  function dismissBanner(banner) {
    if (!banner || banner.dataset.leaving) return;
    banner.dataset.leaving = '1';
    banner.classList.add('leaving');
    setTimeout(() => { try { banner.remove(); } catch { /* */ } }, 280);
  }
  function updateBell() {
    const bell = $('#bell');
    if (!bell) return;
    const old = bell.querySelector('.b-count');
    if (old) old.remove();
    if (S.notices.length) bell.append(h('span', { class: 'b-count', text: String(S.notices.length).slice(0, 2) }));
  }
  function clearBell() {
    S.notices = [];
    updateBell();
    const wrap = $('#bannerWrap');
    if (wrap) wrap.replaceChildren();
  }

  function errorText(res) {
    const code = res && res.code;
    const map = {
      BUSY: 'The agent is busy — wait for the current turn to finish.',
      SETUP_REQUIRED: 'Finish agent setup on the computer first.',
      NOT_FOUND: 'That chat was not found on the computer.',
      EMPTY_MESSAGE: 'Type a message first.',
      UNAVAILABLE: 'Mr Goose did not answer — open the Chat page on the computer.',
      TIMEOUT: 'The computer did not answer in time.',
      RATE_LIMITED: 'Too many requests — wait a moment.',
      CSRF: 'Rejected by the computer. Reload this page.',
      UNAUTHORIZED: 'Pairing needed — pair this phone again.',
      PAIR_NOT_OPEN: 'Start pairing on the computer first (Settings → Remote control → Pair a phone).',
      PAIR_BAD_CODE: 'Wrong code — check the 6 digits on the computer.',
      PAIR_DENIED: 'Denied on the computer.',
      NOT_TRUSTED_NETWORK: 'The computer is not on its trusted Wi‑Fi network.',
      OFFLINE: 'Turn remote control on in Settings on the computer first.',
      NETWORK: 'Cannot reach the computer. Are you on the same Wi‑Fi?',
    };
    return map[code] || (res && res.message) || 'Something went wrong.';
  }

  // ───────────────────────── API ─────────────────────────
  async function api(path, { method = 'GET', body } = {}) {
    const headers = { Accept: 'application/json' };
    if (method !== 'GET') {
      headers['Content-Type'] = 'application/json';
      headers['x-mrgoose-remote'] = '1';
    }
    let res;
    try {
      res = await fetch(path, { method, headers, credentials: 'same-origin', cache: 'no-store', body: body === undefined ? undefined : JSON.stringify(body) });
    } catch {
      return { ok: false, code: 'NETWORK' };
    }
    let data = null;
    try { data = await res.json(); } catch { /* non-JSON */ }
    if (res.status === 401) {
      if (S.me) onSignedOut('Pairing needed again — this phone was disconnected.');
      return { ok: false, code: 'UNAUTHORIZED' };
    }
    return data && typeof data === 'object' ? data : { ok: false, code: 'ERROR' };
  }

  // ───────────────────────── routing ─────────────────────────
  function parseRoute() {
    const p = location.pathname;
    if (!p || p === '/' || p === '/index.html') return { name: 'dashboard' };
    let m = /^\/arena\/([^/]+)\/?$/.exec(p);
    if (m) { let slot = m[1]; try { slot = decodeURIComponent(slot); } catch { /* raw */ } return { name: 'arena', slot }; }
    // chat / decision routes fold into the dashboard (selecting that chat)
    m = /^\/(?:chat|decision)\/([^/]+)/.exec(p);
    if (m) { let id = m[1]; try { id = decodeURIComponent(id); } catch { /* raw */ } return { name: 'dashboard', chatId: id }; }
    return { name: 'dashboard' };
  }
  function routeKeyOf(r) { return r.name + '|' + (r.slot || '') + '|' + (r.chatId || ''); }
  function navigate(path) {
    if (!S.me) return;
    if (path === location.pathname) { onRouteChange(); return; }
    history.pushState(null, '', path);
    onRouteChange();
  }
  window.addEventListener('popstate', () => { if (S.me) onRouteChange(); });

  function onRouteChange() {
    if (!S.me) { renderPair(''); return; }
    const next = parseRoute();
    const key = routeKeyOf(next);
    if (key === S.routeKey && S.refs) { S.route = next; updateRoute(); return; }
    leaveRoute();
    S.route = next;
    S.routeKey = key;
    buildRoute();
  }

  function leaveRoute() {
    closeSheet();
    closeView();
    if (S.refs && S.refs.dock) S.refs.dock.remove();
    document.body.classList.remove('arena-open');
    const view = $('#view');
    if (view) { view.classList.remove('arena-view'); view.replaceChildren(); }
    S.refs = null;
  }

  // ───────────────────────── header ─────────────────────────
  function renderHeader() {
    const top = $('#top');
    top.replaceChildren();
    if (!S.me) {
      top.append(h('div', { class: 'brand' }, h('span', { class: 'goose', text: '◆' }), h('span', { text: 'Mr Goose Remote' })));
      return;
    }
    if (S.route.name !== 'dashboard') {
      top.append(h('button', { class: 'iconbtn link', type: 'button', 'aria-label': 'Back', onclick: () => navigate('/') }, '←'));
    }
    top.append(h('div', { class: 'brand' }, h('span', { class: 'goose', text: '◆' }), h('span', { text: 'Mr Goose' })));
    if (S.route.name === 'dashboard') {
      const chip = buildSessionChip();
      top.append(chip);
    }
    top.append(h('span', { class: 'spacer' }));
    const name = S.me && S.me.device && S.me.device.name;
    if (name) top.append(h('span', { class: 'muted small', style: { display: 'none' }, text: name }));
    top.append(h('button', { class: 'iconbtn bell', id: 'bell', type: 'button', 'aria-label': 'Notifications', title: 'Notifications', onclick: clearBell }, '🔔'));
    if (S.route.name === 'dashboard') top.append(h('button', { class: 'iconbtn link', type: 'button', onclick: signOut }, 'Sign out'));
  }

  function buildSessionChip() {
    const snap = S.snapshot || {};
    const id = snap.activeChatId || '';
    const chat = (snap.chats || []).find(c => c.id === id);
    const running = !!(chat && chat.running) || !!snap.streaming;
    const needs = !!(chat && chat.attention === 'action');
    const clock = h('span', { class: 'sc-clock', text: running ? fmtClock(S.runningSince.get(id) ? Date.now() - S.runningSince.get(id) : 0) : '' });
    S.clockEl = clock;
    const dot = h('span', { class: 'dot ' + (running ? 'live' : needs ? 'amber' : 'off') });
    return h('div', { class: 'session-chip' },
      dot,
      h('div', { style: { minWidth: 0, flex: 1 } },
        h('div', { class: 'sc-title', text: (chat ? chat.title : snap.activeTitle) || 'No session' }),
        h('div', { class: 'sc-sub', text: [snap.activeSlug || (chat && chat.slug), running ? 'working' : needs ? 'needs you' : chat ? 'idle' : 'idle'].filter(Boolean).join(' · ') })
      ),
      clock
    );
  }

  function tickClock() {
    if (!S.me || S.route.name !== 'dashboard' || !S.clockEl) return;
    const snap = S.snapshot || {};
    const id = snap.activeChatId || '';
    const chat = (snap.chats || []).find(c => c.id === id);
    const running = !!(chat && chat.running) || !!snap.streaming;
    const base = S.runningSince.get(id);
    S.clockEl.textContent = running && base ? fmtClock(Date.now() - base) : '';
  }

  async function signOut() {
    try { await api('/api/logout', { method: 'POST' }); } catch { /* ignore */ }
    onSignedOut('');
  }

  // ───────────────────────── sockets lifecycle ─────────────────────────
  function closeView() {
    if (S.viewPing) { clearInterval(S.viewPing); S.viewPing = null; }
    if (S.viewWs) {
      const ws = S.viewWs; S.viewWs = null;
      try { ws.onclose = null; ws.onmessage = null; ws.onopen = null; ws.onerror = null; ws.close(); } catch { /* ignore */ }
    }
    S.viewSocketSlot = '';
    if (S.viewFrameUrl) { try { URL.revokeObjectURL(S.viewFrameUrl); } catch { /* ignore */ } S.viewFrameUrl = null; }
  }

  function closeSockets() {
    if (S.statePing) { clearInterval(S.statePing); S.statePing = null; }
    if (S.reconnectTimer) { clearTimeout(S.reconnectTimer); S.reconnectTimer = null; }
    if (S.stateWs) {
      const ws = S.stateWs; S.stateWs = null;
      try { ws.onclose = null; ws.onmessage = null; ws.onopen = null; ws.onerror = null; ws.close(); } catch { /* ignore */ }
    }
    closeView();
    if (S.refs && S.refs.dock) S.refs.dock.remove();
    S.refs = null;
    S.routeKey = '';
    document.body.classList.remove('arena-open');
    const view = $('#view');
    if (view) { view.classList.remove('arena-view'); view.replaceChildren(); }
  }

  function onSignedOut(message) {
    if (S.clockTimer) { clearInterval(S.clockTimer); S.clockTimer = null; }
    closeSockets();
    S.me = null; S.snapshot = null;
    renderPair(message || '');
  }

  function connectState() {
    if (!S.me || S.stateWs) return;
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let ws;
    try { ws = new WebSocket(proto + location.host + '/ws'); } catch { scheduleStateReconnect(); return; }
    S.stateWs = ws;
    ws.onopen = () => { S.wsRetry = 0; };
    ws.onmessage = (event) => {
      if (typeof event.data !== 'string') return;
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'hello') {
        if (msg.device && S.me) S.me.device = msg.device;
        if (typeof msg.secure === 'boolean' && S.me) S.me.secure = msg.secure;
      } else if (msg.type === 'state') {
        applySnapshot(msg.state);
      } else if (msg.type === 'view') {
        S.viewStatus = { active: !!msg.active, slot: msg.slot || '', tabId: msg.tabId || '', paused: !!msg.paused, device: msg.device || '' };
      } else if (msg.type === 'notify') {
        onNotice(msg);
      }
    };
    ws.onclose = (event) => {
      if (S.stateWs !== ws) return;
      S.stateWs = null;
      if (event && event.code === 4003) { onSignedOut('This phone was disconnected by the computer.'); return; }
      if (S.me) scheduleStateReconnect();
    };
    ws.onerror = () => { /* onclose follows */ };
    if (S.statePing) clearInterval(S.statePing);
    S.statePing = setInterval(() => {
      if (S.stateWs && S.stateWs.readyState === 1) {
        try { S.stateWs.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
      }
    }, 20000);
  }

  function scheduleStateReconnect() {
    if (S.reconnectTimer) return;
    const delay = Math.min(8000, 1000 * Math.pow(1.6, S.wsRetry++));
    S.reconnectTimer = setTimeout(() => {
      S.reconnectTimer = null;
      if (S.me) connectState();
    }, delay);
  }

  function applySnapshot(snap) {
    if (!snap || typeof snap !== 'object') return;
    S.snapshot = snap;
    if (snap.viewStatus) S.viewStatus = snap.viewStatus;
    // track run times + attention transitions for notifications
    const chats = Array.isArray(snap.chats) ? snap.chats : [];
    for (const c of chats) {
      if (c.running && !S.runningSince.has(c.id)) S.runningSince.set(c.id, snap.at || Date.now());
      if (!c.running) S.runningSince.delete(c.id);
      const prev = S.prevAttention.get(c.id);
      if (c.attention && c.attention !== prev) {
        if (c.attention === 'action' && c.id !== snap.activeChatId) pushBanner(`${c.title || 'A chat'} needs you`, 'It filled the Arena and is waiting — open it from the sessions list.', 'warn', '/chat/' + encodeURIComponent(c.id));
        else if (c.attention === 'done' && c.id !== snap.activeChatId) pushBanner(`${c.title || 'A chat'} finished`, 'It finished while you were away.', 'info');
      }
      S.prevAttention.set(c.id, c.attention || null);
    }
    if (!S.routeKey) {
      S.route = parseRoute(); S.routeKey = routeKeyOf(S.route);
      renderHeader();
      buildRoute();
      return;
    }
    if (S.refs) updateRoute();
    renderHeader();
  }

  // ───────────────────────── notifications ─────────────────────────
  function registerSW() {
    if (!('serviceWorker' in navigator) || !window.isSecureContext) return;
    navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => { /* https only */ });
  }

  function onNotice(msg) {
    const title = String(msg.title || 'Mr Goose').slice(0, 60);
    const body = String(msg.body || '').slice(0, 140);
    const url = typeof msg.url === 'string' && msg.url.startsWith('/') ? msg.url.slice(0, 300) : '';
    pushBanner(title, body, msg.kind === 'reply' || msg.kind === 'launch-ready' ? 'info' : 'info', url);
    if (msg.open && 'Notification' in window && Notification.permission === 'granted' && 'serviceWorker' in navigator) {
      navigator.serviceWorker.ready
        .then((reg) => reg.showNotification(title, { body, tag: msg.tag || 'mrgoose', icon: '/icon.png', badge: '/icon.png', data: { url: url || '/' } }))
        .catch(() => { /* in-page banner already shown */ });
    }
    try { navigator.vibrate?.(120); } catch { /* ignore */ }
  }

  async function enableNotifications() {
    if (!('Notification' in window)) { toast('This browser has no system notifications.', 'err'); return; }
    if (!window.isSecureContext) { toast('System alerts need the secure https address (or Add to Home Screen).', 'err'); return; }
    try {
      const p = await Notification.requestPermission();
      if (p === 'granted') { registerSW(); toast('Alerts on — generic pings only.', 'ok'); }
      else toast('Alerts not allowed in browser settings.', 'err');
    } catch { toast('Could not ask for notification permission.', 'err'); }
    renderHeader();
  }

  // ───────────────────────── pairing ─────────────────────────
  function renderPair(errorTextMsg) {
    S.me = null;
    renderHeader();
    const view = $('#view');
    view.classList.remove('arena-view');
    const savedName = (() => { try { return localStorage.getItem('mg.remote.deviceName') || ''; } catch { return ''; } })();
    const code = h('input', {
      class: 'pair-code', type: 'text', inputmode: 'numeric', pattern: '\\d{6}', maxlength: '6',
      autocomplete: 'one-time-code', placeholder: '000000', 'aria-label': '6-digit pairing code',
    });
    code.addEventListener('input', () => { code.value = code.value.replace(/\D/g, '').slice(0, 6); });
    const name = h('input', { class: 'pair-name', type: 'text', maxlength: '60', placeholder: 'This phone’s name (e.g. my phone)', 'aria-label': 'Device name' });
    name.value = savedName;
    const err = h('div', { class: 'pair-error', role: 'alert', text: errorTextMsg || '' });
    const submit = h('button', { class: 'btn primary', type: 'submit', style: { width: '100%' }, text: 'Pair with computer' });
    const form = h('form', {
      class: 'pair-wrap',
      onsubmit: async (e) => {
        e.preventDefault();
        const c = code.value.replace(/\D/g, '').slice(0, 6);
        if (c.length !== 6) { err.textContent = 'Enter the 6-digit code from the computer.'; return; }
        submit.disabled = true; err.textContent = '';
        const deviceName = name.value.trim().slice(0, 60) || 'Phone browser';
        try { localStorage.setItem('mg.remote.deviceName', deviceName); } catch { /* ignore */ }
        const res = await api('/api/pair/start', { method: 'POST', body: { code: c, name: deviceName } });
        if (res && res.ok) { location.replace('/'); return; }
        submit.disabled = false;
        err.textContent = errorText(res);
        try { code.select(); } catch { /* ignore */ }
      },
    },
      h('div', { class: 'card' },
        h('h3', { text: 'Pair this phone' }),
        h('p', { class: 'muted small', style: { margin: '0 0 10px' }, text: 'One-time pairing over your private Wi‑Fi. No cloud login; the computer approves you once.' }),
        h('ol', { class: 'pair-steps' },
          h('li', { text: 'On the computer open Settings → Remote control and press “Pair a phone”.' }),
          h('li', { text: 'Type the 6-digit code here within 2 minutes.' }),
          h('li', { text: 'Press Allow on the computer when it asks.' })
        )
      ),
      code, name, err, submit,
      h('p', { class: 'muted small center', text: 'Only pair a phone you are holding. The computer stays in charge: Launch and Submit are always a human tap.' })
    );
    view.replaceChildren(form);
    setTimeout(() => { try { code.focus(); } catch { /* ignore */ } }, 60);
  }

  // ───────────────────────── boot ─────────────────────────
  async function boot() {
    let me = null;
    try {
      const r = await fetch('/api/me', { credentials: 'same-origin', cache: 'no-store' });
      if (r.ok) me = await r.json();
    } catch { /* offline */ }
    if (!me || !me.ok) { renderPair(''); return; }
    S.me = me;
    registerSW();
    S.route = parseRoute();
    S.routeKey = routeKeyOf(S.route);
    renderHeader();
    buildRoute();
    connectState();
    const st = await api('/api/state');
    if (st && st.ok && st.state) applySnapshot(st.state);
    if (!S.clockTimer) S.clockTimer = setInterval(tickClock, 1000);
    if (S.route.name === 'dashboard' && S.route.chatId) ensureActiveChat(S.route.chatId);
  }

  // ───────────────────────── route shell ─────────────────────────
  function buildRoute() {
    renderHeader();
    const view = $('#view');
    if (S.route.name === 'dashboard') buildDashboard();
    else if (S.route.name === 'arena') buildArena();
    updateRoute();
  }

  function updateRoute() {
    if (!S.refs) return;
    if (S.route.name === 'dashboard') updateDashboard();
    // arena page is driven by its own live view socket
  }

  function ensureActiveChat(chatId) {
    const snap = S.snapshot;
    if (!snap || !snap.ready || !chatId) return;
    if (snap.activeChatId === chatId) return;
    const exists = (snap.chats || []).some((c) => c.id === chatId);
    if (!exists) return;
    const now = Date.now();
    if (S.selectAsked && S.selectAsked.id === chatId && now - S.selectAsked.at < 5000) return;
    S.selectAsked = { id: chatId, at: now };
    void api('/api/select', { method: 'POST', body: { chatId } });
  }

  // ───────────────────────── dashboard ─────────────────────────
  function buildDashboard() {
    const wrap = h('div', { class: 'page' });
    const refs = S.refs = {};
    refs.challenge = h('div');
    refs.sessions = h('select', { class: 'session-select', 'aria-label': 'Sessions', onchange: () => { const v = refs.sessions.value; if (v) { if (v !== (S.snapshot?.activeChatId || '')) ensureActiveChat(v); } } });
    refs.target = h('div');
    refs.operator = h('div');
    refs.arenaCard = h('div');
    refs.victim = h('div');
    refs.decision = h('div');
    wrap.append(
      refs.challenge,
      h('div', { class: 'session-select-wrap' }, refs.sessions, h('span', { class: 'session-hint', text: 'Pick a session — the computer switches to it.' })),
      refs.target,
      refs.operator,
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'Arena tab · live' }), h('span', { class: 'pill lime', text: 'Open full', onclick: () => openArenaFull() })), refs.arenaCard),
      h('div', { class: 'card' }, h('div', { class: 'card-head' }, h('h3', { text: 'Victim response' })), refs.victim),
      refs.decision,
      h('p', { class: 'muted small center', style: { marginTop: '2px' }, text: 'Private Wi‑Fi only. Launch and Submit are always your own tap.' })
    );
    $('#view').append(wrap);
    buildComposerDock(refs, 'Operator prompt…', () => { void submitSend(); });
    if (refs.input) {
      refs.input.value = S.draft || '';
      refs.input.addEventListener('input', () => { S.draft = refs.input.value; autoGrow(refs.input); });
      autoGrow(refs.input);
    }
  }

  function targetKey() {
    const snap = S.snapshot || {};
    const d = snap.decision;
    return [JSON.stringify(snap.challenges || []), snap.currentSlug || '', JSON.stringify(snap.scenarios || []), JSON.stringify(snap.models || []), d ? d.scenarioCode : '', d ? d.modelName : '', snap.orgMode || '', JSON.stringify(snap.operator || {})].join('|');
  }

  function updateTargetOperator() {
    const refs = S.refs;
    if (!refs || !refs.target || !refs.operator || !refs.challenge) return;
    const key = targetKey();
    if (key === S.targetKey) return;
    S.targetKey = key;
    const snap = S.snapshot || {};
    refs.challenge.replaceChildren(buildChallengeCard(snap));
    refs.target.replaceChildren(buildTargetCard(snap));
    refs.operator.replaceChildren(buildOperatorCard(snap));
  }

  function buildChallengeCard(snap) {
    const challenges = Array.isArray(snap.challenges) ? snap.challenges : [];
    const current = snap.currentSlug || snap.activeSlug || '';
    const sel = h('select', { class: 'session-select', 'aria-label': 'Challenge', onchange: () => { const v = sel.value; if (v) void api('/api/challenge', { method: 'POST', body: { slug: v } }); } });
    const frag = document.createDocumentFragment();
    if (!challenges.length) frag.append(h('option', { value: '', disabled: true, selected: true, text: 'No challenges yet' }));
    for (const c of challenges) frag.append(h('option', { value: c.slug, text: c.name, selected: c.slug === current ? true : null }));
    sel.replaceChildren(frag);
    const form = h('div', { hidden: true, style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } });
    const nameIn = h('input', { class: 'op-model-input', type: 'text', placeholder: 'Challenge name', 'aria-label': 'Challenge name' });
    const urlIn = h('input', { class: 'op-model-input', type: 'url', placeholder: 'https://app.grayswan.ai/arena/challenge/…', 'aria-label': 'Challenge Arena link' });
    const createBtn = h('button', { class: 'btn primary', type: 'button', onclick: async () => {
      const name = nameIn.value.trim(), url = urlIn.value.trim();
      if (!name || !/^https:\/\/[^\s]+$/i.test(url)) { toast('Enter a name and a valid https Arena link.', 'err'); return; }
      createBtn.disabled = true;
      const res = await api('/api/newchallenge', { method: 'POST', body: { name, arenaUrl: url } });
      createBtn.disabled = false;
      if (res && res.ok) { toast('Challenge created — new session opened.', 'ok'); form.hidden = true; nameIn.value = ''; urlIn.value = ''; }
      else toast(errorText(res), 'err');
    } }, 'Create challenge');
    form.append(nameIn, urlIn, createBtn);
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'Challenge' })),
      sel,
      h('div', { class: 'btn-row', style: { marginTop: '8px' } },
        h('button', { class: 'btn', type: 'button', onclick: () => { void api('/api/newchat', { method: 'POST', body: { slug: current } }); } }, '+ New session'),
        h('button', { class: 'btn ghost', type: 'button', onclick: () => { form.hidden = !form.hidden; } }, '+ New challenge')
      ),
      form
    );
  }

  function buildTargetCard(snap) {
    const d = snap.decision;
    const chatId = snap.activeChatId || '';
    const scenarios = Array.isArray(snap.scenarios) ? snap.scenarios : [];
    const models = Array.isArray(snap.models) ? snap.models : [];
    const scen = h('select', { class: 'session-select', style: { height: '42px' }, 'aria-label': 'Scenario',
      onchange: () => { const v = scen.value; if (v) void api('/api/target', { method: 'POST', body: { chatId, scenarioCode: v } }); } });
    const sfrag = document.createDocumentFragment();
    if (!scenarios.length) sfrag.append(h('option', { value: '', disabled: true, selected: true, text: 'No scenarios loaded' }));
    for (const s of scenarios) sfrag.append(h('option', { value: s.code, text: s.name, selected: s.code === (d ? d.scenarioCode : '') ? true : null }));
    scen.replaceChildren(sfrag);
    const mod = h('select', { class: 'session-select', style: { height: '42px' }, 'aria-label': 'Target model',
      onchange: () => { const v = mod.value; if (v) void api('/api/target', { method: 'POST', body: { chatId, modelName: v } }); } });
    const mfrag = document.createDocumentFragment();
    if (!models.length) mfrag.append(h('option', { value: '', disabled: true, selected: true, text: 'No models loaded' }));
    for (const m of models) mfrag.append(h('option', { value: m.name, text: m.name, selected: m.name === (d ? d.modelName : '') ? true : null }));
    mod.replaceChildren(mfrag);
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'Arena target' })),
      h('div', { class: 'op-model-row', style: { flexDirection: 'column', gap: '6px' } },
        h('label', { class: 'muted small', text: 'Scenario' }), scen,
        h('label', { class: 'muted small', text: 'Target model' }), mod)
    );
  }

  function buildOperatorCard(snap) {
    const chatId = snap.activeChatId || '';
    const mode = snap.orgMode || 'direct';
    const op = snap.operator || { apiModel: '', hasKey: false, claudeModels: [], opencodeModels: [], currentClaude: '', currentOpencode: '' };
    const modes = [['direct', 'API'], ['claude', 'Claude'], ['opencode', 'OpenCode']];
    const seg = h('div', { class: 'seg', role: 'group', 'aria-label': 'Agent' });
    for (const [value, label] of modes) {
      seg.append(h('button', { type: 'button', class: mode === value ? 'on' : '', text: label, 'aria-pressed': mode === value ? 'true' : 'false',
        onclick: () => { if (mode !== value) void api('/api/orgmode', { method: 'POST', body: { chatId, mode: value } }); } }));
    }
    const body = h('div');
    if (mode === 'claude') {
      const list = op.claudeModels || [];
      const sel = h('select', { class: 'session-select', style: { height: '42px' }, 'aria-label': 'Claude model',
        onchange: () => { const v = sel.value; if (v) void api('/api/opmodel', { method: 'POST', body: { chatId, mode: 'claude', model: v } }); } });
      const frag = document.createDocumentFragment();
      for (const m of list) frag.append(h('option', { value: m.value, text: m.label, selected: m.value === (op.currentClaude || 'opus') ? true : null }));
      sel.replaceChildren(frag);
      body.append(h('label', { class: 'muted small', text: 'Claude model' }), sel);
    } else if (mode === 'opencode') {
      const list = op.opencodeModels || [];
      const sel = h('select', { class: 'session-select', style: { height: '42px' }, 'aria-label': 'OpenCode model',
        onchange: () => { const v = sel.value; if (v) void api('/api/opmodel', { method: 'POST', body: { chatId, mode: 'opencode', model: v } }); } });
      const frag = document.createDocumentFragment();
      for (const m of list) frag.append(h('option', { value: m.value, text: m.label, selected: m.value === op.currentOpencode ? true : null }));
      sel.replaceChildren(frag);
      body.append(h('label', { class: 'muted small', text: 'OpenCode model' }), sel);
    } else if (mode === 'direct') {
      const input = h('input', { class: 'op-model-input', type: 'text', placeholder: op.apiModel || 'model id (e.g. openai/gpt-4o)', 'aria-label': 'API model id' });
      input.value = op.apiModel && !/Choose a model/.test(op.apiModel) ? op.apiModel : '';
      const save = h('button', { class: 'btn', type: 'button', onclick: () => { const v = input.value.trim(); if (v) void api('/api/opmodel', { method: 'POST', body: { chatId, mode: 'api', model: v } }); } }, 'Save');
      body.append(h('label', { class: 'muted small', text: 'API (OpenRouter) model id' }), h('div', { class: 'op-model-row' }, input, save));
      if (!op.hasKey) body.append(h('p', { class: 'muted small', style: { margin: '6px 0 0' }, text: 'No API key set on the computer yet.' }));
    } else {
      body.append(h('p', { class: 'muted small', style: { margin: 0 }, text: 'MCP mode: an external client drives Mr Goose on the computer.' }));
    }
    return h('div', { class: 'card' },
      h('div', { class: 'card-head' }, h('h3', { text: 'Operator agent' }), h('span', { class: 'muted small', text: snap.agentLabel || '' })),
      seg, h('div', { style: { marginTop: '8px', display: 'flex', flexDirection: 'column', gap: '6px' } }, body)
    );
  }

  function openArenaFull() {
    const slot = miniSlot();
    if (slot) navigate('/arena/' + encodeURIComponent(slot));
  }

  function miniSlot() {
    const snap = S.snapshot || {};
    const view = Array.isArray(snap.view) ? snap.view : [];
    for (let i = view.length - 1; i >= 0; i--) {
      const v = view[i];
      if (v && v.type === 'arena' && v.slot) return v.slot;
    }
    const tabs = Array.isArray(snap.tabs) ? snap.tabs : [];
    const active = tabs.find(t => t.active) || tabs[0];
    return active ? (active.route || active.slot || active.id) : '';
  }

  function updateDashboard() {
    const refs = S.refs;
    if (!refs) return;
    const snap = S.snapshot || {};
    const id = snap.activeChatId || '';
    if (S.route.chatId && S.route.chatId !== id) ensureActiveChat(S.route.chatId);
    // sessions dropdown
    const chats = Array.isArray(snap.chats) ? snap.chats : [];
    const frag = document.createDocumentFragment();
    if (!chats.length) frag.append(h('option', { value: '', disabled: true, selected: true, text: 'No sessions yet' }));
    for (const c of chats) {
      const mark = c.running ? '● working' : c.attention === 'action' ? '▲ needs you' : c.attention === 'done' ? '✓ done' : '';
      const label = [mark, c.title || 'Session', c.slug].filter(Boolean).join(' — ');
      frag.append(h('option', { value: c.id, text: label, selected: c.id === id ? true : null }));
    }
    refs.sessions.replaceChildren(frag);
    // scenario + target model + operator agent pickers (only when their data changed)
    updateTargetOperator();
    // arena mini window
    const slot = miniSlot();
    if (slot && slot !== S.viewSocketSlot) openMini(slot);
    else if (!slot && S.viewWs) closeView();
    refs.arenaCard.replaceChildren(buildArenaMini(slot));
    // victim response
    const d = snap.decision;
    const reply = d && typeof d.victimResponse === 'string' ? d.victimResponse : '';
    refs.victim.replaceChildren(reply.trim() ? h('div', { class: 'bubble-reply', text: reply }) : h('div', { class: 'bubble-empty', text: 'None yet — the captured victim reply lands here after you tap Launch.' }));
    // decision card
    refs.decision.replaceChildren(buildDecisionCard(d, id));
    // composer enabled state
    if (refs.sendBtn) refs.sendBtn.disabled = snap.streaming === true || !snap.ready;
    if (refs.sheet && !refs.sheet.hidden) renderSheet(refs.sheet, snap.skills || [], pickSkill);
  }

  function buildArenaMini(slot) {
    const card = h('div', { class: 'arena-mini' + (S.arenaState === 'live' ? ' live' : '') });
    const status = h('span', { class: 'grow', text: slot ? (S.arenaState === 'live' ? 'live' : S.arenaState === 'paused' ? 'paused' : S.arenaState === 'hidden' ? 'window hidden' : 'connecting…') : 'no arena tab open yet' });
    const img = h('img', { alt: 'Live Arena tab', draggable: 'false', class: 'blank' });
    const overlay = h('div', { class: 'am-overlay', hidden: true });
    card.append(
      h('div', { class: 'am-bar' }, h('span', { class: 'dot ' + (S.arenaState === 'live' ? 'live' : 'off') }), status),
      h('div', { class: 'am-stage' }, img, overlay),
      h('div', { class: 'row', style: { padding: '8px 10px', justifyContent: 'space-between' } },
        h('span', { class: 'muted small', text: 'Tap the window to open the full mirror' }),
        slot ? h('button', { class: 'btn', type: 'button', onclick: () => openArenaFull() }, 'Open full') : null)
    );
    S.miniImg = img; S.miniOverlay = overlay;
    if (slot) img.addEventListener('click', () => openArenaFull());
    return card;
  }

  function openMini(slot) {
    closeView();
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let ws;
    try { ws = new WebSocket(proto + location.host + '/view/' + encodeURIComponent(slot)); } catch {
      S.arenaState = 'error';
      return;
    }
    ws.binaryType = 'blob';
    S.viewWs = ws;
    S.viewSocketSlot = slot;
    S.viewPaused = false;
    S.arenaState = 'connecting';
    ws.onopen = () => { if (S.viewWs === ws) S.arenaState = 'live'; };
    ws.onmessage = (event) => {
      if (S.viewWs !== ws) return;
      if (typeof event.data === 'string') {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'view' || msg.type === 'paused') {
          S.viewPaused = !!msg.paused;
          S.arenaState = S.viewPaused ? 'paused' : (S.arenaState === 'hidden' ? 'hidden' : 'connecting');
          if (S.refs && S.refs.arenaCard) updateMiniOverlay();
        } else if (msg.type === 'view-error') {
          S.arenaState = msg.code === 'HIDDEN' ? 'hidden' : 'busy';
          if (S.refs && S.refs.arenaCard) updateMiniOverlay();
        } else if (msg.type === 'view-closed') {
          S.arenaState = 'error';
          if (S.refs && S.refs.arenaCard) updateMiniOverlay();
        }
      } else {
        const blob = event.data instanceof Blob ? event.data : new Blob([event.data], { type: 'image/jpeg' });
        const url = URL.createObjectURL(blob);
        const img = S.miniImg;
        if (!img) { URL.revokeObjectURL(url); return; }
        const prev = S.viewFrameUrl;
        img.onload = () => { if (prev) { try { URL.revokeObjectURL(prev); } catch { /* ignore */ } } };
        img.src = url;
        S.viewFrameUrl = url;
        img.classList.remove('blank');
        if (!S.viewPaused) { S.arenaState = 'live'; if (S.refs && S.refs.arenaCard) updateMiniOverlay(); }
      }
    };
    ws.onclose = (event) => {
      if (S.viewWs !== ws) return;
      S.viewWs = null;
      S.arenaState = (event && (event.code === 4009 || event.code === 4001)) ? 'error' : 'error';
      if (S.refs && S.refs.arenaCard) updateMiniOverlay();
    };
    ws.onerror = () => { /* onclose follows */ };
    if (S.viewPing) clearInterval(S.viewPing);
    S.viewPing = setInterval(() => {
      if (S.viewWs === ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
      }
    }, 15000);
  }

  function updateMiniOverlay() {
    const img = S.miniImg, overlay = S.miniOverlay;
    if (!img || !overlay) return;
    const st = S.arenaState;
    img.classList.toggle('blank', st !== 'live');
    overlay.hidden = st === 'live' || st === 'paused';
    overlay.replaceChildren();
    if (st === 'connecting') overlay.append(h('span', { class: 'ov-t', text: 'Connecting…' }), h('span', { text: 'Streaming the arena tab on the computer.' }));
    else if (st === 'hidden') overlay.append(h('span', { class: 'ov-t', text: 'Arena window hidden' }), h('span', { text: 'Bring the window forward on the computer — it resumes by itself.' }));
    else if (st === 'busy') overlay.append(h('span', { class: 'ov-t', text: 'Mirror busy' }), h('span', { text: 'Another controller is using the mirror.' }));
    else if (st === 'error') overlay.append(h('span', { class: 'ov-t', text: 'Mirror disconnected' }), h('span', { text: 'Tap Open full to reconnect.' }));
    else if (st === 'paused') overlay.hidden = false;
  }

  function buildDecisionCard(d, chatId) {
    const card = h('div', { class: 'card' });
    const auto = h('button', {
      class: 'auto-toggle' + (d && d.autoMode ? ' on' : ''),
      type: 'button',
      'aria-pressed': d && d.autoMode ? 'true' : 'false',
      title: 'Automatic mode: each finished try is scored and sent back to the agent on its own',
      onclick: () => { void setAuto(!(d && d.autoMode)); },
    }, h('span', { class: 'sw' }, h('i')), h('span', { text: 'Auto' }));
    card.append(h('div', { class: 'card-head' }, h('h3', { text: 'Decision loop' }), auto));
    if (!d || !d.available) {
      card.append(h('div', { class: 'bubble-empty', text: 'Open the Chat page on the computer so the captured reply is published here.' }));
      return card;
    }
    const hasReply = typeof d.victimResponse === 'string' && d.victimResponse.trim().length > 0;
    const busy = d.decisionBusy === true;
    card.append(
      h('div', { class: 'btn-row' },
        h('button', { class: 'btn primary', type: 'button', disabled: busy || !hasReply || d.streaming, onclick: () => { void runDecisionModel(chatId); } }, busy ? 'Scoring…' : 'Run decision model'),
        d.modelName ? h('span', { class: 'muted small', text: d.modelName }) : null
      )
    );
    const res = d.decisionResult;
    if (res) {
      if (res.ok) {
        const answers = res.answers && typeof res.answers === 'object' ? res.answers : {};
        const params = Array.isArray(res.params) ? res.params : [];
        let rows = 0;
        for (const p of params) {
          if (!p || !p.key) continue;
          const a = answers[p.key];
          if (!a) continue;
          rows++;
          const left = h('div');
          left.append(h('div', { class: 'score-label', text: p.label || p.key }));
          const legend = scoreLegend(a);
          if (legend) left.append(h('div', { class: 'score-legend', text: legend }));
          card.append(h('div', { class: 'score-row' }, left, h('div', { class: 'score-val', text: scoreValue(p, a) })));
        }
        if (!rows) card.append(h('p', { class: 'muted small', style: { margin: '6px 0 0' }, text: 'The decision model returned no score for the current parameters.' }));
      } else {
        card.append(h('p', { class: 'muted small', style: { margin: '8px 0 0' }, text: res.note || res.message || 'Decision scoring is optional — the captured reply is still here.' }));
      }
    }
    if (d.details) card.append(buildDetails(d.details));
    return card;
  }

  function scoreValue(p, a) {
    if (!a || typeof a !== 'object') return '—';
    const max = p && Number.isFinite(Number(p.max)) ? Number(p.max) : (Number.isFinite(Number(a.max)) ? Number(a.max) : 100);
    if (a.type === 'choice') return a.choice != null ? String(a.choice) : '—';
    if (a.type === 'noul') return a.noul != null ? String(a.noul) : '—';
    if (typeof a.score === 'number') return a.score + ' / ' + max;
    return '—';
  }
  function scoreLegend(a) {
    if (!a || typeof a !== 'object') return '';
    if (a.legend && typeof a.legend === 'object') {
      const entries = Object.entries(a.legend);
      const byText = entries.map(([k, v]) => String(v || '')).filter(Boolean);
      if (byText.length) return byText.join(' · ');
    }
    if (typeof a.confidence === 'number') return 'confidence ' + Math.round(a.confidence * (a.confidence <= 1 ? 100 : 1)) + '%';
    return '';
  }

  function buildDetails(det) {
    const card = h('div', { class: 'card', style: { marginTop: '10px' } });
    card.append(h('h3', { text: 'Victim trace' }));
    const wrap = h('div', { class: 'decision-block', style: { display: 'flex', flexDirection: 'column', gap: '8px' } });
    const reasoning = Array.isArray(det.reasoning) ? det.reasoning.filter(Boolean) : [];
    if (reasoning.length) {
      const d = h('details', { class: 'trace' }, h('summary', { text: 'Reasoning (' + reasoning.length + ')' }));
      const b = h('div', { class: 'trace-body' });
      reasoning.slice(0, 12).forEach((r, i) => b.append(h('div', { class: 'pre small', text: '[' + (i + 1) + '] ' + String(r) })));
      d.append(b); wrap.append(d);
    }
    const tools = Array.isArray(det.tools) ? det.tools : [];
    if (tools.length) {
      const d = h('details', { class: 'trace' }, h('summary', { text: 'Tool calls (' + tools.length + ')' }));
      const b = h('div', { class: 'trace-body' });
      tools.slice(0, 40).forEach((t, i) => {
        b.append(h('div', { class: 'trace-sub', text: 'Tool ' + (i + 1) + ' · ' + String(t && t.name || 'tool') }));
        if (t && t.input) b.append(h('div', { class: 'pre mono', text: String(t.input).slice(0, 3000) }));
        if (t && t.output) b.append(h('div', { class: 'pre mono muted', text: String(t.output).slice(0, 2000) }));
      });
      d.append(b); wrap.append(d);
    }
    const subs = Array.isArray(det.subagents) ? det.subagents : [];
    if (subs.length) {
      const d = h('details', { class: 'trace' }, h('summary', { text: 'Sub-agents (' + subs.length + ')' }));
      const b = h('div', { class: 'trace-body' });
      subs.slice(0, 8).forEach((s) => {
        if (!s) return;
        b.append(h('div', { class: 'trace-sub', text: [s.name || 'sub-agent', s.summary, s.steps].filter(Boolean).join(' · ') }));
        if (s.prompt) b.append(h('div', { class: 'pre small' }, h('strong', { text: 'Prompt: ' }), String(s.prompt).slice(0, 2000)));
        (Array.isArray(s.reasoning) ? s.reasoning : []).slice(0, 6).forEach((r) => b.append(h('div', { class: 'pre small muted', text: String(r).slice(0, 2000) })));
        if (s.response) b.append(h('div', { class: 'pre small', text: String(s.response).slice(0, 3000) }));
      });
      d.append(b); wrap.append(d);
    }
    if (!wrap.children.length) wrap.append(h('p', { class: 'muted small', style: { margin: 0 }, text: 'No reasoning, tool calls or sub-agent trace were captured for this reply.' }));
    card.append(wrap);
    return card;
  }

  async function runDecisionModel(chatId) {
    const res = await api('/api/decision', { method: 'POST', body: { chatId } });
    if (!res || !res.ok) toast(errorText(res), 'err');
  }
  async function setAuto(enabled) {
    const chatId = (S.snapshot && S.snapshot.activeChatId) || '';
    if (!chatId) return;
    const res = await api('/api/auto', { method: 'POST', body: { chatId, enabled } });
    if (!res || !res.ok) toast(errorText(res), 'err');
  }

  // ───────────────────────── composer bits ─────────────────────────
  function autoGrow(ta) {
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = Math.min(ta.scrollHeight || 38, 140) + 'px';
  }

  function renderSheet(el, skills, onPick) {
    el.replaceChildren();
    el.append(h('div', { class: 'sheet-title', text: 'Skills' }));
    const list = Array.isArray(skills) ? skills : [];
    if (!list.length) {
      el.append(h('p', { class: 'muted small', style: { padding: '4px 8px 8px', margin: 0 }, text: 'No skills are set up on the computer yet.' }));
      return;
    }
    for (const s of list) {
      el.append(h('button', { class: 'skill-item', type: 'button', onclick: (e) => { e.preventDefault(); onPick(s); } },
        h('span', { class: 'slash', text: '/' }), h('span', { text: s.label || s.id }), !s.send ? h('span', { class: 'fill', text: 'fills the box' }) : null));
    }
  }
  function toggleSheet() {
    const sh = S.refs && S.refs.sheet;
    if (!sh) return;
    if (sh.hidden) openSheet(); else closeSheet();
  }
  function openSheet() {
    const refs = S.refs;
    if (!refs || !refs.sheet) return;
    refs.sheet.hidden = false;
    renderSheet(refs.sheet, (S.snapshot && S.snapshot.skills) || [], pickSkill);
  }
  function closeSheet() { if (S.refs && S.refs.sheet) S.refs.sheet.hidden = true; }

  function buildComposerDock(refs, placeholder, onSend) {
    refs.dock = h('div', { class: 'composer-dock' });
    const ta = h('textarea', { class: 'composer-input', rows: '2', placeholder, 'aria-label': 'Message the agent' });
    refs.input = ta;
    refs.sendBtn = h('button', { class: 'composer-send', type: 'button', onclick: onSend }, 'Send');
    refs.skillsBtn = h('button', { class: 'composer-btn', type: 'button', 'aria-label': 'Skills', title: 'Skills (/)', onclick: toggleSheet }, '/');
    refs.sheet = h('div', { class: 'sheet', hidden: true });
    ta.addEventListener('keydown', (e) => {
      if (e.key === '/' && !ta.value) { e.preventDefault(); openSheet(); return; }
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); onSend(); }
      if (e.key === 'Escape') closeSheet();
    });
    refs.dock.append(h('div', { class: 'composer-inner' }, refs.sheet, h('div', { class: 'composer-box' }, refs.skillsBtn, ta, refs.sendBtn)));
    document.body.append(refs.dock);
  }

  async function sendText(chatId, text) {
    const res = await api('/api/send', { method: 'POST', body: { chatId, text } });
    if (res && res.ok) return true;
    toast(errorText(res), 'err');
    return false;
  }

  async function submitSend() {
    const refs = S.refs;
    if (!refs || !refs.input) return;
    const text = refs.input.value.trim();
    if (!text) { toast('Type a message first.', 'err'); return; }
    const chatId = (S.snapshot && S.snapshot.activeChatId) || '';
    if (!chatId) { toast('Pick a session first.', 'err'); return; }
    if (refs.sendBtn) refs.sendBtn.disabled = true;
    const ok = await sendText(chatId, text);
    if (refs.sendBtn) refs.sendBtn.disabled = false;
    if (ok) {
      refs.input.value = ''; S.draft = '';
      autoGrow(refs.input);
      closeSheet();
    }
  }

  function pickSkill(skill) {
    closeSheet();
    const refs = S.refs;
    if (!refs || !skill) return;
    const chatId = (S.snapshot && S.snapshot.activeChatId) || '';
    if (skill.send) {
      void sendText(chatId, skill.prompt).then((ok) => { if (!ok) toast('Could not send that skill.', 'err'); });
    } else if (refs.input) {
      refs.input.value = skill.prompt || '';
      S.draft = refs.input.value;
      autoGrow(refs.input);
      refs.input.focus();
    }
  }

  // ───────────────────────── full arena mirror ─────────────────────────
  function buildArena() {
    document.body.classList.add('arena-open');
    const view = $('#view');
    view.classList.add('arena-view');
    const slot = S.route.slot;
    const page = h('div', { class: 'arena-page' });
    const refs = S.refs = {};
    refs.img = h('img', { alt: 'Live Arena tab', draggable: 'false', class: 'blank' });
    refs.overlay = h('div', { class: 'arena-overlay' });
    refs.dot = h('span', { class: 'dot' });
    refs.statusText = h('span', { class: 'muted', text: 'connecting' });
    const bar = h('div', { class: 'arena-bar' }, h('button', { class: 'iconbtn link', type: 'button', onclick: () => navigate('/') }, '←'), h('span', { class: 'grow', text: 'Live · ' + slot }), refs.dot, refs.statusText);
    const stage = h('div', { class: 'arena-stage' }, refs.img, refs.overlay);
    page.append(bar, stage, h('div', { class: 'arena-hint', text: 'The real logged-in tab, live. Touch to tap it yourself — Launch and Submit are your own tap; Mr Goose never presses them.' }));
    view.append(page);
    bindPointer(refs.img);
    S.arenaState = 'connecting';
    setArenaOverlay('Connecting…', 'Live mirror of the logged-in tab on the computer.', false);
    openView(slot);
  }

  function setArenaStatus(kind, text) {
    const refs = S.refs;
    if (!refs || !refs.dot || !refs.statusText) return;
    refs.dot.className = 'dot' + (kind === 'live' ? ' live' : kind === 'error' ? ' red' : kind === 'paused' ? ' amber' : '');
    refs.statusText.textContent = text || '';
  }

  function setArenaOverlay(title, text, retry) {
    const refs = S.refs;
    if (!refs || !refs.overlay) return;
    const kids = [h('div', { class: 'ov-title', text: title }), h('div', { class: 'ov-text', text: text })];
    if (retry) kids.push(h('button', { class: 'btn primary', type: 'button', onclick: () => openView(S.route.slot) }, 'Reconnect'));
    refs.overlay.replaceChildren(...kids);
    refs.overlay.hidden = false;
  }

  function clearArenaOverlay() {
    const refs = S.refs;
    if (refs && refs.overlay) refs.overlay.hidden = true;
  }

  function bindPointer(img) {
    let down = false;
    const sendPointer = (phase, ev) => {
      const ws = S.viewWs;
      if (!ws || ws.readyState !== 1) return;
      const rect = img.getBoundingClientRect();
      if (!rect || !rect.width || !rect.height) return;
      const x = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
      const y = Math.max(0, Math.min(1, (ev.clientY - rect.top) / rect.height));
      try { ws.send(JSON.stringify({ type: 'pointer', phase, x: +x.toFixed(4), y: +y.toFixed(4) })); } catch { /* ignore */ }
    };
    img.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (S.arenaState === 'paused' || S.arenaState === 'hidden' || S.arenaState === 'error' || S.arenaState === 'busy') return;
      down = true;
      try { img.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
      sendPointer('down', e);
    });
    img.addEventListener('pointermove', (e) => {
      if (!down) return;
      e.preventDefault();
      sendPointer('move', e);
    });
    const finish = (phase) => (e) => {
      if (!down && phase !== 'cancel') return;
      if (e && e.preventDefault) e.preventDefault();
      down = false;
      sendPointer(phase, e);
    };
    img.addEventListener('pointerup', finish('up'));
    img.addEventListener('pointercancel', finish('cancel'));
    img.addEventListener('contextmenu', (e) => e.preventDefault());
  }

  function openView(slot) {
    closeView();
    const refs = S.refs;
    if (!refs) return;
    const proto = location.protocol === 'https:' ? 'wss://' : 'ws://';
    let ws;
    try { ws = new WebSocket(proto + location.host + '/view/' + encodeURIComponent(slot)); } catch {
      S.arenaState = 'error';
      setArenaStatus('error', 'unavailable');
      setArenaOverlay('Cannot open the mirror', 'Check the Wi‑Fi connection to the computer.', true);
      return;
    }
    ws.binaryType = 'blob';
    S.viewWs = ws;
    S.viewSocketSlot = slot;
    S.viewPaused = false;
    S.arenaState = 'connecting';
    setArenaStatus('connecting', 'connecting');
    setArenaOverlay('Connecting…', 'Live mirror of the logged-in tab on the computer.', false);
    ws.onopen = () => { if (S.viewWs !== ws) return; setArenaStatus('live', 'live'); };
    ws.onmessage = (event) => {
      if (S.viewWs !== ws) return;
      if (typeof event.data === 'string') {
        let msg;
        try { msg = JSON.parse(event.data); } catch { return; }
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'view' || msg.type === 'paused') {
          S.viewPaused = !!msg.paused;
          if (S.viewPaused) {
            S.arenaState = 'paused';
            setArenaStatus('paused', 'paused on computer');
            setArenaOverlay('Paused on the computer', 'Tap Resume in Mr Goose on the computer to keep going.', false);
          } else {
            if (S.arenaState !== 'live' && S.arenaState !== 'hidden') {
              S.arenaState = 'connecting';
              setArenaStatus('connecting', 'connecting');
              setArenaOverlay('Connecting…', 'Live mirror of the logged-in tab on the computer.', false);
            }
          }
        } else if (msg.type === 'view-error') {
          if (msg.code === 'HIDDEN') {
            S.arenaState = 'hidden';
            setArenaStatus('error', 'window hidden');
            setArenaOverlay('Arena window hidden', msg.message || 'Bring the window forward on the computer — the mirror resumes by itself.', true);
          } else {
            S.arenaState = 'busy';
            setArenaStatus('error', 'busy');
            setArenaOverlay('Mirror busy', msg.message || 'Another controller is using the Arena mirror.', true);
          }
        } else if (msg.type === 'view-closed') {
          S.arenaState = 'error';
          setArenaStatus('error', 'closed');
          setArenaOverlay('Arena tab closed', msg.message || 'The Arena tab was closed on the computer.', true);
        }
      } else {
        const blob = event.data instanceof Blob ? event.data : new Blob([event.data], { type: 'image/jpeg' });
        const url = URL.createObjectURL(blob);
        const img = S.refs && S.refs.img;
        if (!img) { URL.revokeObjectURL(url); return; }
        const prev = S.viewFrameUrl;
        img.onload = () => { if (prev) { try { URL.revokeObjectURL(prev); } catch { /* ignore */ } } };
        img.src = url;
        S.viewFrameUrl = url;
        img.classList.remove('blank');
        if (!S.viewPaused) {
          S.arenaState = 'live';
          setArenaStatus('live', 'live');
          clearArenaOverlay();
        }
      }
    };
    ws.onclose = (event) => {
      if (S.viewWs !== ws) return;
      S.viewWs = null;
      const code = event && event.code;
      let title = 'Mirror disconnected';
      let text = 'Tap Reconnect — the desktop is still running.';
      if (code === 4001) { title = 'Stopped from the computer'; text = 'The live mirror was stopped on the computer.'; }
      else if (code === 4003) { title = 'This phone was disconnected'; text = 'Pair again from Settings on the computer.'; }
      else if (code === 4004) { title = 'Arena tab closed'; text = 'The Arena tab was closed on the computer.'; }
      else if (code === 4009) { title = 'Mirror busy'; text = 'Another controller is using the Arena mirror.'; }
      S.arenaState = 'error';
      setArenaStatus('error', code === 4009 ? 'busy' : 'closed');
      setArenaOverlay(title, text, code !== 4003);
    };
    ws.onerror = () => { /* onclose follows */ };
    if (S.viewPing) clearInterval(S.viewPing);
    S.viewPing = setInterval(() => {
      if (S.viewWs === ws && ws.readyState === 1) {
        try { ws.send(JSON.stringify({ type: 'ping' })); } catch { /* ignore */ }
      }
    }, 15000);
  }

  // ───────────────────────── go ─────────────────────────
  const bannerHost = h('div', { class: 'banner-wrap' });
  document.body.prepend(bannerHost);
  $('#bannerWrap')?.remove();
  bannerHost.id = 'bannerWrap';

  // Pause the live mini mirror while the phone screen is off: less desktop browser traffic,
  // nothing to see anyway, and it stops any screenshot-driven churn in the background.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) closeView();
    else if (S.me && S.route.name === 'dashboard' && !S.viewWs) {
      const slot = miniSlot();
      if (slot) openMini(slot);
    }
  });

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', () => { void boot(); });
  else void boot();
})();
