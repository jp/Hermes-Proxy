import { app, BrowserWindow } from 'electron';
import { createMainWindow } from './main/windows';
import { registerIpcHandlers } from './main/ipc';
import { getDefaultRulesPath, loadRulesFromFile } from './main/rules';
import { loadProxySettings } from './main/settings';
import { setRules, setProxySettings } from './main/state';
import { startMitmProxy, stopMitmProxy } from './main/proxy';
import { closeLaunchedBrowsers } from './main/browser-launcher';
import { startControlServer, stopControlServer } from './main/control';
import { installAppMenu } from './main/app-menu';

// Started by `hermes start`: proxy and control API only, no window and no Dock icon.
const headless = process.argv.includes('--headless') || process.env.HERMES_HEADLESS === '1';

registerIpcHandlers();

app.whenReady().then(() => {
  try {
    const defaultRulesPath = getDefaultRulesPath();
    if (defaultRulesPath) {
      setRules(loadRulesFromFile(defaultRulesPath));
    }
  } catch (err) {
    console.error('Failed to load rules', err);
  }

  try {
    setProxySettings(loadProxySettings());
  } catch (err) {
    console.error('Failed to load proxy settings', err);
  }

  startMitmProxy().catch((err) => {
    console.error('Failed to start MITM proxy', err);
  });

  startControlServer({ headless }).catch((err) => {
    console.error('Failed to start control API', err);
  });

  if (headless) {
    app.dock?.hide();
  } else {
    // Before the first window: on Windows and Linux a window takes the menu that exists when it opens.
    installAppMenu();
    createMainWindow();
  }

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow();
    }
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin' && !headless) {
    app.quit();
  }
});

app.on('before-quit', () => {
  closeLaunchedBrowsers();
  stopControlServer();
  void stopMitmProxy();
});
