import type { MenuItemConstructorOptions } from 'electron';

/**
 * The application menu, as data. No Electron at runtime here: app-menu.ts installs it and
 * carries out the actions.
 */

export const APP_NAME = 'Hermes Proxy';

export const TABS = [
  { id: 'intercept', label: 'Intercept' },
  { id: 'findings', label: 'Findings' },
  { id: 'setup', label: 'Setup' },
  { id: 'rules', label: 'Rules' },
] as const;

export type TabId = (typeof TABS)[number]['id'];

export const isTabId = (value: unknown): value is TabId => TABS.some((tab) => tab.id === value);

/** Carried out by a window, because they need what only it knows: drafts, filters, confirmations. */
export type WindowCommand =
  | `tab:${TabId}`
  | 'find'
  | 'toggle-hide-assets'
  | 'clear-traffic'
  | 'import-har'
  | 'export-all-har'
  | 'new-rule'
  | 'load-rules'
  | 'save-rules'
  | 'export-ca'
  | 'replay';

/** Carried out by the main process itself. */
export type MainAction =
  | 'toggle-capture'
  | 'edit-and-replay'
  | 'copy-url'
  | 'copy-curl'
  | 'copy-fetch'
  | 'copy-powershell'
  | 'copy-response'
  | 'add-matching-rule'
  | 'export-selection-har'
  | 'delete-selection'
  | 'show-ca-file'
  | 'show-main-window';

export const LINKS = {
  docs: 'https://github.com/jp/Hermes-Proxy#readme',
  filters: 'https://github.com/jp/Hermes-Proxy#filter-syntax',
  cli: 'https://github.com/jp/Hermes-Proxy#command-line-for-scripts-and-ai-agents',
  issues: 'https://github.com/jp/Hermes-Proxy/issues',
};

export interface MenuState {
  activeTab: TabId;
  hideAssets: boolean;
  capturePaused: boolean;
  /** A request editor window has the focus, not the main window. */
  editorFocused: boolean;
  /** What the selection in the traffic list allows. `primary` is the request shown in the detail pane. */
  selection: { count: number; hasPrimary: boolean; primaryIsHttp: boolean; anyHttp: boolean };
}

export const INITIAL_MENU_STATE: MenuState = {
  activeTab: 'intercept',
  hideAssets: false,
  capturePaused: false,
  editorFocused: false,
  selection: { count: 0, hasPrimary: false, primaryIsHttp: false, anyHttp: false },
};

export interface MenuHandlers {
  window: (command: WindowCommand) => void;
  main: (action: MainAction) => void;
  openBrowser: (browserId: string) => void;
  openLink: (url: string) => void;
}

export interface AppMenuOptions {
  platform: NodeJS.Platform;
  /** Reload and the developer tools are only offered when running from source. */
  packaged: boolean;
  browsers: Array<{ id: string; name: string }>;
  state: MenuState;
  handlers: MenuHandlers;
}

type ItemState = { enabled?: boolean; checked?: boolean };

/**
 * Which items are available or ticked for a given state, by item id. Used for the template and
 * to update the installed menu in place, so the two cannot drift apart.
 */
export const menuItemStates = (state: MenuState): Record<string, ItemState> => {
  const { selection } = state;
  // The Request menu acts on the selection of the traffic list, so it is only offered where that list is in view.
  const onTraffic = !state.editorFocused && state.activeTab === 'intercept';
  const states: Record<string, ItemState> = {
    'hide-assets': { checked: state.hideAssets },
    'toggle-capture': { checked: state.capturePaused },
    // In a request editor, Replay sends the edited request.
    replay: { enabled: state.editorFocused || (onTraffic && selection.primaryIsHttp) },
    'edit-and-replay': { enabled: onTraffic && selection.primaryIsHttp },
    'copy-url': { enabled: onTraffic && selection.hasPrimary },
    'copy-curl': { enabled: onTraffic && selection.primaryIsHttp },
    'copy-fetch': { enabled: onTraffic && selection.primaryIsHttp },
    'copy-powershell': { enabled: onTraffic && selection.primaryIsHttp },
    'copy-response': { enabled: onTraffic && selection.primaryIsHttp },
    'add-matching-rule': { enabled: onTraffic && selection.hasPrimary },
    'export-selection-har': { enabled: onTraffic && selection.anyHttp },
    'delete-selection': { enabled: onTraffic && selection.count > 0 },
  };
  for (const tab of TABS) states[`tab:${tab.id}`] = { checked: state.activeTab === tab.id };
  return states;
};

const separator: MenuItemConstructorOptions = { type: 'separator' };

export const buildAppMenuTemplate = (options: AppMenuOptions): MenuItemConstructorOptions[] => {
  const { handlers, browsers } = options;
  const mac = options.platform === 'darwin';
  const itemStates = menuItemStates(options.state);
  const settings: MenuItemConstructorOptions = {
    label: 'Settings…',
    accelerator: 'CmdOrCtrl+,',
    click: () => handlers.window('tab:setup'),
  };
  const about: MenuItemConstructorOptions = { role: 'about', label: `About ${APP_NAME}` };

  /** An item whose availability or tick follows the state. */
  const tracked = (id: string, item: MenuItemConstructorOptions): MenuItemConstructorOptions => ({
    id,
    ...item,
    ...itemStates[id],
  });
  const mainItem = (action: MainAction, item: MenuItemConstructorOptions) =>
    tracked(action, { ...item, click: () => handlers.main(action) });

  const appMenu: MenuItemConstructorOptions = {
    // macOS shows the name of the application bundle here whatever the label says.
    label: APP_NAME,
    submenu: [
      about,
      separator,
      settings,
      separator,
      { role: 'services' },
      separator,
      { role: 'hide', label: `Hide ${APP_NAME}` },
      { role: 'hideOthers' },
      { role: 'unhide' },
      separator,
      { role: 'quit', label: `Quit ${APP_NAME}` },
    ],
  };

  const fileMenu: MenuItemConstructorOptions = {
    label: 'File',
    submenu: [
      { label: 'New Rule', accelerator: 'CmdOrCtrl+N', click: () => handlers.window('new-rule') },
      separator,
      { label: 'Import HAR…', accelerator: 'CmdOrCtrl+O', click: () => handlers.window('import-har') },
      { label: 'Export All as HAR…', accelerator: 'CmdOrCtrl+S', click: () => handlers.window('export-all-har') },
      mainItem('export-selection-har', { label: 'Export Selection as HAR…', accelerator: 'Shift+CmdOrCtrl+S' }),
      separator,
      { label: 'Load Rules…', click: () => handlers.window('load-rules') },
      { label: 'Save Rules As…', click: () => handlers.window('save-rules') },
      separator,
      { label: 'Export CA Certificate…', click: () => handlers.window('export-ca') },
      {
        label: mac ? 'Show CA Certificate in Finder' : 'Show CA Certificate in Folder',
        click: () => handlers.main('show-ca-file'),
      },
      separator,
      ...(mac ? [{ role: 'close' } as const] : [settings, separator, { role: 'quit' } as const]),
    ],
  };

  const editMenu: MenuItemConstructorOptions = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      separator,
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' },
      separator,
      { label: 'Find…', accelerator: 'CmdOrCtrl+F', click: () => handlers.window('find') },
    ],
  };

  const viewMenu: MenuItemConstructorOptions = {
    label: 'View',
    submenu: [
      ...TABS.map((tab, index) =>
        tracked(`tab:${tab.id}`, {
          label: tab.label,
          type: 'radio',
          accelerator: `CmdOrCtrl+${index + 1}`,
          click: () => handlers.window(`tab:${tab.id}`),
        }),
      ),
      separator,
      tracked('hide-assets', {
        label: 'Hide Assets',
        type: 'checkbox',
        click: () => handlers.window('toggle-hide-assets'),
      }),
      separator,
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      separator,
      { role: 'togglefullscreen' },
      ...(options.packaged
        ? []
        : [separator, { role: 'reload' } as const, { role: 'forceReload' } as const, { role: 'toggleDevTools' } as const]),
    ],
  };

  const captureMenu: MenuItemConstructorOptions = {
    label: 'Capture',
    submenu: [
      mainItem('toggle-capture', { label: 'Pause Capture', type: 'checkbox', accelerator: 'CmdOrCtrl+E' }),
      { label: 'Clear Traffic…', accelerator: 'CmdOrCtrl+K', click: () => handlers.window('clear-traffic') },
      separator,
      {
        label: 'Open Browser',
        submenu: browsers.length
          ? browsers.map((browser) => ({ label: browser.name, click: () => handlers.openBrowser(browser.id) }))
          : [{ label: 'No supported browser found', enabled: false }],
      },
    ],
  };

  const requestMenu: MenuItemConstructorOptions = {
    label: 'Request',
    submenu: [
      tracked('replay', { label: 'Replay', accelerator: 'CmdOrCtrl+Enter', click: () => handlers.window('replay') }),
      mainItem('edit-and-replay', { label: 'Edit and Replay…', accelerator: 'Shift+CmdOrCtrl+Enter' }),
      separator,
      mainItem('copy-url', { label: 'Copy URL', accelerator: 'Shift+CmdOrCtrl+C' }),
      mainItem('copy-curl', { label: 'Copy as cURL', accelerator: 'Alt+CmdOrCtrl+C' }),
      mainItem('copy-fetch', { label: 'Copy as fetch' }),
      mainItem('copy-powershell', { label: 'Copy as PowerShell' }),
      mainItem('copy-response', { label: 'Copy Response Body' }),
      separator,
      mainItem('add-matching-rule', { label: 'Add Matching Rule' }),
      separator,
      // No shortcut: the traffic list handles Delete and Backspace itself, and a menu shortcut
      // would also fire while typing in a text field.
      mainItem('delete-selection', { label: 'Delete' }),
    ],
  };

  const windowMenu: MenuItemConstructorOptions = {
    label: 'Window',
    role: 'window',
    submenu: [
      { role: 'minimize' },
      ...(mac ? [{ role: 'zoom' } as const] : []),
      separator,
      { label: 'Main Window', click: () => handlers.main('show-main-window') },
      separator,
      mac ? { role: 'front' } : { role: 'close' },
    ],
  };

  const helpMenu: MenuItemConstructorOptions = {
    label: 'Help',
    role: 'help',
    submenu: [
      { label: `${APP_NAME} Documentation`, click: () => handlers.openLink(LINKS.docs) },
      { label: 'Filter Syntax', click: () => handlers.openLink(LINKS.filters) },
      { label: 'Command Line', click: () => handlers.openLink(LINKS.cli) },
      separator,
      { label: 'Report an Issue…', click: () => handlers.openLink(LINKS.issues) },
      ...(mac ? [] : [separator, about]),
    ],
  };

  return [...(mac ? [appMenu] : []), fileMenu, editMenu, viewMenu, captureMenu, requestMenu, windowMenu, helpMenu];
};
