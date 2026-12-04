import { EventEmitter } from 'events';
import { BrowserWindow } from 'electron';
import type { ProxyEntry, Rule } from './types';
import { addEntry, getCaCertPath, getProxyHost, getProxyPort, hasEntry, isCapturePaused, removeEntries } from './state';

/**
 * Emits 'entry' whenever an entry is recorded or updated (used by the control API to wait for
 * traffic), and 'capture-paused' when capture is paused or resumed (the menu follows it).
 */
export const entryEvents = new EventEmitter();
entryEvents.setMaxListeners(0);

/**
 * Records an entry and sends it to every window. While capture is paused, new
 * entries are dropped but updates to already-recorded ones still go through.
 * `force` is for user-initiated entries (replays, HAR imports). Returns whether it was recorded.
 */
export const broadcastEntry = (entry: ProxyEntry, options: { force?: boolean } = {}) => {
  if (!options.force && isCapturePaused() && !hasEntry(entry.id)) return false;
  addEntry(entry);
  entryEvents.emit('entry', entry);
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-entry', entry);
  });
  return true;
};

export const broadcastCaReady = () => {
  const caCertPath = getCaCertPath();
  if (!caCertPath) return;
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-ca-ready', caCertPath);
  });
};

export const broadcastPortReady = () => {
  const proxyPort = getProxyPort();
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-port-ready', proxyPort);
  });
};

export const broadcastEndpointReady = () => {
  const payload = {
    host: getProxyHost(),
    port: getProxyPort(),
  };
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-endpoint-ready', payload);
  });
};

export const broadcastRulesUpdated = (rules: Rule[]) => {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-rules-updated', rules);
  });
};

export const broadcastClearTraffic = () => {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-clear-traffic');
  });
};

export const broadcastEntriesRemoved = (entryIds: string[]) => {
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-entries-removed', entryIds);
  });
};

export const broadcastCapturePaused = (paused: boolean) => {
  entryEvents.emit('capture-paused', paused);
  BrowserWindow.getAllWindows().forEach((win) => {
    win.webContents.send('proxy-capture-paused', paused);
  });
};

export const deleteEntries = (entryIds: unknown) => {
  const ids = (Array.isArray(entryIds) ? entryIds : [entryIds]).filter(
    (id): id is string => typeof id === 'string' && id.length > 0,
  );
  if (ids.length === 0) return false;
  removeEntries(ids);
  broadcastEntriesRemoved(ids);
  return true;
};
