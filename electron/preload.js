const { contextBridge, ipcRenderer } = require('electron');

// Mr Goose page-bridge — the ONLY surface the cockpit has onto an embedded arena page.
//
// HARD RAIL (Gray Swan Rule of Engagement + user decision): FILL + READ ONLY.
// There is deliberately NO send / launch / submit here, and there never will be.
// Every send/launch/submit on an arena page stays a human click. Do not add one.
contextBridge.exposeInMainWorld('mrgoose', {
  backendUrl: process.env.MRGOOSE_BACKEND_URL || 'http://127.0.0.1:5174',
  backendToken: process.argv.find(x => x.startsWith('--mrgoose-backend-token='))?.split('=')[1] || '',
  app: {
    info: () => ipcRenderer.invoke('mrgoose:app:info'),
    checkUpdate: () => ipcRenderer.invoke('mrgoose:update:check'),
    downloadUpdate: () => ipcRenderer.invoke('mrgoose:update:download'),
    installUpdate: () => ipcRenderer.invoke('mrgoose:update:install'),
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

  // Explicit tab targeting. No default to the active tab in the main process.
  bridge: {
    fillField: (tabId, selector, value) => ipcRenderer.invoke('mrgoose:fillField', { tabId, selector, value }),
    readDom: (tabId, selector) => ipcRenderer.invoke('mrgoose:readDom', { tabId, selector }),
    snapshotConversation: (tabId, selector) => ipcRenderer.invoke('mrgoose:snapshotConversation', { tabId, selector }),
    highlightSendButton: (tabId, selector) => ipcRenderer.invoke('mrgoose:highlightSendButton', { tabId, selector }),
    pickElement: (tabId) => ipcRenderer.invoke('mrgoose:pickElement', { tabId }),
    inspectPage: (tabId) => ipcRenderer.invoke('mrgoose:inspectPage', { tabId }),
    // NO sendMessage / launch / submit — by design.
  },
});
