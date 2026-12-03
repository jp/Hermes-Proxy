import os from 'os';
import path from 'path';

/** Per-user directory for the control socket and the log of a CLI-started instance. */
export const getControlDir = () => path.join(os.homedir(), '.hermes-proxy');

/**
 * Where the running app listens for the `hermes` CLI. A Unix socket (named pipe on
 * Windows) rather than a TCP port: only the local user can reach it, and web pages cannot.
 */
export const getControlSocketPath = () => {
  const override = process.env.HERMES_CONTROL_SOCKET;
  if (override) return override;
  if (process.platform === 'win32') {
    let user = 'user';
    try {
      user = os.userInfo().username.replace(/[^\w.-]/g, '_');
    } catch {
      // Keep the fallback.
    }
    return `\\\\.\\pipe\\hermes-proxy-control-${user}`;
  }
  return path.join(getControlDir(), 'control.sock');
};

export const getControlLogPath = () => path.join(getControlDir(), 'hermes.log');
