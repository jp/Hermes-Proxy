// @vitest-environment node
/**
 * What the control API hands out about captured secrets, over its real socket: placeholders by
 * default, real values on request, and replays that use secrets the caller never saw.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { socketPath } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hermes-sec-'));
  const socketPath = process.platform === 'win32' ? `\\\\.\\pipe\\hermes-secrets-${process.pid}` : path.join(dir, 'c.sock');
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
import { getDefaultProxySettings, normalizeProxySettings } from '../../electron/src/main/settings';
import {
  clearEntries,
  getRules,
  listensOnAllInterfaces,
  setListenOverride,
  setProxySettings,
} from '../../electron/src/main/state';

// Synthetic values in the shapes real ones have.
const SESSION = 'f3a9c1d27b6e4f80a1b2c3d4e5f60718';
const API_TOKEN = 'tok_9f8e7d6c5b4a39281706f5e4d3c2b1a0';
const PASSWORD = 'p@ss "word"';
const SECRETS = [SESSION, API_TOKEN, PASSWORD, JSON.stringify(PASSWORD).slice(1, -1)];

interface Received {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

// The server replays are sent to: it records what it got and answers with a token of its own.
let received: Received[] = [];
let origin = '';
const upstream = http.createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', (chunk) => chunks.push(chunk));
  req.on('end', () => {
    received.push({ method: req.method || '', url: req.url || '', headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `sid=${SESSION}; Path=/` });
    res.end(JSON.stringify({ ok: true, access_token: API_TOKEN }));
  });
});

const login = () =>
  buildEntry({
    id: 'sec-login',
    state: 'complete',
    target: new URL(`${origin}/login`),
    request: { method: 'POST', headers: { 'content-type': 'application/json' } },
    requestBody: Buffer.from(JSON.stringify({ user: 'ada', password: PASSWORD })),
    status: 200,
    responseHeaders: { 'content-type': 'application/json', 'set-cookie': [`sid=${SESSION}; Path=/`] },
    responseBody: Buffer.from(JSON.stringify({ access_token: API_TOKEN, token_type: 'Bearer' })),
    requestStartAt: Date.now(),
    responseEndAt: Date.now(),
  });

const profile = () =>
  buildEntry({
    id: 'sec-profile',
    state: 'complete',
    target: new URL(`${origin}/v1/me?api_key=${API_TOKEN}&page=2`),
    request: { method: 'GET', headers: { authorization: `Bearer ${API_TOKEN}`, cookie: `sid=${SESSION}; theme=dark` } },
    status: 200,
    responseHeaders: { 'content-type': 'application/json' },
    responseBody: Buffer.from('{"name":"ada"}'),
    requestStartAt: Date.now(),
    responseEndAt: Date.now(),
  });

const capture = () => {
  broadcastEntry(login());
  broadcastEntry(profile());
};

const expectNoSecret = (payload: unknown) => {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  for (const secret of SECRETS) expect(text).not.toContain(secret);
  // Nor the "first and last characters" form the findings use on screen.
  expect(text).not.toMatch(/f3a9c1…|tok_9f…/);
};

beforeAll(async () => {
  expect(await startControlServer({ headless: true })).toBe(true);
  await new Promise<void>((resolve) => upstream.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
});

afterAll(() => {
  stopControlServer();
  upstream.close();
});

beforeEach(() => {
  clearEntries();
  received = [];
});

describe('what the control API shows of captured secrets', () => {
  it('hides them in every answer that carries traffic', async () => {
    capture();
    const answers = await Promise.all([
      callControlApi('GET', '/entries'),
      callControlApi('GET', '/entries/sec-login'),
      callControlApi('GET', '/entries/sec-profile'),
      callControlApi('GET', '/entries/sec-profile/curl'),
      callControlApi('GET', '/entries/sec-login/body', { query: { side: 'request' } }),
      callControlApi('GET', '/entries/sec-login/body', { query: { side: 'response' } }),
      callControlApi('GET', '/har'),
      callControlApi('GET', '/findings'),
      callControlApi('GET', '/findings', { query: { format: 'markdown' } }),
      callControlApi('GET', '/wait', { query: { since: '10s', count: 2, timeoutMs: 500 } }),
      callControlApi('GET', '/summary', { query: { since: '10s' } }),
      callControlApi('GET', '/status'),
    ]);
    answers.forEach(expectNoSecret);
    // Every one of them that had something to hide says so.
    const [list, loginDetail, profileDetail, curl, requestBody, , har, findings] = answers;
    expect(list.secretsHidden).toBe(1);
    expect(loginDetail.secretsHidden).toBe(3);
    expect(profileDetail.secretsHidden).toBe(2);
    expect(curl.secretsHidden).toBe(2);
    expect(requestBody.secretsHidden).toBe(1);
    expect(har.log._secretsHidden).toBe(3);
    expect(findings.secretsHidden).toBeGreaterThan(0);
  });

  it('gives a secret the same placeholder wherever it appears', async () => {
    capture();
    const loginDetail = await callControlApi('GET', '/entries/sec-login');
    const profileDetail = await callControlApi('GET', '/entries/sec-profile');
    const token = /"access_token":"(\{\{secret:\d+\}\})"/.exec(loginDetail.responseBody.text)![1];
    const session = /^sid=(\{\{secret:\d+\}\}); Path=\/$/.exec(loginDetail.responseHeaders['set-cookie'][0])![1];
    expect(token).not.toBe(session);
    expect(profileDetail.url).toBe(`${origin}/v1/me?api_key=${token}&page=2`);
    expect(profileDetail.requestHeaders).toEqual({ authorization: `Bearer ${token}`, cookie: `sid=${session}; theme=dark` });
    // The rest of the exchange reads as captured.
    expect(loginDetail.requestBody.text).toMatch(/^\{"user":"ada","password":"\{\{secret:\d+\}\}"\}$/);
    expect(loginDetail.responseBody.text).toContain('"token_type":"Bearer"');
    expect(profileDetail.responseBody.text).toBe('{"name":"ada"}');
    expect(profileDetail).not.toHaveProperty('secretsHidden', 0);

    const list = await callControlApi('GET', '/entries');
    expect(list.entries.map((entry: { url: string }) => entry.url)).toEqual([`${origin}/login`, `${origin}/v1/me?api_key=${token}&page=2`]);
    const curl = await callControlApi('GET', '/entries/sec-profile/curl');
    expect(curl.text).toContain(`Bearer ${token}`);
    expect(curl.text).toContain(`sid=${session}; theme=dark`);
  });

  it('hides a value that only a later request shows to be a secret', async () => {
    // Nothing in this answer says that the value is a credential…
    broadcastEntry(
      buildEntry({
        id: 'sec-early',
        state: 'complete',
        target: new URL(`${origin}/bootstrap`),
        request: { method: 'GET' },
        status: 200,
        responseHeaders: { 'content-type': 'application/json' },
        responseBody: Buffer.from(JSON.stringify({ config: { value: API_TOKEN } })),
        requestStartAt: Date.now(),
        responseEndAt: Date.now(),
      }),
    );
    // …until it is sent as one.
    broadcastEntry(profile());
    const early = await callControlApi('GET', '/entries/sec-early');
    expect(early.responseBody.text).toMatch(/^\{"config":\{"value":"\{\{secret:\d+\}\}"\}\}$/);
    expect(early.secretsHidden).toBe(1);
  });

  it('hides a secret before cutting a body short, never half of it', async () => {
    capture();
    const detail = await callControlApi('GET', '/entries/sec-login', { query: { maxBytes: 30 } });
    expect(detail.responseBody.truncated).toBe(true);
    expect(detail.responseBody.text).toMatch(/^\{"access_token":"\{\{secret:\d+\}/);
    expectNoSecret(detail);
    expect(JSON.stringify(detail)).not.toContain(API_TOKEN.slice(0, 8));
  });

  it('shows the real values when asked to', async () => {
    capture();
    const detail = await callControlApi('GET', '/entries/sec-profile', { query: { reveal: true } });
    expect(detail.url).toBe(`${origin}/v1/me?api_key=${API_TOKEN}&page=2`);
    expect(detail.requestHeaders).toEqual({ authorization: `Bearer ${API_TOKEN}`, cookie: `sid=${SESSION}; theme=dark` });
    expect(detail).not.toHaveProperty('secretsHidden');
    const body = await callControlApi('GET', '/entries/sec-login/body', { query: { side: 'request', reveal: true } });
    expect(JSON.parse(body.text)).toEqual({ user: 'ada', password: PASSWORD });
    const har = await callControlApi('GET', '/har', { query: { reveal: true } });
    expect(JSON.stringify(har)).toContain(API_TOKEN);
    expect(har.log).not.toHaveProperty('_secretsHidden');
    const curl = await callControlApi('GET', '/entries/sec-profile/curl', { query: { reveal: true } });
    expect(curl.text).toContain(`Bearer ${API_TOKEN}`);
  });

  it('replaces the partly shown secrets of findings', async () => {
    capture();
    const revealed = await callControlApi('GET', '/findings', { query: { reveal: true } });
    const shown = await callControlApi('GET', '/findings');
    expect(JSON.stringify(revealed)).toContain('…');
    expect(shown.issues.map((issue: { check: string }) => issue.check)).toEqual(revealed.issues.map((issue: { check: string }) => issue.check));
    const tokenInUrl = shown.issues.find((issue: { check: string }) => issue.check === 'token-in-url');
    expect(tokenInUrl.occurrences[0]).toMatchObject({ evidence: expect.stringMatching(/^api_key=\{\{secret:\d+\}\}$/) });
    expect(tokenInUrl.occurrences[0].url).toMatch(/\?api_key=\{\{secret:\d+\}\}&page=2$/);
    const markdown = await callControlApi('GET', '/findings', { query: { format: 'markdown' } });
    expect(markdown.text).toContain('{{secret:');
    expectNoSecret(markdown.text);
  });
});

describe('replaying with secrets the caller never saw', () => {
  const placeholders = async () => {
    const loginDetail = await callControlApi('GET', '/entries/sec-login');
    return {
      token: /"access_token":"(\{\{secret:\d+\}\})"/.exec(loginDetail.responseBody.text)![1] as string,
      password: /"password":"(\{\{secret:\d+\}\})"/.exec(loginDetail.requestBody.text)![1] as string,
    };
  };

  it('sends the captured credentials of a request replayed as is, and hides them in the answer', async () => {
    capture();
    const detail = await callControlApi('POST', '/entries/sec-profile/replay', { body: {} });
    expect(received).toHaveLength(1);
    expect(received[0].url).toBe(`/v1/me?api_key=${API_TOKEN}&page=2`);
    expect(received[0].headers).toMatchObject({ authorization: `Bearer ${API_TOKEN}`, cookie: `sid=${SESSION}; theme=dark` });
    expectNoSecret(detail);
    expect(detail.status).toBe(200);
    expect(detail.responseBody.text).toMatch(/^\{"ok":true,"access_token":"\{\{secret:\d+\}\}"\}$/);
  });

  it('puts the values back where placeholders are used, written for where they land', async () => {
    capture();
    const { token, password } = await placeholders();
    const detail = await callControlApi('POST', '/entries/sec-login/replay', {
      body: {
        url: `${origin}/v2/login?key=${password}&next=/home`,
        headers: [
          { name: 'X-Auth-Token', value: token },
          { name: 'Cookie', value: `other=${token}; lang=en` },
        ],
        body: `{"user":"grace","password":"${password}","note":"${token}"}`,
      },
    });
    expect(received).toHaveLength(1);
    // In a URL the value is percent-encoded, in JSON it is escaped, in a header it is as is.
    expect(received[0].url).toBe(`/v2/login?key=${encodeURIComponent(PASSWORD)}&next=/home`);
    expect(received[0].headers).toMatchObject({ 'x-auth-token': API_TOKEN, cookie: `other=${API_TOKEN}; lang=en` });
    expect(JSON.parse(received[0].body)).toEqual({ user: 'grace', password: PASSWORD, note: API_TOKEN });
    expectNoSecret(detail);
    expect(detail.requestBody.text).toBe(`{"user":"grace","password":"${password}","note":"${token}"}`);
    expect(detail.requestHeaders['X-Auth-Token']).toBe(token);
  });

  it('encodes a value for a form body', async () => {
    capture();
    const { password } = await placeholders();
    await callControlApi('POST', '/entries/sec-login/replay', {
      body: {
        headers: [{ name: 'Content-Type', value: 'application/x-www-form-urlencoded' }],
        body: `user=ada&password=${password}`,
      },
    });
    expect(received[0].body).toBe(`user=ada&password=${encodeURIComponent(PASSWORD)}`);
  });

  it('refuses a placeholder that stands for nothing, and sends nothing', async () => {
    capture();
    await expect(
      callControlApi('POST', '/entries/sec-profile/replay', { body: { headers: [{ name: 'Authorization', value: 'Bearer {{secret:99999}}' }] } }),
    ).rejects.toThrow(/\{\{secret:99999\}\} does not stand for a secret of the current capture/);
    await expect(
      callControlApi('POST', '/entries/sec-profile/replay', { body: { body: '{"a":"{{secret:99998}}","b":"{{secret:99999}}"}' } }),
    ).rejects.toThrow(/\{\{secret:99998\}\}, \{\{secret:99999\}\} do not stand/);
    expect(received).toEqual([]);
  });

  it('forgets the secrets of traffic that was cleared, and never reuses their numbers', async () => {
    capture();
    const before = await placeholders();
    await callControlApi('DELETE', '/entries');
    capture();
    await expect(
      callControlApi('POST', '/entries/sec-profile/replay', { body: { headers: [{ name: 'X-Auth-Token', value: before.token }] } }),
    ).rejects.toThrow(/does not stand for a secret/);
    expect(received).toEqual([]);
    const after = await placeholders();
    const number = (placeholder: string) => Number(/\d+/.exec(placeholder)![0]);
    expect(Math.min(number(after.token), number(after.password))).toBeGreaterThan(Math.max(number(before.token), number(before.password)));
  });

  it('does not let a rule keep a placeholder', async () => {
    capture();
    const { token } = await placeholders();
    await expect(
      callControlApi('POST', '/rules', { body: { hosts: ['example.com'], setHeaders: [{ name: 'Authorization', value: `Bearer ${token}` }] } }),
    ).rejects.toThrow(/A rule cannot use a \{\{secret:N\}\} placeholder/);
    expect(getRules()).toEqual([]);
  });
});

describe('who can connect to the proxy', () => {
  afterEach(() => {
    setListenOverride(null);
    setProxySettings(getDefaultProxySettings());
  });

  it('only accepts this computer unless told otherwise', async () => {
    expect(getDefaultProxySettings().listenOnAllInterfaces).toBe(false);
    expect(normalizeProxySettings({}).listenOnAllInterfaces).toBe(false);
    // A choice that was saved is kept.
    expect(normalizeProxySettings({ listenOnAllInterfaces: true }).listenOnAllInterfaces).toBe(true);
    expect(listensOnAllInterfaces()).toBe(false);
    expect((await callControlApi('GET', '/status')).lanHost).toBeNull();
  });

  it('lets the way the app was started win over the saved setting, for that run', async () => {
    setProxySettings({ listenOnAllInterfaces: true, maxCaptureBodySizeMb: 5 });
    expect(listensOnAllInterfaces()).toBe(true);
    expect((await callControlApi('GET', '/status')).lanHost).not.toBeNull();
    // "hermes start"
    setListenOverride('local');
    expect(listensOnAllInterfaces()).toBe(false);
    expect((await callControlApi('GET', '/status')).lanHost).toBeNull();
    // "hermes start --lan"
    setProxySettings({ listenOnAllInterfaces: false, maxCaptureBodySizeMb: 5 });
    setListenOverride('lan');
    expect(listensOnAllInterfaces()).toBe(true);
  });
});
