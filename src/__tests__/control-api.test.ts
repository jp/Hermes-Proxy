// @vitest-environment node
/**
 * The control API over its real socket: waits and summaries depend on entries changing while a
 * request is open, which only shows end to end.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { socketPath } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-ctl-'));
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\hermes-test-${process.pid}` : path.join(dir, 'c.sock');
  process.env.HERMES_CONTROL_SOCKET = socketPath;
  return { socketPath };
});

vi.mock('electron', () => ({
  app: { getPath: () => socketPath, getVersion: () => '0.0.0-test', quit: () => {} },
  BrowserWindow: { getAllWindows: () => [] },
  dialog: {},
}));

import { callControlApi } from '../../electron/src/cli';
import { broadcastEntry } from '../../electron/src/main/broadcast';
import { startControlServer, stopControlServer } from '../../electron/src/main/control';
import { buildEntry } from '../../electron/src/main/entries';
import { buildTlsFailureEntry } from '../../electron/src/main/failures';
import { clearEntries } from '../../electron/src/main/state';

const exchange = (id: string, state: 'pending' | 'complete' | 'failed', path = '/v1/checkout') => {
  const now = Date.now();
  return buildEntry({
    id,
    state,
    failure: state === 'failed' ? 'aborted' : null,
    target: new URL(`https://api.example.com${path}`),
    request: { method: 'POST' },
    status: state === 'complete' ? 200 : null,
    requestStartAt: now,
    responseEndAt: state === 'pending' ? null : now,
  });
};

const refusedTls = (host: string) =>
  buildTlsFailureEntry({ failureCause: 'cert-rejected', tlsMetadata: { sniHostname: host }, timingEvents: { startTime: Date.now() } });

const later = (ms: number, action: () => void) => setTimeout(action, ms);

beforeAll(async () => {
  expect(await startControlServer({ headless: true })).toBe(true);
});

afterAll(() => {
  stopControlServer();
});

beforeEach(() => {
  clearEntries();
});

describe('hermes wait', () => {
  it('returns when the response is there, not when the request leaves', async () => {
    later(30, () => broadcastEntry(exchange('w-1', 'pending')));
    later(150, () => broadcastEntry(exchange('w-1', 'complete')));
    const started = Date.now();
    const result = await callControlApi('GET', '/wait', { query: { filter: 'path:/v1/checkout', timeoutMs: 3000 } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
    expect(result).toMatchObject({ timedOut: false, entries: [{ id: 'w-1', status: 200 }] });
    expect(result.entries[0]).not.toHaveProperty('state');
  });

  it('counts a request that failed as an outcome', async () => {
    later(30, () => broadcastEntry(exchange('w-2', 'pending')));
    later(60, () => broadcastEntry(exchange('w-2', 'failed')));
    const result = await callControlApi('GET', '/wait', { query: { filter: 'path:/v1/checkout', timeoutMs: 3000 } });
    expect(result).toMatchObject({ timedOut: false, entries: [{ id: 'w-2', state: 'failed', failure: 'aborted' }] });
  });

  it('times out on a request that stays pending', async () => {
    broadcastEntry(exchange('w-3', 'pending'));
    const result = await callControlApi('GET', '/wait', { query: { filter: 'path:/v1/checkout', since: '10s', timeoutMs: 150 } });
    expect(result).toMatchObject({ timedOut: true, entries: [], tlsFailures: [] });
  });

  it('gives up as soon as the client refuses TLS for the host being waited on', async () => {
    later(30, () => broadcastEntry(refusedTls('api.example.com')));
    const started = Date.now();
    const result = await callControlApi('GET', '/wait', { query: { filter: 'method:POST host:api.example.com', timeoutMs: 5000 } });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(result).toMatchObject({ timedOut: false, entries: [], blockedBy: { kind: 'tls', failure: 'tls-cert-rejected' } });
  });

  it('keeps waiting when the refusal is for another host, and mentions it on timeout', async () => {
    later(30, () => broadcastEntry(refusedTls('telemetry.example.net')));
    const withHost = await callControlApi('GET', '/wait', { query: { filter: 'host:api.example.com', timeoutMs: 200 } });
    expect(withHost.timedOut).toBe(true);
    expect(withHost).not.toHaveProperty('blockedBy');
    expect(withHost.tlsFailures).toMatchObject([{ url: 'https://telemetry.example.net' }]);

    // A filter that names no host cannot tell which handshake matters.
    later(30, () => broadcastEntry(refusedTls('api.example.com')));
    const withoutHost = await callControlApi('GET', '/wait', { query: { filter: 'path:/v1/checkout', timeoutMs: 200 } });
    expect(withoutHost.timedOut).toBe(true);
    expect(withoutHost).not.toHaveProperty('blockedBy');
  });

  it('prefers a captured request over an earlier refusal', async () => {
    broadcastEntry(refusedTls('api.example.com'));
    broadcastEntry(exchange('w-4', 'complete'));
    const result = await callControlApi('GET', '/wait', { query: { filter: 'host:api.example.com', since: '10s', timeoutMs: 500 } });
    expect(result).toMatchObject({ timedOut: false, entries: [{ id: 'w-4' }] });
    expect(result).not.toHaveProperty('blockedBy');
  });
});

describe('capture summary', () => {
  it('waits for requests in flight to end before reporting', async () => {
    broadcastEntry(exchange('s-1', 'pending'));
    later(80, () => broadcastEntry(exchange('s-1', 'failed')));
    const started = Date.now();
    const summary = await callControlApi('GET', '/summary', { query: { since: '10s', settleMs: 3000 } });
    expect(Date.now() - started).toBeGreaterThanOrEqual(70);
    expect(Date.now() - started).toBeLessThan(2000);
    expect(summary).toMatchObject({ requests: 1, pending: 0, failed: 1, failures: [{ id: 's-1', failure: 'aborted' }] });
  });

  it('reports what is still pending once the grace period is over', async () => {
    broadcastEntry(exchange('s-2', 'pending'));
    const summary = await callControlApi('GET', '/summary', { query: { since: '10s', settleMs: 100 } });
    expect(summary).toMatchObject({ requests: 1, pending: 1, failed: 0 });
  });

  it('is part of the status', async () => {
    broadcastEntry(exchange('s-3', 'complete'));
    broadcastEntry(refusedTls('pinned.example.com'));
    const status = await callControlApi('GET', '/status');
    expect(status.capture).toMatchObject({ requests: 1, completed: 1, tlsFailures: [{ host: 'pinned.example.com', attempts: 1 }] });
  });
});

describe('requests that cannot be replayed', () => {
  it('refuses to replay or export a failed handshake as a request', async () => {
    const refused = refusedTls('pinned.example.com');
    broadcastEntry(refused);
    await expect(callControlApi('POST', `/entries/${refused.id}/replay`, { body: {} })).rejects.toThrow(/no request/);
    await expect(callControlApi('GET', `/entries/${refused.id}/curl`)).rejects.toThrow(/no request/);
    const har = await callControlApi('GET', '/har');
    expect(har.log.entries).toEqual([]);
  });
});
