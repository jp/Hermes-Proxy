import os from 'os';
import path from 'path';
import fs from 'fs';
import { app, BrowserWindow, dialog, Menu } from 'electron';
import { generateSPKIFingerprint } from 'mockttp';
import { DriverError, launchDriver, type PageDriver } from './driver';
import { closeLaunchedBrowsers, detectBrowsers, isExecutableFile, launchBrowser, type DetectedBrowser } from './browsers';
import { getCaCertPath, getProxyPort } from './state';

let cachedBrowsers: DetectedBrowser[] | null = null;

export const getInstalledBrowsers = (refresh = false) => {
  if (!cachedBrowsers || refresh) {
    cachedBrowsers = detectBrowsers({
      platform: process.platform,
      env: process.env,
      homeDir: os.homedir(),
      isExecutable: isExecutableFile,
    });
  }
  return cachedBrowsers;
};

export const launchInstalledBrowser = async (browserId: string) => {
  const browser = getInstalledBrowsers().find((candidate) => candidate.id === browserId);
  if (!browser) return { ok: false, error: 'This browser is no longer installed.' };
  const caCertPath = getCaCertPath();
  if (!caCertPath) return { ok: false, error: 'The proxy is still starting. Try again in a moment.' };
  try {
    await launchBrowser({
      browser,
      proxyPort: getProxyPort(),
      caCertPath,
      profilesRoot: path.join(app.getPath('userData'), 'browser-profiles'),
    });
    return { ok: true };
  } catch (err) {
    console.error(`Failed to launch ${browser.name}`, err);
    return { ok: false, error: `Could not start ${browser.name}: ${(err as Error)?.message || err}` };
  }
};

export const launchAndReport = async (browserId: string) => {
  const result = await launchInstalledBrowser(browserId);
  if (!result.ok) dialog.showErrorBox('Could not open browser', result.error || 'Unknown error');
};

export const showBrowserMenu = (event: Electron.IpcMainInvokeEvent) => {
  const browsers = getInstalledBrowsers(true);
  const menu = Menu.buildFromTemplate([
    { label: 'Open a browser through Hermes', enabled: false },
    { type: 'separator' },
    ...(browsers.length
      ? browsers.map((browser) => ({ label: browser.name, click: () => void launchAndReport(browser.id) }))
      : [{ label: 'No supported browser found', enabled: false }]),
  ]);
  menu.popup({ window: BrowserWindow.fromWebContents(event.sender) || undefined });
};

let pageDriver: PageDriver | null = null;
let pageDriverStarting: Promise<PageDriver> | null = null;

/** The browser driven by `hermes page`, when one is open. */
export const getPageDriver = () => (pageDriver && !pageDriver.closed ? pageDriver : null);

/**
 * Starts the driven browser: the first Chromium-family browser installed, or the one asked for.
 * It has its own profile, so what it is logged in to stays there from one session to the next.
 */
export const openPageDriver = async (options: { browserId?: string; show?: boolean } = {}) => {
  const current = getPageDriver();
  if (current) return current;
  if (pageDriverStarting) return pageDriverStarting;
  const candidates = getInstalledBrowsers(true).filter((candidate) => candidate.family === 'chromium');
  const browser = options.browserId ? candidates.find((candidate) => candidate.id === options.browserId) : candidates[0];
  if (!browser) {
    throw new DriverError(
      options.browserId
        ? `"${options.browserId}" is not an installed Chromium-family browser. "hermes browser" lists them; Firefox cannot be driven.`
        : 'No Chromium-family browser (Chrome, Chromium, Edge, Brave, Vivaldi, Opera) is installed: one is needed to drive a page.',
    );
  }
  const caCertPath = getCaCertPath();
  if (!caCertPath) throw new DriverError('The proxy is still starting. Try again in a moment.');
  pageDriverStarting = (async () => {
    const spkiFingerprint = await generateSPKIFingerprint(fs.readFileSync(caCertPath, 'utf8'));
    const driver = await launchDriver({
      executablePath: browser.executablePath,
      browserName: browser.name,
      profileDir: path.join(app.getPath('userData'), 'browser-profiles', `driven-${browser.id}`),
      proxyPort: getProxyPort(),
      spkiFingerprint,
      show: Boolean(options.show),
    });
    pageDriver = driver;
    return driver;
  })();
  try {
    return await pageDriverStarting;
  } finally {
    pageDriverStarting = null;
  }
};

export const closePageDriver = () => {
  const open = Boolean(getPageDriver());
  pageDriver?.close();
  pageDriver = null;
  return open;
};

const closeAllBrowsers = () => {
  closePageDriver();
  closeLaunchedBrowsers();
};

export { closeAllBrowsers as closeLaunchedBrowsers };
