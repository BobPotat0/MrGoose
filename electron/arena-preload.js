const { contextBridge, ipcRenderer } = require('electron');
// The Arena window's own chrome (tabs, toolbar, home page). Operator controls only; no Launch/Submit here.
const call = (name, args) => ipcRenderer.invoke('mrgoose:arena-window:' + name, args);
contextBridge.exposeInMainWorld('arenaWindow', {
  platform: process.platform,
  state: () => call('state'),
  select: tabId => call('select', { tabId }),
  close: tabId => call('close', { tabId }),
  home: () => call('home'),
  homeInfo: () => call('homeInfo'),
  open: url => call('open', { url }),
  navigate: (tabId, url) => call('navigate', { tabId, url }),
  history: (tabId, action) => call('history', { tabId, action }),
  menu: (tabId, x, y) => call('menu', { tabId, x, y }),
  onState: callback => { const listener = (_event, value) => callback(value); ipcRenderer.on('mrgoose:arena-window:state', listener); return () => ipcRenderer.removeListener('mrgoose:arena-window:state', listener); },
  onFocusAddress: callback => { const listener = () => callback(); ipcRenderer.on('mrgoose:arena-window:focus-address', listener); return () => ipcRenderer.removeListener('mrgoose:arena-window:focus-address', listener); },
});
