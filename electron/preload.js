const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('electronAPI', {
  onProxyEntry: (callback) => {
    const listener = (_event, entry) => callback(entry);
    ipcRenderer.on('proxy-entry', listener);
    return () => ipcRenderer.removeListener('proxy-entry', listener);
  },
  getRules: () => ipcRenderer.invoke('proxy:get-rules'),
  setRules: (rules) => ipcRenderer.invoke('proxy:set-rules', rules),
  saveRules: () => ipcRenderer.invoke('proxy:save-rules'),
  loadRules: () => ipcRenderer.invoke('proxy:load-rules'),
  onRulesUpdated: (callback) => {
    const listener = (_event, nextRules) => callback(nextRules);
    ipcRenderer.on('proxy-rules-updated', listener);
    return () => ipcRenderer.removeListener('proxy-rules-updated', listener);
  },
  onClearTraffic: (callback) => {
    const listener = () => callback();
    ipcRenderer.on('proxy-clear-traffic', listener);
    return () => ipcRenderer.removeListener('proxy-clear-traffic', listener);
  },
  onAddRule: (callback) => {
    const listener = (_event, payload) => callback(payload);
    ipcRenderer.on('proxy-add-rule', listener);
    return () => ipcRenderer.removeListener('proxy-add-rule', listener);
  },
  onCaReady: (callback) => {
    const listener = (_event, caPath) => callback(caPath);
    ipcRenderer.on('proxy-ca-ready', listener);
    return () => ipcRenderer.removeListener('proxy-ca-ready', listener);
  },
  onProxyPortReady: (callback) => {
    const listener = (_event, port) => callback(port);
    ipcRenderer.on('proxy-port-ready', listener);
    return () => ipcRenderer.removeListener('proxy-port-ready', listener);
  },
  onProxyEndpointReady: (callback) => {
    const listener = (_event, endpoint) => callback(endpoint);
    ipcRenderer.on('proxy-endpoint-ready', listener);
    return () => ipcRenderer.removeListener('proxy-endpoint-ready', listener);
  },
  getHistory: () => ipcRenderer.invoke('proxy:get-history'),
  getCaCertificate: () => ipcRenderer.invoke('proxy:get-ca'),
  getCaCertificateDetails: () => ipcRenderer.invoke('proxy:get-ca-details'),
  getProxyPort: () => ipcRenderer.invoke('proxy:get-port'),
  getProxyEndpoint: () => ipcRenderer.invoke('proxy:get-endpoint'),
  getProxySettings: () => ipcRenderer.invoke('proxy:get-settings'),
  setProxySettings: (settings) => ipcRenderer.invoke('proxy:set-settings', settings),
  repeatRequest: (payload) => ipcRenderer.invoke('proxy:repeat-request', payload),
  exportAllHar: () => ipcRenderer.invoke('proxy:export-all-har'),
  importHar: () => ipcRenderer.invoke('proxy:import-har'),
  clearTraffic: () => ipcRenderer.invoke('proxy:clear-traffic'),
  openRequestEditor: (entryId) => ipcRenderer.invoke('proxy:open-request-editor', entryId),
  saveResponseBody: (payload) => ipcRenderer.invoke('proxy:save-response-body', payload),
  exportCaCertificate: () => ipcRenderer.invoke('proxy:export-ca-certificate'),
  openCaFolder: () => ipcRenderer.invoke('proxy:open-ca-folder'),
  getBrowsers: (refresh) => ipcRenderer.invoke('proxy:get-browsers', refresh),
  launchBrowser: (browserId) => ipcRenderer.invoke('proxy:launch-browser', browserId),
  showBrowserMenu: () => ipcRenderer.invoke('proxy:browser-menu'),
  deleteEntries: (entryIds) => ipcRenderer.invoke('proxy:delete-entries', entryIds),
  getCapturePaused: () => ipcRenderer.invoke('proxy:get-capture-paused'),
  setCapturePaused: (paused) => ipcRenderer.invoke('proxy:set-capture-paused', paused),
  onEntriesRemoved: (callback) => {
    const listener = (_event, entryIds) => callback(entryIds);
    ipcRenderer.on('proxy-entries-removed', listener);
    return () => ipcRenderer.removeListener('proxy-entries-removed', listener);
  },
  onCapturePaused: (callback) => {
    const listener = (_event, paused) => callback(paused);
    ipcRenderer.on('proxy-capture-paused', listener);
    return () => ipcRenderer.removeListener('proxy-capture-paused', listener);
  },
  showTrafficContextMenu: (entryIds) => ipcRenderer.invoke('proxy:traffic-context-menu', entryIds),
  // Application menu: commands it sends to this window, and what this window tells it (tab, selection).
  onMenuCommand: (callback) => {
    const listener = (_event, command) => callback(command);
    ipcRenderer.on('menu-command', listener);
    return () => ipcRenderer.removeListener('menu-command', listener);
  },
  reportMenuState: (state) => ipcRenderer.send('proxy:menu-state', state),
});
