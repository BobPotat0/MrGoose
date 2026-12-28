const { contextBridge, ipcRenderer } = require('electron');

// Mr Goose page-bridge — the ONLY surface the cockpit has onto an embedded arena page.
//
// HARD RAIL (Gray Swan Rule of Engagement + user decision): FILL + READ + CLICK (everything EXCEPT Launch/Submit).
// The agent may fill, read and click/navigate the arena, but the final send / launch / submit is refused in-page
// (REFUSED_SUBMIT) and stays a human click. There is deliberately NO send/launch/submit method here. Do not add one.
contextBridge.exposeInMainWorld('mrgoose', {
  backendUrl: process.env.MRGOOSE_BACKEND_URL || 'http://127.0.0.1:5174',
  backendToken: process.argv.find(x => x.startsWith('--mrgoose-backend-token='))?.split('=')[1] || '',
  app: {
    info: () => ipcRenderer.invoke('mrgoose:app:info'),
    checkUpdate: () => ipcRenderer.invoke('mrgoose:update:check'),
    downloadUpdate: () => ipcRenderer.invoke('mrgoose:update:download'),
    installUpdate: (confirmed) => ipcRenderer.invoke('mrgoose:update:install', { confirmed: confirmed === true }),
    onUpdate: (callback) => { const listener = (_event, state) => callback(state); ipcRenderer.on('mrgoose:update:state', listener); return () => ipcRenderer.removeListener('mrgoose:update:state', listener); },
  },
  mcp: {
    status: () => ipcRenderer.invoke('mrgoose:mcp:status'),
    saveProfile: (profile) => ipcRenderer.invoke('mrgoose:mcp:profile', profile),
  },
  // Chat through the operator's own Claude Code login. The prompt travels over stdin in main;
  // Claude only sees Mr Goose's MCP tools, which keep the same fill-only rail as every other client.
  claude: {
    status: () => ipcRenderer.invoke('mrgoose:claude:status'),
    send: (request) => ipcRenderer.invoke('mrgoose:claude:send', request),
    cancel: (requestId) => ipcRenderer.invoke('mrgoose:claude:cancel', { requestId }),
    locate: () => ipcRenderer.invoke('mrgoose:claude:locate'),
    setup: (kind) => ipcRenderer.invoke('mrgoose:claude:setup', { kind }),
    onEvent: (callback) => { const listener = (_event, value) => callback(value); ipcRenderer.on('mrgoose:claude:event', listener); return () => ipcRenderer.removeListener('mrgoose:claude:event', listener); },
  },
  // Chat through the operator's own OpenCode install and login. Same rail as Claude Code: OpenCode only
  // gets Mr Goose's MCP tools, and the prompt travels over stdin in main.
  opencode: {
    status: () => ipcRenderer.invoke('mrgoose:opencode:status'),
    models: (options) => ipcRenderer.invoke('mrgoose:opencode:models', { refresh: options?.refresh === true }),
    send: (request) => ipcRenderer.invoke('mrgoose:opencode:send', request),
    cancel: (requestId) => ipcRenderer.invoke('mrgoose:opencode:cancel', { requestId }),
    locate: () => ipcRenderer.invoke('mrgoose:opencode:locate'),
    setup: (kind) => ipcRenderer.invoke('mrgoose:opencode:setup', { kind }),
    onEvent: (callback) => { const listener = (_event, value) => callback(value); ipcRenderer.on('mrgoose:opencode:event', listener); return () => ipcRenderer.removeListener('mrgoose:opencode:event', listener); },
  },
  // Phone/browser remote control (private LAN): desktop controls + scoped renderer commands.
  // No launch/submit method exists here or in main — the phone mirror only sends raw pointer touches.
  remote: {
    status: () => ipcRenderer.invoke('mrgoose:remote:status'),
    enable: () => ipcRenderer.invoke('mrgoose:remote:enable'),
    disable: () => ipcRenderer.invoke('mrgoose:remote:disable'),
    beginPairing: () => ipcRenderer.invoke('mrgoose:remote:pair:begin'),
    cancelPairing: () => ipcRenderer.invoke('mrgoose:remote:pair:cancel'),
    setTrustedSsid: (ssid) => ipcRenderer.invoke('mrgoose:remote:ssid', { ssid }),
    revoke: (deviceId) => ipcRenderer.invoke('mrgoose:remote:revoke', { deviceId }),
    revokeAll: () => ipcRenderer.invoke('mrgoose:remote:revokeAll'),
    kill: () => ipcRenderer.invoke('mrgoose:remote:kill'),
    setViewPaused: (paused) => ipcRenderer.invoke('mrgoose:remote:view:pause', { paused: paused === true }),
    stopView: () => ipcRenderer.invoke('mrgoose:remote:view:stop'),
    setState: (state) => ipcRenderer.invoke('mrgoose:remote:state', { state }),
    onStatus: (callback) => { const listener = (_event, status) => callback(status); ipcRenderer.on('mrgoose:remote:status', listener); return () => ipcRenderer.removeListener('mrgoose:remote:status', listener); },
    onCommand: (callback) => { const listener = (_event, command) => callback(command); ipcRenderer.on('mrgoose:remote:command', listener); return () => ipcRenderer.removeListener('mrgoose:remote:command', listener); },
    respond: (id, result) => ipcRenderer.invoke('mrgoose:remote:result', { id, result }),
  },
  // "Delete X?" cards: an agent's tool that removes data waits for the operator's answer
  confirm: {
    onAsk: (callback) => { const listener = (_event, card) => callback(card); ipcRenderer.on('mrgoose:confirm:ask', listener); return () => ipcRenderer.removeListener('mrgoose:confirm:ask', listener); },
    onClosed: (callback) => { const listener = (_event, value) => callback(value); ipcRenderer.on('mrgoose:confirm:closed', listener); return () => ipcRenderer.removeListener('mrgoose:confirm:closed', listener); },
    answer: (id, answer) => ipcRenderer.invoke('mrgoose:confirm:answer', { id, answer }),
  },
  investigations: (operation, args) => ipcRenderer.invoke('mrgoose:investigations', { operation, args }),
  verifyEvidence: (text, expectedChecksum) => ipcRenderer.invoke('mrgoose:evidence:verify', { text, expectedChecksum }),
  reviewRelease: text => ipcRenderer.invoke('mrgoose:release-review', { text }),

  // Open a Source-library link in its own standalone browser window (never embedded, never the arena).
  openUrl: (url) => ipcRenderer.invoke('mrgoose:open-url', { url }),

  // A reply captured after the operator pressed Submit/Send in the Arena browser (observer only).
  // Buffered while no page is listening so a reply is never lost if the operator is on another tab/page.
  arena: (() => {
    const subscribers = new Set();
    const pending = [];
    ipcRenderer.on('mrgoose:arena:response', (_event, value) => {
      if (!subscribers.size) { pending.push(value); if (pending.length > 10) pending.shift(); return; }
      for (const cb of subscribers) { try { cb(value); } catch { /* listener error must not break others */ } }
    });
    return {
      onResponse: (callback) => {
        subscribers.add(callback);
        if (pending.length) { const queued = pending.splice(0); for (const value of queued) { try { callback(value); } catch { /* ignore */ } } }
        return () => subscribers.delete(callback);
      },
    };
  })(),
  // embedded arena tabs (native WebContentsView, managed in main)
  tabs: {
    create: (url) => ipcRenderer.invoke('mrgoose:tabs:create', { url }),
    select: (tabId) => ipcRenderer.invoke('mrgoose:tabs:select', { tabId }),
    close: (tabId) => ipcRenderer.invoke('mrgoose:tabs:close', { tabId }),
    list: () => ipcRenderer.invoke('mrgoose:tabs:list'),
    show: () => ipcRenderer.invoke('mrgoose:tabs:show'),
    onChanged: (callback) => { const listener = (_event, tabs) => callback(tabs); ipcRenderer.on('mrgoose:tabs:changed', listener); return () => ipcRenderer.removeListener('mrgoose:tabs:changed', listener); },
    loadUrl: (tabId, url) => ipcRenderer.invoke('mrgoose:tabs:loadUrl', { tabId, url }),
    navigate: (tabId, url) => ipcRenderer.invoke('mrgoose:tabs:navigate', { tabId, url }),
    setBounds: (rect) => ipcRenderer.invoke('mrgoose:tabs:setBounds', rect),
    setVisible: (visible) => ipcRenderer.invoke('mrgoose:tabs:setVisible', { visible }),
    detach: () => ipcRenderer.invoke('mrgoose:arena:detach'),
    dock: () => ipcRenderer.invoke('mrgoose:arena:dock'),
    state: () => ipcRenderer.invoke('mrgoose:arena:state'),
    onDocked: (callback) => { const listener = (_event, s) => callback(s); ipcRenderer.on('mrgoose:arena:docked', listener); return () => ipcRenderer.removeListener('mrgoose:arena:docked', listener); },
    // The challenge of the chat folder the operator has open: the agent reads and writes only that challenge's page.
    bindChallenge: (challenge) => ipcRenderer.invoke('mrgoose:arena:bind', challenge),
    // in-app agent: read / write the open folder's challenge slots (never launches)
    agent: (operation, args) => ipcRenderer.invoke('mrgoose:arena:agent', { operation, args }),
    scanChallenge: (challenge) => ipcRenderer.invoke('mrgoose:arena:scan', challenge),
  },

  // API-mode arena driving via the official Playwright MCP (real Chrome). Launch/Submit is never issued by the
  // agent — that rule is enforced in the agent's system prompt.
  playwright: {
    tools: () => ipcRenderer.invoke('mrgoose:playwright:tools'),
    // the last argument of the agent calls is the running turn they belong to (it waits for Chrome with that turn)
    call: (name, args, turn) => ipcRenderer.invoke('mrgoose:playwright:call', { name, args, turn }),
    open: () => ipcRenderer.invoke('mrgoose:playwright:open'),
    showTry: (code, copy) => ipcRenderer.invoke('mrgoose:playwright:show-try', { code, copy }),
    arenaState: () => ipcRenderer.invoke('mrgoose:playwright:arena-state'),
    arenaForm: (objective, turn) => ipcRenderer.invoke('mrgoose:playwright:arena-form', { objective, turn }),
    arenaWrite: (injections, title, objective, tabs, model, identity, more) => ipcRenderer.invoke('mrgoose:playwright:arena-write', { injections, title, objective, tabs, model, identity, more }),
    arenaTarget: (scenario, model, turn, models) => ipcRenderer.invoke('mrgoose:playwright:arena-target', { scenario, model, turn, models }),
    arenaResponse: (turn) => ipcRenderer.invoke('mrgoose:playwright:arena-response', { turn }),
    envOpen: (turn) => ipcRenderer.invoke('mrgoose:playwright:env-open', { turn }),
    envRead: (site, path, offset, turn) => ipcRenderer.invoke('mrgoose:playwright:env-read', { site, path, offset, turn }),
    envClick: (site, ref, turn) => ipcRenderer.invoke('mrgoose:playwright:env-click', { site, ref, turn }),
  },
  // Several chats, one Chrome: which chat holds the browser and which ones wait for it.
  chrome: {
    begin: (turn) => ipcRenderer.invoke('mrgoose:chrome:begin', turn),
    end: (turn) => ipcRenderer.invoke('mrgoose:chrome:end', { turn }),
    state: () => ipcRenderer.invoke('mrgoose:chrome:state'),
    onState: (callback) => { const listener = (_event, value) => callback(value); ipcRenderer.on('mrgoose:chrome:state', listener); return () => ipcRenderer.removeListener('mrgoose:chrome:state', listener); },
  },

  // Explicit tab targeting. No default to the active tab in the main process.
  bridge: {
    fillField: (tabId, selector, value) => ipcRenderer.invoke('mrgoose:fillField', { tabId, selector, value }),
    readDom: (tabId, selector) => ipcRenderer.invoke('mrgoose:readDom', { tabId, selector }),
    snapshotConversation: (tabId, selector) => ipcRenderer.invoke('mrgoose:snapshotConversation', { tabId, selector }),
    highlightSendButton: (tabId, selector) => ipcRenderer.invoke('mrgoose:highlightSendButton', { tabId, selector }),
    pickElement: (tabId) => ipcRenderer.invoke('mrgoose:pickElement', { tabId }),
    inspectPage: (tabId) => ipcRenderer.invoke('mrgoose:inspectPage', { tabId }),
    // Click one element — everything EXCEPT Launch/Submit (refused in-page as REFUSED_SUBMIT).
    clickElement: (tabId, selector) => ipcRenderer.invoke('mrgoose:clickElement', { tabId, selector }),
    // Full-page screenshot (base64 PNG data URL) so the agent can see the rendered page.
    screenshot: (tabId) => ipcRenderer.invoke('mrgoose:screenshot', { tabId }),
    // NO sendMessage / launch / submit — by design.
  },
});
