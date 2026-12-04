import type { ListenOverride, ProxyEntry, ProxySettings, Rule } from './types';
import { HISTORY_LIMIT, PROXY_PORT_START } from './constants';
import { secretVault } from './secrets';

const entries: ProxyEntry[] = [];
const entryIdByUrl = new Map<string, string>();
let rules: Rule[] = [];
let caCertPath: string | null = null;
let proxyInstance: { stop?: (...args: any[]) => void } | null = null;
let proxyPort = PROXY_PORT_START;
let proxyHost = '127.0.0.1';
let rulesFilePath: string | null = null;
let proxySettings: ProxySettings = {
  listenOnAllInterfaces: false,
  maxCaptureBodySizeMb: 5,
};
let listenOverride: ListenOverride = null;

export const getEntries = () => entries;

export const addEntry = (entry: ProxyEntry) => {
  const normalizeUrl = (value?: string | null) => {
    if (!value) return null;
    try {
      const parsed = new URL(value);
      parsed.hash = '';
      return parsed.toString();
    } catch (err) {
      return value.split('#')[0];
    }
  };
  const referrer = normalizeUrl(entry.referrer);
  const parentId = referrer ? entryIdByUrl.get(referrer) || null : null;
  const existingIndex = entries.findIndex((existingEntry) => existingEntry.id === entry.id);
  if (existingIndex >= 0) {
    const existingEntry = entries[existingIndex];
    entry.parentId = entry.parentId ?? existingEntry.parentId ?? parentId;
    const url = normalizeUrl(entry.url);
    if (url) {
      entryIdByUrl.set(url, entry.id);
    }
    entries[existingIndex] = entry;
    return;
  }

  entry.parentId = entry.parentId ?? parentId;
  const url = normalizeUrl(entry.url);
  if (url) {
    entryIdByUrl.set(url, entry.id);
  }
  entries.unshift(entry);
  if (entries.length > HISTORY_LIMIT) entries.pop();
};

export const hasEntry = (entryId: string) => entries.some((entry) => entry.id === entryId);

export const removeEntries = (entryIds: string[]) => {
  const ids = new Set(entryIds);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    if (ids.has(entries[index].id)) entries.splice(index, 1);
  }
  for (const [url, id] of entryIdByUrl) {
    if (ids.has(id)) entryIdByUrl.delete(url);
  }
};

let capturePaused = false;

export const isCapturePaused = () => capturePaused;

export const setCapturePaused = (paused: boolean) => {
  capturePaused = paused;
};

export const clearEntries = () => {
  entries.splice(0, entries.length);
  entryIdByUrl.clear();
  // The placeholders handed out for this traffic stop working with it.
  secretVault.forget();
};

export const getEntryById = (entryId: string) => entries.find((entry) => entry.id === entryId);

export const getRules = () => rules;

export const setRules = (nextRules: Rule[]) => {
  rules = nextRules;
};

export const getCaCertPath = () => caCertPath;

export const setCaCertPath = (nextPath: string | null) => {
  caCertPath = nextPath;
};

export const getProxyInstance = () => proxyInstance;

export const setProxyInstance = (nextInstance: { stop?: (...args: any[]) => void } | null) => {
  proxyInstance = nextInstance;
};

export const getProxyPort = () => proxyPort;

export const setProxyPort = (nextPort: number) => {
  proxyPort = nextPort;
};

export const getProxyHost = () => proxyHost;

export const setProxyHost = (nextHost: string) => {
  proxyHost = nextHost;
};

export const getRulesFilePath = () => rulesFilePath;

export const setRulesFilePath = (nextPath: string | null) => {
  rulesFilePath = nextPath;
};

export const getProxySettings = (): ProxySettings => ({ ...proxySettings });

export const setProxySettings = (nextSettings: ProxySettings) => {
  proxySettings = nextSettings;
};

export const getListenOverride = () => listenOverride;

export const setListenOverride = (next: ListenOverride) => {
  listenOverride = next;
};

/** Whether the proxy accepts other machines: the saved setting, unless this run was started with its own choice. */
export const listensOnAllInterfaces = () => (listenOverride ? listenOverride === 'lan' : proxySettings.listenOnAllInterfaces);
