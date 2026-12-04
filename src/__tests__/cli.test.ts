// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  AgentError,
  buildEntryDetail,
  buildHostMatcher,
  buildProxyEnv,
  buildRuleFromSpec,
  entryTime,
  getBodyText,
  mergeReplayHeaders,
  parseSince,
  resolveEntry,
  selectEntries,
  summarizeCapture,
  summarizeEntry,
} from '../../electron/src/main/agent';
import { buildTlsFailureEntry } from '../../electron/src/main/failures';
import type { ProxyEntry } from '../../electron/src/main/types';
import {
  EXIT_BLOCKED,
  EXIT_TIMEOUT,
  EXIT_USAGE,
  CliError,
  formatCaptureReport,
  formatDetail,
  formatSummaryLine,
  hiddenSecretsNote,
  launchFlags,
  parseCommandArgs,
  run,
  shortId,
} from '../../electron/src/cli';

const tlsFailure = (host: string, cause = 'cert-rejected', attempts = 1): ProxyEntry => ({
  ...buildTlsFailureEntry({ failureCause: cause, tlsMetadata: { sniHostname: host }, timingEvents: { startTime: Date.parse('2026-01-01T10:00:01.000Z') } }),
  tlsAttempts: attempts,
});

const entry = (overrides: Partial<ProxyEntry> = {}): ProxyEntry => ({
  id: '1700000000000-aaaabbbbcccc1',
  kind: 'http',
  timestamp: '2026-01-01T10:00:00.000Z',
  method: 'GET',
  status: 200,
  protocol: 'https:',
  host: 'api.example.com',
  path: '/v1/items',
  query: '?page=2',
  requestHeaders: { accept: 'application/json', cookie: 'a=1' },
  responseHeaders: { 'content-type': 'application/json; charset=utf-8' },
  requestBody: '',
  responseBody: '{"items":[1,2,3]}',
  responseBodySize: 17,
  durationMs: 41.6,
  requestStartAt: Date.parse('2026-01-01T10:00:00.000Z'),
  responseEndAt: Date.parse('2026-01-01T10:00:00.042Z'),
  ...overrides,
});

describe('parseSince', () => {
  const now = Date.parse('2026-01-01T12:00:00.000Z');

  it('reads durations, ISO dates and epoch milliseconds', () => {
    expect(parseSince('30s', now)).toBe(now - 30_000);
    expect(parseSince('5m', now)).toBe(now - 300_000);
    expect(parseSince('2h', now)).toBe(now - 7_200_000);
    expect(parseSince('2026-01-01T11:00:00Z', now)).toBe(now - 3_600_000);
    expect(parseSince(String(now), now)).toBe(now);
    expect(parseSince('', now)).toBeNull();
  });

  it('rejects anything else', () => {
    expect(() => parseSince('banana', now)).toThrow(AgentError);
  });
});

describe('selecting entries', () => {
  const entries = [
    entry({ id: 'x-3', method: 'POST', status: 500, path: '/v1/orders', query: '' }),
    entry({ id: 'x-2', path: '/logo.png', query: '', responseHeaders: { 'content-type': 'image/png' } }),
    entry({ id: 'x-1', host: 'cdn.example.com' }),
  ];

  it('applies the traffic filter syntax, including negation', () => {
    expect(selectEntries(entries, { filter: 'method:POST status:>=400' }).map((e) => e.id)).toEqual(['x-3']);
    expect(selectEntries(entries, { filter: '-host:cdn.example.com' }).map((e) => e.id)).toEqual(['x-3', 'x-2']);
  });

  it('can hide static assets', () => {
    expect(selectEntries(entries, { noStatic: true }).map((e) => e.id)).toEqual(['x-3', 'x-1']);
  });

  it('uses the completion time for --since', () => {
    const late = entry({ id: 'late', responseEndAt: Date.parse('2026-01-01T10:05:00.000Z') });
    expect(entryTime(late)).toBe(Date.parse('2026-01-01T10:05:00.000Z'));
    const since = Date.parse('2026-01-01T10:01:00.000Z');
    expect(selectEntries([late, ...entries], { since }).map((e) => e.id)).toEqual(['late']);
  });
});

describe('entry views', () => {
  it('summarizes without bodies', () => {
    const summary = summarizeEntry(entry());
    expect(summary).toMatchObject({
      method: 'GET',
      status: 200,
      url: 'https://api.example.com/v1/items?page=2',
      type: 'application/json',
      responseSize: 17,
      durationMs: 42,
    });
    expect(JSON.stringify(summary)).not.toContain('items":[');
  });

  it('caps bodies and says so', () => {
    const detail = buildEntryDetail(entry({ responseBody: 'x'.repeat(100), responseBodySize: 100 }), 10);
    expect(detail.responseBody).toMatchObject({ text: 'x'.repeat(10), truncated: true, size: 100, binary: false });
    expect(buildEntryDetail(entry(), 0).responseBody.truncated).toBe(false);
  });

  it('prefers the decoded body and never returns binary as text', () => {
    const gzipped = entry({ responseBody: '\u001f\u008b', responseDecodedBody: '{"ok":true}', responseEncoding: 'gzip' });
    expect(getBodyText(gzipped, 'response')).toBe('{"ok":true}');
    expect(buildEntryDetail(gzipped).responseBody).toMatchObject({ text: '{"ok":true}', encoding: 'gzip' });
    const image = entry({ responseBodyBinaryPreview: 'iVBORw0KGgo=' });
    expect(getBodyText(image, 'response')).toBeNull();
    expect(buildEntryDetail(image).responseBody).toMatchObject({ binary: true });
    expect(buildEntryDetail(image).responseBody.text).toBeUndefined();
  });

  it('resolves ids by unique fragment', () => {
    const entries = [entry({ id: '1700-aaaa1111' }), entry({ id: '1700-bbbb1111' })];
    expect(resolveEntry(entries, '1700-aaaa1111').id).toBe('1700-aaaa1111');
    expect(resolveEntry(entries, 'bbbb1111').id).toBe('1700-bbbb1111');
    expect(() => resolveEntry(entries, '1111')).toThrow(/matches 2 requests/);
    expect(() => resolveEntry(entries, 'nope')).toThrow(/No captured request/);
  });
});

describe('requests without a response', () => {
  const pending = entry({ id: 'p-1', state: 'pending', status: null, responseBody: '', responseBodySize: 0, durationMs: null, responseHeaders: {} });
  const aborted = entry({
    id: 'f-1',
    state: 'failed',
    failure: 'aborted',
    status: null,
    error: 'The client closed the connection before a response was sent.',
    responseBody: '',
    responseBodySize: 0,
    responseHeaders: {},
  });

  it('says so in summaries, and only then', () => {
    expect(summarizeEntry(entry())).not.toHaveProperty('state');
    expect(summarizeEntry(entry({ state: 'complete' }))).not.toHaveProperty('state');
    expect(summarizeEntry(pending)).toMatchObject({ state: 'pending', status: null });
    expect(summarizeEntry(aborted)).toMatchObject({ state: 'failed', failure: 'aborted' });
    expect(summarizeEntry(tlsFailure('pinned.example.com', 'cert-rejected', 3))).toMatchObject({
      kind: 'tls',
      state: 'failed',
      failure: 'tls-cert-rejected',
      attempts: 3,
      url: 'https://pinned.example.com',
    });
  });

  it('lists them with what happened instead of a status', () => {
    expect(formatSummaryLine(summarizeEntry(pending))).toMatch(/ \.\.\. GET  https:\/\/api\.example\.com\/v1\/items\?page=2  \[pending\]$/);
    expect(formatSummaryLine(summarizeEntry(aborted))).toMatch(/ ERR GET  .*\[42ms, failed: aborted by the client\]$/);
    expect(formatSummaryLine(summarizeEntry(tlsFailure('pinned.example.com', 'cert-rejected', 3)))).toMatch(
      / TLS CONNECT https:\/\/pinned\.example\.com  \[3 handshakes, failed: certificate rejected by the client, finding:info\]$/,
    );
    // A response in progress has a status and is still pending.
    expect(formatSummaryLine(summarizeEntry(entry({ state: 'pending', responseBodySize: 0, durationMs: null })))).toMatch(
      / 200 GET  .*\[application\/json, 0B, pending\]$/,
    );
  });

  it('shows a failed handshake without request and response sections', () => {
    const text = formatDetail(buildEntryDetail(tlsFailure('pinned.example.com', 'closed', 2)));
    expect(text).toContain('state: failed (TLS handshake dropped by the client), 2 handshakes');
    expect(text).toContain('error: The client dropped the TLS connection to pinned.example.com');
    expect(text).not.toContain('--- request');
    expect(text).toContain('[info] HTTPS traffic not decrypted');
    expect(formatDetail(buildEntryDetail(pending))).toContain('state: pending (no response yet)');
  });

  it('summarizes a window of traffic', () => {
    const entries = [
      tlsFailure('pinned.example.com', 'cert-rejected', 3),
      tlsFailure('api.example.com', 'closed'),
      aborted,
      pending,
      entry({ id: 'ok-2', host: 'cdn.example.com', protocol: 'http:' }),
      entry({ id: 'ok-1' }),
    ];
    const summary = summarizeCapture(entries);
    expect(summary).toMatchObject({ requests: 4, completed: 2, pending: 1, failed: 1, decryptedTls: 3 });
    expect(summary.hosts).toEqual([
      { host: 'api.example.com', requests: 3 },
      { host: 'cdn.example.com', requests: 1 },
    ]);
    expect(summary.failures).toEqual([
      { id: 'f-1', method: 'GET', url: 'https://api.example.com/v1/items?page=2', failure: 'aborted', error: aborted.error },
    ]);
    expect(summary.tlsFailures).toEqual([
      { host: 'pinned.example.com', failure: 'tls-cert-rejected', attempts: 3, requests: 0, certificateRefused: true },
      { host: 'api.example.com', failure: 'tls-dropped', attempts: 1, requests: 3, certificateRefused: true },
    ]);
    // Only what progressed in the window counts.
    expect(summarizeCapture(entries, Date.parse('2026-01-01T10:00:00.500Z'))).toMatchObject({ requests: 0, tlsFailures: [{}, {}] });
  });

  it('matches a failed handshake against the hosts a filter names', () => {
    const refused = tlsFailure('api.example.com');
    expect(buildHostMatcher('method:POST host:api.example.com')?.(refused)).toBe(true);
    expect(buildHostMatcher('host:*.example.com -host:api.example.com')?.(refused)).toBe(false);
    expect(buildHostMatcher('host:other.test')?.(refused)).toBe(false);
    // Nothing to go by without a host term.
    expect(buildHostMatcher('method:POST path:/checkout')).toBeNull();
    expect(buildHostMatcher('-host:cdn.example.com')).toBeNull();
  });
});

describe('capture report', () => {
  const summary = (entries: ProxyEntry[]) => summarizeCapture(entries);

  it('says when nothing reached the proxy', () => {
    expect(formatCaptureReport(summary([]))).toEqual([
      'no traffic from this command reached the proxy. Either it made no requests, or it does not use HTTP_PROXY / HTTPS_PROXY.',
    ]);
  });

  it('counts what was captured and names what failed', () => {
    const lines = formatCaptureReport(
      summary([
        entry({ id: '1700-ffff0001', state: 'failed', failure: 'upstream', status: 502, error: 'x' }),
        entry({ id: 'ok-2', host: 'cdn.example.com' }),
        entry({ id: 'ok-1' }),
      ]),
    );
    expect(lines[0]).toBe('3 requests captured: api.example.com (2), cdn.example.com (1). 1 failed.');
    expect(lines[1]).toBe('  failed ffff0001 GET https://api.example.com/v1/items?page=2: server unreachable');
    expect(lines).toHaveLength(2);
  });

  it('points at an untrusted CA when no HTTPS was decrypted', () => {
    const lines = formatCaptureReport(summary([tlsFailure('api.example.com', 'closed', 2)]));
    expect(lines[0]).toBe('no request was captured.');
    expect(lines[1]).toBe(
      'TLS not decrypted for api.example.com: TLS handshake dropped by the client (2 handshakes), nothing sent to it was captured.',
    );
    expect(lines[2]).toContain('does not trust the Hermes CA');
  });

  it('points at pinning when other HTTPS traffic was decrypted', () => {
    const lines = formatCaptureReport(summary([tlsFailure('pinned.example.com'), entry()]));
    expect(lines[0]).toBe('1 request captured: api.example.com (1).');
    expect(lines[1]).toContain('TLS not decrypted for pinned.example.com: certificate rejected by the client (1 handshake)');
    expect(lines[2]).toContain('pins certificates');
  });
});

describe('replay headers', () => {
  it('replaces case-insensitively and keeps the rest', () => {
    expect(mergeReplayHeaders({ Accept: 'a', Cookie: 'old' }, [{ name: 'cookie', value: 'new' }])).toEqual([
      { name: 'Accept', value: 'a' },
      { name: 'cookie', value: 'new' },
    ]);
  });
});

describe('proxy environment', () => {
  it('points clients at the loopback proxy and its CA', () => {
    const env = buildProxyEnv({ port: 8001, caCertPath: '/tmp/ca.pem' });
    expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:8001');
    expect(env.https_proxy).toBe('http://127.0.0.1:8001');
    expect(env.NODE_EXTRA_CA_CERTS).toBe('/tmp/ca.pem');
    expect(env.SSL_CERT_FILE).toBe('/tmp/ca.pem');
  });
});

describe('rules from the command line', () => {
  it('builds a mocked response rule', () => {
    const rule = buildRuleFromSpec({ hosts: ['example.com'], urls: ['/cart'], respond: { statusCode: 500, body: 'boom' } });
    expect(rule.match).toMatchObject({ hosts: ['example.com'], urls: ['/cart'] });
    expect(rule.actions).toMatchObject({ type: 'overrideResponse', overrideResponse: { statusCode: 500, body: 'boom' } });
  });

  it('requires one action and one match condition', () => {
    expect(() => buildRuleFromSpec({ hosts: ['example.com'] })).toThrow(/exactly one action/);
    expect(() => buildRuleFromSpec({ hosts: ['example.com'], delayMs: 10, close: true })).toThrow(/exactly one action/);
    expect(() => buildRuleFromSpec({ close: true })).toThrow(/match condition/);
  });
});

describe('hermes CLI', () => {
  const harness = (responses: Record<string, unknown>) => {
    const calls: Array<{ method: string; pathname: string; query?: Record<string, unknown>; body?: unknown }> = [];
    const out: string[] = [];
    const err: string[] = [];
    const api = async (method: string, pathname: string, options: { query?: Record<string, unknown>; body?: unknown } = {}) => {
      calls.push({ method, pathname, ...options });
      const key = `${method} ${pathname}`;
      if (!(key in responses)) throw new CliError(`unexpected call ${key}`);
      return responses[key];
    };
    const raw: string[] = [];
    const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text), raw: (text: string) => raw.push(text) };
    return { calls, out, err, raw, exec: (...argv: string[]) => run(argv, api, io) };
  };

  it('keeps negative filter terms out of option parsing', () => {
    const parsed = parseCommandArgs(['method:POST', '-host:cdn.example.com', '--json'], { json: { type: 'boolean' } });
    expect(parsed.values.json).toBe(true);
    expect(parsed.positionals).toEqual(['method:POST', '-host:cdn.example.com']);
    expect(() => parseCommandArgs(['--nope'], {})).toThrow(CliError);
  });

  it('lists requests as one compact line each', async () => {
    const summary = summarizeEntry(entry());
    const cli = harness({ 'GET /entries': { total: 9, matched: 1, entries: [summary] } });
    expect(await cli.exec('requests', 'status:200', '-host:cdn.example.com', '--since', '5m', '--no-static')).toBe(0);
    expect(cli.calls[0].query).toMatchObject({ filter: 'status:200 -host:cdn.example.com', since: '5m', noStatic: true });
    expect(cli.out).toHaveLength(1);
    expect(cli.out[0]).toContain(shortId(summary.id));
    expect(cli.out[0]).toContain('200 GET  https://api.example.com/v1/items?page=2');
    expect(cli.err[0]).toContain('1 matching request (9 captured)');
    expect(formatSummaryLine(summary)).toBe(cli.out[0]);
  });

  it('reports a wait timeout through its exit code', async () => {
    const cli = harness({ 'GET /wait': { timedOut: true, entries: [] } });
    expect(await cli.exec('wait', 'host:example.com', '--timeout', '2')).toBe(EXIT_TIMEOUT);
    expect(cli.calls[0].query).toMatchObject({ filter: 'host:example.com', timeoutMs: 2000 });
  });

  it('gives up a wait when the client refuses TLS for the awaited host', async () => {
    const blockedBy = summarizeEntry(tlsFailure('api.example.com'));
    const cli = harness({ 'GET /wait': { timedOut: false, entries: [], blockedBy, tlsFailures: [blockedBy] } });
    expect(await cli.exec('wait', 'host:api.example.com', 'method:POST')).toBe(EXIT_BLOCKED);
    expect(cli.err[0]).toContain('Gave up waiting: The client rejected the Hermes certificate for api.example.com');
  });

  it('mentions refused handshakes when a wait times out', async () => {
    const refused = summarizeEntry(tlsFailure('api.example.com'));
    const cli = harness({ 'GET /wait': { timedOut: true, entries: [], tlsFailures: [refused] } });
    expect(await cli.exec('wait', 'path:/checkout', '--timeout', '1')).toBe(EXIT_TIMEOUT);
    expect(cli.err[1]).toContain('gave up on TLS for api.example.com');
  });

  it('reports what a command sent through the proxy, and keeps its exit code', async () => {
    const responses = { 'GET /env': { env: { HERMES_TEST_MARKER: 'through-proxy' } }, 'GET /summary': summarizeCapture([]) };
    const exitWith = (code: number) => `process.exit(process.env.HERMES_TEST_MARKER === 'through-proxy' ? ${code} : 99)`;

    const cli = harness(responses);
    expect(await cli.exec('run', '--', process.execPath, '-e', exitWith(7))).toBe(7);
    expect(cli.calls[1]).toMatchObject({ method: 'GET', pathname: '/summary', query: { settleMs: 1000 } });
    expect(Number(cli.calls[1].query?.since)).toBeGreaterThan(Date.now() - 60_000);
    expect(cli.err).toEqual([
      'hermes: no traffic from this command reached the proxy. Either it made no requests, or it does not use HTTP_PROXY / HTTPS_PROXY.',
    ]);

    // Without "--" everything is the command; --quiet is only read before it.
    const bare = harness(responses);
    expect(await bare.exec('run', process.execPath, '-e', exitWith(0))).toBe(0);
    expect(bare.err).toHaveLength(1);
    const quiet = harness(responses);
    expect(await quiet.exec('run', '--quiet', '--', process.execPath, '-e', exitWith(3))).toBe(3);
    expect(quiet.err).toEqual([]);
    expect(quiet.calls.map((call) => call.pathname)).toEqual(['/env']);
  });

  it('never lets the report change the outcome of the command', async () => {
    const cli = harness({ 'GET /env': { env: {} } });
    expect(await cli.exec('run', '--', process.execPath, '-e', 'process.exit(5)')).toBe(5);
    expect(cli.err).toEqual([]);
  });

  it('sends replay modifications', async () => {
    const cli = harness({ 'POST /entries/abcd1234/replay': buildEntryDetail(entry()) });
    expect(await cli.exec('replay', 'abcd1234', '-H', 'Authorization: Bearer x', '--remove-header', 'cookie', '--body', '{}', '-X', 'put')).toBe(0);
    expect(cli.calls[0].body).toEqual({
      method: 'put',
      url: undefined,
      headers: [{ name: 'Authorization', value: 'Bearer x' }],
      removeHeaders: ['cookie'],
      body: '{}',
    });
    expect(cli.out[0]).toContain('--- response 200');
  });

  it('asks for placeholders by default and for the values with --reveal', async () => {
    const detail = buildEntryDetail(entry());
    const responses = {
      'GET /entries': { total: 1, matched: 1, entries: [] },
      'GET /entries/abcd1234': detail,
      'GET /entries/abcd1234/body': { text: 'body' },
      'GET /entries/abcd1234/curl': { text: 'curl' },
      'POST /entries/abcd1234/replay': detail,
      'GET /wait': { timedOut: false, entries: [] },
      'GET /findings': { scanned: 0, issues: [] },
      'GET /har': { log: { entries: [] } },
    };
    const commands = [
      ['requests'],
      ['request', 'abcd1234'],
      ['request', 'abcd1234', '--response-body'],
      ['request', 'abcd1234', '--curl'],
      ['replay', 'abcd1234'],
      ['wait'],
      ['findings'],
      ['findings', '--markdown'],
      ['export'],
    ];
    for (const command of commands) {
      const plain = harness(responses);
      expect(await plain.exec(...command)).toBe(0);
      expect(plain.calls[0].query?.reveal, command.join(' ')).toBeUndefined();
      expect(plain.err.join('')).not.toContain('secret');
      const revealed = harness(responses);
      expect(await revealed.exec(...command, '--reveal')).toBe(0);
      expect(revealed.calls[0].query?.reveal, command.join(' ')).toBe(true);
    }
  });

  it('says when secrets were hidden, and how to use or see them', async () => {
    const detail = { ...buildEntryDetail(entry()), secretsHidden: 2 };
    const responses = {
      'GET /entries': { total: 1, matched: 1, entries: [summarizeEntry(entry())], secretsHidden: 1 },
      'GET /entries/abcd1234': detail,
      'GET /entries/abcd1234/body': { text: '{"token":"{{secret:4}}"}', secretsHidden: 1 },
      'GET /entries/abcd1234/curl': { text: "curl -H 'cookie: sid={{secret:2}}' https://api.example.com/", secretsHidden: 1 },
      'POST /entries/abcd1234/replay': detail,
      'GET /har': { log: { entries: [], _secretsHidden: 3 } },
    };
    const note = 'hermes: 2 secrets hidden as {{secret:N}}: "hermes replay" accepts the placeholders, --reveal shows the values.';

    const shown = harness(responses);
    await shown.exec('request', 'abcd1234');
    expect(shown.err).toEqual([note]);
    const replayed = harness(responses);
    await replayed.exec('replay', 'abcd1234');
    expect(replayed.err).toEqual([note]);
    const listed = harness(responses);
    await listed.exec('requests');
    expect(listed.err[1]).toContain('hermes: 1 secret hidden as {{secret:N}}');

    // A body goes to a file or to jq as it is; the note stays out of it.
    const body = harness(responses);
    await body.exec('request', 'abcd1234', '--response-body');
    expect(body.raw).toEqual(['{"token":"{{secret:4}}"}']);
    expect(body.out).toEqual([]);
    expect(body.err[0]).toContain('1 secret hidden');

    // What cannot be used as printed says so.
    const curl = harness(responses);
    await curl.exec('request', 'abcd1234', '--curl');
    expect(curl.err[0]).toContain('this command will not work as printed. "hermes replay abcd1234" sends the real request');
    const exported = harness(responses);
    await exported.exec('export');
    expect(exported.err[0]).toContain('3 secrets hidden as {{secret:N}}: the file is safe to share but will not replay elsewhere');

    // With --json the count is in the answer, and stderr stays quiet.
    const json = harness(responses);
    await json.exec('request', 'abcd1234', '--json');
    expect(JSON.parse(json.out[0]).secretsHidden).toBe(2);
    expect(json.err).toEqual([]);
    expect(hiddenSecretsNote(0)).toBe('');
    expect(hiddenSecretsNote(undefined)).toBe('');
  });

  it('starts for this computer only unless asked to accept other devices', async () => {
    expect(launchFlags({})).toEqual(['--headless', '--local-only']);
    expect(launchFlags({ window: true })).toEqual(['--local-only']);
    expect(launchFlags({ lan: true })).toEqual(['--headless', '--lan']);

    const status = { version: '1.0.0', pid: 1, ready: true, proxyUrl: 'http://127.0.0.1:8000', proxyPort: 8000, lanHost: null, caCertPath: '/ca.pem', requests: 0, rules: 0 };
    const local = harness({ 'GET /status': status });
    expect(await local.exec('start')).toBe(0);
    expect(local.out[0]).toBe('Already running: proxy at http://127.0.0.1:8000 (this computer only), CA certificate at /ca.pem');
    expect(local.err).toEqual([]);
    await local.exec('status');
    expect(local.out).toContain('proxy:    http://127.0.0.1:8000  (this computer only)');

    // An instance that was opened by hand keeps its own setting: say so instead of pretending.
    const open = harness({ 'GET /status': { ...status, lanHost: '192.168.1.20' } });
    await open.exec('start');
    expect(open.out[0]).toContain('(other devices: 192.168.1.20:8000)');
    expect(open.err[0]).toContain('accepts other devices on the network');
    await open.exec('status');
    expect(open.out).toContain('proxy:    http://127.0.0.1:8000  (other devices: 192.168.1.20:8000)');
    const wanted = harness({ 'GET /status': { ...status, lanHost: '192.168.1.20' } });
    await wanted.exec('start', '--lan');
    expect(wanted.err).toEqual([]);
    const refused = harness({ 'GET /status': status });
    await refused.exec('start', '--lan');
    expect(refused.err[0]).toContain('already running for this computer only');
  });

  it('builds rules from flags', async () => {
    const cli = harness({ 'POST /rules': { rule: { id: 'r1', name: 'n', enabled: true, match: { methods: [], hosts: ['example.com'], urls: [], headers: [] }, actions: { type: 'delay', delayMs: 300, overrideHeaders: [], overrideResponse: { statusCode: 200, headers: [], body: '' } } } } });
    expect(await cli.exec('rules', 'add', '--host', 'example.com', '--delay', '300')).toBe(0);
    expect(cli.calls[0].body).toMatchObject({ hosts: ['example.com'], delayMs: 300 });
    expect(cli.out[0]).toContain('host~example.com -> delay 300ms');
  });

  it('rejects unknown commands and malformed headers as usage errors', async () => {
    const cli = harness({});
    await expect(cli.exec('frobnicate')).rejects.toMatchObject({ exitCode: EXIT_USAGE });
    await expect(cli.exec('replay', 'abcd', '-H', 'no-colon')).rejects.toMatchObject({ exitCode: EXIT_USAGE });
  });
});
