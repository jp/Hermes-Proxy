/**
 * A browser that Hermes drives for the `hermes page` commands: one Chromium, one page, sent through
 * the proxy. Each action reports what it did to the page and which requests it caused, so that a
 * caller can go from "what the page shows" to "the request that carries it".
 *
 * No Electron imports, so it can be tested with a fake browser.
 */
import { spawn, type ChildProcess } from 'child_process';
import fs from 'fs';
import type { Readable, Writable } from 'stream';
import { buildChromiumArgs } from './browsers';
import { CdpConnection, CdpError } from './cdp';
import { PAGE_HELPERS_SOURCE, type FieldSpec } from './page-script';

export class DriverError extends Error {}

export interface DriverLaunch {
  executablePath: string;
  browserName: string;
  profileDir: string;
  proxyPort: number;
  spkiFingerprint: string;
  /** With a window, for a person to watch or to log in by hand. */
  show: boolean;
}

/** A request the page made during an action, as the browser saw it. */
export interface PageRequest {
  method: string;
  url: string;
  /** Document, XHR, Fetch, Script, Image, WebSocket… */
  type: string;
  status: number | null;
  startedAt: number;
  failed?: string;
}

export interface ActionReport {
  page: { url: string; title: string };
  result: Record<string, unknown>;
  requests: PageRequest[];
  /** alert(), confirm() and prompt() boxes the page opened: each was accepted. */
  dialogs: Array<{ type: string; message: string }>;
  /** The page was still loading or fetching when the time ran out. */
  stillLoading: boolean;
}

export interface PageAction {
  action: string;
  url?: string;
  target?: string;
  text?: string;
  key?: string;
  value?: string;
  expression?: string;
  selector?: string;
  fields?: FieldSpec[];
  limit?: number;
  max?: number;
  includeText?: boolean;
  enter?: boolean;
  full?: boolean;
  timeoutMs?: number;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_TIMEOUT_MS = 5 * 60_000;
/** No request in flight for this long: the page has finished what the action started. */
const QUIET_MS = 500;
/** Time given to an action to start a request or a navigation before the page is called quiet. */
const REACTION_MS = 150;

/** Streams that never end on their own do not keep an action waiting. */
const OPEN_ENDED = new Set(['WebSocket', 'EventSource', 'Ping', 'Media']);

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' },
  Tab: { code: 'Tab', keyCode: 9 },
  Escape: { code: 'Escape', keyCode: 27 },
  Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 },
  Space: { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 },
  ArrowDown: { code: 'ArrowDown', keyCode: 40 },
  ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 },
  PageUp: { code: 'PageUp', keyCode: 33 },
  PageDown: { code: 'PageDown', keyCode: 34 },
  Home: { code: 'Home', keyCode: 36 },
  End: { code: 'End', keyCode: 35 },
};

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export const buildDriverArgs = (launch: DriverLaunch) => [
  ...buildChromiumArgs({ profileDir: launch.profileDir, proxyPort: launch.proxyPort, spkiFingerprint: launch.spkiFingerprint }),
  '--remote-debugging-pipe',
  ...(launch.show ? [] : ['--headless=new']),
  '--window-size=1280,900',
  // The browser's own housekeeping would show up in the capture next to the page's requests.
  '--disable-background-networking',
  '--disable-component-update',
  '--disable-sync',
  '--disable-default-apps',
  '--no-pings',
  'about:blank',
];

/** Adds https:// to "example.com/path"; leaves about:, data: and the like alone. */
export const normalizeUrl = (input: string) => {
  const url = String(input || '').trim();
  if (!url) throw new DriverError('A URL is required.');
  if (/^[a-z][a-z0-9+.-]*:/i.test(url) && !/^[^/:]+:\d+(\/|$)/.test(url)) return url;
  return `https://${url}`;
};

export interface DriverTransport {
  input: Writable;
  output: Readable;
  /** Ends the browser. */
  kill: () => void;
  onExit: (listener: () => void) => void;
}

export class PageDriver {
  private cdp: CdpConnection;
  private sessionId = '';
  private mainFrameId = '';
  private loading = false;
  private inflight = new Map<string, PageRequest>();
  private log: PageRequest[] = [];
  private dialogs: Array<{ type: string; message: string }> = [];
  private queue: Promise<unknown> = Promise.resolve();
  private lastActivity = 0;
  closed = false;

  constructor(
    private readonly transport: DriverTransport,
    readonly info: { browserName: string; show: boolean },
  ) {
    this.cdp = new CdpConnection(transport.input, transport.output);
    const end = () => {
      this.closed = true;
      this.cdp.close('The browser was closed.');
    };
    this.cdp.on('close', end);
    transport.onExit(end);
  }

  async start() {
    const { targetInfos } = await this.cdp.send<{ targetInfos: Array<{ targetId: string; type: string }> }>('Target.getTargets');
    let targetId = targetInfos.find((target) => target.type === 'page')?.targetId;
    if (!targetId) targetId = (await this.cdp.send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' })).targetId;
    this.sessionId = (await this.cdp.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true })).sessionId;

    const mine = (handler: (params: any) => void) => (params: any, sessionId: string | undefined) => {
      if (sessionId === this.sessionId) handler(params);
    };
    this.cdp.on('Network.requestWillBeSent', mine((params) => this.onRequest(params)));
    this.cdp.on('Network.responseReceived', mine((params) => {
      const request = this.inflight.get(params.requestId);
      if (request) request.status = params.response?.status ?? null;
    }));
    this.cdp.on('Network.loadingFinished', mine((params) => this.onDone(params.requestId)));
    this.cdp.on('Network.loadingFailed', mine((params) => this.onDone(params.requestId, params.canceled ? 'canceled' : params.errorText || 'failed')));
    this.cdp.on('Page.frameStartedLoading', mine((params) => {
      if (params.frameId === this.mainFrameId) this.loading = true;
      this.lastActivity = Date.now();
    }));
    this.cdp.on('Page.frameStoppedLoading', mine((params) => {
      if (params.frameId === this.mainFrameId) this.loading = false;
      this.lastActivity = Date.now();
    }));
    this.cdp.on('Page.javascriptDialogOpening', mine((params) => {
      this.dialogs.push({ type: String(params.type || 'alert'), message: String(params.message || '') });
      // A page that waits on a box nobody can see would hang every action after it.
      this.send('Page.handleJavaScriptDialog', { accept: true }).catch(() => undefined);
    }));

    await this.send('Page.enable');
    await this.send('Network.enable');
    const tree = await this.send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
    this.mainFrameId = tree.frameTree.frame.id;
    if (!this.info.show) {
      // Without a window the browser says "HeadlessChrome", which many sites answer differently.
      const { userAgent } = await this.cdp.send<{ userAgent: string }>('Browser.getVersion');
      if (/HeadlessChrome/.test(userAgent)) {
        await this.send('Network.setUserAgentOverride', { userAgent: userAgent.replace('HeadlessChrome', 'Chrome') });
      }
    }
  }

  private send<T = any>(method: string, params: Record<string, unknown> = {}) {
    return this.cdp.send<T>(method, params, this.sessionId);
  }

  private onRequest(params: any) {
    const url = String(params.request?.url || '');
    if (/^(data|blob|about|chrome|chrome-extension|devtools):/i.test(url)) return;
    // A redirect reuses the request id: what was in flight under it has ended with a 3xx.
    const previous = this.inflight.get(params.requestId);
    if (previous && params.redirectResponse) previous.status = params.redirectResponse.status ?? previous.status;
    const request: PageRequest = {
      method: String(params.request?.method || 'GET'),
      url,
      type: String(params.type || 'Other'),
      status: null,
      startedAt: Date.now(),
    };
    this.inflight.set(params.requestId, request);
    this.log.push(request);
    this.lastActivity = Date.now();
  }

  private onDone(requestId: string, failed?: string) {
    const request = this.inflight.get(requestId);
    if (!request) return;
    if (failed) request.failed = failed;
    this.inflight.delete(requestId);
    this.lastActivity = Date.now();
  }

  private isBusy() {
    if (this.loading) return true;
    for (const request of this.inflight.values()) if (!OPEN_ENDED.has(request.type)) return true;
    return false;
  }

  /** Waits until the page has been quiet for a moment. False when the time ran out first. */
  private async settle(deadline: number) {
    await sleep(REACTION_MS);
    for (;;) {
      if (this.closed) throw new DriverError('The browser was closed.');
      if (!this.isBusy() && Date.now() - this.lastActivity >= QUIET_MS) return true;
      if (Date.now() >= deadline) return false;
      await sleep(50);
    }
  }

  private async evaluate<T = any>(expression: string, deadline = Date.now() + DEFAULT_TIMEOUT_MS): Promise<T> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        const answer = await this.send<{ result: { value?: T }; exceptionDetails?: { exception?: { description?: string }; text?: string } }>(
          'Runtime.evaluate',
          { expression, returnByValue: true, awaitPromise: true, userGesture: true },
        );
        if (answer.exceptionDetails) {
          const details = answer.exceptionDetails;
          throw new DriverError(`The page threw: ${String(details.exception?.description || details.text || 'error').split('\n')[0]}`);
        }
        return answer.result?.value as T;
      } catch (err) {
        // The document changed under the call (a navigation): ask the new one, once it is there.
        const navigated = err instanceof CdpError && /context|navigat|Inspected target/i.test(err.message);
        if (!navigated || attempt >= 3 || Date.now() >= deadline) throw err;
        await sleep(200);
      }
    }
  }

  private async helper<T extends object>(call: string, ...args: unknown[]): Promise<Exclude<T, { error: string }>> {
    const list = args.map((arg) => (arg === undefined ? 'undefined' : JSON.stringify(arg))).join(', ');
    const answer = await this.evaluate<T | { error: string }>(`${PAGE_HELPERS_SOURCE}; window.__hermes.${call}(${list})`);
    if (answer && typeof answer === 'object' && 'error' in answer) throw new DriverError(String(answer.error));
    return answer as Exclude<T, { error: string }>;
  }

  private async pressKey(name: string) {
    const known = KEYS[name] || Object.entries(KEYS).find(([key]) => key.toLowerCase() === name.toLowerCase())?.[1];
    if (!known && name.length !== 1) throw new DriverError(`Unknown key "${name}". Keys: ${Object.keys(KEYS).join(', ')}, or one character.`);
    const key = known ? Object.keys(KEYS).find((candidate) => KEYS[candidate] === known)! : name;
    const base = known
      ? { key: key === 'Space' ? ' ' : key, code: known.code, windowsVirtualKeyCode: known.keyCode, nativeVirtualKeyCode: known.keyCode }
      : { key: name };
    const text = known ? known.text : name;
    await this.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...base, ...(text ? { text } : {}) });
    await this.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
  }

  private async act(action: PageAction, deadline: number): Promise<Record<string, unknown>> {
    switch (action.action) {
      case 'goto': {
        const url = normalizeUrl(action.url || '');
        const answer = await this.send<{ errorText?: string }>('Page.navigate', { url });
        if (answer.errorText && answer.errorText !== 'net::ERR_ABORTED') throw new DriverError(`Could not open ${url}: ${answer.errorText}`);
        return {};
      }
      case 'reload':
        await this.send('Page.reload');
        return {};
      case 'back':
      case 'forward': {
        const history = await this.send<{ currentIndex: number; entries: Array<{ id: number }> }>('Page.getNavigationHistory');
        const entry = history.entries[history.currentIndex + (action.action === 'back' ? -1 : 1)];
        if (!entry) throw new DriverError(`There is no page to go ${action.action} to.`);
        await this.send('Page.navigateToHistoryEntry', { entryId: entry.id });
        return {};
      }
      case 'click': {
        const at = await this.helper<{ x: number; y: number; description: string }>('locate', action.target || '');
        const point = { x: at.x, y: at.y, button: 'left', clickCount: 1 };
        await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: at.x, y: at.y });
        await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point });
        await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point });
        return { clicked: at.description };
      }
      case 'fill': {
        const field = await this.helper<{ description: string }>('focus', action.target || '');
        const text = action.text ?? '';
        if (text) await this.send('Input.insertText', { text });
        else await this.pressKey('Backspace');
        if (action.enter) await this.pressKey('Enter');
        return { filled: field.description };
      }
      case 'press':
        await this.pressKey(action.key || '');
        return { pressed: action.key };
      case 'select': {
        const chosen = await this.helper<{ description: string; value: string }>('select', action.target || '', action.value ?? '');
        return { selected: chosen.value, in: chosen.description };
      }
      case 'scroll': {
        const to = (action.target || 'down').trim();
        const moves: Record<string, string> = {
          down: 'window.scrollBy(0, window.innerHeight * 0.9)',
          up: 'window.scrollBy(0, -window.innerHeight * 0.9)',
          top: 'window.scrollTo(0, 0)',
          bottom: 'window.scrollTo(0, document.documentElement.scrollHeight)',
        };
        if (moves[to]) await this.evaluate(moves[to], deadline);
        else await this.helper('locate', to);
        return this.evaluate(
          '({ scrollY: Math.round(window.scrollY), pageHeight: document.documentElement.scrollHeight, viewportHeight: window.innerHeight })',
          deadline,
        );
      }
      case 'wait': {
        if (!action.target) return {};
        for (;;) {
          const found = await this.evaluate<{ error?: string; description?: string }>(
            `${PAGE_HELPERS_SOURCE}; (() => { const at = window.__hermes.locate(${JSON.stringify(action.target)}); return at.error ? { error: at.error } : { description: at.description }; })()`,
            deadline,
          );
          if (!found.error) return { found: found.description };
          if (Date.now() >= deadline) throw new DriverError(`${found.error} (waited ${Math.round((action.timeoutMs || DEFAULT_TIMEOUT_MS) / 1000)}s)`);
          await sleep(200);
        }
      }
      case 'snapshot':
        return this.helper('snapshot', { scope: action.target || undefined, max: action.max, text: action.includeText });
      case 'text':
        return this.helper('text', action.target || undefined);
      case 'html':
        return this.helper('html', action.target || undefined);
      case 'lists':
        return this.helper('lists', action.max);
      case 'extract':
        if (!action.selector) throw new DriverError('A CSS selector for the rows is required.');
        return this.helper('extract', action.selector, action.fields || [], action.limit || 0);
      case 'eval': {
        if (!action.expression) throw new DriverError('An expression is required.');
        const value = await this.evaluate(action.expression, deadline);
        return { value: value === undefined ? null : value };
      }
      case 'screenshot': {
        const shot = await this.send<{ data: string }>('Page.captureScreenshot', { format: 'png', captureBeyondViewport: Boolean(action.full) });
        return { png: shot.data };
      }
      case 'info':
        return {};
      default:
        throw new DriverError(`Unknown page action "${action.action}".`);
    }
  }

  /** Runs one action, then waits for the page to finish reacting to it. One action at a time. */
  perform(action: PageAction): Promise<ActionReport> {
    const run = async (): Promise<ActionReport> => {
      if (this.closed) throw new DriverError('The browser was closed. Open a page again with "hermes page open <url>".');
      const timeoutMs = Math.min(Math.max(1, action.timeoutMs || DEFAULT_TIMEOUT_MS), MAX_TIMEOUT_MS);
      const deadline = Date.now() + timeoutMs;
      this.log = [];
      this.dialogs = [];
      // Requests still running from before are not this action's, but they do keep the page busy.
      const result = await this.act(action, deadline);
      const settled = await this.settle(deadline);
      const page = await this.evaluate<{ url: string; title: string }>('({ url: location.href, title: document.title })').catch(() => ({ url: '', title: '' }));
      return { page, result, requests: this.log.slice(), dialogs: this.dialogs.slice(), stillLoading: !settled };
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    // Asked first, so that the profile (cookies, storage) is written out; killed if it does not leave.
    this.cdp.send('Browser.close').catch(() => undefined);
    setTimeout(() => this.transport.kill(), 2000).unref?.();
    setTimeout(() => this.cdp.close('The browser was closed.'), 50).unref?.();
  }
}

/** Starts the browser and attaches to its page. */
export const launchDriver = async (launch: DriverLaunch): Promise<PageDriver> => {
  fs.mkdirSync(launch.profileDir, { recursive: true });
  let child: ChildProcess;
  try {
    child = spawn(launch.executablePath, buildDriverArgs(launch), { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], detached: false });
    await new Promise<void>((resolve, reject) => {
      child.once('spawn', () => resolve());
      child.once('error', reject);
    });
  } catch (err) {
    throw new DriverError(`Could not start ${launch.browserName}: ${(err as Error)?.message || err}`);
  }
  const driver = new PageDriver(
    {
      input: child.stdio[3] as Writable,
      output: child.stdio[4] as Readable,
      kill: () => {
        try {
          child.kill();
        } catch {
          // Already gone.
        }
      },
      onExit: (listener) => child.once('exit', listener),
    },
    { browserName: launch.browserName, show: launch.show },
  );
  try {
    await driver.start();
  } catch (err) {
    driver.close();
    throw new DriverError(`${launch.browserName} started but could not be driven: ${(err as Error)?.message || err}`);
  }
  return driver;
};
