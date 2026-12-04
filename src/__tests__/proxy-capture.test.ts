// @vitest-environment node
/**
 * Drives the real proxy (mockttp) with real sockets: what matters here is the order and the
 * meaning of mockttp's events, which a mock would only repeat back.
 */
import http from 'http';
import net from 'net';
import tls from 'tls';
import type { AddressInfo } from 'net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { userData } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  return { userData: fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-proxy-test-')) };
});

vi.mock('electron', () => ({
  app: { getPath: () => userData, getVersion: () => '0.0.0-test' },
  BrowserWindow: { getAllWindows: () => [] },
}));

import { entryEvents } from '../../electron/src/main/broadcast';
import { getBoundAddress, getLocalNetworkIp, isPortInUse } from '../../electron/src/main/network';
import { restartMitmProxy, startMitmProxy, stopMitmProxy } from '../../electron/src/main/proxy';
import {
  clearEntries,
  getEntries,
  getProxyHost,
  getProxyInstance,
  getProxyPort,
  removeEntries,
  setListenOverride,
  setProxySettings,
  setRules,
} from '../../electron/src/main/state';
import type { ProxyEntry, Rule } from '../../electron/src/main/types';
import { isCertificateRefusal } from '../utils/capture';

let upstream: http.Server;
let upstreamPort = 0;
let seen: ProxyEntry[] = [];
const record = (entry: ProxyEntry) => seen.push(entry);

const waitForEntry = (predicate: (entry: ProxyEntry) => boolean, timeoutMs = 4000) =>
  new Promise<ProxyEntry>((resolve, reject) => {
    const existing = seen.find(predicate);
    if (existing) return resolve(existing);
    const timer = setTimeout(() => {
      entryEvents.off('entry', onEntry);
      reject(new Error(`No matching entry after ${timeoutMs}ms. Seen: ${JSON.stringify(seen.map((e) => [e.path, e.state, e.failure]))}`));
    }, timeoutMs);
    const onEntry = (entry: ProxyEntry) => {
      if (!predicate(entry)) return;
      clearTimeout(timer);
      entryEvents.off('entry', onEntry);
      resolve(entry);
    };
    entryEvents.on('entry', onEntry);
  });

/** A request through the proxy. Resolves with the status, or with the error when there is no response. */
const viaProxy = (url: string, options: { abortAfterMs?: number; abortOnHeaders?: boolean } = {}) =>
  new Promise<{ status?: number; error?: Error }>((resolve) => {
    const req = http.request({ host: '127.0.0.1', port: getProxyPort(), path: url, headers: { host: new URL(url).host }, agent: false }, (res) => {
      if (options.abortOnHeaders) {
        req.destroy();
        return resolve({ status: res.statusCode });
      }
      res.resume();
      res.on('end', () => resolve({ status: res.statusCode }));
      res.on('error', (error) => resolve({ status: res.statusCode, error }));
    });
    req.on('error', (error) => resolve({ error }));
    if (options.abortAfterMs) setTimeout(() => req.destroy(), options.abortAfterMs);
    req.end();
  });

const local = (path: string) => `http://127.0.0.1:${upstreamPort}${path}`;
const statesOf = (path: string) => seen.filter((entry) => entry.path === path).map((entry) => entry.state);

beforeAll(async () => {
  upstream = http.createServer((req, res) => {
    if (req.url === '/slow') {
      setTimeout(() => res.end('slow'), 400);
    } else if (req.url === '/stream') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: 1\n\n');
    } else {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    }
  });
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  upstreamPort = (upstream.address() as AddressInfo).port;
  setProxySettings({ listenOnAllInterfaces: false, maxCaptureBodySizeMb: 5 });
  entryEvents.on('entry', record);
  await startMitmProxy();
}, 120_000);

afterAll(async () => {
  entryEvents.off('entry', record);
  await stopMitmProxy();
  upstream.closeAllConnections?.();
  await new Promise((resolve) => upstream.close(resolve));
});

beforeEach(() => {
  seen = [];
  clearEntries();
  setRules([]);
});

describe('capture', () => {
  it('records a request as pending, then completes the same entry', async () => {
    expect(await viaProxy(local('/fast'))).toEqual({ status: 200 });
    const done = await waitForEntry((entry) => entry.path === '/fast' && entry.state === 'complete');
    expect(statesOf('/fast')).toEqual(['pending', 'complete']);
    expect(new Set(seen.map((entry) => entry.id)).size).toBe(1);
    expect(done).toMatchObject({ status: 200, responseBody: '{"ok":true}', error: null });
    expect(getEntries()).toHaveLength(1);
  });

  it('keeps a request the client gave up on, as failed', async () => {
    const result = await viaProxy(local('/slow'), { abortAfterMs: 100 });
    expect(result.status).toBeUndefined();
    const failed = await waitForEntry((entry) => entry.path === '/slow' && entry.state === 'failed');
    expect(failed).toMatchObject({ failure: 'aborted', status: null });
    expect(failed.error).toContain('before a response was sent');
    expect(failed.durationMs).toBeGreaterThanOrEqual(50);
  });

  it('keeps the status of a response the client stopped reading', async () => {
    expect(await viaProxy(local('/stream'), { abortOnHeaders: true })).toEqual({ status: 200 });
    const failed = await waitForEntry((entry) => entry.path === '/stream' && entry.state === 'failed');
    expect(failed).toMatchObject({ failure: 'aborted', status: 200 });
    expect(failed.responseHeaders).toMatchObject({ 'content-type': 'text/event-stream' });
    expect(failed.error).toContain('before the response was complete');
  });

  it('marks the 502 Hermes answers itself when the server cannot be reached', async () => {
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const closedPort = (closed.address() as AddressInfo).port;
    await new Promise((resolve) => closed.close(resolve));

    expect((await viaProxy(`http://127.0.0.1:${closedPort}/gone`)).status).toBe(502);
    const failed = await waitForEntry((entry) => entry.path === '/gone' && entry.state !== 'pending');
    expect(failed).toMatchObject({ state: 'failed', failure: 'upstream', status: 502 });
    expect(failed.error).toContain('answered 502 itself: the server refused the connection (ECONNREFUSED)');
  });

  it('names the rule that closed a connection', async () => {
    const rule: Rule = {
      id: 'r1',
      name: 'drop checkout',
      enabled: true,
      match: { methods: [], hosts: [], urls: ['/checkout'], headers: [] },
      actions: { type: 'close', delayMs: 0, overrideHeaders: [], overrideResponse: { statusCode: 200, headers: [], body: '' } },
    };
    setRules([rule]);
    expect((await viaProxy(local('/checkout'))).error).toBeTruthy();
    const failed = await waitForEntry((entry) => entry.path === '/checkout' && entry.state === 'failed');
    expect(failed).toMatchObject({ failure: 'closed-by-rule', error: 'Connection closed by the rule "drop checkout".' });
  });

  it('shows the request headers a rule replaced', async () => {
    const rule: Rule = {
      id: 'r2',
      name: 'debug header',
      enabled: true,
      match: { methods: [], hosts: [], urls: ['/fast'], headers: [] },
      actions: { type: 'overrideHeaders', delayMs: 0, overrideHeaders: [{ name: 'X-Debug', value: 'on' }], overrideResponse: { statusCode: 200, headers: [], body: '' } },
    };
    setRules([rule]);
    await viaProxy(local('/fast'));
    const done = await waitForEntry((entry) => entry.path === '/fast' && entry.state === 'complete');
    expect(done.requestHeaders).toMatchObject({ 'X-Debug': 'on' });
  });

  it('does not bring back a pending entry that was deleted', async () => {
    const response = viaProxy(local('/slow'));
    const pending = await waitForEntry((entry) => entry.path === '/slow' && entry.state === 'pending');
    removeEntries([pending.id]);
    expect((await response).status).toBe(200);
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(statesOf('/slow')).toEqual(['pending']);
    expect(getEntries()).toHaveLength(0);
  });

  it('records the TLS handshake a client refuses, with the host it was for', async () => {
    const socket = net.connect(getProxyPort(), '127.0.0.1');
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.once('connect', () => socket.write('CONNECT pinned.example.test:443 HTTP/1.1\r\nHost: pinned.example.test:443\r\n\r\n'));
      socket.once('data', () => resolve());
    });
    // A client that does not trust the Hermes CA (Node's default trust store here).
    const error = await new Promise<Error | null>((resolve) => {
      const client = tls.connect({ socket, servername: 'pinned.example.test' }, () => resolve(null));
      client.once('error', (err) => {
        client.destroy();
        resolve(err);
      });
    });
    expect(error).toBeTruthy();

    const refused = await waitForEntry((entry) => entry.kind === 'tls');
    expect(refused).toMatchObject({ state: 'failed', host: 'pinned.example.test', method: 'CONNECT', tlsAttempts: 1 });
    expect(isCertificateRefusal(refused.failure)).toBe(true);
    expect(refused.error).toContain('pinned.example.test');
    expect(getEntries().filter((entry) => entry.kind !== 'tls')).toHaveLength(0);
  });
});

// Last: these restart the proxy, which may come back on another port.
describe('who can connect', () => {
  const canConnect = (host: string, port: number) =>
    new Promise<boolean>((resolve) => {
      const socket = net.connect({ host, port });
      const done = (connected: boolean) => {
        socket.destroy();
        resolve(connected);
      };
      socket.setTimeout(1000, () => done(false));
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
    });

  it('only listens on this computer unless told otherwise', async () => {
    // Not what was asked for: what the socket is really bound to.
    expect(getBoundAddress(getProxyInstance())).toBe('127.0.0.1');
    expect(getProxyHost()).toBe('127.0.0.1');
    expect(await canConnect('127.0.0.1', getProxyPort())).toBe(true);
    // The address other machines would use, when this computer has one.
    const lanIp = getLocalNetworkIp();
    if (lanIp) expect(await canConnect(lanIp, getProxyPort())).toBe(false);
  });

  it('never starts on a port something else is serving', async () => {
    const port = getProxyPort();
    await stopMitmProxy();
    expect(await isPortInUse(port)).toBe(false);
    // Another program on every interface, as a first Hermes Proxy open to the network would be:
    // a 127.0.0.1 bind on the same port can succeed (macOS), and would take its local traffic.
    const other = net.createServer((socket) => {
      // Whoever only checks that the port answers hangs up at once.
      socket.on('error', () => {});
      socket.end('other');
    });
    await new Promise<void>((resolve) => other.listen(port, resolve));
    try {
      expect(await isPortInUse(port)).toBe(true);
      await startMitmProxy();
      expect(getProxyPort()).toBeGreaterThan(port);
      expect(getBoundAddress(getProxyInstance())).toBe('127.0.0.1');
      const answer = await new Promise<string>((resolve, reject) => {
        const socket = net.connect(port, '127.0.0.1');
        let data = '';
        socket.on('data', (chunk) => (data += chunk));
        socket.on('close', () => resolve(data));
        socket.on('error', reject);
      });
      expect(answer).toBe('other');
      expect(await viaProxy(local('/fast'))).toEqual({ status: 200 });
    } finally {
      await new Promise((resolve) => other.close(resolve));
    }
  });

  it('listens on every interface when the setting or the way it was started says so', async () => {
    try {
      setProxySettings({ listenOnAllInterfaces: true, maxCaptureBodySizeMb: 5 });
      await restartMitmProxy();
      expect(['::', '0.0.0.0']).toContain(getBoundAddress(getProxyInstance()));
      expect(await viaProxy(local('/fast'))).toEqual({ status: 200 });

      // "hermes start" wins over the saved setting…
      setListenOverride('local');
      await restartMitmProxy();
      expect(getBoundAddress(getProxyInstance())).toBe('127.0.0.1');

      // …and so does "hermes start --lan".
      setProxySettings({ listenOnAllInterfaces: false, maxCaptureBodySizeMb: 5 });
      setListenOverride('lan');
      await restartMitmProxy();
      expect(['::', '0.0.0.0']).toContain(getBoundAddress(getProxyInstance()));
    } finally {
      setListenOverride(null);
      setProxySettings({ listenOnAllInterfaces: false, maxCaptureBodySizeMb: 5 });
      await restartMitmProxy();
    }
    expect(getBoundAddress(getProxyInstance())).toBe('127.0.0.1');
  });
});
