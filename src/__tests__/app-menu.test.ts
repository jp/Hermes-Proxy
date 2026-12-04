// @vitest-environment node
/**
 * The application menu: its layout per platform, and its wiring to the windows, with Electron
 * replaced by stand-ins that keep just enough behaviour (items by id, radio groups, IPC).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fake = await vi.hoisted(async () => {
  const { EventEmitter } = await import('node:events');

  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    getAppPath: () => '/app',
    getPath: () => '/tmp',
    getVersion: () => '0.0.0-test',
    setAboutPanelOptions: () => {},
  });
  const ipcMain = new EventEmitter();
  const clipboard = { text: '', writeText: (text: string) => void (clipboard.text = text) };
  const shell = { opened: [] as string[], openExternal: async (url: string) => void shell.opened.push(url), showItemInFolder: () => {} };

  let nextContentsId = 0;
  class BrowserWindow extends EventEmitter {
    static all: BrowserWindow[] = [];
    static focused: BrowserWindow | null = null;
    static getAllWindows = () => BrowserWindow.all;
    static getFocusedWindow = () => BrowserWindow.focused;
    static fromWebContents = (contents: unknown) => BrowserWindow.all.find((win) => win.webContents === contents) ?? null;
    sent: Array<[string, unknown]> = [];
    webContents = { id: (nextContentsId += 1), send: (channel: string, payload: unknown) => void this.sent.push([channel, payload]) };
    destroyed = false;
    shown = 0;
    url = '';
    constructor() {
      super();
      BrowserWindow.all.push(this);
      app.emit('browser-window-created', {}, this);
    }
    loadURL(url: string) {
      this.url = url;
    }
    loadFile() {}
    isDestroyed() {
      return this.destroyed;
    }
    isMinimized() {
      return false;
    }
    restore() {}
    show() {
      this.shown += 1;
    }
    focus() {}
    close() {
      this.destroyed = true;
      BrowserWindow.all = BrowserWindow.all.filter((win) => win !== this);
      if (BrowserWindow.focused === this) BrowserWindow.focused = null;
      this.emit('closed');
    }
  }

  // Like Electron's: items found by id at any depth, and switching a radio item on switches its neighbours off.
  type Item = Record<string, any>;
  const buildItems = (template: Item[]): Item[] => {
    const items: Item[] = template.map((source) => {
      const item: Item = {
        ...source,
        type: source.type ?? (source.submenu ? 'submenu' : 'normal'),
        enabled: source.enabled ?? true,
        submenu: source.submenu ? { items: buildItems(source.submenu) } : undefined,
      };
      let checked = Boolean(source.checked);
      Object.defineProperty(item, 'checked', {
        get: () => checked,
        set: (value: boolean) => {
          if (item.type === 'radio') {
            if (!value) return;
            items.filter((other) => other.type === 'radio' && other !== item).forEach((other) => other.uncheck());
          }
          checked = value;
        },
      });
      item.uncheck = () => void (checked = false);
      return item;
    });
    return items;
  };
  const findItem = (items: Item[], id: string): Item | null => {
    for (const item of items) {
      if (item.id === id) return item;
      const nested = item.submenu ? findItem(item.submenu.items, id) : null;
      if (nested) return nested;
    }
    return null;
  };
  type FakeMenu = { items: Item[]; getMenuItemById: (id: string) => Item | null };
  let installed: FakeMenu | null = null;
  const Menu = {
    buildFromTemplate: (template: Item[]): FakeMenu => {
      const items = buildItems(template);
      return { items, getMenuItemById: (id: string) => findItem(items, id) };
    },
    setApplicationMenu: (menu: FakeMenu | null) => void (installed = menu),
    getApplicationMenu: () => installed,
  };

  return { app, ipcMain, clipboard, shell, BrowserWindow, Menu, launched: [] as string[] };
});

vi.mock('electron', () => ({
  app: fake.app,
  BrowserWindow: fake.BrowserWindow,
  clipboard: fake.clipboard,
  dialog: {},
  ipcMain: fake.ipcMain,
  Menu: fake.Menu,
  shell: fake.shell,
}));

vi.mock('../../electron/src/main/browser-launcher', () => ({
  getInstalledBrowsers: () => [{ id: 'firefox', name: 'Firefox', family: 'firefox' }],
  launchAndReport: async (browserId: string) => void fake.launched.push(browserId),
}));

import { installAppMenu } from '../../electron/src/main/app-menu';
import {
  INITIAL_MENU_STATE,
  LINKS,
  buildAppMenuTemplate,
  menuItemStates,
  type MenuState,
} from '../../electron/src/main/app-menu-template';
import { broadcastCapturePaused, broadcastEntry } from '../../electron/src/main/broadcast';
import { buildEntry } from '../../electron/src/main/entries';
import { buildTlsFailureEntry } from '../../electron/src/main/failures';
import { clearEntries, getEntries, isCapturePaused, setCapturePaused } from '../../electron/src/main/state';
import { createMainWindow, createRequestEditorWindow, getMainWindow } from '../../electron/src/main/windows';

type Template = ReturnType<typeof buildAppMenuTemplate>;
type TemplateItem = Template[number];

const noHandlers = { window: () => {}, main: () => {}, openBrowser: () => {}, openLink: () => {} };

const template = (platform: NodeJS.Platform, overrides: Partial<Parameters<typeof buildAppMenuTemplate>[0]> = {}) =>
  buildAppMenuTemplate({
    platform,
    packaged: true,
    browsers: [],
    state: INITIAL_MENU_STATE,
    handlers: noHandlers,
    ...overrides,
  });

const children = (item: TemplateItem | undefined) => ((item?.submenu as TemplateItem[] | undefined) ?? []);
const flatten = (items: Template): TemplateItem[] => items.flatMap((item) => [item, ...flatten(children(item))]);
const topLabels = (items: Template) => items.map((item) => item.label);
const menuNamed = (items: Template, label: string) => items.find((item) => item.label === label);
const labelsOf = (item: TemplateItem | undefined) => children(item).map((child) => child.label ?? child.role ?? '-');

describe('application menu layout', () => {
  it('has the application menu first on macOS, with About, Settings and Quit', () => {
    const menus = template('darwin');
    expect(topLabels(menus)).toEqual(['Hermes Proxy', 'File', 'Edit', 'View', 'Capture', 'Request', 'Window', 'Help']);
    expect(labelsOf(menus[0])).toEqual([
      'About Hermes Proxy',
      '-',
      'Settings…',
      '-',
      'services',
      '-',
      'Hide Hermes Proxy',
      'hideOthers',
      'unhide',
      '-',
      'Quit Hermes Proxy',
    ]);
    // Not repeated elsewhere on macOS.
    expect(labelsOf(menuNamed(menus, 'File'))).not.toContain('Settings…');
    expect(labelsOf(menuNamed(menus, 'Help'))).not.toContain('About Hermes Proxy');
  });

  it('puts Settings and Quit under File and About under Help on Windows and Linux', () => {
    for (const platform of ['win32', 'linux'] as const) {
      const menus = template(platform);
      expect(topLabels(menus)).toEqual(['File', 'Edit', 'View', 'Capture', 'Request', 'Window', 'Help']);
      expect(labelsOf(menuNamed(menus, 'File'))).toEqual(expect.arrayContaining(['Settings…', 'quit']));
      expect(labelsOf(menuNamed(menus, 'Help'))).toContain('About Hermes Proxy');
      // macOS-only roles would be rejected or do nothing here.
      const roles = flatten(menus).map((item) => item.role);
      for (const role of ['services', 'hide', 'hideOthers', 'unhide', 'front', 'zoom']) expect(roles).not.toContain(role);
    }
  });

  it('uses each shortcut once, including the ones roles bring with them', () => {
    // Electron's defaults for the roles used in the template.
    const roleShortcuts: Record<string, string> = {
      undo: 'CmdOrCtrl+Z',
      redo: 'Shift+CmdOrCtrl+Z',
      cut: 'CmdOrCtrl+X',
      copy: 'CmdOrCtrl+C',
      paste: 'CmdOrCtrl+V',
      selectAll: 'CmdOrCtrl+A',
      resetZoom: 'CmdOrCtrl+0',
      zoomIn: 'CmdOrCtrl+Plus',
      zoomOut: 'CmdOrCtrl+-',
      reload: 'CmdOrCtrl+R',
      forceReload: 'Shift+CmdOrCtrl+R',
      toggleDevTools: 'Alt+CmdOrCtrl+I',
      minimize: 'CmdOrCtrl+M',
      close: 'CmdOrCtrl+W',
      quit: 'CmdOrCtrl+Q',
      hide: 'CmdOrCtrl+H',
      hideOthers: 'Alt+CmdOrCtrl+H',
    };
    const normalize = (accelerator: string) => accelerator.toLowerCase().split('+').sort().join('+');
    for (const platform of ['darwin', 'win32', 'linux'] as const) {
      const shortcuts = flatten(template(platform, { packaged: false }))
        .map((item) => (item.accelerator as string | undefined) ?? roleShortcuts[item.role as string])
        .filter(Boolean)
        .map(normalize);
      expect(shortcuts.filter((shortcut, index) => shortcuts.indexOf(shortcut) !== index)).toEqual([]);
      expect(shortcuts).toContain(normalize('CmdOrCtrl+K'));
    }
  });

  it('gives every item of its own something to do', () => {
    for (const platform of ['darwin', 'win32'] as const) {
      const idle = flatten(template(platform))
        .filter((item) => item.type !== 'separator' && !item.role && !item.submenu && item.enabled !== false)
        .filter((item) => typeof item.click !== 'function');
      expect(idle.map((item) => item.label)).toEqual([]);
    }
  });

  it('offers reload and the developer tools only when running from source', () => {
    const roles = (packaged: boolean) => flatten(template('darwin', { packaged })).map((item) => item.role);
    expect(roles(false)).toEqual(expect.arrayContaining(['reload', 'forceReload', 'toggleDevTools']));
    expect(roles(true)).not.toContain('reload');
    expect(roles(true)).not.toContain('toggleDevTools');
  });

  it('lists the detected browsers, or says that there are none', () => {
    const opened: string[] = [];
    const browserItems = (browsers: Array<{ id: string; name: string }>) =>
      children(
        children(
          menuNamed(
            template('darwin', { browsers, handlers: { ...noHandlers, openBrowser: (id) => opened.push(id) } }),
            'Capture',
          ),
        ).find((item) => item.label === 'Open Browser'),
      );
    const items = browserItems([
      { id: 'chrome', name: 'Google Chrome' },
      { id: 'firefox', name: 'Firefox' },
    ]);
    expect(items.map((item) => item.label)).toEqual(['Google Chrome', 'Firefox']);
    (items[1].click as () => void)();
    expect(opened).toEqual(['firefox']);
    expect(browserItems([])).toEqual([{ label: 'No supported browser found', enabled: false }]);
  });

  it('routes clicks to the window or to the main process', () => {
    const calls: string[] = [];
    const menus = template('darwin', {
      handlers: {
        window: (command) => calls.push(`window:${command}`),
        main: (action) => calls.push(`main:${action}`),
        openBrowser: () => {},
        openLink: (url) => calls.push(`link:${url}`),
      },
    });
    const click = (label: string) => (flatten(menus).find((item) => item.label === label)!.click as () => void)();
    ['Settings…', 'Findings', 'Find…', 'Clear Traffic…', 'Replay', 'Pause Capture', 'Copy as cURL', 'Filter Syntax'].forEach(click);
    expect(calls).toEqual([
      'window:tab:setup',
      'window:tab:findings',
      'window:find',
      'window:clear-traffic',
      'window:replay',
      'main:toggle-capture',
      'main:copy-curl',
      `link:${LINKS.filters}`,
    ]);
  });
});

describe('what the menu offers for a given state', () => {
  const state = (overrides: Partial<MenuState> = {}): MenuState => ({ ...INITIAL_MENU_STATE, ...overrides });
  const httpSelected = { count: 1, hasPrimary: true, primaryIsHttp: true, anyHttp: true };
  const enabled = (menuState: MenuState) =>
    Object.entries(menuItemStates(menuState))
      .filter(([, item]) => item.enabled)
      .map(([id]) => id)
      .sort();
  const requestItems = [
    'add-matching-rule',
    'copy-curl',
    'copy-fetch',
    'copy-powershell',
    'copy-response',
    'copy-url',
    'delete-selection',
    'edit-and-replay',
    'export-selection-har',
    'replay',
  ];

  it('greys out the Request menu without a selection', () => {
    expect(enabled(state())).toEqual([]);
  });

  it('offers everything for a selected HTTP request', () => {
    expect(enabled(state({ selection: httpSelected }))).toEqual(requestItems);
  });

  it('offers only what applies to a WebSocket or a refused TLS handshake', () => {
    const selection = { count: 1, hasPrimary: true, primaryIsHttp: false, anyHttp: false };
    expect(enabled(state({ selection }))).toEqual(['add-matching-rule', 'copy-url', 'delete-selection']);
  });

  it('offers nothing on another tab, where the selection is out of sight', () => {
    expect(enabled(state({ activeTab: 'findings', selection: httpSelected }))).toEqual([]);
  });

  it('offers only Replay while a request editor is in front', () => {
    expect(enabled(state({ editorFocused: true, selection: httpSelected }))).toEqual(['replay']);
    expect(enabled(state({ editorFocused: true }))).toEqual(['replay']);
  });

  it('ticks the tab in view, Hide Assets and Pause Capture', () => {
    const states = menuItemStates(state({ activeTab: 'rules', hideAssets: true, capturePaused: true }));
    expect(states['tab:rules'].checked).toBe(true);
    expect(states['tab:intercept'].checked).toBe(false);
    expect(states['hide-assets'].checked).toBe(true);
    expect(states['toggle-capture'].checked).toBe(true);
  });

  it('starts the template in that state', () => {
    const items = flatten(template('darwin', { state: state({ activeTab: 'findings', selection: httpSelected }) }));
    const byId = (id: string) => items.find((item) => item.id === id)!;
    expect(byId('tab:findings')).toMatchObject({ type: 'radio', checked: true });
    expect(byId('tab:intercept').checked).toBe(false);
    expect(byId('replay').enabled).toBe(false);
  });
});

describe('application menu wiring', () => {
  const item = (id: string) => fake.Menu.getApplicationMenu()!.getMenuItemById(id)!;
  const clickLabel = (label: string) => {
    const find = (items: any[]): any => {
      for (const candidate of items) {
        if (candidate.label === label) return candidate;
        const nested = candidate.submenu ? find(candidate.submenu.items) : null;
        if (nested) return nested;
      }
      return null;
    };
    find(fake.Menu.getApplicationMenu()!.items).click();
  };
  /** The page of a window telling the menu about itself. */
  const report = (win: any, state: Record<string, unknown> = {}) =>
    fake.ipcMain.emit(
      'proxy:menu-state',
      { sender: win.webContents },
      { activeTab: 'intercept', hideAssets: false, selectedId: null, selectedIds: [], ...state },
    );
  const commandsSentTo = (win: any) => win.sent.filter(([channel]: [string]) => channel === 'menu-command').map(([, payload]: [string, unknown]) => payload);
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const request = (id: string, path: string) =>
    buildEntry({
      id,
      state: 'complete',
      target: new URL(`https://api.example.com${path}`),
      request: { method: 'GET' },
      status: 200,
      responseBody: Buffer.from(`body of ${id}`),
      requestStartAt: Date.now(),
      responseEndAt: Date.now(),
    });

  beforeAll(() => {
    installAppMenu();
  });

  beforeEach(async () => {
    fake.BrowserWindow.all.slice().forEach((win) => win.close());
    await settle();
    clearEntries();
    setCapturePaused(false);
    broadcastCapturePaused(false);
    fake.clipboard.text = '';
  });

  it('replaces the default menu when installed', () => {
    expect(fake.Menu.getApplicationMenu()!.items.map((menu) => menu.label)).toContain('Capture');
    expect(item('tab:intercept').checked).toBe(true);
    expect(item('replay').enabled).toBe(false);
  });

  it('follows the tab and selection the main window reports', () => {
    const win = createMainWindow();
    broadcastEntry(request('a', '/v1/cart'));
    report(win, { selectedId: 'a', selectedIds: ['a'] });
    expect(item('replay').enabled).toBe(true);
    expect(item('copy-curl').enabled).toBe(true);
    expect(item('delete-selection').enabled).toBe(true);

    report(win, { activeTab: 'findings', hideAssets: true, selectedId: 'a', selectedIds: ['a'] });
    expect(item('tab:findings').checked).toBe(true);
    expect(item('tab:intercept').checked).toBe(false);
    expect(item('hide-assets').checked).toBe(true);
    expect(item('replay').enabled).toBe(false);
  });

  it('offers no replay for a refused TLS handshake', () => {
    const win = createMainWindow();
    const refused = buildTlsFailureEntry(
      { failureCause: 'cert-rejected', tlsMetadata: { sniHostname: 'pinned.example.com' }, timingEvents: {} },
      Date.now(),
    );
    broadcastEntry(refused);
    report(win, { selectedId: refused.id, selectedIds: [refused.id] });
    expect(item('replay').enabled).toBe(false);
    expect(item('export-selection-har').enabled).toBe(false);
    expect(item('delete-selection').enabled).toBe(true);
  });

  it('ignores reports from other windows', () => {
    const win = createMainWindow();
    report(win, { activeTab: 'rules' });
    const editor = createRequestEditorWindow('a');
    report(editor, { activeTab: 'findings' });
    expect(item('tab:rules').checked).toBe(true);
  });

  it('sends window commands to the main window and brings it forward', () => {
    const win = createMainWindow() as any;
    report(win);
    clickLabel('Findings');
    clickLabel('Clear Traffic…');
    expect(commandsSentTo(win)).toEqual(['tab:findings', 'clear-traffic']);
    expect(win.shown).toBe(2);
  });

  it('opens a window for a command when there is none, and runs it once the page is ready', () => {
    expect(getMainWindow()).toBeNull();
    clickLabel('Import HAR…');
    const win = getMainWindow() as any;
    expect(win).not.toBeNull();
    // Still loading: nothing listens yet.
    expect(commandsSentTo(win)).toEqual([]);
    report(win);
    expect(commandsSentTo(win)).toEqual(['import-har']);
    // Delivered once.
    report(win);
    expect(commandsSentTo(win)).toEqual(['import-har']);
  });

  it('sends Replay to a request editor when one is in front', () => {
    const win = createMainWindow() as any;
    report(win);
    const editor = createRequestEditorWindow('a') as any;
    fake.BrowserWindow.focused = editor;
    fake.app.emit('browser-window-focus', {}, editor);
    expect(item('replay').enabled).toBe(true);
    expect(item('copy-curl').enabled).toBe(false);
    clickLabel('Replay');
    expect(commandsSentTo(editor)).toEqual(['replay']);
    expect(commandsSentTo(win)).toEqual([]);
  });

  it('copies, deletes and opens an editor for the reported selection', () => {
    const win = createMainWindow();
    broadcastEntry(request('a', '/v1/cart'));
    broadcastEntry(request('b', '/v1/checkout?step=2'));
    report(win, { selectedId: 'b', selectedIds: ['a', 'b'] });

    clickLabel('Copy URL');
    expect(fake.clipboard.text).toBe('https://api.example.com/v1/cart\nhttps://api.example.com/v1/checkout?step=2');
    clickLabel('Copy as cURL');
    expect(fake.clipboard.text).toContain('curl');
    expect(fake.clipboard.text).toContain('https://api.example.com/v1/checkout?step=2');
    clickLabel('Copy Response Body');
    expect(fake.clipboard.text).toBe('body of b');

    clickLabel('Edit and Replay…');
    const editor = fake.BrowserWindow.all.find((candidate) => candidate !== (win as any))!;
    expect(editor.url).toContain('mode=request-editor&entryId=b');

    clickLabel('Add Matching Rule');
    expect((win as any).sent).toContainEqual([
      'proxy-add-rule',
      expect.objectContaining({ method: 'GET', host: 'api.example.com', url: '/v1/checkout?step=2' }),
    ]);

    clickLabel('Delete');
    expect(getEntries()).toEqual([]);
    expect((win as any).sent).toContainEqual(['proxy-entries-removed', ['a', 'b']]);
  });

  it('does nothing for a selection that is gone', () => {
    const win = createMainWindow();
    broadcastEntry(request('a', '/v1/cart'));
    report(win, { selectedId: 'a', selectedIds: ['a'] });
    clearEntries();
    clickLabel('Copy as cURL');
    clickLabel('Edit and Replay…');
    expect(fake.clipboard.text).toBe('');
    expect(fake.BrowserWindow.all).toHaveLength(1);
  });

  it('pauses capture, and follows a pause made elsewhere', () => {
    const win = createMainWindow() as any;
    clickLabel('Pause Capture');
    expect(isCapturePaused()).toBe(true);
    expect(item('toggle-capture').checked).toBe(true);
    expect(win.sent).toContainEqual(['proxy-capture-paused', true]);

    // From the toolbar or `hermes resume`.
    setCapturePaused(false);
    broadcastCapturePaused(false);
    expect(item('toggle-capture').checked).toBe(false);
  });

  it('has nothing to act on once the main window is closed', async () => {
    const win = createMainWindow();
    broadcastEntry(request('a', '/v1/cart'));
    report(win, { selectedId: 'a', selectedIds: ['a'] });
    expect(item('delete-selection').enabled).toBe(true);
    (win as any).close();
    await settle();
    expect(item('delete-selection').enabled).toBe(false);
    clickLabel('Delete');
    expect(getEntries()).toHaveLength(1);
  });

  it('opens the detected browsers and the documentation', () => {
    clickLabel('Firefox');
    clickLabel('Report an Issue…');
    expect(fake.launched).toEqual(['firefox']);
    expect(fake.shell.opened).toEqual([LINKS.issues]);
  });
});
