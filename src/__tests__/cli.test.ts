// @vitest-environment node
import { describe, expect, it } from 'vitest';
import {
  AgentError,
  buildEntryDetail,
  buildProxyEnv,
  buildRuleFromSpec,
  entryTime,
  getBodyText,
  mergeReplayHeaders,
  parseSince,
  resolveEntry,
  selectEntries,
  summarizeEntry,
} from '../../electron/src/main/agent';
import type { ProxyEntry } from '../../electron/src/main/types';
import { EXIT_TIMEOUT, EXIT_USAGE, CliError, formatSummaryLine, parseCommandArgs, run, shortId } from '../../electron/src/cli';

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
    const io = { out: (text: string) => out.push(text), err: (text: string) => err.push(text) };
    return { calls, out, err, exec: (...argv: string[]) => run(argv, api, io) };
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
