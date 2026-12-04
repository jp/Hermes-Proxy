import { app, BrowserWindow, clipboard, ipcMain, Menu, shell } from 'electron';
import { broadcastCapturePaused, deleteEntries, entryEvents } from './broadcast';
import { getInstalledBrowsers, launchAndReport } from './browser-launcher';
import { buildCurlCommand, buildFetchCommand, buildPowerShellCommand } from './commands';
import { buildEntryUrl } from './entries';
import { exportSelectedEntriesAsHar } from './har';
import { addMatchingRule } from './menu';
import { getCaCertPath, getEntries, getEntryById, isCapturePaused, setCapturePaused } from './state';
import type { ProxyEntry } from './types';
import { createMainWindow, createRequestEditorWindow, getMainWindow } from './windows';
import { isHttpExchange } from '../../../src/utils/capture';
import {
  APP_NAME,
  buildAppMenuTemplate,
  isTabId,
  menuItemStates,
  type MainAction,
  type MenuState,
  type TabId,
  type WindowCommand,
} from './app-menu-template';

/** What the main window last reported about itself. The menu cannot see into it otherwise. */
const view = {
  activeTab: 'intercept' as TabId,
  hideAssets: false,
  selectedId: null as string | null,
  selectedIds: [] as string[],
};

/** The page that has reported in, and so listens for commands. A freshly opened window has not yet. */
let listeningContentsId: number | null = null;
const queuedCommands: WindowCommand[] = [];

const primaryEntry = () => (view.selectedId ? getEntryById(view.selectedId) : undefined);

const currentMenuState = (): MenuState => {
  const primary = primaryEntry();
  const selected = new Set(view.selectedIds);
  const focused = BrowserWindow.getFocusedWindow();
  return {
    activeTab: view.activeTab,
    hideAssets: view.hideAssets,
    capturePaused: isCapturePaused(),
    editorFocused: Boolean(focused) && focused !== getMainWindow(),
    selection: {
      count: selected.size,
      hasPrimary: Boolean(primary),
      primaryIsHttp: Boolean(primary) && isHttpExchange(primary!),
      anyHttp: selected.size > 0 && getEntries().some((entry) => selected.has(entry.id) && isHttpExchange(entry)),
    },
  };
};

/** Updates ticks and availability in place. Rebuilding the menu instead would close it if it is open. */
const applyMenuState = () => {
  const menu = Menu.getApplicationMenu();
  if (!menu) return;
  for (const [id, state] of Object.entries(menuItemStates(currentMenuState()))) {
    const item = menu.getMenuItemById(id);
    if (!item) continue;
    if (state.enabled !== undefined) item.enabled = state.enabled;
    // A radio item is only ever switched on: that switches the others of its group off.
    if (state.checked !== undefined && (item.type !== 'radio' || state.checked)) item.checked = state.checked;
  }
};

const showWindow = (win: BrowserWindow) => {
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
};

const showMainWindow = () => {
  const win = getMainWindow();
  if (win) showWindow(win);
  else createMainWindow();
};

const sendWindowCommand = (command: WindowCommand) => {
  // In a request editor, Replay sends the edited request.
  const focused = BrowserWindow.getFocusedWindow();
  if (command === 'replay' && focused && focused !== getMainWindow()) {
    focused.webContents.send('menu-command', command);
    return;
  }
  const win = getMainWindow();
  if (win && win.webContents.id === listeningContentsId) {
    showWindow(win);
    win.webContents.send('menu-command', command);
    return;
  }
  // No window (on macOS the app outlives it) or one that is still loading: run it once the page reports in.
  queuedCommands.push(command);
  showMainWindow();
};

const copySelectedUrls = () => {
  const urls = view.selectedIds
    .map((id) => getEntryById(id))
    .filter((entry): entry is ProxyEntry => Boolean(entry))
    .map((entry) => buildEntryUrl(entry));
  const primary = primaryEntry();
  if (urls.length) clipboard.writeText(urls.join('\n'));
  else if (primary) clipboard.writeText(buildEntryUrl(primary));
};

const runMainAction = (action: MainAction) => {
  // The state may have changed since the menu was last updated, so each action checks again.
  const entry = primaryEntry();
  const httpEntry = entry && isHttpExchange(entry) ? entry : null;
  switch (action) {
    case 'toggle-capture':
      setCapturePaused(!isCapturePaused());
      broadcastCapturePaused(isCapturePaused());
      return;
    case 'show-main-window':
      showMainWindow();
      return;
    case 'show-ca-file': {
      const caCertPath = getCaCertPath();
      if (caCertPath) shell.showItemInFolder(caCertPath);
      return;
    }
    case 'copy-url':
      copySelectedUrls();
      return;
    case 'copy-curl':
      if (httpEntry) clipboard.writeText(buildCurlCommand(httpEntry));
      return;
    case 'copy-fetch':
      if (httpEntry) clipboard.writeText(buildFetchCommand(httpEntry));
      return;
    case 'copy-powershell':
      if (httpEntry) clipboard.writeText(buildPowerShellCommand(httpEntry));
      return;
    case 'copy-response':
      if (httpEntry) clipboard.writeText(httpEntry.responseBody || '');
      return;
    case 'edit-and-replay':
      if (httpEntry) createRequestEditorWindow(httpEntry.id);
      return;
    case 'add-matching-rule':
      if (entry) addMatchingRule(getMainWindow(), entry);
      return;
    case 'export-selection-har':
      void exportSelectedEntriesAsHar(view.selectedIds).catch((err) => console.error('Failed to export HAR', err));
      return;
    case 'delete-selection':
      deleteEntries(view.selectedIds);
      return;
    default:
      return;
  }
};

/** Builds the menu from scratch. Only needed at startup: later changes go through applyMenuState. */
const rebuildAppMenu = () => {
  const template = buildAppMenuTemplate({
    platform: process.platform,
    packaged: app.isPackaged,
    browsers: getInstalledBrowsers().map(({ id, name }) => ({ id, name })),
    state: currentMenuState(),
    handlers: {
      window: sendWindowCommand,
      main: runMainAction,
      openBrowser: (browserId) => void launchAndReport(browserId),
      openLink: (url) => void shell.openExternal(url),
    },
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
};

const stringList = (value: unknown) =>
  Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];

/** Replaces Electron's default menu. Call once the app is ready. */
export const installAppMenu = () => {
  app.setAboutPanelOptions({
    applicationName: APP_NAME,
    applicationVersion: app.getVersion(),
    copyright: 'Released under the GPL-3.0 license.',
  });
  rebuildAppMenu();

  // The main window reports its tab and selection: the menu ticks and greys items accordingly.
  ipcMain.on('proxy:menu-state', (event, reported) => {
    const win = getMainWindow();
    if (!win || event.sender !== win.webContents) return;
    const state = typeof reported === 'object' && reported ? (reported as Record<string, unknown>) : {};
    if (isTabId(state.activeTab)) view.activeTab = state.activeTab;
    view.hideAssets = Boolean(state.hideAssets);
    view.selectedId = typeof state.selectedId === 'string' ? state.selectedId : null;
    view.selectedIds = stringList(state.selectedIds);
    listeningContentsId = win.webContents.id;
    applyMenuState();
    for (const command of queuedCommands.splice(0)) win.webContents.send('menu-command', command);
  });

  entryEvents.on('capture-paused', applyMenuState);
  // The Request menu follows the focused window, and has nothing to act on once the main window is gone.
  app.on('browser-window-focus', applyMenuState);
  app.on('browser-window-created', (_event, win) => {
    win.on('closed', () => {
      // Deferred, so that it does not depend on which 'closed' listener runs first.
      setImmediate(() => {
        if (!getMainWindow()) {
          view.selectedId = null;
          view.selectedIds = [];
          listeningContentsId = null;
        }
        applyMenuState();
      });
    });
  });
};
